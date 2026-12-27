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

export interface SidebarConfig {
  mode: "hover" | "pinned" | "toggle";
}

export interface TerminalConfig {
  default_shell: string;
  scrollback: number;
  cursor_style: "block" | "bar" | "underline";
  cursor_blink: boolean;
  new_tab_cwd: "home" | "active";
  block_dividers: boolean;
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
  sidebar: SidebarConfig;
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
  ptyInstanceId: string;
  shellId: string;
  shellPath: string;
  pid: number | null;
}

export interface PtyExitEvent {
  ptyId: string;
  exitCode: number | null;
}

export type ShellKind =
  | "zsh"
  | "bash"
  | "fish"
  | "pwsh"
  | "powershell"
  | "git_bash"
  | "wsl";

export interface ShellInfo {
  id: string;
  label: string;
  path: string;
  kind: ShellKind;
  isDefault: boolean;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  isHidden: boolean;
  isSymlink: boolean;
}

export interface ListDirectoriesResult {
  current: DirectoryEntry;
  parent: DirectoryEntry | null;
  siblings: DirectoryEntry[];
  children: DirectoryEntry[];
  isGitRepo: boolean;
  gitRoot?: string;
  truncated: boolean;
}

export interface CdResult {
  executed: boolean;
  copiedPath?: string;
  reason?: string;
}

export type PromptState = "prompt" | "input" | "running";

export interface PtyStateEvent {
  ptyId: string;
  cwd: string;
  host?: string;
  isRemote: boolean;
  promptState: PromptState;
  inAltScreen: boolean;
  promptSeq: number;
  lastExitCode?: number;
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

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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
  if (!isTauri()) {
    throw new Error("Running in browser preview (no Tauri PTY backend).");
  }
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

const WRITE_PTY_CHUNK_BYTES = 64 * 1024;

export async function writePty(ptyId: string, data: Uint8Array): Promise<void> {
  if (data.byteLength <= WRITE_PTY_CHUNK_BYTES) {
    return invoke<void>("write_pty", { ptyId, data: Array.from(data) });
  }
  for (let offset = 0; offset < data.byteLength; offset += WRITE_PTY_CHUNK_BYTES) {
    const slice = data.subarray(
      offset,
      Math.min(offset + WRITE_PTY_CHUNK_BYTES, data.byteLength)
    );
    await invoke<void>("write_pty", { ptyId, data: Array.from(slice) });
  }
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
  if (!isTauri()) {
    return () => {};
  }
  return listen<PtyExitEvent>("pty://exit", (event) => {
    handler(event.payload);
  });
}

export async function listenPtyState(
  handler: (event: PtyStateEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return () => {};
  }
  return listen<PtyStateEvent>("pty://state", (event) => {
    handler(event.payload);
  });
}

export async function detectShells(): Promise<ShellInfo[]> {
  if (!isTauri()) return [];
  return invoke<ShellInfo[]>("detect_shells");
}

export async function listDirectories(
  cwd: string,
  filter?: string,
  showHidden = false
): Promise<ListDirectoriesResult> {
  if (!isTauri()) {
    throw new Error("Directory listing requires the Tauri backend.");
  }
  return invoke<ListDirectoriesResult>("list_directories", {
    cwd,
    filter: filter || undefined,
    showHidden,
  });
}

export async function cdToDirectory(
  ptyId: string,
  targetPath: string
): Promise<CdResult> {
  if (!isTauri()) {
    return {
      executed: false,
      copiedPath: targetPath,
      reason: "preview_mode",
    };
  }
  return invoke<CdResult>("cd_to_directory", { ptyId, targetPath });
}

export type GitOperation =
  | "none"
  | "merge"
  | "rebase"
  | "cherry_pick"
  | "revert"
  | "bisect";

export interface GitStatus {
  repoRoot: string;
  gitDir: string;
  branch?: string;
  detached: boolean;
  remote?: string;
  upstream?: string;
  headSha?: string;
  upstreamSha?: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  conflictedFiles: string[];
  operation: GitOperation;
}

export type GitDriftState =
  | "in_sync"
  | "upstream_moved"
  | "ahead"
  | "no_upstream"
  | "skipped_cooldown"
  | "auth_required"
  | "error";

export interface GitDriftResult {
  state: GitDriftState;
  localSha?: string;
  remoteSha?: string;
  remote?: string;
  branch?: string;
  checkedAtMs: number;
  error?: string;
}

export interface GitActionResult {
  ok: boolean;
  action: string;
  driftDetected: boolean;
  authRequired: boolean;
  message: string;
  stderrTail?: string;
  conflictedFiles: string[];
}

export interface BranchInfo {
  name: string;
  isCurrent: boolean;
  upstream?: string | null;
}

export interface RemoteWebInfo {
  remote: string;
  remoteUrl: string;
  host?: string | null;
  repoUrl?: string | null;
  newPrUrl?: string | null;
}

export interface GitStatusEvent {
  paneId: string;
  cwd: string;
  status: GitStatus;
}

export interface GitDriftEvent {
  paneId: string;
  cwd: string;
  drift: GitDriftResult;
}

export interface LauncherInfo {
  id: string;
  label: string;
  executable: string;
  args: string[];
  available: boolean;
  context: "always" | "git_repo" | "non_git";
}

export async function watchRepo(
  paneId: string,
  cwd: string | null
): Promise<GitStatus | null> {
  if (!isTauri()) return null;
  return invoke<GitStatus | null>("watch_repo", { paneId, cwd });
}

export async function gitCheckRemoteDrift(
  cwd: string,
  force = false,
  paneId?: string
): Promise<GitDriftResult> {
  if (!isTauri()) {
    return {
      state: "no_upstream",
      checkedAtMs: Date.now(),
    };
  }
  return invoke<GitDriftResult>("git_check_remote_drift", {
    cwd,
    force,
    paneId,
  });
}

export async function gitFetch(cwd: string): Promise<GitActionResult> {
  return invoke<GitActionResult>("git_fetch", { cwd });
}

export async function gitPull(
  cwd: string,
  strategy?: "ff-only" | "rebase" | "merge"
): Promise<GitActionResult> {
  return invoke<GitActionResult>("git_pull", { cwd, strategy });
}

export async function gitPush(cwd: string): Promise<GitActionResult> {
  return invoke<GitActionResult>("git_push", { cwd });
}

export async function gitListBranches(cwd: string): Promise<BranchInfo[]> {
  if (!isTauri()) return [];
  return invoke<BranchInfo[]>("git_list_branches", { cwd });
}

export async function gitSwitchBranch(
  cwd: string,
  branch: string
): Promise<GitActionResult> {
  return invoke<GitActionResult>("git_switch_branch", { cwd, branch });
}

export async function gitRemoteWebInfo(
  cwd: string
): Promise<RemoteWebInfo | null> {
  if (!isTauri()) return null;
  return invoke<RemoteWebInfo | null>("git_remote_web_info", { cwd });
}

export async function openConflictsInEditor(
  cwd: string,
  editorId?: string
): Promise<void> {
  return invoke<void>("open_conflicts_in_editor", { cwd, editorId });
}

export async function detectLaunchers(): Promise<LauncherInfo[]> {
  if (!isTauri()) return [];
  return invoke<LauncherInfo[]>("detect_launchers");
}

export async function listenGitStatus(
  handler: (event: GitStatusEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<GitStatusEvent>("git://status", (event) => {
    handler(event.payload);
  });
}

export async function listenGitDrift(
  handler: (event: GitDriftEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<GitDriftEvent>("git://drift", (event) => {
    handler(event.payload);
  });
}

export async function openConfigInEditor(): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("open_config_in_editor");
}

export async function listenConfigUpdated(
  handler: (event: ConfigResponse) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<ConfigResponse>("config://updated", (event) => {
    handler(event.payload);
  });
}

export async function listenConfigError(
  handler: (event: { message: string }) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<{ message: string }>("config://error", (event) => {
    handler(event.payload);
  });
}

export type DialectAction = "pass" | "replace" | "confirm" | "disable";
export type SafetyLevel = "safe" | "mutating" | "destructive";
export type ConfirmDecision = "run_translated" | "run_raw" | "cancel";

export interface TranslationResponse {
  reqId: number;
  action: DialectAction;
  rewritten?: string;
  safety: SafetyLevel;
  explanation?: string;
  hint?: string;
  confirmationId?: string;
  promptSeq?: number;
}

export interface DialectConfirmEvent {
  confirmationId: string;
  ptyId: string;
  promptSeq: number;
  cwd: string;
  original: string;
  rewritten: string;
  safety: SafetyLevel;
  explanation?: string;
}

export type DialectDismissReason =
  | "expired"
  | "superseded"
  | "prompt_changed"
  | "pty_exit"
  | "resolved";

export interface DialectConfirmDismissedEvent {
  confirmationId: string;
  ptyId: string;
  reason: DialectDismissReason;
}

export interface DialectHintEvent {
  ptyId: string;
  original: string;
  rewritten: string;
}

export interface DialectErrorEvent {
  ptyId: string;
  message: string;
  paused?: boolean;
}

export async function setDialectMode(
  enabled: boolean,
  inputDialect: string,
  targetShell: string
): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("set_dialect_mode", {
    enabled,
    inputDialect,
    targetShell,
  });
}

export async function confirmPendingCommand(
  confirmationId: string,
  decision: ConfirmDecision
): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("confirm_pending_command", {
    confirmationId,
    decision,
  });
}

export async function listenDialectConfirm(
  handler: (event: DialectConfirmEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<DialectConfirmEvent>("dialect://confirm", (event) => {
    handler(event.payload);
  });
}

export async function listenDialectConfirmDismissed(
  handler: (event: DialectConfirmDismissedEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<DialectConfirmDismissedEvent>(
    "dialect://confirm_dismissed",
    (event) => {
      handler(event.payload);
    }
  );
}

export async function listenDialectHint(
  handler: (event: DialectHintEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<DialectHintEvent>("dialect://hint", (event) => {
    handler(event.payload);
  });
}

export async function listenDialectError(
  handler: (event: DialectErrorEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<DialectErrorEvent>("dialect://error", (event) => {
    handler(event.payload);
  });
}

export interface SummaryBlock {
  command?: string;
  output: string;
  exitCode?: number;
  running?: boolean;
}

export type SummaryEvent =
  | {
      type: "started";
      summaryId: string;
      redactedCount: number;
      inputBytes: number;
    }
  | { type: "delta"; text: string }
  | {
      type: "done";
      blocksUsed: number;
      redactedCount: number;
      inputBytes: number;
    }
  | { type: "error"; code: string; message: string };

export async function summarizeSession(params: {
  summaryId: string;
  ptyId: string;
  blocks: SummaryBlock[];
  onEvent: (event: SummaryEvent) => void;
}): Promise<void> {
  if (!isTauri()) {
    throw new Error("Session summary requires the Tauri backend.");
  }
  const channel = new Channel<SummaryEvent>();
  channel.onmessage = (payload) => {
    params.onEvent(payload);
  };
  return invoke<void>("summarize_session", {
    summaryId: params.summaryId,
    ptyId: params.ptyId,
    blocks: params.blocks,
    onEvent: channel,
  });
}

export async function cancelSummary(summaryId: string): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("cancel_summary", { summaryId });
}

export type AiRequestKind = "summary" | "cmd" | "explain";

export interface SuggestCommandRequest {
  requestId: string;
  trigger: "suggest" | "fix";
  intent?: string;
  shell: string;
  cwd: string;
  failedCommand?: string;
  errorOutput?: string;
  exitCode?: number;
}

export type RiskLevel = "SAFE" | "MODERATE" | "DANGEROUS" | "CRITICAL";

export interface RiskViolation {
  ruleId: string;
  message: string;
  severity: RiskLevel;
}

export interface RiskReport {
  level: RiskLevel;
  score: number;
  violations: RiskViolation[];
  isBlocked: boolean;
}

export interface SecretMatch {
  secretType: string;
  masked: string;
}

export interface FlagExplanation {
  flag: string;
  description: string;
}

export interface CommandSuggestion {
  requestId: string;
  command: string;
  summary: string;
  flagsBreakdown: FlagExplanation[];
  notes: string;
  risk: RiskReport;
  secrets: SecretMatch[];
  canInsert: boolean;
}

export interface ExplainBlockRequest {
  requestId: string;
  command: string;
  output: string;
  exitCode?: number;
  shell: string;
  cwd: string;
}

export interface ExplainResult {
  requestId: string;
  text: string;
}

export async function suggestCommand(
  req: SuggestCommandRequest
): Promise<CommandSuggestion> {
  if (!isTauri()) {
    throw new Error("Command suggestion requires the Tauri backend.");
  }
  return invoke<CommandSuggestion>("suggest_command", { req });
}

export async function explainBlock(
  req: ExplainBlockRequest
): Promise<ExplainResult> {
  if (!isTauri()) {
    throw new Error("Block explanation requires the Tauri backend.");
  }
  return invoke<ExplainResult>("explain_block", { req });
}

export async function cancelAiRequest(
  kind: AiRequestKind,
  requestId: string
): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("cancel_ai_request", { kind, requestId });
}

export async function setAiApiKey(
  provider: string,
  key: string | null
): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("set_ai_api_key", { provider, key });
}

export async function hasAiApiKey(provider: string): Promise<boolean> {
  if (!isTauri()) return false;
  return invoke<boolean>("has_ai_api_key", { provider });
}
