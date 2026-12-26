use std::path::PathBuf;
use std::sync::OnceLock;

use serde::Serialize;
use url::Url;

const MAX_OSC_BYTES: usize = 4 * 1024;
const MAX_CSI_BYTES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptState {
    Prompt,
    Input,
    Running,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyStateSnapshot {
    pub pty_id: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub is_remote: bool,
    pub prompt_state: PromptState,
    pub in_alt_screen: bool,
    #[serde(skip_serializing)]
    pub bracketed_paste: bool,
    pub prompt_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_exit_code: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParserMode {
    Ground,
    Esc,
    Osc,
    OscEsc,
    Csi,
}

/// Streaming byte-level parser for OSC 7 (CWD), OSC 133 (prompt/command/exit marks),
/// and alt-screen transitions (CSI ?1049h/l, ?47h/l, ?1047h/l, RIS \x1bc).
///
/// Scanning ASCII bytes (0x1B, ']', '\\', 0x07) is UTF-8 safe because none of them
/// can appear as continuation bytes inside multi-byte UTF-8 sequences.
/// Raw bytes are always forwarded untouched to xterm.js.
pub struct VtParser {
    mode: ParserMode,
    osc_buf: Vec<u8>,
    csi_buf: Vec<u8>,
    local_hosts: Vec<String>,
    state: PtyStateSnapshot,
    dirty: bool,
}

impl VtParser {
    pub fn new(pty_id: String, initial_cwd: String) -> Self {
        Self::with_local_hosts(pty_id, initial_cwd, detect_local_hosts())
    }

    pub fn with_local_hosts(pty_id: String, initial_cwd: String, local_hosts: Vec<String>) -> Self {
        Self {
            mode: ParserMode::Ground,
            osc_buf: Vec::with_capacity(256),
            csi_buf: Vec::with_capacity(32),
            local_hosts: local_hosts
                .into_iter()
                .map(|h| h.trim().to_ascii_lowercase())
                .filter(|h| !h.is_empty())
                .collect(),
            state: PtyStateSnapshot {
                pty_id,
                cwd: canonicalize_cwd(&initial_cwd),
                host: None,
                is_remote: false,
                prompt_state: PromptState::Prompt,
                in_alt_screen: false,
                bracketed_paste: false,
                prompt_seq: 0,
                last_exit_code: None,
            },
            dirty: false,
        }
    }

    pub fn snapshot(&self) -> PtyStateSnapshot {
        self.state.clone()
    }

    /// Feeds raw PTY output bytes into the parser and returns `Some(snapshot)`
    /// when any tracked field changed during this chunk.
    pub fn feed(&mut self, bytes: &[u8]) -> Option<PtyStateSnapshot> {
        for &b in bytes {
            match self.mode {
                ParserMode::Ground => {
                    if b == 0x1b {
                        self.mode = ParserMode::Esc;
                    }
                }
                ParserMode::Esc => match b {
                    b']' => {
                        self.osc_buf.clear();
                        self.mode = ParserMode::Osc;
                    }
                    b'[' => {
                        self.csi_buf.clear();
                        self.mode = ParserMode::Csi;
                    }
                    b'c' => {
                        // RIS (Full Reset) clears alt-screen and bracketed paste modes.
                        if self.state.in_alt_screen || self.state.bracketed_paste {
                            self.state.in_alt_screen = false;
                            self.state.bracketed_paste = false;
                            self.dirty = true;
                        }
                        self.mode = ParserMode::Ground;
                    }
                    0x1b => {
                        // Stay in Esc on consecutive escape bytes.
                    }
                    _ => {
                        self.mode = ParserMode::Ground;
                    }
                },
                ParserMode::Osc => match b {
                    0x07 => {
                        self.finish_osc();
                        self.mode = ParserMode::Ground;
                    }
                    0x1b => {
                        self.mode = ParserMode::OscEsc;
                    }
                    _ => {
                        if self.osc_buf.len() >= MAX_OSC_BYTES {
                            self.osc_buf.clear();
                            self.mode = ParserMode::Ground;
                        } else {
                            self.osc_buf.push(b);
                        }
                    }
                },
                ParserMode::OscEsc => match b {
                    b'\\' => {
                        self.finish_osc();
                        self.mode = ParserMode::Ground;
                    }
                    0x1b => {
                        // Unterminated OSC interrupted by a new ESC sequence.
                        self.osc_buf.clear();
                        self.mode = ParserMode::Esc;
                    }
                    b']' => {
                        // Nested OSC start: drop corrupted buffer and start fresh.
                        self.osc_buf.clear();
                        self.mode = ParserMode::Osc;
                    }
                    _ => {
                        self.osc_buf.clear();
                        self.mode = ParserMode::Ground;
                    }
                },
                ParserMode::Csi => {
                    if (0x40..=0x7e).contains(&b) {
                        self.finish_csi(b);
                        self.mode = ParserMode::Ground;
                    } else if b == 0x1b {
                        self.csi_buf.clear();
                        self.mode = ParserMode::Esc;
                    } else if self.csi_buf.len() >= MAX_CSI_BYTES {
                        self.csi_buf.clear();
                        self.mode = ParserMode::Ground;
                    } else {
                        self.csi_buf.push(b);
                    }
                }
            }
        }

        if self.dirty {
            self.dirty = false;
            Some(self.state.clone())
        } else {
            None
        }
    }

    fn finish_osc(&mut self) {
        let raw = std::mem::take(&mut self.osc_buf);
        let Ok(text) = std::str::from_utf8(&raw) else {
            return;
        };

        if let Some(payload) = text.strip_prefix("7;") {
            self.handle_osc7(payload);
        } else if let Some(payload) = text.strip_prefix("133;") {
            self.handle_osc133(payload);
        }
    }

    fn handle_osc7(&mut self, payload: &str) {
        let Some(decoded) = decode_osc7(payload, &self.local_hosts) else {
            return;
        };
        let canonical = canonicalize_cwd(&decoded.path);
        if self.state.cwd != canonical
            || self.state.host != decoded.host
            || self.state.is_remote != decoded.is_remote
        {
            self.state.cwd = canonical;
            self.state.host = decoded.host;
            self.state.is_remote = decoded.is_remote;
            self.dirty = true;
        }
    }

    fn handle_osc133(&mut self, payload: &str) {
        let mut parts = payload.split(';');
        let Some(kind) = parts.next() else {
            return;
        };
        match kind {
            "A" => {
                self.state.prompt_state = PromptState::Prompt;
                self.state.prompt_seq = self.state.prompt_seq.saturating_add(1);
                self.dirty = true;
            }
            "B" => {
                if self.state.prompt_state != PromptState::Input {
                    self.state.prompt_state = PromptState::Input;
                    self.dirty = true;
                }
            }
            "C" => {
                if self.state.prompt_state != PromptState::Running {
                    self.state.prompt_state = PromptState::Running;
                    self.dirty = true;
                }
            }
            "D" => {
                let exit_code = parts.next().and_then(|s| s.trim().parse::<i32>().ok());
                self.state.prompt_state = PromptState::Prompt;
                if exit_code.is_some() {
                    self.state.last_exit_code = exit_code;
                }
                self.dirty = true;
            }
            _ => {}
        }
    }

    fn finish_csi(&mut self, final_byte: u8) {
        if final_byte != b'h' && final_byte != b'l' {
            return;
        }
        let Ok(params) = std::str::from_utf8(&self.csi_buf) else {
            return;
        };
        let Some(rest) = params.strip_prefix('?') else {
            return;
        };
        let active = final_byte == b'h';
        let mut alt_hit = false;
        let mut bp_hit = false;
        for p in rest.split(';') {
            match p {
                "1049" | "1047" | "47" => alt_hit = true,
                "2004" => bp_hit = true,
                _ => {}
            }
        }
        if alt_hit && self.state.in_alt_screen != active {
            self.state.in_alt_screen = active;
            self.dirty = true;
        }
        if bp_hit && self.state.bracketed_paste != active {
            self.state.bracketed_paste = active;
            self.dirty = true;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedOsc7 {
    pub path: String,
    pub host: Option<String>,
    pub is_remote: bool,
}

pub fn decode_osc7(payload: &str, local_hosts: &[String]) -> Option<DecodedOsc7> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return None;
    }

    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }

    let host_raw = parsed.host_str().map(|h| h.to_string()).filter(|h| !h.is_empty());
    let is_remote = match host_raw.as_deref() {
        None => false,
        Some(h) => {
            let lower = h.to_ascii_lowercase();
            lower != "localhost"
                && lower != "127.0.0.1"
                && !local_hosts.iter().any(|lh| lh == &lower)
        }
    };

    let raw_path = percent_decode(parsed.path())?;
    let normalized = canonicalize_cwd(&raw_path);

    Some(DecodedOsc7 {
        path: normalized,
        host: host_raw,
        is_remote,
    })
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = from_hex(bytes[i + 1])?;
            let lo = from_hex(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn normalize_osc7_path(path: &str) -> String {
    let bytes = path.as_bytes();
    // Windows file:///C:/Users/dev -> C:/Users/dev
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        return path[1..].to_string();
    }

    // Git Bash MSYS /c/Users/dev -> C:/Users/dev on Windows only.
    #[cfg(windows)]
    if bytes.len() >= 2
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && (bytes.len() == 2 || bytes[2] == b'/')
    {
        let drive = (bytes[1] as char).to_ascii_uppercase();
        let rest = &path[2..];
        return if rest.is_empty() {
            format!("{drive}:/")
        } else {
            format!("{drive}:{rest}")
        };
    }

    let _ = PathBuf::new();
    path.to_string()
}

pub fn canonicalize_cwd(path: &str) -> String {
    let slashed = path.replace('\\', "/");
    let normalized = normalize_osc7_path(&slashed);
    if normalized.len() > 1 && normalized.ends_with('/') {
        let is_win_root = normalized.len() == 3
            && normalized.as_bytes()[0].is_ascii_alphabetic()
            && normalized.as_bytes()[1] == b':';
        if !is_win_root {
            let trimmed = normalized.trim_end_matches('/');
            return if trimmed.is_empty() {
                "/".to_string()
            } else {
                trimmed.to_string()
            };
        }
    }
    normalized
}

#[cfg(target_os = "macos")]
fn cached_macos_local_hostname() -> Option<String> {
    static LOCAL_HOSTNAME: OnceLock<Option<String>> = OnceLock::new();
    LOCAL_HOSTNAME
        .get_or_init(|| {
            let output = std::process::Command::new("scutil")
                .args(["--get", "LocalHostName"])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let name = String::from_utf8(output.stdout).ok()?.trim().to_string();
            if name.is_empty() {
                None
            } else {
                Some(name)
            }
        })
        .clone()
}

fn detect_local_hosts() -> Vec<String> {
    static LOCAL_HOSTS: OnceLock<Vec<String>> = OnceLock::new();
    LOCAL_HOSTS
        .get_or_init(|| {
            let mut hosts = vec![
                "localhost".to_string(),
                "127.0.0.1".to_string(),
                "::1".to_string(),
            ];
            if let Ok(h) = std::env::var("HOSTNAME") {
                if !h.is_empty() {
                    hosts.push(h.clone());
                    if let Some(short) = h.split('.').next() {
                        hosts.push(short.to_string());
                    }
                }
            }
            if let Ok(h) = std::env::var("COMPUTERNAME") {
                if !h.is_empty() {
                    hosts.push(h);
                }
            }
            #[cfg(unix)]
            {
                let mut buf = [0u8; 256];
                // SAFETY: passing a valid buffer of length buf.len() to gethostname.
                let rc = unsafe {
                    libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len())
                };
                if rc == 0 {
                    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                    if let Ok(name) = std::str::from_utf8(&buf[..end]) {
                        if !name.is_empty() {
                            hosts.push(name.to_string());
                            if let Some(short) = name.split('.').next() {
                                hosts.push(short.to_string());
                            }
                        }
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if let Some(local_name) = cached_macos_local_hostname() {
                hosts.push(format!("{local_name}.local"));
                hosts.push(local_name);
            }
            hosts
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_osc7_local_spaces_unicode_and_remote_host() {
        let locals = vec!["macbook.local".to_string(), "macbook".to_string()];

        let local = decode_osc7("file://macbook.local/Users/dev/My%20Projects/caf%C3%A9", &locals)
            .unwrap();
        assert_eq!(local.path, "/Users/dev/My Projects/café");
        assert!(!local.is_remote);

        let remote = decode_osc7("file://prod-box.example.com/srv/app", &locals).unwrap();
        assert_eq!(remote.path, "/srv/app");
        assert!(remote.is_remote);
        assert_eq!(remote.host.as_deref(), Some("prod-box.example.com"));

        let win = decode_osc7("file:///C:/Users/dev/code", &locals).unwrap();
        assert_eq!(win.path, "C:/Users/dev/code");
        assert!(!win.is_remote);
    }

    #[test]
    fn parses_split_chunk_osc7_osc133_and_alt_screen() {
        let mut parser =
            VtParser::with_local_hosts("p1".into(), "~".into(), vec!["mclappy".into()]);

        // Split OSC 7 with ST terminator across two chunks.
        assert!(parser.feed(b"\x1b]7;file://mclappy/Users/dev/").is_none());
        let s = parser.feed(b"termi\x1b\\").unwrap();
        assert_eq!(s.cwd, "/Users/dev/termi");
        assert!(!s.is_remote);

        // OSC 133 A -> B -> C -> D;42
        let s = parser.feed(b"\x1b]133;A\x07").unwrap();
        assert_eq!(s.prompt_state, PromptState::Prompt);
        assert_eq!(s.prompt_seq, 1);

        let s = parser.feed(b"\x1b]133;B\x07").unwrap();
        assert_eq!(s.prompt_state, PromptState::Input);

        let s = parser.feed(b"\x1b]133;C\x07").unwrap();
        assert_eq!(s.prompt_state, PromptState::Running);

        let s = parser.feed(b"\x1b]133;D;42\x07").unwrap();
        assert_eq!(s.prompt_state, PromptState::Prompt);
        assert_eq!(s.last_exit_code, Some(42));

        // Alt-screen enter / RIS reset
        let s = parser.feed(b"\x1b[?1049h").unwrap();
        assert!(s.in_alt_screen);
        let s = parser.feed(b"\x1bc").unwrap();
        assert!(!s.in_alt_screen);
    }

    #[test]
    fn resets_on_oversized_unterminated_osc() {
        let mut parser = VtParser::with_local_hosts("p1".into(), "~".into(), vec![]);
        let mut payload = Vec::with_capacity(MAX_OSC_BYTES + 64);
        payload.extend_from_slice(b"\x1b]7;file://localhost/");
        payload.resize(MAX_OSC_BYTES + 32, b'a');
        assert!(parser.feed(&payload).is_none());

        // Parser should recover cleanly in Ground state.
        let s = parser.feed(b"\x1b]7;file://localhost/tmp/ok\x07").unwrap();
        assert_eq!(s.cwd, "/tmp/ok");
    }

    #[test]
    fn canonicalize_cwd_normalizes_slashes_and_trailing_slash() {
        assert_eq!(canonicalize_cwd("/Users/dev/proj/"), "/Users/dev/proj");
        assert_eq!(canonicalize_cwd("/"), "/");
        assert_eq!(canonicalize_cwd("///"), "/");
        assert_eq!(canonicalize_cwd(r"C:\Users\dev\proj\"), "C:/Users/dev/proj");
        assert_eq!(canonicalize_cwd(r"C:\"), "C:/");
        assert_eq!(canonicalize_cwd("/C:/Users/dev/"), "C:/Users/dev");
    }

    #[test]
    fn tracks_bracketed_paste_mode_and_resets_on_ris() {
        let mut parser = VtParser::with_local_hosts("p1".into(), "/tmp".into(), vec![]);
        assert!(!parser.snapshot().bracketed_paste);
        let s = parser.feed(b"\x1b[?2004h").unwrap();
        assert!(s.bracketed_paste);
        let s = parser.feed(b"\x1b[?2004l").unwrap();
        assert!(!s.bracketed_paste);
        assert!(parser.feed(b"\x1b[?2004h").unwrap().bracketed_paste);
        assert!(!parser.feed(b"\x1bc").unwrap().bracketed_paste);
    }
}
