use std::ffi::OsStr;

use serde::Serialize;

use crate::shells::augmented_path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherInfo {
    pub id: String,
    pub label: String,
    pub executable: String,
    pub args: Vec<String>,
    pub available: bool,
    pub context: &'static str,
}

const LAUNCHER_SPECS: &[(&str, &str, &str, &[&str], &str)] = &[
    ("git_init", "git init", "git", &["init"], "non_git"),
    ("code", "VS Code", "code", &["."], "git_repo"),
    ("zed", "Zed", "zed", &["."], "git_repo"),
    ("agy", "Antigravity", "agy", &["."], "git_repo"),
    ("claude", "Claude Code", "claude", &[], "git_repo"),
    ("codex", "Codex", "codex", &[], "git_repo"),
];

pub fn detect_launchers() -> Vec<LauncherInfo> {
    let aug = augmented_path();
    detect_launchers_in(&aug)
}

pub fn detect_launchers_in(path_env: &OsStr) -> Vec<LauncherInfo> {
    LAUNCHER_SPECS
        .iter()
        .map(|&(id, label, bin, args, context)| {
            let found = which::which_in(bin, Some(path_env), ".").ok();
            let available = found.is_some();
            let executable = found
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| bin.to_string());
            LauncherInfo {
                id: id.to_string(),
                label: label.to_string(),
                executable,
                args: args.iter().map(|s| s.to_string()).collect(),
                available,
                context,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn detects_only_present_launchers_on_synthetic_path() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("termi-launchers-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();

        #[cfg(unix)]
        let fake_bins = ["code", "claude"];
        #[cfg(windows)]
        let fake_bins = ["code.exe", "claude.exe"];

        for bin in fake_bins {
            let p = dir.join(bin);
            fs::write(&p, b"").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }

        let found = detect_launchers_in(dir.as_os_str());
        assert_eq!(found.len(), LAUNCHER_SPECS.len());

        let is_avail = |id: &str| found.iter().find(|l| l.id == id).unwrap().available;
        assert!(is_avail("code"));
        assert!(is_avail("claude"));
        assert!(!is_avail("zed"));
        assert!(!is_avail("agy"));
        assert!(!is_avail("codex"));
        assert!(!is_avail("git_init"));

        let _ = fs::remove_dir_all(&dir);
    }
}
