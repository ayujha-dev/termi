import { useEffect, useState } from "react";
import { isPlaintextRemoteUrl } from "../lib/aiUrl";
import {
  hasAiApiKey,
  openConfigInEditor,
  setAiApiKey,
  type AppConfig,
} from "../lib/ipc";
import { useConfigStore } from "../stores/configStore";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  onNotice: (message: string) => void;
}

type SettingsSection =
  | "appearance"
  | "sidebar"
  | "terminal"
  | "git"
  | "dialect"
  | "ai";

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: "appearance", label: "Appearance" },
  { id: "sidebar", label: "Sidebar" },
  { id: "terminal", label: "Terminal" },
  { id: "git", label: "Git" },
  { id: "dialect", label: "Dialect" },
  { id: "ai", label: "AI" },
];

export function SettingsModal({ open, onClose, onNotice }: SettingsModalProps) {
  const config = useConfigStore((s) => s.config);
  const shells = useConfigStore((s) => s.shells);
  const saveConfig = useConfigStore((s) => s.saveConfig);
  const configPath = useConfigStore((s) => s.platform.configPath);
  const vibrancy = config.appearance.vibrancy;
  const opacity = config.appearance.opacity;
  const solidSurface = !vibrancy || opacity >= 0.999;

  const [section, setSection] = useState<SettingsSection>("appearance");
  const [draft, setDraft] = useState<AppConfig>(config);
  const [saving, setSaving] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);

  // Sync draft when modal opens or external config.toml changes.
  useEffect(() => {
    if (open) {
      setDraft(config);
    }
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void hasAiApiKey(draft.ai.provider)
      .then((present) => {
        if (!cancelled) setHasKey(present);
      })
      .catch(() => {
        if (!cancelled) setHasKey(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, draft.ai.provider]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const patch = <K extends keyof AppConfig>(
    group: K,
    update: Partial<AppConfig[K]>
  ) => {
    setDraft((prev) => ({
      ...prev,
      [group]: { ...(prev[group] as object), ...(update as object) },
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveConfig(draft);
      onNotice("Settings saved");
      onClose();
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : "Failed to save settings";
      onNotice(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveKey = async () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    setKeyBusy(true);
    try {
      await setAiApiKey(draft.ai.provider, trimmed);
      setApiKeyInput("");
      setHasKey(true);
      onNotice("API key stored in OS Keychain");
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : "Failed to save API key"
      );
    } finally {
      setKeyBusy(false);
    }
  };

  const handleClearKey = async () => {
    setKeyBusy(true);
    try {
      await setAiApiKey(draft.ai.provider, null);
      setHasKey(false);
      onNotice("API key removed from OS Keychain");
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : "Failed to clear API key"
      );
    } finally {
      setKeyBusy(false);
    }
  };

  const fieldCls =
    "h-7 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2 text-[12px] text-[var(--termi-text)] focus-visible:border-[var(--termi-border-strong)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]";
  const labelRowCls = "flex items-center justify-between gap-4 py-1.5 text-[12px]";
  const toggleBtn = (
    checked: boolean,
    onChange: (next: boolean) => void,
    label: string
  ) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
      style={{
        backgroundColor: checked
          ? "var(--termi-tab-active)"
          : "var(--termi-pill-bg)",
        borderColor: checked
          ? "var(--termi-border-strong)"
          : "var(--termi-border)",
      }}
    >
      <span
        className={`h-3.5 w-3.5 rounded-full bg-[var(--termi-text)] transition-transform ${
          checked ? "translate-x-4 opacity-95" : "translate-x-0 opacity-45"
        }`}
      />
    </button>
  );

  return (
    <div
      className="termi-no-drag fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: "var(--termi-scrim)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="termi-popover-in flex h-[min(520px,calc(100vh-64px))] w-[min(640px,calc(100vw-32px))] flex-col overflow-hidden rounded-md border border-[var(--termi-border-strong)] text-[var(--termi-text)]"
        style={
          {
            "--termi-popover-origin": "center",
            backgroundColor: solidSurface
              ? "var(--termi-chrome-solid)"
              : "var(--termi-overlay-bg)",
            backgroundImage: solidSurface ? "none" : "var(--termi-panel-glow)",
            backdropFilter: solidSurface ? "none" : "var(--termi-glass-blur)",
            WebkitBackdropFilter: solidSurface
              ? "none"
              : "var(--termi-glass-blur)",
            boxShadow: "var(--termi-popover-shadow)",
          } as React.CSSProperties
        }
      >
        {/* Header */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--termi-border)] px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-[12.5px] font-medium">Settings</span>
            <span className="truncate font-mono text-[10.5px] text-[var(--termi-text-muted)]">
              {configPath}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--termi-text-muted)] hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path
                d="M3 3L9 9M9 3L3 9"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1">
          <nav
            role="tablist"
            aria-orientation="vertical"
            aria-label="Settings sections"
            className="flex w-[128px] shrink-0 flex-col gap-0.5 border-r border-[var(--termi-border)] p-2"
            onKeyDown={(e) => {
              const currentIdx = SECTIONS.findIndex((s) => s.id === section);
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                const next =
                  SECTIONS[(currentIdx + delta + SECTIONS.length) % SECTIONS.length];
                setSection(next.id);
                const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("button");
                buttons[(currentIdx + delta + SECTIONS.length) % SECTIONS.length]?.focus();
              } else if (e.key === "Home") {
                e.preventDefault();
                setSection(SECTIONS[0].id);
                e.currentTarget.querySelectorAll<HTMLButtonElement>("button")[0]?.focus();
              } else if (e.key === "End") {
                e.preventDefault();
                const last = SECTIONS.length - 1;
                setSection(SECTIONS[last].id);
                e.currentTarget.querySelectorAll<HTMLButtonElement>("button")[last]?.focus();
              }
            }}
          >
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={section === s.id}
                tabIndex={section === s.id ? 0 : -1}
                onClick={() => setSection(s.id)}
                className="flex h-7 items-center rounded-md px-2 text-left text-[12px] transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
                style={{
                  backgroundColor:
                    section === s.id ? "var(--termi-tab-active)" : "transparent",
                  color:
                    section === s.id
                      ? "var(--termi-text)"
                      : "var(--termi-text-muted)",
                }}
              >
                {s.label}
              </button>
            ))}
          </nav>

          <div className="min-w-0 flex-1 overflow-y-auto p-4">
            {section === "appearance" && (
              <div className="flex flex-col gap-1">
                <div className={labelRowCls}>
                  <span>Theme</span>
                  <select
                    className={fieldCls}
                    value={draft.appearance.theme}
                    onChange={(e) =>
                      patch("appearance", {
                        theme: e.target.value as AppConfig["appearance"]["theme"],
                      })
                    }
                  >
                    <option value="system">System</option>
                    <option value="dark">Dark</option>
                    <option value="light">Light</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Vibrancy</span>
                  {toggleBtn(
                    draft.appearance.vibrancy,
                    (v) => patch("appearance", { vibrancy: v }),
                    "Toggle vibrancy"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span className="tabular-nums">
                    Opacity ({Math.round(draft.appearance.opacity * 100)}%)
                  </span>
                  <input
                    type="range"
                    min={0.4}
                    max={1}
                    step={0.02}
                    value={draft.appearance.opacity}
                    onChange={(e) =>
                      patch("appearance", { opacity: Number(e.target.value) })
                    }
                    className="w-36 accent-[var(--termi-text)]"
                  />
                </div>
                <div className={labelRowCls}>
                  <span>Font family</span>
                  <input
                    type="text"
                    className={`${fieldCls} w-44`}
                    value={draft.appearance.font_family}
                    onChange={(e) =>
                      patch("appearance", { font_family: e.target.value })
                    }
                  />
                </div>
                <div className={labelRowCls}>
                  <span>Font size</span>
                  <input
                    type="number"
                    min={9}
                    max={28}
                    step={0.5}
                    className={`${fieldCls} w-20 tabular-nums`}
                    value={draft.appearance.font_size}
                    onChange={(e) =>
                      patch("appearance", { font_size: Number(e.target.value) })
                    }
                  />
                </div>
                <div className={labelRowCls}>
                  <span>Line height</span>
                  <input
                    type="number"
                    min={1}
                    max={2}
                    step={0.05}
                    className={`${fieldCls} w-20 tabular-nums`}
                    value={draft.appearance.line_height}
                    onChange={(e) =>
                      patch("appearance", { line_height: Number(e.target.value) })
                    }
                  />
                </div>
              </div>
            )}

            {section === "sidebar" && (
              <div className="flex flex-col gap-2">
                <div className={labelRowCls}>
                  <span>Sidebar mode</span>
                  <select
                    aria-label="Sidebar mode"
                    className={fieldCls}
                    value={draft.sidebar.mode}
                    onChange={(e) =>
                      patch("sidebar", {
                        mode: e.target.value as AppConfig["sidebar"]["mode"],
                      })
                    }
                  >
                    <option value="hover">Hover (edge overlay)</option>
                    <option value="pinned">Pinned (docked 48px)</option>
                    <option value="toggle">Toggle (button &amp; shortcut)</option>
                  </select>
                </div>
                <p className="text-[11px] leading-[1.45] text-[var(--termi-text-muted)]">
                  Hover and Toggle overlay the terminal without reflowing panes.
                  Pinned docks a 48 px rail beside the terminal.
                </p>
              </div>
            )}

            {section === "terminal" && (
              <div className="flex flex-col gap-1">
                <div className={labelRowCls}>
                  <span>Default shell</span>
                  <select
                    className={fieldCls}
                    value={draft.terminal.default_shell}
                    onChange={(e) =>
                      patch("terminal", { default_shell: e.target.value })
                    }
                  >
                    <option value="auto">Auto</option>
                    {shells.map((sh) => (
                      <option key={sh.id} value={sh.id}>
                        {sh.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Cursor style</span>
                  <select
                    className={fieldCls}
                    value={draft.terminal.cursor_style}
                    onChange={(e) =>
                      patch("terminal", {
                        cursor_style: e.target.value as AppConfig["terminal"]["cursor_style"],
                      })
                    }
                  >
                    <option value="bar">Bar</option>
                    <option value="block">Block</option>
                    <option value="underline">Underline</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Cursor blink</span>
                  {toggleBtn(
                    draft.terminal.cursor_blink,
                    (v) => patch("terminal", { cursor_blink: v }),
                    "Toggle cursor blink"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Command dividers</span>
                  {toggleBtn(
                    draft.terminal.block_dividers,
                    (v) => patch("terminal", { block_dividers: v }),
                    "Toggle command dividers"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Scrollback lines</span>
                  <input
                    type="number"
                    min={500}
                    max={100000}
                    step={500}
                    className={`${fieldCls} w-24 tabular-nums`}
                    value={draft.terminal.scrollback}
                    onChange={(e) =>
                      patch("terminal", { scrollback: Number(e.target.value) })
                    }
                  />
                </div>
                <div className={labelRowCls}>
                  <span>New tab directory</span>
                  <select
                    className={fieldCls}
                    value={draft.terminal.new_tab_cwd}
                    onChange={(e) =>
                      patch("terminal", {
                        new_tab_cwd: e.target.value as AppConfig["terminal"]["new_tab_cwd"],
                      })
                    }
                  >
                    <option value="home">Home</option>
                    <option value="active">Active pane</option>
                  </select>
                </div>
              </div>
            )}

            {section === "git" && (
              <div className="flex flex-col gap-1">
                <div className={labelRowCls}>
                  <span>Git integration</span>
                  {toggleBtn(
                    draft.git.enabled,
                    (v) => patch("git", { enabled: v }),
                    "Toggle Git integration"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Check remote drift on focus</span>
                  {toggleBtn(
                    draft.git.remote_drift_on_focus,
                    (v) => patch("git", { remote_drift_on_focus: v }),
                    "Toggle remote drift on focus"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Pull strategy</span>
                  <select
                    className={fieldCls}
                    value={draft.git.pull_strategy}
                    onChange={(e) =>
                      patch("git", {
                        pull_strategy: e.target.value as AppConfig["git"]["pull_strategy"],
                      })
                    }
                  >
                    <option value="ff-only">Fast-forward only</option>
                    <option value="rebase">Rebase</option>
                    <option value="merge">Merge</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Preferred editor</span>
                  <input
                    type="text"
                    placeholder="auto, code, zed…"
                    className={`${fieldCls} w-40`}
                    value={draft.git.preferred_editor}
                    onChange={(e) =>
                      patch("git", { preferred_editor: e.target.value })
                    }
                  />
                </div>
              </div>
            )}

            {section === "dialect" && (
              <div className="flex flex-col gap-1">
                <div className={labelRowCls}>
                  <span>Enable dialect translator</span>
                  {toggleBtn(
                    draft.dialect.enabled,
                    (v) => patch("dialect", { enabled: v }),
                    "Toggle dialect translator"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Input dialect</span>
                  <select
                    className={fieldCls}
                    value={draft.dialect.input_dialect}
                    onChange={(e) =>
                      patch("dialect", { input_dialect: e.target.value })
                    }
                  >
                    <option value="powershell">PowerShell</option>
                    <option value="bash">Bash</option>
                    <option value="zsh">Zsh</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Target shell</span>
                  <select
                    className={fieldCls}
                    value={draft.dialect.target_shell}
                    onChange={(e) =>
                      patch("dialect", { target_shell: e.target.value })
                    }
                  >
                    <option value="auto">Auto</option>
                    <option value="zsh">Zsh</option>
                    <option value="pwsh">PowerShell (pwsh)</option>
                    <option value="powershell">Windows PowerShell</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Confirm destructive commands</span>
                  {toggleBtn(
                    draft.dialect.confirm_destructive,
                    (v) => patch("dialect", { confirm_destructive: v }),
                    "Toggle destructive command confirmation"
                  )}
                </div>
                <div className={labelRowCls}>
                  <span>Show inline hint toast</span>
                  {toggleBtn(
                    draft.dialect.show_inline_hint,
                    (v) => patch("dialect", { show_inline_hint: v }),
                    "Toggle inline hint toast"
                  )}
                </div>
                <p className="mt-2 text-[11px] text-[var(--termi-text-muted)]">
                  Custom rules and raw bypass prefix live in config.toml.
                </p>
              </div>
            )}

            {section === "ai" && (
              <div className="flex flex-col gap-1">
                <div className={labelRowCls}>
                  <span>Provider</span>
                  <select
                    className={fieldCls}
                    value={draft.ai.provider}
                    onChange={(e) =>
                      patch("ai", { provider: e.target.value })
                    }
                  >
                    <option value="openai_compat">OpenAI-compatible</option>
                    <option value="anthropic">Anthropic</option>
                  </select>
                </div>
                <div className={labelRowCls}>
                  <span>Base URL</span>
                  <input
                    type="text"
                    className={`${fieldCls} w-56 font-mono text-[11px]`}
                    value={draft.ai.base_url}
                    onChange={(e) =>
                      patch("ai", { base_url: e.target.value })
                    }
                  />
                </div>
                {isPlaintextRemoteUrl(draft.ai.base_url) && (
                  <p className="text-[11px] text-[var(--termi-amber-text)]">
                    Warning: plaintext http:// remote endpoint exposes traffic.
                  </p>
                )}
                <div className={labelRowCls}>
                  <span>Model</span>
                  <input
                    type="text"
                    className={`${fieldCls} w-44 font-mono text-[11px]`}
                    value={draft.ai.model}
                    onChange={(e) => patch("ai", { model: e.target.value })}
                  />
                </div>
                <div className={labelRowCls}>
                  <span>Max OSC blocks</span>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    className={`${fieldCls} w-20 tabular-nums`}
                    value={draft.ai.max_osc_blocks}
                    onChange={(e) =>
                      patch("ai", { max_osc_blocks: Number(e.target.value) })
                    }
                  />
                </div>
                <div className={labelRowCls}>
                  <span>Redact secrets before sending</span>
                  {toggleBtn(
                    draft.ai.redact_secrets,
                    (v) => patch("ai", { redact_secrets: v }),
                    "Toggle secret redaction"
                  )}
                </div>

                <div className="mt-2 border-t border-[var(--termi-border)] pt-3">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span>API key (OS Keychain)</span>
                    <span className="text-[var(--termi-text-muted)]">
                      {hasKey ? "Stored" : "Not set"}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <input
                      type="password"
                      placeholder="Paste key to store in Keychain"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      className={`${fieldCls} min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      disabled={keyBusy || !apiKeyInput.trim()}
                      onClick={() => void handleSaveKey()}
                      className="h-7 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-2.5 text-[11.5px] font-medium focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
                    >
                      Save
                    </button>
                    {hasKey && (
                      <button
                        type="button"
                        disabled={keyBusy}
                        onClick={() => void handleClearKey()}
                        className="h-7 rounded-md border border-[var(--termi-border)] px-2 text-[11.5px] text-[var(--termi-text-muted)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-45"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <p className="mt-1 text-[10.5px] text-[var(--termi-text-muted)]">
                    Never written to config.toml.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex h-11 shrink-0 items-center justify-between border-t border-[var(--termi-border)] px-3.5">
          <button
            type="button"
            onClick={() =>
              void openConfigInEditor().catch((err) =>
                onNotice(err instanceof Error ? err.message : "Failed to open config")
              )
            }
            className="h-7 rounded-md border border-[var(--termi-border)] bg-[var(--termi-pill-bg)] px-2.5 text-[11.5px] text-[var(--termi-text-muted)] transition-colors hover:border-[var(--termi-border-strong)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
          >
            Open config.toml
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-7 rounded-md px-2.5 text-[11.5px] text-[var(--termi-text-muted)] hover:bg-[var(--termi-tab-hover)] hover:text-[var(--termi-text)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="h-7 rounded-md border border-[var(--termi-border-strong)] bg-[var(--termi-tab-active)] px-3 text-[11.5px] font-medium text-[var(--termi-text)] hover:bg-[var(--termi-pill-hover)] focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--termi-border-strong)] disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
