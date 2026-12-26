import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface PlatformInfo {
  os: "macos" | "windows" | "linux";
  isDev: boolean;
  configPath: string;
}

export interface AppError {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
}

export interface AppearanceConfig {
  theme: "dark" | "light" | "system";
  vibrancy: boolean;
  material: string;
  opacity: number;
  font_family: string;
  font_size: number;
  line_height: number;
  ligatures: boolean;
}

export interface TerminalConfig {
  default_shell: string;
  scrollback: number;
  cursor_style: "block" | "bar" | "underline";
  cursor_blink: boolean;
  new_tab_cwd: "home" | "active";
}

export interface GitConfig {
  enabled: boolean;
  remote_drift_on_focus: boolean;
  remote_drift_cooldown_secs: number;
  status_timeout_secs: number;
  remote_timeout_secs: number;
  pull_strategy: "ff-only" | "rebase" | "merge";
  preferred_editor: string;
}

export interface DialectConfig {
  enabled: boolean;
  input_dialect: string;
  target_shell: string;
  raw_prefix: string;
  confirm_destructive: boolean;
  show_inline_hint: boolean;
  custom_rules: Array<{
    id: string;
    direction: string;
    match: string;
    replace: string;
    safety: string;
  }>;
}

export interface AiConfig {
  provider: string;
  base_url: string;
  model: string;
  max_osc_blocks: number;
  max_input_bytes: number;
  max_output_tokens: number;
  timeout_secs: number;
  redact_secrets: boolean;
}

export interface PinnedCommand {
  id: string;
  label: string;
  command: string;
  context: "always" | "git_repo";
  confirm: boolean;
  bypass_dialect: boolean;
}

export interface AppConfig {
  schema_version: number;
  appearance: AppearanceConfig;
  terminal: TerminalConfig;
  git: GitConfig;
  dialect: DialectConfig;
  ai: AiConfig;
  pinned_commands: PinnedCommand[];
}

export interface ConfigResponse {
  config: AppConfig;
  revision: string;
  warnings: string[];
}

export interface SpawnPtyResponse {
  ptyId: string;
  shellId: string;
  shellPath: string;
  pid: number | null;
}

export interface PtyExitEvent {
  ptyId: string;
  exitCode: number | null;
}

export type RawPtyChunk = ArrayBuffer | Uint8Array | number[];

export function toUint8Array(chunk: RawPtyChunk): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  return new Uint8Array(chunk);
}

export async function getPlatformInfo(): Promise<PlatformInfo> {
  return invoke<PlatformInfo>("get_platform_info");
}

export async function getConfig(): Promise<ConfigResponse> {
  return invoke<ConfigResponse>("get_config");
}

export async function updateConfig(
  config: AppConfig,
  expectedRevision?: string
): Promise<ConfigResponse> {
  return invoke<ConfigResponse>("update_config", { config, expectedRevision });
}

export async function spawnPty(params: {
  ptyId: string;
  tabId: string;
  paneId: string;
  shellId?: string;
  cwd?: string;
  cols: number;
  rows: number;
  onData: (chunk: Uint8Array) => void;
}): Promise<SpawnPtyResponse> {
  const channel = new Channel<RawPtyChunk>();
  channel.onmessage = (payload) => {
    params.onData(toUint8Array(payload));
  };

  return invoke<SpawnPtyResponse>("spawn_pty", {
    ptyId: params.ptyId,
    tabId: params.tabId,
    paneId: params.paneId,
    shellId: params.shellId,
    cwd: params.cwd,
    cols: params.cols,
    rows: params.rows,
    onData: channel,
  });
}

export async function writePty(ptyId: string, data: Uint8Array): Promise<void> {
  // Pass plain byte array for small interactive writes (Tauri v2 Vec<u8> command param).
  return invoke<void>("write_pty", { ptyId, data: Array.from(data) });
}

export async function resizePty(
  ptyId: string,
  cols: number,
  rows: number
): Promise<void> {
  return invoke<void>("resize_pty", { ptyId, cols, rows });
}

export async function killPty(ptyId: string): Promise<void> {
  return invoke<void>("kill_pty", { ptyId });
}

export async function listenPtyExit(
  handler: (event: PtyExitEvent) => void
): Promise<UnlistenFn> {
  return listen<PtyExitEvent>("pty://exit", (event) => {
    handler(event.payload);
  });
}
