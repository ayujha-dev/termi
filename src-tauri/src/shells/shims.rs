use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use portable_pty::CommandBuilder;

use super::ShellKind;

const SHIMS_ROOT_DIR: &str = "termi-shims";
const STALE_MIN_AGE: Duration = Duration::from_secs(60);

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

fn shims_root() -> PathBuf {
    std::env::temp_dir().join(SHIMS_ROOT_DIR)
}

/// Removes stale shim directories left behind by crashed `termi` instances.
/// Checks PID liveness and a minimum age guard so a second live instance never
/// deletes another instance's active shims.
pub fn gc_stale_shims() {
    let root = shims_root();
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let my_pid = std::process::id();
    let now = SystemTime::now();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(pid_str) = name.split('-').next() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid == my_pid || is_pid_alive(pid) {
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
        unsafe { libc::kill(pid as i32, 0) == 0 }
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

/// Applies a non-destructive session-scoped init shim for `OSC 7` (CWD) and
/// `OSC 133` (prompt/command/exit) marks. Returns `Some(SessionShim)` if a temp
/// directory was created (kept alive for the lifetime of the PTY session).
pub fn apply_shell_shim(
    cmd: &mut CommandBuilder,
    pty_id: &str,
    kind: ShellKind,
) -> Option<SessionShim> {
    match kind {
        ShellKind::Zsh => build_zsh_shim(cmd, pty_id),
        ShellKind::Bash => build_bash_shim(cmd, pty_id),
        ShellKind::Fish => build_fish_shim(cmd, pty_id),
        ShellKind::Pwsh | ShellKind::Powershell => {
            apply_powershell_bootstrap(cmd);
            None
        }
        ShellKind::GitBash => {
            cmd.env("CHERE_INVOKING", "1");
            None
        }
        ShellKind::Wsl => None,
    }
}

fn create_shim_dir(pty_id: &str) -> Option<PathBuf> {
    let sanitized: String = pty_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let dir = shims_root().join(format!("{}-{sanitized}", std::process::id()));
    fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Some(dir)
}

fn build_zsh_shim(cmd: &mut CommandBuilder, pty_id: &str) -> Option<SessionShim> {
    let dir = create_shim_dir(pty_id)?;
    let orig_zdotdir = std::env::var("ZDOTDIR").unwrap_or_default();

    // 4-file ZDOTDIR proxy: immediately restore ZDOTDIR before sourcing user files
    // so oh-my-zsh, starship, p10k, and nested shells see the real user directory.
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
export ZDOTDIR="$_termi_shim_dir"
"#;

    let zprofile = r#"
_termi_target="${TERMI_ORIG_ZDOTDIR:-$HOME}"
if [[ -f "${_termi_target}/.zprofile" ]]; then
  source "${_termi_target}/.zprofile"
fi
"#;

    let zshrc = r#"
_termi_shim_dir="${ZDOTDIR}"
if [[ -n "${TERMI_ORIG_ZDOTDIR:-}" ]]; then
  export ZDOTDIR="$TERMI_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
_termi_target="${ZDOTDIR:-$HOME}"
if [[ -f "${_termi_target}/.zshrc" ]]; then
  source "${_termi_target}/.zshrc"
fi

# Non-destructive OSC 7 + OSC 133 hooks preserving exit status ($?).
if [[ -z "${TERMI_ZSH_HOOKS_LOADED:-}" ]]; then
  typeset -g TERMI_ZSH_HOOKS_LOADED=1
  typeset -g _termi_cmd_running=0

  _termi_osc7() {
    local p="$PWD"
    p="${p// /%20}"
    printf '\e]7;file://%s%s\a' "${HOST:-localhost}" "$p"
  }

  _termi_precmd() {
    local ret=$?
    if (( _termi_cmd_running )); then
      printf '\e]133;D;%d\a' "$ret"
      _termi_cmd_running=0
    fi
    _termi_osc7
    printf '\e]133;A\a'
    return "$ret"
  }

  _termi_preexec() {
    _termi_cmd_running=1
    printf '\e]133;C\a'
  }

  autoload -Uz add-zsh-hook
  add-zsh-hook precmd _termi_precmd
  add-zsh-hook preexec _termi_preexec
fi
unset _termi_shim_dir _termi_target _termi_orig_zdotdir
"#;

    let zlogin = r#"
_termi_target="${TERMI_ORIG_ZDOTDIR:-$HOME}"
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

    // Best-effort OSC 7 preserving user profile & rcfile without touching DEBUG traps.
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
  local p="${PWD// /%20}"
  printf '\e]7;file://%s%s\a' "${HOSTNAME:-localhost}" "$p"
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
  set -l p (string replace -a ' ' '%20' -- "$PWD")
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

fn apply_powershell_bootstrap(cmd: &mut CommandBuilder) {
    // In-memory bootstrap avoids ExecutionPolicy blocks on temp .ps1 files.
    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$global:_termiOrigPrompt = $function:prompt
function global:prompt {
  $ec = $global:LASTEXITCODE
  $ok = $?
  $esc = [char]27
  $bel = [char]7
  $p = ($PWD.ProviderPath -replace '\\','/' -replace ' ','%20')
  [Console]::Write("${esc}]133;D;${ec}${bel}${esc}]7;file://localhost/${p}${bel}${esc}]133;A${bel}")
  $global:LASTEXITCODE = $ec
  if ($global:_termiOrigPrompt) { & $global:_termiOrigPrompt } else { "PS $($executionContext.SessionState.Path.CurrentLocation)> " }
}
"#;
    let encoded = encode_powershell_command(script);
    cmd.arg("-NoExit");
    cmd.arg("-EncodedCommand");
    cmd.arg(encoded);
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
