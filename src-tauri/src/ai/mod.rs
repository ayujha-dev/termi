pub mod client;
pub mod keyring;
pub mod redact;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::task::AbortHandle;

use crate::config::AiConfig;
use crate::error::AppResult;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryBlock {
    #[serde(default)]
    pub command: Option<String>,
    pub output: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SummaryEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        summary_id: String,
        redacted_count: usize,
        input_bytes: usize,
    },
    Delta {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        blocks_used: usize,
        redacted_count: usize,
        input_bytes: usize,
    },
    Error {
        code: String,
        message: String,
    },
}

pub struct AiManager {
    client: reqwest::Client,
    active: Arc<Mutex<HashMap<String, AbortHandle>>>,
}

impl Default for AiManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AiManager {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            active: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn start_summary(
        &self,
        summary_id: String,
        config: AiConfig,
        api_key: Option<String>,
        blocks: Vec<SummaryBlock>,
        on_event: Channel<SummaryEvent>,
    ) -> AppResult<()> {
        let idle_timeout = Duration::from_secs(config.timeout_secs.clamp(5, 120));
        let client = self.client.clone();
        let active_map = Arc::clone(&self.active);
        let id_for_cleanup = summary_id.clone();

        // Supersede any existing stream with the same summary_id.
        self.cancel_summary(&summary_id);

        let handle = tauri::async_runtime::spawn(async move {
            client::stream_summary(
                client,
                config,
                api_key,
                id_for_cleanup.clone(),
                blocks,
                on_event,
                idle_timeout,
            )
            .await;
            if let Ok(mut guard) = active_map.lock() {
                guard.remove(&id_for_cleanup);
            }
        });

        if let Ok(mut guard) = self.active.lock() {
            guard.insert(summary_id, handle.inner().abort_handle());
        }
        Ok(())
    }

    pub fn cancel_summary(&self, summary_id: &str) -> bool {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(handle) = guard.remove(summary_id) {
                handle.abort();
                return true;
            }
        }
        false
    }

    pub fn cancel_all(&self) {
        if let Ok(mut guard) = self.active.lock() {
            for (_, handle) in guard.drain() {
                handle.abort();
            }
        }
    }
}
