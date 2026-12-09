import { SettingsGroup } from "./SettingsGroup";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { usePrimaryEnvironmentId, usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { InfoIcon, Undo2Icon } from "lucide-react";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { createContext, type ComponentPropsWithoutRef, type ReactNode, useContext } from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettingsAvailable,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeSentence } from "./SettingsScopeSentence";
import {
  isProjectScopedSettingKey,
  listProjectOverrides,
  type ProjectOverrideEntry,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  type ScopedSettingSource,
} from "./scopedSettings";
import { useClearProjectOverrides, useClearScopedSettings } from "./useScopedSettings";
import {
  SettingInheritance,
  type SettingInheritanceState,
  type SettingOverridingProject,
} from "./SettingInheritance";

const EMPTY_SETTING_KEYS: readonly (keyof ServerSettings)[] = [];

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsTargetHighlight?: boolean;
    fromSettingsIndex?: boolean;
  }
}

interface SettingsSearchTargetContextValue {
  readonly targetId: string | null;
  readonly highlightTarget: boolean;
  readonly onTargetHandled: () => void;
}

const SettingsPageContainerNestedContext = createContext(false);

const noop = () => undefined;
const SettingsSearchTargetContext = createContext<SettingsSearchTargetContextValue>({
  targetId: null,
  highlightTarget: true,
  onTargetHandled: noop,
});

function SettingsSearchTargetProvider({
  targetId,
  highlightTarget = true,
  onTargetHandled = noop,
  children,
}: {
  targetId: string | null;
  highlightTarget?: boolean;
  onTargetHandled?: () => void;
  children: ReactNode;
}) {
  const value = { targetId, highlightTarget, onTargetHandled };
  return <SettingsSearchTargetContext value={value}>{children}</SettingsSearchTargetContext>;
}

let pendingTargetScroll: AbortController | undefined;

function scrollAndFocusSettingsTarget(target: HTMLElement, highlight = true): void {
  pendingTargetScroll?.abort();
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const markedScrollTarget =
    typeof target.querySelector === "function"
      ? target.querySelector<HTMLElement>(":scope > [data-settings-scroll-target]")
      : null;
  const scrollTarget =
    markedScrollTarget ??
    (target.tagName === "SECTION" && target.firstElementChild
      ? (target.firstElementChild as HTMLElement)
      : target);

  const scroll = () =>
    scrollTarget.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "center",
    });
  scroll();
  const panel = target.parentElement?.closest<HTMLElement>(
    '[data-slot="collapsible-panel"][data-open]',
  );
  const heightTransition = () =>
    panel
      ?.getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === "height",
      );
  if (panel && (panel.hasAttribute("data-starting-style") || heightTransition())) {
    const controller = new AbortController();
    pendingTargetScroll = controller;
    const { signal } = controller;
    const finishScroll = () => {
      if (signal.aborted) return;
      controller.abort();
      if (
        panel.hasAttribute("data-open") &&
        target.isConnected &&
        document.activeElement === target
      ) {
        scroll();
      }
    };
    const waitForHeight = () => {
      const transition = heightTransition();
      if (transition) {
        void transition.finished.then(finishScroll, () => controller.abort());
      } else {
        finishScroll();
      }
    };
    // Base UI clears the starting style before the height transition finishes.
    if (panel.hasAttribute("data-starting-style")) {
      const observer = new MutationObserver(() => {
        if (!panel.hasAttribute("data-starting-style")) {
          observer.disconnect();
          waitForHeight();
        }
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["data-starting-style"] });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    } else {
      waitForHeight();
    }
    target.addEventListener("blur", () => controller.abort(), { once: true, signal });
  }
  target.focus({ preventScroll: true });
  target.classList.remove("settings-search-target-pulse");
  if (!highlight) return;
  void target.offsetWidth;
  target.classList.add("settings-search-target-pulse");
  target.addEventListener("blur", () => target.classList.remove("settings-search-target-pulse"), {
    once: true,
  });
}

export function useSettingsSearchTargetId(): string | null {
  return useContext(SettingsSearchTargetContext).targetId;
}

export function useSettingsSearchTarget<T extends HTMLElement>(id: string | undefined) {
  const { targetId, highlightTarget, onTargetHandled } = useContext(SettingsSearchTargetContext);
  const isSearchTarget = id !== undefined && id === targetId;
  const targetRef = (target: T | null) => {
    if (target && isSearchTarget) {
      scrollAndFocusSettingsTarget(target, highlightTarget);
      onTargetHandled();
    }
  };

  return targetRef;
}

export function SettingsSearchTarget({
  children,
  // `searchableSetting` names the target for search; as an HTML title it shows a native tooltip.
  title: _searchTitle,
  ...targetProps
}: ComponentPropsWithoutRef<"div">) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(targetProps.id);
  return (
    <div {...targetProps} ref={targetRef} tabIndex={targetProps.id ? -1 : targetProps.tabIndex}>
      {children}
    </div>
  );
}

// Settings pickers reuse composer controls but match the bordered selects beside them.
export const SETTINGS_PICKER_TRIGGER_CLASSNAME =
  "min-w-0 max-w-none shrink-0 border-input bg-background font-normal text-foreground shadow-xs/5 hover:bg-accent/50 dark:bg-input/32 [&_svg[data-composer-control-chevron]]:stroke-[1.75] [&_svg[data-composer-control-chevron]]:opacity-70";

export function PolicyTooltip({ children }: { readonly children: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button size="xs" icon variant="muted" aria-label="后台策略详情">
            <InfoIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">{children}</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsSectionHeader({
  as: Heading = "h2",
  title,
  icon,
  titleAction,
  headerAction,
  className,
}: {
  as?: "h2" | "h3";
  title: ReactNode;
  icon?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-settings-scroll-target
      className={cn(
        "flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1">
        <Heading className="flex min-h-6 min-w-0 items-center gap-2 text-dialog-title font-medium text-foreground">
          {icon}
          <span className="min-w-0 wrap-break-word">{title}</span>
        </Heading>
        {titleAction}
      </div>
      {headerAction ? (
        <div className="ms-auto flex min-h-6 min-w-6 shrink-0 items-center justify-end">
          {headerAction}
        </div>
      ) : null}
    </div>
  );
}

export function SettingsSection({
  title,
  hideTitle = false,
  icon,
  titleAction,
  headerAction,
  variant = "grouped",
  children,
  className,
  ...sectionProps
}: ComponentPropsWithoutRef<"section"> & {
  title: string;
  hideTitle?: boolean;
  icon?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  variant?: "grouped" | "plain";
  children: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(sectionProps.id);

  return (
    <section
      {...sectionProps}
      ref={targetRef}
      tabIndex={sectionProps.id ? -1 : sectionProps.tabIndex}
      className={cn(!hideTitle && "space-y-1.5", className)}
    >
      {hideTitle ? (
        <h2 className="sr-only">{title}</h2>
      ) : (
        <SettingsSectionHeader
          title={title}
          icon={icon}
          titleAction={titleAction}
          headerAction={headerAction}
        />
      )}
      <SettingsGroup data-settings-scroll-target={hideTitle ? "" : undefined} variant={variant}>
        {children}
      </SettingsGroup>
    </section>
  );
}

export function SettingsUnavailableGroup({
  children,
  message,
}: {
  children: ReactNode;
  message?: ReactNode;
}) {
  if (message === undefined) return children;

  return (
    <div className="border-border/60 bg-muted/20 py-1.5">
      <div className="flex items-start gap-2 px-3 py-2 text-xs leading-relaxed text-muted-foreground sm:px-4">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <p>{message}</p>
      </div>
      <div className="[&_h3]:opacity-64 [&_p]:opacity-64">{children}</div>
    </div>
  );
}

function projectOverrides(
  context: ReturnType<typeof useOptionalSettingsScope>,
  scopedKeys: ReadonlyArray<keyof ServerSettings>,
): SettingOverridingProject[] {
  if (context === null || scopedKeys.length === 0) return [];
  return listProjectOverrides(context.connectedEnvironments, scopedKeys).flatMap((entry) => {
    const group = context.groups.find((candidate) =>
      candidate.memberProjects.some(
        (member) => member.environmentId === entry.environmentId && member.id === entry.projectId,
      ),
    );
    if (!group) return [];
    return [
      {
        ...entry,
        label: group.displayName,
        open: () =>
          context.selectScope({
            project: group.projectKey,
            ...(context.search.machine ? { machine: context.search.machine } : {}),
          }),
      },
    ];
  });
}

export function SettingsRow({
  title,
  description,
  status,
  resetAction,
  onResetOverride,
  control,
  serverScoped = false,
  settingKeys = EMPTY_SETTING_KEYS,
  source: sourceOverride,
  mixed: mixedOverride,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  onResetOverride?: () => void;
  control?: ReactNode;
  serverScoped?: boolean;
  settingKeys?: readonly (keyof ServerSettings)[];
  source?: ScopedSettingSource;
  mixed?: boolean;
}) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(rowProps.id);
  const primarySettingsAvailable = usePrimarySettingsAvailable();
  const context = useOptionalSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryCanWrite = useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const writableIds = useEnvironmentsWithScope(
    context?.connectedEnvironments ?? [],
    AuthSettingsWriteScope,
  );
  const canWriteSettings = context
    ? context.connectedEnvironments.length > 0 &&
      context.connectedEnvironments.every((target) => writableIds.has(target.environmentId))
    : primaryCanWrite;
  const clearOverrides = useClearScopedSettings();
  const clearProjectOverrides = useClearProjectOverrides();
  const isProjectScope =
    context !== null && (context.scope.kind === "project" || context.scope.kind === "checkout");
  const scopedKeys = settingKeys.filter(isProjectScopedSettingKey);
  const environmentWide = isProjectScope && serverScoped && scopedKeys.length === 0;
  const mixed =
    mixedOverride ?? (context !== null && scopedSettingsAreMixed(context.targets, settingKeys));
  const source =
    sourceOverride ??
    (context && isProjectScope ? scopedSettingsSource(context.targets, scopedKeys) : null);
  const unavailable =
    serverScoped &&
    (!canWriteSettings ||
      !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable));
  const inheritedFrom =
    source === "environment" && context?.scope.environmentIds.length === 1
      ? (context.environments.find(
          (environment) => environment.environmentId === context.scope.environmentIds[0],
        )?.label ?? "environment")
      : "environment";
  const environmentSettingsById = new Map(
    (context?.connectedEnvironments ?? []).flatMap((environment) =>
      environment.serverConfig
        ? [[environment.environmentId, environment.serverConfig.settings] as const]
        : [],
    ),
  );
  const overridingProjects = isProjectScope ? [] : projectOverrides(context, scopedKeys);
  const renderedReset = unavailable ? null : isProjectScope && scopedKeys.length > 0 ? (
    source === "project" || source === "mixed" ? (
      <SettingResetButton
        label={typeof title === "string" ? title : "覆盖设置"}
        tooltip="恢复为继承的值"
        onClick={() => (onResetOverride ? onResetOverride() : clearOverrides(scopedKeys))}
      />
    ) : null
  ) : (
    resetAction
  );
  // One element shape whether or not the control is locked: swapping wrappers would remount the
  // control and drop a draft typed before the connection went away.
  const lockMessage = unavailable
    ? !canWriteSettings
      ? `此连接没有权限更改 ${
          context
            ? context.connectedEnvironments
                .filter((target) => !writableIds.has(target.environmentId))
                .map((target) => target.label)
                .join(", ") || "所选电脑"
            : (primaryEnvironment?.label ?? "主电脑")
        } 的设置。`
      : context
        ? "请重新连接所选电脑以修改此设置。"
        : PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE
    : environmentWide
      ? "这是电脑级设置，请先选择一台电脑再修改。"
      : null;
  const renderedControl = control ? (
    <Tooltip disabled={lockMessage === null}>
      <TooltipTrigger
        render={
          <span
            tabIndex={lockMessage === null ? undefined : 0}
            className={
              lockMessage === null
                ? "contents"
                : "flex w-full items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[32rem]/settings-row:w-auto"
            }
          />
        }
      >
        <div
          inert={lockMessage !== null}
          className={
            lockMessage === null
              ? "contents"
              : "flex w-full items-center gap-2 opacity-50 @min-[32rem]/settings-row:w-auto"
          }
        >
          {control}
        </div>
      </TooltipTrigger>
      <TooltipPopup side="top">{lockMessage}</TooltipPopup>
    </Tooltip>
  ) : null;
  const customized =
    context !== null &&
    settingKeys.some((key) =>
      context.targets.some((candidate) => {
        const environmentSettings = environmentSettingsById.get(candidate.environmentId);
        return (
          environmentSettings !== undefined &&
          !Equal.equals(environmentSettings[key], DEFAULT_SERVER_SETTINGS[key])
        );
      }),
    );
  const inheritance: { state: SettingInheritanceState; summary: string } = mixed
    ? { state: "mixed", summary: "所选电脑之间多项不同" }
    : source === "project"
      ? { state: "overridden", summary: "已为此项目覆盖" }
      : source === "t3.json"
        ? { state: "inherited", summary: "继承自仓库的 t3.json" }
        : source === "environment" && scopedKeys.length > 0
          ? { state: "inherited", summary: `继承自 ${inheritedFrom}` }
          : customized
            ? { state: "environment", summary: "在电脑上设置" }
            : { state: "default", summary: "内置默认值" };
  const renderedInheritance =
    context && serverScoped && settingKeys.length > 0 ? (
      <SettingInheritance
        state={inheritance.state}
        summary={inheritance.summary}
        targets={context.targets}
        environments={context.connectedEnvironments}
        keys={settingKeys}
        overridingProjects={overridingProjects}
        {...(canWriteSettings
          ? {
              onClearOverrides: (entries: readonly ProjectOverrideEntry[]) =>
                clearProjectOverrides(entries, scopedKeys),
            }
          : {})}
      />
    ) : null;
  const renderedStatus = status;

  return (
    <div
      {...rowProps}
      ref={targetRef}
      tabIndex={rowProps.id ? -1 : rowProps.tabIndex}
      data-slot="settings-row"
      className={cn(
        "group/settings-row @container/settings-row rounded-xl px-3 sm:px-4 aria-disabled:opacity-64 aria-disabled:[&_*]:text-muted-foreground",
        children ? "pt-2.5 pb-1" : "py-2.5",
        className,
      )}
    >
      <div className="flex flex-col gap-2 has-[[data-slot=switch]]:grid has-[[data-slot=switch]]:grid-cols-[minmax(0,1fr)_auto] has-[[data-slot=switch]]:items-center has-[[data-slot=switch]]:gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-6">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="text-row font-medium text-foreground">{title}</h3>
            {renderedInheritance ? (
              <span
                className={cn(
                  "inline-flex h-5 w-5 shrink-0 items-center justify-center",
                  // Values set right here explain nothing new, so their marker waits for hover or focus.
                  (inheritance.state === "default" || inheritance.state === "environment") &&
                    overridingProjects.length === 0 &&
                    "opacity-0 group-hover/settings-row:opacity-100 has-focus-visible:opacity-100 has-data-popup-open:opacity-100",
                )}
              >
                {renderedInheritance}
              </span>
            ) : null}
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
              {renderedReset}
            </span>
          </div>
          {description ? (
            <p className="max-w-2xl text-pretty text-meta text-muted-foreground">{description}</p>
          ) : null}
          {renderedStatus ? (
            <div className="pt-0.5 text-meta text-muted-foreground">{renderedStatus}</div>
          ) : null}
        </div>
        {renderedControl ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:min-w-40">
            {renderedControl}
          </div>
        ) : null}
      </div>
      {children ? (
        <div inert={unavailable} className={unavailable ? "opacity-50" : "contents"}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function SettingResetButton({
  label,
  tooltip = "恢复默认值",
  disabled = false,
  onClick,
}: {
  label: string;
  tooltip?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="xs"
            icon
            variant="muted"
            aria-label={`将 ${label} 恢复为默认值`}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsPageContainer({
  children,
  className,
  width = "readable",
  searchTargetFallbacks,
}: {
  children: ReactNode;
  className?: string;
  width?: WorkspacePageWidth;
  searchTargetFallbacks?: Readonly<Record<string, string | undefined>>;
}) {
  const nested = useContext(SettingsPageContainerNestedContext);
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const highlightTarget = useLocation({
    select: (location) => location.state.settingsTargetHighlight !== false,
  });
  const targetId = hash.replace(/^#/, "") || null;
  const clearTargetHash = () => {
    void navigate({
      hash: "",
      search: true,
      replace: true,
      resetScroll: false,
      hashScrollIntoView: false,
      state: (prev) => ({ ...prev, settingsTargetHighlight: true }),
    });
  };

  return (
    <SettingsSearchTargetProvider
      targetId={targetId === null ? null : (searchTargetFallbacks?.[targetId] ?? targetId)}
      highlightTarget={highlightTarget}
      onTargetHandled={clearTargetHash}
    >
      {nested ? (
        <div className={cn("flex flex-col gap-5 sm:gap-6", className)}>{children}</div>
      ) : (
        <div
          className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
          data-settings-page-scroll
        >
          <WorkspacePageContainer
            width={width}
            className={cn("gap-5 px-3.5 pt-3.5 pb-8 sm:gap-6 sm:px-5 sm:pt-4 sm:pb-10", className)}
          >
            <SettingsScopeSentence />
            <SettingsPageContainerNestedContext value={true}>
              {children}
            </SettingsPageContainerNestedContext>
          </WorkspacePageContainer>
        </div>
      )}
    </SettingsSearchTargetProvider>
  );
}

/**
 * While a computer is away its panels stay mounted but hidden under the notice, so a draft typed
 * before the drop survives the reconnect. Used by every page that shows a picked computer's settings.
 */
export function SettingsDisconnectedHold({
  notice,
  children,
}: {
  readonly notice: ReactNode | null;
  readonly children: ReactNode;
}) {
  return (
    <>
      {notice}
      <div hidden={notice !== null} className={notice !== null ? undefined : "contents"}>
        {children}
      </div>
    </>
  );
}

/** Environment panels on a merged page show a connect notice; the rest of the page stays usable. */
export function SettingsEnvironmentScopeGate({ children }: { readonly children: ReactNode }) {
  const scope = useOptionalSettingsScope();
  if (scope === null) return children;
  if (scope.scope.kind === "unavailable") {
    return <p className="text-sm text-muted-foreground">{scope.scope.message}</p>;
  }
  const disconnected =
    scope.scope.kind === "environment" && scope.connectedEnvironments.length === 0;
  return (
    <SettingsDisconnectedHold
      notice={
        disconnected ? (
          <p className="text-sm text-muted-foreground">
            重新连接 {scope.scope.label}，才能改它的设置。
          </p>
        ) : null
      }
    >
      {children}
    </SettingsDisconnectedHold>
  );
}

export function scrollToSettingsTarget(
  targetId: string,
  { highlight = true }: { readonly highlight?: boolean } = {},
): boolean {
  const target = document.getElementById(targetId);
  if (!target) return false;
  scrollAndFocusSettingsTarget(target, highlight);
  return true;
}
