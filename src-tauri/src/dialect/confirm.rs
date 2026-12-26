use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::pty::vt_parser::canonicalize_cwd;

use super::safety::SafetyLevel;

pub const CONFIRM_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmError {
    Expired,
    Superseded,
    PromptChanged,
}

impl ConfirmError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Expired => "confirmation_expired",
            Self::Superseded => "confirmation_superseded",
            Self::PromptChanged => "prompt_changed",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            Self::Expired => "Confirmation expired after 60 seconds",
            Self::Superseded => "Confirmation was superseded by a newer command or exited PTY",
            Self::PromptChanged => "Prompt changed (edit, Ctrl+C, or cwd change) before confirmation",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PendingConfirmation {
    pub confirmation_id: String,
    pub pty_id: String,
    pub pty_instance_id: String,
    pub prompt_seq: u64,
    pub buf_revision: u64,
    pub cwd: String,
    pub exact_line: String,
    pub original: String,
    pub rewritten: String,
    pub safety: SafetyLevel,
    pub explanation: Option<String>,
    pub raw_prefix: String,
    pub created_at: Instant,
}

impl PendingConfirmation {
    pub fn is_expired(&self, now: Instant) -> bool {
        now.duration_since(self.created_at) >= CONFIRM_TTL
    }
}

#[derive(Debug, Clone)]
pub struct DismissNotice {
    pub confirmation_id: String,
    pub pty_id: String,
    pub reason: &'static str,
}

#[derive(Default)]
pub struct ConfirmState {
    by_pty: HashMap<String, PendingConfirmation>,
    by_id: HashMap<String, String>, // confirmation_id -> pty_id
    superseded_ids: HashMap<String, Instant>,
    expired_ids: HashMap<String, Instant>,
}

impl ConfirmState {
    pub fn insert(&mut self, mut pending: PendingConfirmation, now: Instant) -> Option<DismissNotice> {
        self.prune_history(now);
        pending.cwd = canonicalize_cwd(&pending.cwd);
        let pty_id = pending.pty_id.clone();
        let conf_id = pending.confirmation_id.clone();

        let dismissed = self.by_pty.remove(&pty_id).map(|old| {
            self.by_id.remove(&old.confirmation_id);
            self.superseded_ids.insert(old.confirmation_id.clone(), now);
            DismissNotice {
                confirmation_id: old.confirmation_id,
                pty_id: old.pty_id,
                reason: "superseded",
            }
        });

        self.by_id.insert(conf_id, pty_id.clone());
        self.by_pty.insert(pty_id, pending);
        dismissed
    }

    pub fn dismiss_for_pty(
        &mut self,
        pty_id: &str,
        reason: &'static str,
        now: Instant,
    ) -> Option<DismissNotice> {
        let old = self.by_pty.remove(pty_id)?;
        self.by_id.remove(&old.confirmation_id);
        self.superseded_ids.insert(old.confirmation_id.clone(), now);
        Some(DismissNotice {
            confirmation_id: old.confirmation_id,
            pty_id: old.pty_id,
            reason,
        })
    }

    pub fn dismiss_by_instance(
        &mut self,
        pty_instance_id: &str,
        reason: &'static str,
        now: Instant,
    ) -> Option<DismissNotice> {
        let pty_id = self
            .by_pty
            .values()
            .find(|p| p.pty_instance_id == pty_instance_id)
            .map(|p| p.pty_id.clone())?;
        self.dismiss_for_pty(&pty_id, reason, now)
    }

    pub fn peek_for_pty(&self, pty_id: &str) -> Option<&PendingConfirmation> {
        self.by_pty.get(pty_id)
    }

    /// Takes a pending confirmation if it exists, is unexpired, and matches the
    /// current `(pty_instance_id, prompt_seq, canonical cwd)`.
    pub fn take_validated(
        &mut self,
        confirmation_id: &str,
        current_pty_instance_id: &str,
        current_prompt_seq: u64,
        current_cwd: &str,
        now: Instant,
    ) -> Result<PendingConfirmation, (ConfirmError, Option<DismissNotice>)> {
        self.prune_history(now);

        let Some(pty_id) = self.by_id.get(confirmation_id).cloned() else {
            if self.expired_ids.contains_key(confirmation_id) {
                return Err((ConfirmError::Expired, None));
            }
            return Err((ConfirmError::Superseded, None));
        };

        let Some(pending) = self.by_pty.remove(&pty_id) else {
            self.by_id.remove(confirmation_id);
            return Err((ConfirmError::Superseded, None));
        };
        self.by_id.remove(confirmation_id);

        if pending.is_expired(now) {
            self.expired_ids.insert(pending.confirmation_id.clone(), now);
            return Err((
                ConfirmError::Expired,
                Some(DismissNotice {
                    confirmation_id: pending.confirmation_id,
                    pty_id: pending.pty_id,
                    reason: "expired",
                }),
            ));
        }

        if pending.pty_instance_id != current_pty_instance_id {
            self.superseded_ids.insert(pending.confirmation_id.clone(), now);
            return Err((
                ConfirmError::Superseded,
                Some(DismissNotice {
                    confirmation_id: pending.confirmation_id,
                    pty_id: pending.pty_id,
                    reason: "superseded",
                }),
            ));
        }

        if pending.prompt_seq != current_prompt_seq
            || pending.cwd != canonicalize_cwd(current_cwd)
        {
            return Err((
                ConfirmError::PromptChanged,
                Some(DismissNotice {
                    confirmation_id: pending.confirmation_id,
                    pty_id: pending.pty_id,
                    reason: "prompt_changed",
                }),
            ));
        }

        Ok(pending)
    }

    pub fn get_pty_id(&self, confirmation_id: &str) -> Option<String> {
        self.by_id.get(confirmation_id).cloned()
    }

    pub fn prune_expired(&mut self, now: Instant) -> Vec<DismissNotice> {
        let mut notices = Vec::new();
        let expired_ptys: Vec<String> = self
            .by_pty
            .iter()
            .filter(|(_, p)| p.is_expired(now))
            .map(|(k, _)| k.clone())
            .collect();
        for pty_id in expired_ptys {
            if let Some(old) = self.by_pty.remove(&pty_id) {
                self.by_id.remove(&old.confirmation_id);
                self.expired_ids.insert(old.confirmation_id.clone(), now);
                notices.push(DismissNotice {
                    confirmation_id: old.confirmation_id,
                    pty_id: old.pty_id,
                    reason: "expired",
                });
            }
        }
        self.prune_history(now);
        notices
    }

    fn prune_history(&mut self, now: Instant) {
        let keep = Duration::from_secs(300);
        self.superseded_ids
            .retain(|_, t| now.duration_since(*t) < keep);
        self.expired_ids
            .retain(|_, t| now.duration_since(*t) < keep);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pending(id: &str, inst: &str, prompt_seq: u64, cwd: &str, now: Instant) -> PendingConfirmation {
        PendingConfirmation {
            confirmation_id: id.to_string(),
            pty_id: "p1".to_string(),
            pty_instance_id: inst.to_string(),
            prompt_seq,
            buf_revision: 1,
            cwd: cwd.to_string(),
            exact_line: "Remove-Item -Recurse foo".to_string(),
            original: "Remove-Item -Recurse foo".to_string(),
            rewritten: "rm -r foo".to_string(),
            safety: SafetyLevel::Destructive,
            explanation: Some("Delete files".to_string()),
            raw_prefix: "::".to_string(),
            created_at: now,
        }
    }

    #[test]
    fn handles_ttl_supersede_ctrl_c_and_pty_instance_replacement() {
        let t0 = Instant::now();
        let mut state = ConfirmState::default();

        // Insert & supersede.
        assert!(state.insert(make_pending("c1", "inst-1", 5, "/tmp/proj/", t0), t0).is_none());
        let superseded = state
            .insert(make_pending("c2", "inst-1", 5, "/tmp/proj", t0), t0)
            .expect("old confirm should be superseded");
        assert_eq!(superseded.confirmation_id, "c1");
        assert_eq!(superseded.reason, "superseded");
        let (err, _) = state
            .take_validated("c1", "inst-1", 5, "/tmp/proj", t0)
            .unwrap_err();
        assert_eq!(err, ConfirmError::Superseded);

        // Prompt changed (cwd mismatch or promptSeq mismatch).
        let (err, notice) = state
            .take_validated("c2", "inst-1", 6, "/tmp/proj", t0)
            .unwrap_err();
        assert_eq!(err, ConfirmError::PromptChanged);
        assert_eq!(notice.unwrap().reason, "prompt_changed");

        // ptyInstanceId replaced.
        state.insert(make_pending("c3", "inst-1", 7, "/tmp/proj", t0), t0);
        let (err, notice) = state
            .take_validated("c3", "inst-2", 7, "/tmp/proj", t0)
            .unwrap_err();
        assert_eq!(err, ConfirmError::Superseded);
        assert_eq!(notice.unwrap().reason, "superseded");

        // TTL expired.
        state.insert(make_pending("c4", "inst-1", 8, "/tmp/proj", t0), t0);
        let (err, notice) = state
            .take_validated("c4", "inst-1", 8, "/tmp/proj", t0 + CONFIRM_TTL)
            .unwrap_err();
        assert_eq!(err, ConfirmError::Expired);
        assert_eq!(notice.unwrap().reason, "expired");

        // Valid match (canonical cwd ignores trailing slash).
        state.insert(make_pending("c5", "inst-1", 9, "/tmp/proj/", t0), t0);
        let ok = state
            .take_validated("c5", "inst-1", 9, "/tmp/proj", t0 + Duration::from_secs(5))
            .unwrap();
        assert_eq!(ok.confirmation_id, "c5");
    }
}
