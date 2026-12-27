import { create } from "zustand";
import {
  detectShells,
  getConfig,
  getPlatformInfo,
  updateConfig,
  type AppConfig,
  type ConfigResponse,
  type PlatformInfo,
  type ShellInfo,
} from "../lib/ipc";

const DEFAULT_CONFIG: AppConfig = {
  schema_version: 1,
  appearance: {
    theme: "system",
    vibrancy: true,
    material: "auto",
    opacity: 0.92,
    font_family: "JetBrains Mono",
    font_size: 13,
    line_height: 1.25,
    ligatures: true,
  },
  terminal: {
    default_shell: "auto",
    scrollback: 10000,
    cursor_style: "bar",
    cursor_blink: false,
    new_tab_cwd: "home",
    block_dividers: true,
  },
  sidebar: {
    mode: "hover",
  },
  git: {
    enabled: true,
    remote_drift_on_focus: true,
    remote_drift_cooldown_secs: 30,
    status_timeout_secs: 3,
    remote_timeout_secs: 5,
    pull_strategy: "ff-only",
    preferred_editor: "auto",
  },
  dialect: {
    enabled: false,
    input_dialect: "powershell",
    target_shell: "auto",
    raw_prefix: "::",
    confirm_destructive: true,
    show_inline_hint: true,
    custom_rules: [],
  },
  ai: {
    provider: "openai_compat",
    base_url: "http://localhost:11434/v1",
    model: "llama3.2",
    max_osc_blocks: 8,
    max_input_bytes: 24000,
    max_output_tokens: 400,
    timeout_secs: 30,
    redact_secrets: true,
  },
  pinned_commands: [],
};

const DEFAULT_PLATFORM: PlatformInfo = {
  os: "macos",
  isDev: true,
  configPath: "~/.config/termi/config.toml",
};

function resolveTheme(mode: AppConfig["appearance"]["theme"]): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  return "dark";
}

interface ConfigState {
  config: AppConfig;
  revision: string;
  warnings: string[];
  platform: PlatformInfo;
  shells: ShellInfo[];
  resolvedTheme: "dark" | "light";
  loaded: boolean;
  bootstrap: () => Promise<void>;
  applyConfigResponse: (res: ConfigResponse) => void;
  saveConfig: (next: AppConfig) => Promise<ConfigResponse>;
  setResolvedTheme: (theme: "dark" | "light") => void;
}

export const useConfigStore = create<ConfigState>((set, get) => ({
  config: DEFAULT_CONFIG,
  revision: "",
  warnings: [],
  platform: DEFAULT_PLATFORM,
  shells: [],
  resolvedTheme: resolveTheme("system"),
  loaded: false,

  bootstrap: async () => {
    try {
      const [platform, cfg, shells] = await Promise.all([
        getPlatformInfo(),
        getConfig(),
        detectShells().catch(() => []),
      ]);
      set({
        platform,
        config: cfg.config,
        revision: cfg.revision,
        warnings: cfg.warnings,
        shells,
        resolvedTheme: resolveTheme(cfg.config.appearance.theme),
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },

  applyConfigResponse: (res) => {
    set({
      config: res.config,
      revision: res.revision,
      warnings: res.warnings,
      resolvedTheme: resolveTheme(res.config.appearance.theme),
    });
  },

  saveConfig: async (next) => {
    const res = await updateConfig(next, get().revision || undefined);
    get().applyConfigResponse(res);
    return res;
  },

  setResolvedTheme: (resolvedTheme) => set({ resolvedTheme }),
}));
