#[cfg(unix)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

pub const MAX_ZSH_FRAME_BYTES: usize = 16 * 1024;
pub const MAX_WIN_FRAME_BYTES: usize = 64 * 1024;

pub const DISABLE_FRAME: &str = r#"{"reqId":0,"action":"disable","safety":"safe"}"#;

pub type FrameHandler = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct TransportHandle {
    stop: Arc<AtomicBool>,
    #[cfg(unix)]
    wake_wr: i32,
    #[cfg(unix)]
    in_fifo: PathBuf,
    #[cfg(unix)]
    out_fifo: PathBuf,
    #[cfg(windows)]
    stop_event: usize,
    #[cfg(windows)]
    pipe_name: String,
    worker: Option<JoinHandle<()>>,
}

impl TransportHandle {
    pub fn pipe_name(&self) -> Option<&str> {
        #[cfg(windows)]
        {
            Some(&self.pipe_name)
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    pub fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::Release);
        #[cfg(unix)]
        {
            if self.wake_wr >= 0 {
                let byte = [1u8];
                // SAFETY: wake_wr is a valid owned pipe write descriptor.
                unsafe {
                    let _ = libc::write(self.wake_wr, byte.as_ptr() as *const _, 1);
                }
            }
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Threading::SetEvent;
            if self.stop_event != 0 {
                // SAFETY: stop_event is a valid Win32 event handle owned by this transport.
                unsafe {
                    SetEvent(self.stop_event as *mut _);
                }
            }
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
        #[cfg(unix)]
        {
            if self.wake_wr >= 0 {
                unsafe {
                    libc::close(self.wake_wr);
                }
                self.wake_wr = -1;
            }
            let _ = std::fs::remove_file(&self.in_fifo);
            let _ = std::fs::remove_file(&self.out_fifo);
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            if self.stop_event != 0 {
                unsafe {
                    CloseHandle(self.stop_event as *mut _);
                }
                self.stop_event = 0;
            }
        }
    }
}

impl Drop for TransportHandle {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

#[cfg(unix)]
pub fn start_fifo_transport(
    pty_id: &str,
    shim_dir: &std::path::Path,
    handler: FrameHandler,
) -> Result<TransportHandle, String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let in_fifo = shim_dir.join("in.fifo");
    let out_fifo = shim_dir.join("out.fifo");
    let _ = std::fs::remove_file(&in_fifo);
    let _ = std::fs::remove_file(&out_fifo);

    let in_c = CString::new(in_fifo.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let out_c = CString::new(out_fifo.as_os_str().as_bytes()).map_err(|e| e.to_string())?;

    // SAFETY: mkfifo with mode 0600 inside our 0700 owner-verified shim dir.
    unsafe {
        if libc::mkfifo(in_c.as_ptr(), 0o600) != 0 {
            return Err(format!(
                "mkfifo in.fifo failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if libc::mkfifo(out_c.as_ptr(), 0o600) != 0 {
            let _ = std::fs::remove_file(&in_fifo);
            return Err(format!(
                "mkfifo out.fifo failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        // Ensure exact 0600 regardless of process umask.
        let _ = libc::chmod(in_c.as_ptr(), 0o600);
        let _ = libc::chmod(out_c.as_ptr(), 0o600);
    }

    // Open both FIFOs with O_RDWR | O_NONBLOCK | O_CLOEXEC so neither open() blocks
    // and Rust never observes spurious EOF when no shell writer is attached yet.
    let in_fd = unsafe {
        libc::open(
            in_c.as_ptr(),
            libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if in_fd < 0 {
        let _ = std::fs::remove_file(&in_fifo);
        let _ = std::fs::remove_file(&out_fifo);
        return Err(format!(
            "open in.fifo failed: {}",
            std::io::Error::last_os_error()
        ));
    }

    let out_fd = unsafe {
        libc::open(
            out_c.as_ptr(),
            libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if out_fd < 0 {
        unsafe { libc::close(in_fd) };
        let _ = std::fs::remove_file(&in_fifo);
        let _ = std::fs::remove_file(&out_fifo);
        return Err(format!(
            "open out.fifo failed: {}",
            std::io::Error::last_os_error()
        ));
    }

    // Shutdown self-pipe so stop_and_join wakes poll() instantaneously.
    let mut wake_fds = [-1i32; 2];
    if unsafe { libc::pipe(wake_fds.as_mut_ptr()) } != 0 {
        unsafe {
            libc::close(in_fd);
            libc::close(out_fd);
        }
        let _ = std::fs::remove_file(&in_fifo);
        let _ = std::fs::remove_file(&out_fifo);
        return Err(format!(
            "pipe() failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let wake_rd = wake_fds[0];
    let wake_wr = wake_fds[1];
    unsafe {
        for fd in [wake_rd, wake_wr] {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
        }
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);

    let worker = std::thread::Builder::new()
        .name(format!("termi-dialect-{pty_id}"))
        .spawn(move || {
            let mut accum = Vec::<u8>::with_capacity(4096);
            let mut discard_until_newline = false;
            let mut read_buf = [0u8; 4096];

            while !stop_worker.load(Ordering::Acquire) {
                let mut fds = [
                    libc::pollfd {
                        fd: in_fd,
                        events: libc::POLLIN,
                        revents: 0,
                    },
                    libc::pollfd {
                        fd: wake_rd,
                        events: libc::POLLIN,
                        revents: 0,
                    },
                ];
                // SAFETY: valid pollfd array of length 2.
                let pr = unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
                if pr < 0 {
                    let err = std::io::Error::last_os_error();
                    if err.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    break;
                }
                if (fds[1].revents & libc::POLLIN) != 0 || stop_worker.load(Ordering::Acquire) {
                    break;
                }
                if (fds[0].revents & libc::POLLIN) == 0 {
                    continue;
                }

                loop {
                    let n = unsafe {
                        libc::read(in_fd, read_buf.as_mut_ptr() as *mut _, read_buf.len())
                    };
                    if n <= 0 {
                        break;
                    }
                    let slice = &read_buf[..n as usize];
                    for &b in slice {
                        if discard_until_newline {
                            if b == b'\n' {
                                discard_until_newline = false;
                                accum.clear();
                            }
                            continue;
                        }
                        if b == b'\n' {
                            if !accum.is_empty() {
                                if let Ok(line) = std::str::from_utf8(&accum) {
                                    if let Some(resp) = handler(line) {
                                        write_fifo_line(out_fd, &resp);
                                    }
                                }
                                accum.clear();
                            }
                        } else if accum.len() >= MAX_ZSH_FRAME_BYTES {
                            // Oversized frame: discard line cleanly.
                            accum.clear();
                            discard_until_newline = true;
                        } else {
                            accum.push(b);
                        }
                    }
                }
            }

            // Flush a "disable" action frame before tearing down so hooks unhook cleanly.
            write_fifo_line(out_fd, DISABLE_FRAME);

            unsafe {
                libc::close(wake_rd);
                libc::close(in_fd);
                libc::close(out_fd);
            }
        })
        .map_err(|e| {
            unsafe {
                libc::close(wake_rd);
                libc::close(wake_wr);
                libc::close(in_fd);
                libc::close(out_fd);
            }
            let _ = std::fs::remove_file(&in_fifo);
            let _ = std::fs::remove_file(&out_fifo);
            e.to_string()
        })?;

    Ok(TransportHandle {
        stop,
        wake_wr,
        in_fifo,
        out_fifo,
        worker: Some(worker),
    })
}

#[cfg(unix)]
fn write_fifo_line(fd: i32, json: &str) {
    let mut payload = Vec::with_capacity(json.len() + 1);
    payload.extend_from_slice(json.as_bytes());
    payload.push(b'\n');

    let mut written = 0usize;
    let mut retries = 0u8;
    while written < payload.len() && retries < 4 {
        let n = unsafe {
            libc::write(
                fd,
                payload[written..].as_ptr() as *const _,
                payload.len() - written,
            )
        };
        if n > 0 {
            written += n as usize;
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == std::io::ErrorKind::WouldBlock {
                retries += 1;
                std::thread::sleep(std::time::Duration::from_millis(2));
                continue;
            }
            break;
        }
    }
}

#[cfg(windows)]
pub fn start_named_pipe_transport(
    pty_id: &str,
    generation: u64,
    rand_hex: &str,
    handler: FrameHandler,
) -> Result<TransportHandle, String> {
    use std::ptr;
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
        WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
    use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows_sys::Win32::Storage::FileSystem::{
        ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
        PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, WaitForMultipleObjects, INFINITE,
    };
    use windows_sys::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};

    let short_name = format!("termi-{}-{generation}-{rand_hex}", std::process::id());
    let pipe_name = format!(r"\\.\pipe\{short_name}");
    let pipe_wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();

    let stop_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    if stop_event.is_null() {
        return Err("CreateEventW failed for dialect pipe".to_string());
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);
    let stop_event_usize = stop_event as usize;
    let pipe_name_thread = pipe_name.clone();

    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

    let worker = std::thread::Builder::new()
        .name(format!("termi-dialect-{pty_id}"))
        .spawn(move || {
            let sid = crate::shells::shims::current_user_sid_string();
            let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: ptr::null_mut(),
                bInheritHandle: 0,
            };
            if let Some(sid_str) = sid {
                let sddl = format!("D:P(A;;GA;;;{sid_str})");
                let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
                unsafe {
                    if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        sddl_wide.as_ptr(),
                        1,
                        &mut sd,
                        ptr::null_mut(),
                    ) != 0
                    {
                        sa.lpSecurityDescriptor = sd;
                    }
                }
            }

            let pipe = unsafe {
                CreateNamedPipeW(
                    pipe_wide.as_ptr(),
                    PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    MAX_WIN_FRAME_BYTES as u32,
                    MAX_WIN_FRAME_BYTES as u32,
                    0,
                    if sa.lpSecurityDescriptor.is_null() {
                        ptr::null()
                    } else {
                        &sa
                    },
                )
            };
            if !sd.is_null() {
                unsafe { LocalFree(sd) };
            }
            if pipe == INVALID_HANDLE_VALUE || pipe.is_null() {
                let _ = ready_tx.send(Err(format!(
                    "CreateNamedPipeW failed for {pipe_name_thread}"
                )));
                return;
            }
            let _ = ready_tx.send(Ok(()));

            let io_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
            if io_event.is_null() {
                unsafe { CloseHandle(pipe) };
                return;
            }
            let stop_ev = stop_event_usize as *mut _;

            while !stop_worker.load(Ordering::Acquire) {
                let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
                ov.hEvent = io_event;
                unsafe {
                    windows_sys::Win32::System::Threading::ResetEvent(io_event);
                }
                let ok = unsafe { ConnectNamedPipe(pipe, &mut ov) };
                if ok == 0 {
                    let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
                    if err == ERROR_IO_PENDING {
                        let handles = [io_event, stop_ev];
                        let w = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
                        if w != WAIT_OBJECT_0 || stop_worker.load(Ordering::Acquire) {
                            break;
                        }
                    } else if err != ERROR_PIPE_CONNECTED {
                        break;
                    }
                }

                let mut accum = Vec::<u8>::with_capacity(4096);
                let mut discard = false;
                let mut buf = [0u8; 4096];

                while !stop_worker.load(Ordering::Acquire) {
                    let mut rov: OVERLAPPED = unsafe { std::mem::zeroed() };
                    rov.hEvent = io_event;
                    unsafe {
                        windows_sys::Win32::System::Threading::ResetEvent(io_event);
                    }
                    let mut read_n = 0u32;
                    let rok = unsafe {
                        ReadFile(pipe, buf.as_mut_ptr(), buf.len() as u32, &mut read_n, &mut rov)
                    };
                    if rok == 0 {
                        let err =
                            std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
                        if err == ERROR_IO_PENDING {
                            let handles = [io_event, stop_ev];
                            let w =
                                unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
                            if w != WAIT_OBJECT_0 || stop_worker.load(Ordering::Acquire) {
                                break;
                            }
                            if unsafe { GetOverlappedResult(pipe, &rov, &mut read_n, 0) } == 0 {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                    if read_n == 0 {
                        break;
                    }
                    for &b in &buf[..read_n as usize] {
                        if discard {
                            if b == b'\n' {
                                discard = false;
                                accum.clear();
                            }
                            continue;
                        }
                        if b == b'\n' {
                            if !accum.is_empty() {
                                if let Ok(line) = std::str::from_utf8(&accum) {
                                    if let Some(resp) = handler(line) {
                                        let mut out = resp.into_bytes();
                                        out.push(b'\n');
                                        let mut wov: OVERLAPPED = unsafe { std::mem::zeroed() };
                                        wov.hEvent = io_event;
                                        let mut wn = 0u32;
                                        unsafe {
                                            windows_sys::Win32::System::Threading::ResetEvent(
                                                io_event,
                                            );
                                            let _ = WriteFile(
                                                pipe,
                                                out.as_ptr(),
                                                out.len() as u32,
                                                &mut wn,
                                                &mut wov,
                                            );
                                        }
                                    }
                                }
                                accum.clear();
                            }
                        } else if accum.len() >= MAX_WIN_FRAME_BYTES {
                            accum.clear();
                            discard = true;
                        } else {
                            accum.push(b);
                        }
                    }
                }

                // Best-effort disable frame before disconnecting on stop.
                if stop_worker.load(Ordering::Acquire) {
                    let mut out = DISABLE_FRAME.as_bytes().to_vec();
                    out.push(b'\n');
                    let mut wov: OVERLAPPED = unsafe { std::mem::zeroed() };
                    wov.hEvent = io_event;
                    let mut wn = 0u32;
                    unsafe {
                        let _ = WriteFile(pipe, out.as_ptr(), out.len() as u32, &mut wn, &mut wov);
                    }
                }
                unsafe { DisconnectNamedPipe(pipe) };
            }

            unsafe {
                CloseHandle(io_event);
                CloseHandle(pipe);
            }
        })
        .map_err(|e| {
            unsafe { CloseHandle(stop_event) };
            e.to_string()
        })?;

    match ready_rx.recv() {
        Ok(Ok(())) => Ok(TransportHandle {
            stop,
            stop_event: stop_event_usize,
            pipe_name,
            worker: Some(worker),
        }),
        Ok(Err(e)) => {
            let _ = worker.join();
            unsafe { CloseHandle(stop_event) };
            Err(e)
        }
        Err(e) => {
            let _ = worker.join();
            unsafe { CloseHandle(stop_event) };
            Err(e.to_string())
        }
    }
}
