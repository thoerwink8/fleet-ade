import {
  DEV_REPLAY_INSTANCE_ID,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";

export type AgentSetupState = "not_installed" | "signed_out" | "error" | "disabled";

export interface AgentSetupProvider {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string | undefined;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProvider["status"];
  readonly authStatus: ServerProvider["auth"]["status"];
  readonly availability?: string | undefined;
  readonly message?: string | undefined;
  readonly canAuthenticate?: boolean | undefined;
  readonly canInstall?: boolean | undefined;
}

export interface AgentSetupRow {
  readonly instanceId: string;
  readonly driver: string;
  readonly name: string;
  readonly state: AgentSetupState;
  readonly settingsHash: string;
  /** Installed (stopped or signed out): the rows most likely worth acting on first. */
  readonly installed: boolean;
}

export interface AgentSetupCardModel {
  readonly title: string;
  readonly rows: readonly AgentSetupRow[];
  /** Rows kept behind "more": not installed or failing, when likelier ones exist. */
  readonly moreRows: readonly AgentSetupRow[];
}

function isLikelyRow(row: AgentSetupRow): boolean {
  return row.installed && (row.state === "disabled" || row.state === "signed_out");
}

export const AGENT_SETUP_STATUS_LABEL: Readonly<Record<AgentSetupState, string>> = {
  not_installed: "没装",
  signed_out: "没登录",
  error: "出错",
  disabled: "已停用",
};

export const AGENT_SETUP_ACTION_LABEL: Readonly<Record<AgentSetupState, string>> = {
  not_installed: "去设置",
  signed_out: "去登录",
  error: "去查看",
  disabled: "去启用",
};

const DRIVER_ORDER = ["codex", "claudeAgent", "grok", "antigravity", "acpRegistry"] as const;

export function toAgentSetupProvider(provider: ServerProvider): AgentSetupProvider {
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    ...(provider.displayName ? { displayName: provider.displayName } : {}),
    enabled: provider.enabled,
    installed: provider.installed,
    status: provider.status,
    authStatus: provider.auth.status,
    ...(provider.availability ? { availability: provider.availability } : {}),
    ...(provider.message ? { message: provider.message } : {}),
    ...(provider.setup
      ? {
          canAuthenticate: provider.setup.canAuthenticate,
          canInstall: provider.setup.canInstall,
        }
      : {}),
  };
}

function isChecking(provider: AgentSetupProvider): boolean {
  if (!provider.enabled || provider.status === "disabled") return false;
  const message = provider.message ?? "";
  return message.includes("正在检查") || message.includes("还没有检查");
}

function isUsable(provider: AgentSetupProvider): boolean {
  if (isChecking(provider) || !provider.enabled || provider.status === "disabled") return false;
  if (provider.status === "error" || !provider.installed) return false;
  if (provider.availability === "unavailable") return false;
  if (provider.authStatus === "unauthenticated") return false;
  // Same bar as the composer's send check: a warning that is not signed out can still send.
  return provider.status === "ready" || provider.status === "warning";
}

function setupState(provider: AgentSetupProvider): AgentSetupState {
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (!provider.installed) return "not_installed";
  if (provider.authStatus === "unauthenticated") return "signed_out";
  return "error";
}

function settingsHash(provider: AgentSetupProvider, state: AgentSetupState): string {
  const opensSetup =
    (provider.canAuthenticate === true || provider.canInstall === true) &&
    (state === "not_installed" || state === "signed_out");
  return `provider-instance-${provider.instanceId}-${opensSetup ? "setup" : "status"}`;
}

// Agent settings always list Codex and Claude, and any agent that is on or has its own entry.
function hasSettingsRow(provider: AgentSetupProvider, configured: ReadonlySet<string>): boolean {
  if (setupState(provider) !== "disabled") return true;
  return (
    configured.has(provider.instanceId) ||
    provider.instanceId === "codex" ||
    provider.instanceId === "claudeAgent"
  );
}

function providerName(provider: AgentSetupProvider): string {
  const displayName = provider.displayName?.trim();
  if (displayName) return displayName;
  return PROVIDER_DISPLAY_NAMES[provider.driver as ProviderDriverKind] ?? provider.driver;
}

function driverRank(driver: string): number {
  const index = DRIVER_ORDER.indexOf(driver as (typeof DRIVER_ORDER)[number]);
  return index === -1 ? DRIVER_ORDER.length : index;
}

export function resolveAgentSetupCard(input: {
  readonly providers: readonly AgentSetupProvider[];
  readonly catalogKnown: boolean;
  readonly computerName: string | null;
  /** The composer already has a selected agent it can send with (Replay in dev counts). */
  readonly selectedAgentUsable?: boolean;
  /** Instances with their own entry in agent settings; a stopped agent outside it has no row to open. */
  readonly configuredInstanceIds: ReadonlySet<string>;
}): AgentSetupCardModel | null {
  if (!input.catalogKnown || input.selectedAgentUsable === true) return null;
  const real = input.providers.filter((provider) => provider.instanceId !== DEV_REPLAY_INSTANCE_ID);
  if (real.some(isUsable) || real.some(isChecking)) return null;
  const rows = real
    .filter((provider) => hasSettingsRow(provider, input.configuredInstanceIds))
    .map((provider) => {
      const state = setupState(provider);
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        name: providerName(provider),
        state,
        settingsHash: settingsHash(provider, state),
        installed: provider.installed,
      };
    })
    .sort(
      (left, right) =>
        driverRank(left.driver) - driverRank(right.driver) ||
        left.name.localeCompare(right.name, "zh"),
    );
  const likely = rows.filter(isLikelyRow);
  // With nothing likelier to put first, every row stays visible.
  const primary = likely.length > 0 ? likely : rows;
  return {
    title: input.computerName
      ? `先在「${input.computerName}」上装或登录一个智能体`
      : "先装或登录一个智能体",
    rows: primary,
    moreRows: likely.length > 0 ? rows.filter((row) => !isLikelyRow(row)) : [],
  };
}
