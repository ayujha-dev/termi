use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use portable_pty::CommandBuilder;

use super::ShellKind;

const SHIMS_ROOT_DIR: &str = "termi-shims";
const STALE_MIN_AGE: Duration = Duration::from_secs(60);
const MAX_PS_ENCODED_LEN: usize = 8000;

static INSTANCE_LOCK: OnceLock<Mutex<Option<File>>> = OnceLock::new();

/// Holds a session-scoped temp init shim directory so it is deleted on drop/kill.
/// Never touches any user dotfiles (`~/.zshrc`, `~/.bashrc`, `config.fish`, `$PROFILE`).
pub struct SessionShim {
    dir: PathBuf,
}

impl SessionShim {
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for SessionShim {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Returns the hardened, user-scoped root directory for session shims.
/// - macOS: `~/Library/Caches/com.termi.app/shims/`
/// - other Unix: `<temp>/termi-shims-<euid>/`
/// - Windows: `<temp>/termi-shims/` (with current-user DACL applied on creation)
pub fn shims_root() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            return home
                .join("Library")
                .join("Caches")
                .join("com.termi.app")
                .join("shims");
        }
    }
    #[cfg(unix)]
    {
        // SAFETY: geteuid has no preconditions and cannot fail.
        let uid = unsafe { libc::geteuid() };
        std::env::temp_dir().join(format!("{SHIMS_ROOT_DIR}-{uid}"))
    }
    #[cfg(windows)]
    {
        std::env::temp_dir().join(SHIMS_ROOT_DIR)
    }
}

fn ensure_hardened_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }

    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let Ok(meta) = fs::symlink_metadata(dir) else {
            return false;
        };
        if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
            return false;
        }
        // SAFETY: geteuid has no preconditions.
        let my_uid = unsafe { libc::geteuid() };
        if meta.uid() != my_uid {
            return false;
        }

        // Verify path component itself is not a symlink using O_NOFOLLOW | O_DIRECTORY.
        let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: opening a directory fd with O_NOFOLLOW and closing it immediately if valid.
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return false;
        }
        // SAFETY: fd is a valid open descriptor owned by this scope.
        let chmod_rc = unsafe { libc::fchmod(fd, 0o700) };
        unsafe {
            libc::close(fd);
        }
        if chmod_rc != 0 {
            return fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).is_ok();
        }
        true
    }

    #[cfg(windows)]
    {
        apply_current_user_dacl(dir)
    }
}

#[cfg(windows)]
pub(crate) fn apply_current_user_dacl(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PROTECTED_DACL_SECURITY_INFORMATION,
    };

    // O: = owner, G: = group, D:P = protected DACL granting full control only to
    // the current user (SY/BA/CO are omitted so only owner/current session accesses).
    // Resolve current user SID string via whoami-free Win32 OpenProcessToken.
    let Some(sddl) = current_user_dacl_sddl("P(A;OICI;FA;;;") else {
        return true;
    };
    let sddl_wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let path_wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            1, // SDDL_REVISION_1
            &mut sd,
            std::ptr::null_mut(),
        ) == 0
        {
            return false;
        }
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl = std::ptr::null_mut();
        let ok = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
        let status = if ok != 0 && present != 0 {
            SetNamedSecurityInfoW(
                path_wide.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null_mut(),
            )
        } else {
            1
        };
        LocalFree(sd);
        status == ERROR_SUCCESS
    }
}

#[cfg(windows)]
pub(crate) fn current_user_sid_string() -> Option<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let mut len = 0u32;
        let _ = GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        if len == 0 {
            CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr() as *mut _,
            len,
            &mut len,
        );
        CloseHandle(token);
        if ok == 0 {
            return None;
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut str_sid: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut str_sid) == 0 || str_sid.is_null() {
            return None;
        }
        let mut n = 0usize;
        while *str_sid.add(n) != 0 {
            n += 1;
        }
        let slice = std::slice::from_raw_parts(str_sid, n);
        let out = String::from_utf16_lossy(slice);
        LocalFree(str_sid as *mut _);
        Some(out)
    }
}

#[cfg(windows)]
fn current_user_dacl_sddl(prefix: &str) -> Option<String> {
    let sid = current_user_sid_string()?;
    Some(format!("D:{prefix}{sid})"))
}

fn lockfile_path(root: &Path, pid: u32) -> PathBuf {
    root.join(format!("{pid}.lock"))
}

/// Acquires a per-instance exclusive lockfile inside `shims_root()` so concurrent
/// `termi` processes never garbage-collect each other's active session shims.
pub fn ensure_instance_lock() {
    let slot = INSTANCE_LOCK.get_or_init(|| Mutex::new(None));
    let Ok(mut guard) = slot.lock() else {
        return;
    };
    if guard.is_some() {
        return;
    }

    let root = shims_root();
    if !ensure_hardened_dir(&root) {
        return;
    }
    let path = lockfile_path(&root, std::process::id());
    if let Some(file) = try_acquire_exclusive_lock(&path) {
        *guard = Some(file);
    }
}

fn try_acquire_exclusive_lock(path: &Path) -> Option<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .open(path)
            .ok()?;
        // SAFETY: flock on a valid owned file descriptor with non-blocking exclusive flag.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            Some(file)
        } else {
            None
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // share_mode(0) grants exclusive access while the handle remains open.
        OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .share_mode(0)
            .open(path)
            .ok()
    }
}

fn is_lockfile_held_by_other(root: &Path, pid: u32) -> bool {
    let path = lockfile_path(root, pid);
    if !path.exists() {
        return false;
    }
    // If we can acquire an exclusive non-blocking lock, the owning instance is gone.
    // Release immediately by dropping the returned file handle.
    try_acquire_exclusive_lock(&path).is_none()
}

/// Removes stale shim directories left behind by crashed `termi` instances.
/// Checks PID liveness, per-instance lockfile (`flock`), and minimum age so a
/// second live instance never deletes another instance's active shims.
pub fn gc_stale_shims() {
    ensure_instance_lock();
    let root = shims_root();
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let my_pid = std::process::id();
    let now = SystemTime::now();

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();

        if let Some(pid_str) = name.strip_suffix(".lock") {
            if let Ok(pid) = pid_str.parse::<u32>() {
                if pid != my_pid && !is_pid_alive(pid) && !is_lockfile_held_by_other(&root, pid) {
                    let _ = fs::remove_file(&path);
                }
            }
            continue;
        }

        if !path.is_dir() {
            continue;
        }
        let Some(pid_str) = name.split('-').next() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid == my_pid || is_pid_alive(pid) || is_lockfile_held_by_other(&root, pid) {
            continue;
        }
        let too_fresh = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|mtime| now.duration_since(mtime).ok())
            .map(|age| age < STALE_MIN_AGE)
            .unwrap_or(true);
        if !too_fresh {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 checks existence without delivering a signal.
        // EPERM means the process exists but belongs to another user.
        let rc = unsafe { libc::kill(pid as i32, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        // SAFETY: query-only probe handle closed immediately.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                false
            } else {
                CloseHandle(handle);
                true
            }
        }
    }
}

/// Optional dialect bootstrap metadata injected at spawn time.
/// Token env vars are immediately copied to non-exported shell variables and unset.
/// When dialect is Off at spawn, no hooks/FIFOs/pipes are activated; the shell only
/// receives its shim dir and CSPRNG token so live Off -> On works seamlessly.
pub struct DialectSpawnEnv<'a> {
    pub pty_instance_id: &'a str,
    pub token: &'a str,
    pub input_dialect: &'a str,
}

/// Applies a non-destructive session-scoped init shim for `OSC 7` (CWD) and
/// `OSC 133` (prompt/command/exit) marks. Returns `Some(SessionShim)` if a temp
/// directory was created (kept alive for the lifetime of the PTY session).
pub fn apply_shell_shim(
    cmd: &mut CommandBuilder,
    pty_id: &str,
    kind: ShellKind,
    dialect_env: Option<DialectSpawnEnv<'_>>,
) -> Option<SessionShim> {
    if let Some(denv) = dialect_env {
        cmd.env("TERMI_PTY_INSTANCE_ID", denv.pty_instance_id);
        cmd.env("TERMI_DIALECT_TOKEN", denv.token);
        cmd.env("TERMI_INPUT_DIALECT", denv.input_dialect);
    }

    match kind {
        ShellKind::Zsh => build_zsh_shim(cmd, pty_id),
        ShellKind::Bash => build_bash_shim(cmd, pty_id),
        ShellKind::Fish => build_fish_shim(cmd, pty_id),
        ShellKind::Pwsh | ShellKind::Powershell => build_powershell_shim(cmd, pty_id),
        ShellKind::GitBash => {
            cmd.env("CHERE_INVOKING", "1");
            None
        }
        ShellKind::Wsl => None,
    }
}

fn create_shim_dir(pty_id: &str) -> Option<PathBuf> {
    if pty_id.is_empty()
        || !pty_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let root = shims_root();
    if !ensure_hardened_dir(&root) {
        return None;
    }
    let dir = root.join(format!("{}-{pty_id}", std::process::id()));
    if !ensure_hardened_dir(&dir) {
        let _ = fs::remove_dir_all(&dir);
        return None;
    }
    Some(dir)
}

fn build_zsh_shim(cmd: &mut CommandBuilder, pty_id: &str) -> Option<SessionShim> {
    let dir = create_shim_dir(pty_id)?;
    let orig_zdotdir = std::env::var("ZDOTDIR").unwrap_or_default();

    // 4-file ZDOTDIR proxy: preserve user .zshenv ZDOTDIR mutations, restore cleanly,
    // and unset TERMI_ORIG_ZDOTDIR so child shells/tmux never inherit shim paths.
    let zshenv = r#"
_termi_orig_zdotdir="${TERMI_ORIG_ZDOTDIR:-}"
_termi_shim_dir="${ZDOTDIR}"
if [[ -n "$_termi_orig_zdotdir" ]]; then
  export ZDOTDIR="$_termi_orig_zdotdir"
else
  unset ZDOTDIR
fi
if [[ -f "${_termi_orig_zdotdir:-$HOME}/.zshenv" ]]; then
  source "${_termi_orig_zdotdir:-$HOME}/.zshenv"
fi
export _TERMI_USER_ZDOTDIR="${ZDOTDIR:-}"
export ZDOTDIR="$_termi_shim_dir"
"#;

    let zprofile = r#"
_termi_target="${_TERMI_USER_ZDOTDIR:-${TERMI_ORIG_ZDOTDIR:-$HOME}}"
if [[ -f "${_termi_target}/.zprofile" ]]; then
  source "${_termi_target}/.zprofile"
fi
"#;

    let zshrc = r#"
_termi_shim_dir="${ZDOTDIR}"
if [[ -n "${_TERMI_USER_ZDOTDIR:-}" ]]; then
  export ZDOTDIR="$_TERMI_USER_ZDOTDIR"
elif [[ -n "${TERMI_ORIG_ZDOTDIR:-}" ]]; then
  export ZDOTDIR="$TERMI_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
_termi_target="${ZDOTDIR:-$HOME}"
unset _TERMI_USER_ZDOTDIR TERMI_ORIG_ZDOTDIR
if [[ -f "${_termi_target}/.zshrc" ]]; then
  source "${_termi_target}/.zshrc"
fi

# Non-destructive OSC 7 + OSC 133 (A/B/C/D) hooks preserving exit status ($?).
# Guarded on ZSH_SUBSHELL == 0 and matching non-exported _termi_shim_pid.
# Dialect hook is NOT sourced/installed unless <shim_dir>/dialect.on exists.
if [[ -z "${_termi_zsh_hooks_loaded:-}" ]]; then
  typeset -g _termi_zsh_hooks_loaded=1
  typeset -g _termi_shim_pid=$$
  typeset -g _termi_session_dir="$_termi_shim_dir"
  typeset -g _termi_cmd_running=0
  typeset -g _termi_prompt_seq=0
  typeset -g _termi_dialect_loaded=0

  # Copy secret token & identifiers to non-exported shell vars and unset env immediately.
  if [[ -n "${TERMI_DIALECT_TOKEN:-}" ]]; then
    typeset -g _termi_token="$TERMI_DIALECT_TOKEN"
    unset TERMI_DIALECT_TOKEN
  fi
  if [[ -n "${TERMI_PTY_INSTANCE_ID:-}" ]]; then
    typeset -g _termi_pty_instance_id="$TERMI_PTY_INSTANCE_ID"
    unset TERMI_PTY_INSTANCE_ID
  fi
  if [[ -n "${TERMI_INPUT_DIALECT:-}" ]]; then
    typeset -g _termi_input_dialect="$TERMI_INPUT_DIALECT"
    unset TERMI_INPUT_DIALECT
  fi
  unset TERMI_SHIM_DIR

  _termi_urlencode_path() {
    local input="$1" out="" i ch hex
    local LC_ALL=C
    for (( i = 1; i <= ${#input}; i++ )); do
      ch="${input[i]}"
      case "$ch" in
        [a-zA-Z0-9._~/-]) out+="$ch" ;;
        *) printf -v hex '%%%02X' "'$ch"; out+="$hex" ;;
      esac
    done
    REPLY="$out"
  }

  _termi_osc7() {
    local REPLY
    _termi_urlencode_path "$PWD"
    printf '\e]7;file://%s%s\a' "${HOST:-localhost}" "$REPLY"
  }

  _termi_maybe_load_dialect() {
    if (( ! _termi_dialect_loaded )) && [[ -f "${_termi_session_dir}/dialect.on" ]] && [[ -f "${_termi_session_dir}/dialect.zsh" ]]; then
      _termi_dialect_loaded=1
      source "${_termi_session_dir}/dialect.zsh"
    fi
  }

  _termi_precmd() {
    local ret=$?
    (( ZSH_SUBSHELL == 0 && $$ == _termi_shim_pid )) || return "$ret"
    if (( _termi_cmd_running )); then
      printf '\e]133;D;%d\a' "$ret"
      _termi_cmd_running=0
    fi
    _termi_prompt_seq=$(( _termi_prompt_seq + 1 ))
    _termi_osc7
    printf '\e]133;A\a'
    _termi_maybe_load_dialect
    (( $+functions[_termi_dialect_precmd] )) && _termi_dialect_precmd
    return "$ret"
  }

  _termi_preexec() {
    (( ZSH_SUBSHELL == 0 && $$ == _termi_shim_pid )) || return 0
    _termi_cmd_running=1
    printf '\e]133;C\a'
  }

  _termi_zle_line_init() {
    if (( ZSH_SUBSHELL == 0 && $$ == _termi_shim_pid )); then
      printf '\e]133;B\a'
      (( $+functions[_termi_dialect_line_init] )) && _termi_dialect_line_init
    fi
    (( $+widgets[_termi_orig_zle_line_init] )) && zle _termi_orig_zle_line_init
  }

  autoload -Uz add-zsh-hook
  add-zsh-hook precmd _termi_precmd
  add-zsh-hook preexec _termi_preexec
  if (( $+widgets[zle-line-init] )); then
    zle -A zle-line-init _termi_orig_zle_line_init
  fi
  zle -N zle-line-init _termi_zle_line_init
fi
unset _termi_shim_dir _termi_target _termi_orig_zdotdir
"#;

    let zlogin = r#"
_termi_target="${ZDOTDIR:-$HOME}"
if [[ -f "${_termi_target}/.zlogin" ]]; then
  source "${_termi_target}/.zlogin"
fi
"#;

    let wrote = fs::write(dir.join(".zshenv"), zshenv).is_ok()
        && fs::write(dir.join(".zprofile"), zprofile).is_ok()
        && fs::write(dir.join(".zshrc"), zshrc).is_ok()
        && fs::write(dir.join(".zlogin"), zlogin).is_ok();

    if !wrote {
        let _ = fs::remove_dir_all(&dir);
        return None;
    }

    if !orig_zdotdir.is_empty() {
        cmd.env("TERMI_ORIG_ZDOTDIR", orig_zdotdir);
    }
    cmd.env("ZDOTDIR", &dir);
    Some(SessionShim { dir })
}

fn build_bash_shim(cmd: &mut CommandBuilder, pty_id: &str) -> Option<SessionShim> {
    let dir = create_shim_dir(pty_id)?;
    let rcfile = dir.join("bashrc");

    // Best-effort OSC 7 with RFC 3986 encoding, no DEBUG trap hacks.
    let content = r#"
if [[ -f "$HOME/.bash_profile" ]]; then
  source "$HOME/.bash_profile"
elif [[ -f "$HOME/.profile" ]]; then
  source "$HOME/.profile"
fi
if [[ -f "$HOME/.bashrc" ]]; then
  source "$HOME/.bashrc"
fi

_termi_osc7() {
  local ret=$?
  local LC_ALL=C input="$PWD" out="" i ch hex
  for (( i = 0; i < ${#input}; i++ )); do
    ch="${input:i:1}"
    case "$ch" in
      [a-zA-Z0-9._~/-]) out+="$ch" ;;
      *) printf -v hex '%%%02X' "'$ch"; out+="$hex" ;;
    esac
  done
  printf '\e]7;file://%s%s\a' "${HOSTNAME:-localhost}" "$out"
  return "$ret"
}
if [[ -n "${PROMPT_COMMAND:-}" ]]; then
  if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
    PROMPT_COMMAND=("_termi_osc7" "${PROMPT_COMMAND[@]}")
  else
    PROMPT_COMMAND="_termi_osc7; ${PROMPT_COMMAND}"
  fi
else
  PROMPT_COMMAND="_termi_osc7"
fi
"#;

    if fs::write(&rcfile, content).is_err() {
        let _ = fs::remove_dir_all(&dir);
        return None;
    }

    cmd.arg("--rcfile");
    cmd.arg(rcfile);
    Some(SessionShim { dir })
}

fn build_fish_shim(cmd: &mut CommandBuilder, pty_id: &str) -> Option<SessionShim> {
    let dir = create_shim_dir(pty_id)?;
    let script = dir.join("termi.fish");

    // Best-effort OSC 7 hook; avoids duplicating Fish's native OSC 133 marks.
    let content = r#"
function __termi_osc7 --on-variable PWD
  set -l p (string escape --style=url -- "$PWD" | string replace -a '%2F' '/')
  printf '\e]7;file://%s%s\a' (hostname) "$p"
end
__termi_osc7
"#;

    if fs::write(&script, content).is_err() {
        let _ = fs::remove_dir_all(&dir);
        return None;
    }

    cmd.arg("-C");
    cmd.arg(format!("source '{}'", script.display()));
    Some(SessionShim { dir })
}

pub fn build_powershell_bootstrap_script() -> &'static str {
    // Minimal bootstrap kept well under the 8,191-char -EncodedCommand cap (UTF-16LE base64).
    // - Copies dialect secrets to script-scoped vars and removes env vars immediately.
    // - Guards PSReadLine loading so we never capture $null before $PROFILE/PSReadLine loads.
    // - Emits OSC 133;C only when a non-empty line is actually accepted.
    // - Lazily loads dialect.ps1 via [ScriptBlock]::Create only once dialect.on exists.
    r#"
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$script:_termiShimPid=$PID
$script:_termiShimDir=$env:TERMI_SHIM_DIR
$script:_termiToken=$env:TERMI_DIALECT_TOKEN
$script:_termiPtyInst=$env:TERMI_PTY_INSTANCE_ID
$script:_termiInDialect=$env:TERMI_INPUT_DIALECT
$script:_termiDialectLoaded=$false
$script:_termiPromptSeq=0
Remove-Item Env:TERMI_DIALECT_TOKEN,Env:TERMI_PTY_INSTANCE_ID,Env:TERMI_INPUT_DIALECT,Env:TERMI_SHIM_DIR -ErrorAction SilentlyContinue
$global:_termiCmdRun=$false
$global:_termiOrigPrompt=$function:prompt
$global:_termiOrigRL=$null
function script:_termiLoadDialect{
if(-not $script:_termiDialectLoaded -and $script:_termiShimDir){
$on=Join-Path $script:_termiShimDir 'dialect.on'
$ps=Join-Path $script:_termiShimDir 'dialect.ps1'
if([IO.File]::Exists($on) -and [IO.File]::Exists($ps)){
$script:_termiDialectLoaded=$true
$code=[IO.File]::ReadAllText($ps)
& ([ScriptBlock]::Create($code))
}}}
function global:prompt{
$ok=$?;$ec=$global:LASTEXITCODE;$e=[char]27;$b=[char]7
if($global:_termiCmdRun){$c=if(-not $ok){if($ec -and $ec -ne 0){$ec}else{1}}else{0};[Console]::Write("$e]133;D;$c$b");$global:_termiCmdRun=$false}
if($PWD.Provider.Name -eq 'FileSystem'){$p=($PWD.ProviderPath -replace '\\','/');$u=[Uri]::EscapeDataString($p) -replace '%2F','/' -replace '^([A-Za-z])%3A','$1:';[Console]::Write("$e]7;file://localhost/$u$b")}
$script:_termiPromptSeq++
[Console]::Write("$e]133;A$b")
_termiLoadDialect
$global:LASTEXITCODE=$ec
$r=if($global:_termiOrigPrompt){& $global:_termiOrigPrompt}else{"PS $($executionContext.SessionState.Path.CurrentLocation)> "}
[Console]::Write("$e]133;B$b")
$r
}
function global:PSConsoleHostReadLine{
if(-not (Get-Module PSReadLine)){Import-Module PSReadLine -ErrorAction SilentlyContinue}
if(Get-Module PSReadLine){
$line=[Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace,$ExecutionContext)
}elseif($global:_termiOrigRL){
$line=& $global:_termiOrigRL
}else{
$line=Read-Host
}
if($null -ne $line -and $line.Length -gt 0){
$global:_termiCmdRun=$true
[Console]::Write("$([char]27)]133;C$([char]7)")
}
$line
}
"#
}

fn build_powershell_shim(cmd: &mut CommandBuilder, pty_id: &str) -> Option<SessionShim> {
    let dir = create_shim_dir(pty_id)?;
    cmd.env("TERMI_SHIM_DIR", &dir);
    let encoded = encode_powershell_command(build_powershell_bootstrap_script());
    debug_assert!(
        encoded.len() <= MAX_PS_ENCODED_LEN,
        "PowerShell -EncodedCommand length {} exceeds safe cap {}",
        encoded.len(),
        MAX_PS_ENCODED_LEN
    );
    cmd.arg("-NoExit");
    cmd.arg("-EncodedCommand");
    cmd.arg(encoded);
    Some(SessionShim { dir })
}

fn encode_powershell_command(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|c| c.to_le_bytes()).collect();
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 3) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3f] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_encoded_bootstrap_stays_under_windows_cap_and_guards_psreadline() {
        let script = build_powershell_bootstrap_script();
        let encoded = encode_powershell_command(script);
        assert!(
            encoded.len() <= MAX_PS_ENCODED_LEN,
            "Encoded bootstrap {} chars > cap {}",
            encoded.len(),
            MAX_PS_ENCODED_LEN
        );
        assert!(script.contains("Get-Module PSReadLine"));
        assert!(script.contains("[Microsoft.PowerShell.PSConsoleReadLine]::ReadLine"));
        assert!(script.contains("$script:_termiShimPid=$PID"));
        assert!(script.contains("Remove-Item Env:TERMI_DIALECT_TOKEN"));
        assert!(script.contains("[ScriptBlock]::Create($code)"));
        assert!(script.contains("$null -ne $line -and $line.Length -gt 0"));
        assert!(script.contains("133;C"));
    }

    #[test]
    fn build_zsh_shim_writes_proxy_files_and_guards_dialect_lazy_load() {
        let pty_id = format!("unit-zsh-{}", std::process::id());
        let mut cmd = CommandBuilder::new("/bin/zsh");
        let shim = build_zsh_shim(&mut cmd, &pty_id).expect("zsh shim should be created");
        let dir = shim.dir().to_path_buf();
        assert!(dir.join(".zshenv").is_file());
        assert!(dir.join(".zprofile").is_file());
        assert!(dir.join(".zshrc").is_file());
        assert!(dir.join(".zlogin").is_file());

        let zshrc = fs::read_to_string(dir.join(".zshrc")).unwrap();
        assert!(zshrc.contains("typeset -g _termi_shim_pid=$$"));
        assert!(zshrc.contains("unset TERMI_DIALECT_TOKEN"));
        assert!(zshrc.contains("ZSH_SUBSHELL == 0 && $$ == _termi_shim_pid"));
        assert!(zshrc.contains("dialect.on"));
        assert!(zshrc.contains("dialect.zsh"));
        assert!(!zshrc.contains("zle -N accept-line"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }

        drop(shim);
        assert!(!dir.exists());
    }

    #[test]
    fn build_powershell_shim_returns_session_shim_dir() {
        let pty_id = format!("unit-ps-{}", std::process::id());
        let mut cmd = CommandBuilder::new("pwsh");
        let shim = build_powershell_shim(&mut cmd, &pty_id).expect("ps shim should be created");
        let dir = shim.dir().to_path_buf();
        assert!(dir.is_dir());
        drop(shim);
        assert!(!dir.exists());
    }

    #[test]
    fn create_shim_dir_rejects_traversal_and_invalid_ids() {
        assert!(create_shim_dir("").is_none());
        assert!(create_shim_dir("../escape").is_none());
        assert!(create_shim_dir("a/b").is_none());
    }
}
