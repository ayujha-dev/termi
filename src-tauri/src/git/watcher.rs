use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use crate::git::{get_status, resolve_repo_dirs, GitStatus};

type RepoKey = (PathBuf, PathBuf);

const WATCHED_FILENAMES: &[&str] = &[
    "HEAD",
    "index",
    "packed-refs",
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusEvent {
    pane_id: String,
    cwd: String,
    status: GitStatus,
}

const DEBOUNCE_QUIET: Duration = Duration::from_millis(180);
const DEBOUNCE_MAX_WAIT: Duration = Duration::from_millis(600);

#[derive(Debug, Clone, Copy)]
struct DebounceWindow {
    first_event: Instant,
    last_event: Instant,
    quiet: Duration,
    max_wait: Duration,
}

impl DebounceWindow {
    fn new(now: Instant, quiet: Duration, max_wait: Duration) -> Self {
        Self {
            first_event: now,
            last_event: now,
            quiet,
            max_wait,
        }
    }

    fn record_event(&mut self, now: Instant) {
        self.last_event = now;
    }

    fn deadline(&self) -> Instant {
        let quiet_deadline = self.last_event + self.quiet;
        let max_deadline = self.first_event + self.max_wait;
        quiet_deadline.min(max_deadline)
    }

    fn remaining(&self, now: Instant) -> Duration {
        self.deadline().saturating_duration_since(now)
    }

    fn is_ready(&self, now: Instant) -> bool {
        now >= self.deadline()
    }
}

struct SharedRepoState {
    subscribers: Mutex<HashMap<String, String>>,
    debounce: Mutex<Option<DebounceWindow>>,
    running: AtomicBool,
    stopped: AtomicBool,
}

struct RepoWatchEntry {
    state: Arc<SharedRepoState>,
    _watcher: RecommendedWatcher,
}

pub struct GitWatcherPool {
    inner: Mutex<Inner>,
}

struct Inner {
    repos: HashMap<RepoKey, RepoWatchEntry>,
    pane_to_repo: HashMap<String, RepoKey>,
}

impl Default for GitWatcherPool {
    fn default() -> Self {
        Self::new()
    }
}

impl GitWatcherPool {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                repos: HashMap::new(),
                pane_to_repo: HashMap::new(),
            }),
        }
    }

    pub fn watch_repo(
        &self,
        app: AppHandle,
        pane_id: String,
        cwd: Option<String>,
        timeout_secs: u64,
    ) -> AppResult<Option<GitStatus>> {
        let Some(cwd_str) = cwd.filter(|s| !s.trim().is_empty()) else {
            self.detach_pane(&pane_id);
            return Ok(None);
        };

        let cwd_path = PathBuf::from(&cwd_str);
        let Some(repo) = resolve_repo_dirs(&cwd_path, timeout_secs)? else {
            self.detach_pane(&pane_id);
            return Ok(None);
        };

        let key: RepoKey = (repo.git_dir.clone(), repo.git_common_dir.clone());
        let initial_status = get_status(&repo.repo_root, timeout_secs)?;

        let mut inner = self.inner.lock().expect("git watcher mutex poisoned");
        if let Some(prev_key) = inner.pane_to_repo.get(&pane_id).cloned() {
            if prev_key != key {
                remove_subscriber(&mut inner, &prev_key, &pane_id);
            }
        }

        if let Some(entry) = inner.repos.get(&key) {
            entry
                .state
                .subscribers
                .lock()
                .expect("subscribers mutex poisoned")
                .insert(pane_id.clone(), cwd_str);
            inner.pane_to_repo.insert(pane_id, key);
            return Ok(initial_status);
        }

        let state = Arc::new(SharedRepoState {
            subscribers: Mutex::new(HashMap::from([(pane_id.clone(), cwd_str)])),
            debounce: Mutex::new(None),
            running: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
        });

        let watched_dirs = collect_parent_dirs(&repo.git_dir, &repo.git_common_dir);
        let watcher_state = Arc::clone(&state);
        let watcher_app = app.clone();
        let watcher_root = repo.repo_root.clone();

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            if watcher_state.stopped.load(Ordering::Acquire) {
                return;
            }
            if !is_relevant_git_event(&event.paths) {
                return;
            }
            schedule_refresh(
                watcher_app.clone(),
                Arc::clone(&watcher_state),
                watcher_root.clone(),
                timeout_secs,
            );
        })
        .map_err(|e| AppError::new("git_watcher_error", e.to_string()))?;

        // Watch parent dirs non-recursively so atomic rename() of HEAD/index keeps working.
        for dir in watched_dirs {
            let _ = watcher.watch(&dir, RecursiveMode::NonRecursive);
        }

        inner
            .repos
            .insert(key.clone(), RepoWatchEntry { state, _watcher: watcher });
        inner.pane_to_repo.insert(pane_id, key);
        Ok(initial_status)
    }

    pub fn detach_pane(&self, pane_id: &str) {
        let mut inner = self.inner.lock().expect("git watcher mutex poisoned");
        if let Some(key) = inner.pane_to_repo.remove(pane_id) {
            remove_subscriber(&mut inner, &key, pane_id);
        }
    }

    pub fn stop_all(&self) {
        let mut inner = self.inner.lock().expect("git watcher mutex poisoned");
        for (_, entry) in inner.repos.drain() {
            entry.state.stopped.store(true, Ordering::Release);
        }
        inner.pane_to_repo.clear();
    }

    #[cfg(test)]
    fn active_repo_count(&self) -> usize {
        self.inner.lock().expect("git watcher mutex poisoned").repos.len()
    }
}

fn remove_subscriber(inner: &mut Inner, key: &RepoKey, pane_id: &str) {
    let empty = if let Some(entry) = inner.repos.get(key) {
        let mut subs = entry
            .state
            .subscribers
            .lock()
            .expect("subscribers mutex poisoned");
        subs.remove(pane_id);
        subs.is_empty()
    } else {
        false
    };
    if empty {
        if let Some(entry) = inner.repos.remove(key) {
            entry.state.stopped.store(true, Ordering::Release);
        }
    }
}

fn schedule_refresh(
    app: AppHandle,
    state: Arc<SharedRepoState>,
    repo_root: PathBuf,
    timeout_secs: u64,
) {
    let now = Instant::now();
    if let Ok(mut slot) = state.debounce.lock() {
        match slot.as_mut() {
            Some(win) => win.record_event(now),
            None => *slot = Some(DebounceWindow::new(now, DEBOUNCE_QUIET, DEBOUNCE_MAX_WAIT)),
        }
    }
    if state
        .running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    thread::spawn(move || {
        loop {
            let wait = state
                .debounce
                .lock()
                .ok()
                .and_then(|slot| slot.map(|win| win.remaining(Instant::now())));
            match wait {
                Some(dur) if !dur.is_zero() => {
                    thread::sleep(dur);
                    if state.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    continue;
                }
                _ => {
                    if let Ok(mut slot) = state.debounce.lock() {
                        if slot.map(|w| w.is_ready(Instant::now())).unwrap_or(true) {
                            *slot = None;
                        } else {
                            continue;
                        }
                    }
                }
            }
            if state.stopped.load(Ordering::Acquire) {
                break;
            }
            if let Ok(Some(status)) = get_status(&repo_root, timeout_secs) {
                let subs: Vec<(String, String)> = state
                    .subscribers
                    .lock()
                    .expect("subscribers mutex poisoned")
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                for (pane_id, cwd) in subs {
                    let _ = app.emit(
                        "git://status",
                        GitStatusEvent {
                            pane_id,
                            cwd,
                            status: status.clone(),
                        },
                    );
                }
            }
            let has_more = state
                .debounce
                .lock()
                .ok()
                .map(|slot| slot.is_some())
                .unwrap_or(false);
            if !has_more || state.stopped.load(Ordering::Acquire) {
                break;
            }
        }
        state.running.store(false, Ordering::Release);
        // Handle an event recorded right between clearing the loop and releasing running.
        let pending = state
            .debounce
            .lock()
            .ok()
            .map(|slot| slot.is_some())
            .unwrap_or(false);
        if pending && !state.stopped.load(Ordering::Acquire) {
            schedule_refresh(app, state, repo_root, timeout_secs);
        }
    });
}

fn collect_parent_dirs(git_dir: &Path, git_common_dir: &Path) -> Vec<PathBuf> {
    let mut set = HashSet::new();
    for dir in [git_dir, git_common_dir] {
        if dir.is_dir() {
            set.insert(dir.to_path_buf());
        }
        if let Some(parent) = dir.parent() {
            if parent.is_dir() {
                set.insert(parent.to_path_buf());
            }
        }
    }
    set.into_iter().collect()
}

pub fn is_relevant_git_event(paths: &[PathBuf]) -> bool {
    paths.iter().any(|path| {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        if name.ends_with(".lock") {
            return false;
        }
        WATCHED_FILENAMES.contains(&name)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_git_event_paths_and_ignores_locks() {
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/HEAD")]));
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/index")]));
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/packed-refs")]));
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/MERGE_HEAD")]));
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/REBASE_HEAD")]));
        assert!(is_relevant_git_event(&[PathBuf::from("/repo/.git/CHERRY_PICK_HEAD")]));

        assert!(!is_relevant_git_event(&[PathBuf::from("/repo/.git/index.lock")]));
        assert!(!is_relevant_git_event(&[PathBuf::from("/repo/.git/HEAD.lock")]));
        assert!(!is_relevant_git_event(&[PathBuf::from("/repo/.git/FETCH_HEAD")]));
        assert!(!is_relevant_git_event(&[PathBuf::from("/repo/src/main.rs")]));
    }

    #[test]
    fn refcounts_subscribers_and_removes_empty_repo_entry() {
        let pool = GitWatcherPool::new();
        let key: RepoKey = (PathBuf::from("/r/.git"), PathBuf::from("/r/.git"));
        let state = Arc::new(SharedRepoState {
            subscribers: Mutex::new(HashMap::from([
                ("pane-1".to_string(), "/r".to_string()),
                ("pane-2".to_string(), "/r/sub".to_string()),
            ])),
            debounce: Mutex::new(None),
            running: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
        });
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        {
            let mut inner = pool.inner.lock().unwrap();
            inner
                .repos
                .insert(key.clone(), RepoWatchEntry { state, _watcher: watcher });
            inner.pane_to_repo.insert("pane-1".to_string(), key.clone());
            inner.pane_to_repo.insert("pane-2".to_string(), key);
        }

        assert_eq!(pool.active_repo_count(), 1);
        pool.detach_pane("pane-1");
        assert_eq!(pool.active_repo_count(), 1);
        pool.detach_pane("pane-2");
        assert_eq!(pool.active_repo_count(), 0);
    }

    #[test]
    fn debounce_waits_for_quiet_window_and_respects_max_wait() {
        let t0 = Instant::now();
        let mut win = DebounceWindow::new(t0, Duration::from_millis(180), Duration::from_millis(600));

        // Event at +100ms pushes quiet deadline to +280ms.
        win.record_event(t0 + Duration::from_millis(100));
        assert!(!win.is_ready(t0 + Duration::from_millis(200)));
        assert_eq!(
            win.remaining(t0 + Duration::from_millis(200)),
            Duration::from_millis(80)
        );
        assert!(win.is_ready(t0 + Duration::from_millis(280)));

        // Continuous events eventually trigger at max_wait (600ms from burst start).
        win.record_event(t0 + Duration::from_millis(500));
        assert_eq!(
            win.remaining(t0 + Duration::from_millis(550)),
            Duration::from_millis(50)
        );
        assert!(win.is_ready(t0 + Duration::from_millis(600)));
    }
}
