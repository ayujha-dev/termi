#[cfg(unix)]
mod imp {
    use std::thread;
    use std::time::{Duration, Instant};

    pub struct ProcessTreeGuard {
        pgid: i32,
    }

    impl ProcessTreeGuard {
        pub fn attach(pid: Option<u32>) -> Self {
            Self {
                pgid: pid.unwrap_or(0) as i32,
            }
        }

        pub fn disarm(&mut self) {
            self.pgid = 0;
        }

        pub fn terminate(&mut self) {
            if self.pgid <= 0 {
                return;
            }
            let pgid = self.pgid;
            self.pgid = 0;

            // SAFETY: sending signals to the spawned child's process group.
            unsafe {
                if libc::kill(-pgid, libc::SIGHUP) != 0 {
                    let _ = libc::kill(pgid, libc::SIGHUP);
                }
            }

            let deadline = Instant::now() + Duration::from_millis(300);
            while Instant::now() < deadline {
                // SAFETY: probe signal 0 checks if the group is still alive.
                let alive = unsafe { libc::kill(-pgid, 0) == 0 };
                if !alive {
                    return;
                }
                thread::sleep(Duration::from_millis(20));
            }

            // SAFETY: force-terminate remaining members of the process group.
            unsafe {
                if libc::kill(-pgid, libc::SIGKILL) != 0 {
                    let _ = libc::kill(pgid, libc::SIGKILL);
                }
            }
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    pub struct ProcessTreeGuard {
        job: HANDLE,
    }

    // SAFETY: Win32 Job Object handles are safe to move between threads.
    unsafe impl Send for ProcessTreeGuard {}
    unsafe impl Sync for ProcessTreeGuard {}

    impl ProcessTreeGuard {
        pub fn attach(pid: Option<u32>) -> Self {
            let Some(pid) = pid else {
                return Self { job: ptr::null_mut() };
            };

            // SAFETY: creates an unnamed Job Object configured to kill all children on close.
            unsafe {
                let job = CreateJobObjectW(ptr::null(), ptr::null());
                if job.is_null() {
                    return Self { job: ptr::null_mut() };
                }

                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return Self { job: ptr::null_mut() };
                }

                let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if !proc_handle.is_null() {
                    let _ = AssignProcessToJobObject(job, proc_handle);
                    CloseHandle(proc_handle);
                }

                Self { job }
            }
        }

        pub fn disarm(&mut self) {
            if !self.job.is_null() {
                // SAFETY: closes the job handle without terminating processes that already exited.
                unsafe {
                    CloseHandle(self.job);
                }
                self.job = ptr::null_mut();
            }
        }

        pub fn terminate(&mut self) {
            if self.job.is_null() {
                return;
            }
            let job = self.job;
            self.job = ptr::null_mut();
            // SAFETY: terminates all processes bound to this job handle, then closes it.
            unsafe {
                let _ = TerminateJobObject(job, 1);
                CloseHandle(job);
            }
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

pub use imp::ProcessTreeGuard;
