pub mod shims;

use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{AppError, AppResult};

const MAX_DIR_ENTRIES: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ShellKind {
    Zsh,
    Bash,
    Fish,
    Pwsh,
    Powershell,
    GitBash,
    Wsl,
}

impl ShellKind {
    pub fn from_path(path: &str) -> Self {
        let lower = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path)
            .to_ascii_lowercase();
        if lower.contains("zsh") {
            Self::Zsh
        } else if lower.contains("fish") {
            Self::Fish
        } else if lower.contains("pwsh") {
            Self::Pwsh
        } else if lower.contains("powershell") {
            Self::Powershell
        } else if lower.contains("wsl") {
            Self::Wsl
        } else if lower.contains("bash") {
            if cfg!(windows) && path.to_ascii_lowercase().contains("git") {
                Self::GitBash
            } else {
                Self::Bash
            }
        } else {
            Self::Bash
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub id: String,
    pub label: String,
    pub path: String,
    pub kind: ShellKind,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_git_repo: bool,
    pub is_hidden: bool,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirectoriesResult {
    pub current: DirectoryEntry,
    pub parent: Option<DirectoryEntry>,
    pub siblings: Vec<DirectoryEntry>,
    pub children: Vec<DirectoryEntry>,
    pub is_git_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_root: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdResult {
    pub executed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copied_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Returns augmented PATH directories so macOS GUI apps launched from Finder/Dock
/// still discover Homebrew, cargo, and local user binaries.
pub fn augmented_path() -> std::ffi::OsString {
    let paths: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();

    #[cfg(unix)]
    let paths = {
        let mut paths = paths;
        let mut extras = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ];
        if let Some(home) = dirs::home_dir() {
            extras.push(home.join(".local/bin"));
            extras.push(home.join(".cargo/bin"));
        }
        for extra in extras {
            if !paths.contains(&extra) {
                paths.push(extra);
            }
        }
        paths
    };

    std::env::join_paths(paths).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

pub fn detect_shells() -> Vec<ShellInfo> {
    let mut shells = Vec::new();
    let mut seen_paths = HashSet::new();

    #[cfg(unix)]
    {
        let default_shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        let candidates: Vec<(&str, &str, ShellKind, &[&str])> = vec![
            ("zsh", "Zsh", ShellKind::Zsh, &["/bin/zsh", "/opt/homebrew/bin/zsh", "/usr/local/bin/zsh"]),
            ("bash", "Bash", ShellKind::Bash, &["/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/bin/bash"]),
            ("fish", "Fish", ShellKind::Fish, &["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish"]),
        ];

        let aug_path = augmented_path();
        for (id, label, kind, fallbacks) in candidates {
            let found = which::which_in(id, Some(&aug_path), ".")
                .ok()
                .or_else(|| fallbacks.iter().map(PathBuf::from).find(|p| p.exists()));

            if let Some(path) = found {
                let path_str = path.to_string_lossy().to_string();
                if seen_paths.insert(path_str.clone()) {
                    shells.push(ShellInfo {
                        id: id.to_string(),
                        label: label.to_string(),
                        is_default: path_str == default_shell,
                        path: path_str,
                        kind,
                    });
                }
            }
        }

        // Fallback ensure default $SHELL is listed even if non-standard.
        if !shells.iter().any(|s| s.is_default) && Path::new(&default_shell).exists() {
            let name = Path::new(&default_shell)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("shell")
                .to_string();
            shells.insert(
                0,
                ShellInfo {
                    id: name.clone(),
                    label: name,
                    kind: ShellKind::from_path(&default_shell),
                    path: default_shell,
                    is_default: true,
                },
            );
        }
    }

    #[cfg(windows)]
    {
        let aug_path = augmented_path();
        let mut add = |id: &str, label: &str, path: PathBuf, kind: ShellKind, is_default: bool| {
            let path_str = path.to_string_lossy().to_string();
            if path.exists() && seen_paths.insert(path_str.to_ascii_lowercase()) {
                shells.push(ShellInfo {
                    id: id.to_string(),
                    label: label.to_string(),
                    path: path_str,
                    kind,
                    is_default,
                });
            }
        };

        let mut has_pwsh = false;
        if let Ok(p) = which::which_in("pwsh.exe", Some(&aug_path), ".") {
            add("pwsh", "PowerShell 7", p, ShellKind::Pwsh, true);
            has_pwsh = true;
        }
        if let Ok(p) = which::which_in("powershell.exe", Some(&aug_path), ".") {
            add("powershell", "Windows PowerShell", p, ShellKind::Powershell, !has_pwsh);
        }

        let git_bash_candidates = [
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files (x86)\Git\bin\bash.exe",
        ];
        for cand in git_bash_candidates {
            let p = PathBuf::from(cand);
            if p.exists() {
                add("git_bash", "Git Bash", p, ShellKind::GitBash, false);
                break;
            }
        }

        for distro in detect_wsl_distros() {
            shells.push(ShellInfo {
                id: format!("wsl:{distro}"),
                label: format!("WSL ({distro})"),
                path: "wsl.exe".to_string(),
                kind: ShellKind::Wsl,
                is_default: false,
            });
        }
    }

    let _ = seen_paths;
    shells
}

/// Decodes `wsl.exe -l -q` UTF-16LE output safely, stripping BOM and NUL padding.
pub fn decode_wsl_list_utf16le(raw: &[u8]) -> Vec<String> {
    if raw.len() < 2 {
        return Vec::new();
    }
    let slice = if raw.starts_with(&[0xFF, 0xFE]) {
        &raw[2..]
    } else {
        raw
    };
    let u16s: Vec<u16> = slice
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16_lossy(&u16s)
        .lines()
        .map(|line| line.trim_matches('\0').trim().to_string())
        .filter(|line| !line.is_empty())
        .collect()
}

#[cfg(windows)]
fn detect_wsl_distros() -> Vec<String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(mut child) = Command::new("wsl.exe")
        .args(["-l", "-q"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    else {
        return Vec::new();
    };

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                if let Ok(output) = child.wait_with_output() {
                    return decode_wsl_list_utf16le(&output.stdout);
                }
                return Vec::new();
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                return Vec::new();
            }
        }
    }
}

pub fn format_cd_command(kind: ShellKind, target_path: &str) -> String {
    match kind {
        ShellKind::Pwsh | ShellKind::Powershell => {
            let escaped = target_path.replace('\'', "''");
            format!("Set-Location -LiteralPath '{escaped}'\r")
        }
        ShellKind::Zsh | ShellKind::Bash | ShellKind::Fish | ShellKind::GitBash | ShellKind::Wsl => {
            let escaped = target_path.replace('\'', "'\\''");
            format!("cd -- '{escaped}'\r")
        }
    }
}

pub fn list_directories(
    cwd: &str,
    filter: Option<&str>,
    show_hidden: bool,
) -> AppResult<ListDirectoriesResult> {
    let resolved_cwd = resolve_existing_dir(cwd)?;
    let filter_lower = filter
        .map(|f| f.trim().to_ascii_lowercase())
        .filter(|f| !f.is_empty());

    let git_root = find_git_root(&resolved_cwd).map(|p| p.to_string_lossy().to_string());
    let is_git_repo = git_root.is_some();

    let current = entry_from_path(&resolved_cwd);
    let parent_path = resolved_cwd.parent().map(Path::to_path_buf);
    let parent = parent_path.as_deref().map(entry_from_path);

    let (children, children_truncated) =
        read_child_dirs(&resolved_cwd, filter_lower.as_deref(), show_hidden, None);
    let (siblings, siblings_truncated) = match parent_path.as_deref() {
        Some(p) => read_child_dirs(p, filter_lower.as_deref(), show_hidden, Some(&resolved_cwd)),
        None => (Vec::new(), false),
    };

    Ok(ListDirectoriesResult {
        current,
        parent,
        siblings,
        children,
        is_git_repo,
        git_root,
        truncated: children_truncated || siblings_truncated,
    })
}

fn resolve_existing_dir(raw: &str) -> AppResult<PathBuf> {
    let candidate = if raw.trim().is_empty() || raw.trim() == "~" {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
    } else if let Some(rest) = raw.strip_prefix("~/") {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(rest)
    } else {
        PathBuf::from(raw)
    };

    if candidate.is_dir() {
        Ok(fs::canonicalize(&candidate).unwrap_or(candidate))
    } else {
        Err(AppError::new(
            "invalid_directory",
            format!("Directory does not exist: {}", candidate.display()),
        ))
    }
}

fn read_child_dirs(
    dir: &Path,
    filter_lower: Option<&str>,
    show_hidden: bool,
    exclude: Option<&Path>,
) -> (Vec<DirectoryEntry>, bool) {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return (Vec::new(), false);
    };

    let mut entries = Vec::new();
    for item in read_dir.flatten() {
        let path = item.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(ex) = exclude {
            if path == ex {
                continue;
            }
        }
        let name = item.file_name().to_string_lossy().to_string();
        let is_hidden = name.starts_with('.');
        if is_hidden && !show_hidden && !filter_lower.map(|f| f.starts_with('.')).unwrap_or(false) {
            continue;
        }
        if let Some(f) = filter_lower {
            if !name.to_ascii_lowercase().contains(f) {
                continue;
            }
        }
        entries.push(entry_from_path(&path));
    }

    entries.sort_by(|a, b| compare_names_ci(&a.name, &b.name));
    let truncated = entries.len() > MAX_DIR_ENTRIES;
    if truncated {
        entries.truncate(MAX_DIR_ENTRIES);
    }
    (entries, truncated)
}

fn compare_names_ci(a: &str, b: &str) -> Ordering {
    a.to_ascii_lowercase()
        .cmp(&b.to_ascii_lowercase())
        .then_with(|| a.cmp(b))
}

fn entry_from_path(path: &Path) -> DirectoryEntry {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string());
    let is_symlink = fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    let is_hidden = name.starts_with('.');
    let is_git_repo = has_dot_git(path);

    DirectoryEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_git_repo,
        is_hidden,
        is_symlink,
    }
}

/// Checks for `.git` as either a directory (normal repo) or file (worktree/submodule).
pub fn has_dot_git(dir: &Path) -> bool {
    dir.join(".git").exists()
}

pub fn find_git_root(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        if has_dot_git(dir) {
            return Some(dir.to_path_buf());
        }
        current = dir.parent();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("termi-shells-{label}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn quotes_cd_commands_for_posix_and_powershell() {
        assert_eq!(
            format_cd_command(ShellKind::Zsh, "/tmp/my dir/it's"),
            "cd -- '/tmp/my dir/it'\\''s'\r"
        );
        assert_eq!(
            format_cd_command(ShellKind::Pwsh, r"C:\Users\dev\O'Brien"),
            "Set-Location -LiteralPath 'C:\\Users\\dev\\O''Brien'\r"
        );
    }

    #[test]
    fn decodes_wsl_utf16le_output() {
        let sample = "\u{feff}Ubuntu-24.04\r\nDebian\r\n\0\r\n";
        let bytes: Vec<u8> = sample.encode_utf16().flat_map(|c| c.to_le_bytes()).collect();
        assert_eq!(
            decode_wsl_list_utf16le(&bytes),
            vec!["Ubuntu-24.04", "Debian"]
        );
    }

    #[test]
    fn lists_directories_with_git_badge_hidden_filter_and_sort() {
        let root = unique_tmp_dir("list");
        let parent = root.join("parent");
        let current = parent.join("current");
        let alpha = current.join("Alpha");
        let beta = current.join("beta");
        let hidden = current.join(".secret");
        let sibling = parent.join("sibling");

        for d in [&alpha, &beta, &hidden, &sibling] {
            fs::create_dir_all(d).unwrap();
        }
        // Worktree-style .git file in beta.
        fs::write(beta.join(".git"), "gitdir: /somewhere").unwrap();

        let res = list_directories(&current.to_string_lossy(), None, false).unwrap();
        let child_names: Vec<_> = res.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(child_names, vec!["Alpha", "beta"]);
        assert!(!res.children[0].is_git_repo);
        assert!(res.children[1].is_git_repo);
        assert_eq!(res.siblings.len(), 1);
        assert_eq!(res.siblings[0].name, "sibling");

        let with_hidden = list_directories(&current.to_string_lossy(), None, true).unwrap();
        assert_eq!(with_hidden.children.len(), 3);

        let filtered = list_directories(&current.to_string_lossy(), Some("bet"), false).unwrap();
        assert_eq!(filtered.children.len(), 1);
        assert_eq!(filtered.children[0].name, "beta");

        let _ = fs::remove_dir_all(&root);
    }
}
