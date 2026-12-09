import type { EnvironmentId, SourceControlSignInPrompt } from "@t3tools/contracts";
import {
  readHostCredentialSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import { describeRequestFailure } from "@t3tools/client-runtime/errors";
import * as Cause from "effect/Cause";
import { CheckIcon, ExternalLinkIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { FleetAppIcon } from "~/components/FleetAppIcon";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { VersionControlErrorDetail } from "../VersionControlErrorDetail";
import {
  presentVersionControlError,
  type VersionControlErrorToastPresentation,
} from "../versionControlError.logic";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

type SignInState =
  | { readonly status: "idle" }
  | { readonly status: "starting" }
  | { readonly status: "waiting"; readonly prompt: SourceControlSignInPrompt }
  | {
      readonly status: "failed";
      readonly failure: VersionControlErrorToastPresentation;
    };

const failureOf = (cause: Cause.Cause<unknown>): VersionControlErrorToastPresentation =>
  presentVersionControlError(describeRequestFailure(cause), "登录");

const expiryTime = (expiresAt: number) =>
  new Date(expiresAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <InlineButton render={<a href={props.href} target="_blank" rel="noreferrer noopener" />}>
      {props.children}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

function AppMark(props: { readonly signedIn: boolean }) {
  return (
    <div className="relative size-10 shrink-0">
      <FleetAppIcon className="size-full" />
      {props.signedIn ? (
        <span className="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full bg-success text-white ring-2 ring-card">
          <CheckIcon aria-hidden className="size-2.5" strokeWidth={3} />
        </span>
      ) : null}
    </div>
  );
}

/** The device code, one cell per character, as GitHub prints it. */
function DeviceCode(props: { readonly code: string }) {
  return (
    <div className="flex items-center gap-1 font-mono text-lg font-medium">
      <span className="sr-only">{props.code}</span>
      {Array.from(props.code, (char, index) =>
        char === "-" ? (
          <span key={index} aria-hidden className="px-0.5 text-muted-foreground">
            –
          </span>
        ) : (
          <span
            key={index}
            aria-hidden
            className="grid h-10 w-8 place-items-center rounded-md border border-border bg-background shadow-xs"
          >
            {char}
          </span>
        ),
      )}
    </div>
  );
}

export function SourceControlAppSignInSettings({
  environmentId,
  definition,
  appSignIn,
  account,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  /** The login discovery reports, which is the signed-in account when no token overrides it. */
  readonly account: string | null;
  readonly onChanged: () => void;
}) {
  const host = appSignIn.hosts[0] ?? "";
  const { signIns, tokens } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const signedIn = (signIns[host] ?? "").length > 0;
  const token = tokens[host];
  // A token read from a secret provider overrides the sign-in like a saved one.
  const tokenOverrides = typeof token === "string" ? token.length > 0 : token !== undefined;
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(environmentId),
  );
  const start = useAtomCommand(sourceControlEnvironment.startSignIn, { reportFailure: false });
  const wait = useAtomCommand(sourceControlEnvironment.waitForSignIn, { reportFailure: false });
  const cancel = useAtomCommand(sourceControlEnvironment.cancelSignIn, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `退出 ${appSignIn.appName} 登录`,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: "sign-in code",
  });
  const [state, setState] = useState<SignInState>({ status: "idle" });

  const signIn = async () => {
    setState({ status: "starting" });
    const input = { provider: definition.kind, host };
    const started = await start({ environmentId, input });
    if (started._tag !== "Success") {
      setState({ status: "failed", failure: failureOf(started.cause) });
      return;
    }
    const prompt = started.value;
    setState({ status: "waiting", prompt });
    const finished = await wait({ environmentId, input });
    // A newer attempt, a cancel, or a sign-out owns the state by now.
    setState((current) => {
      if (current.status !== "waiting" || current.prompt !== prompt) return current;
      return finished._tag === "Success"
        ? { status: "idle" }
        : { status: "failed", failure: failureOf(finished.cause) };
    });
    if (finished._tag === "Success") onChanged();
  };

  const signOut = async () => {
    setState({ status: "idle" });
    const result = await updateSettings({
      environmentId,
      // Send the whole map; other hosts' redaction markers preserve their sessions.
      input: {
        patch: {
          sourceControlHosts: { [definition.kind]: { signIns: { ...signIns, [host]: "" } } },
        },
      },
    });
    if (result._tag === "Success") onChanged();
  };

  const waiting = !signedIn && state.status === "waiting" ? state.prompt : null;

  let subtitle: ReactNode;
  let action: ReactNode;
  if (signedIn) {
    subtitle =
      account !== null && !tokenOverrides ? (
        <span className="flex min-w-0 items-center gap-1">
          已登录账户
          <RedactedSensitiveText
            value={account}
            ariaLabel="已登录的 GitHub 账户"
            revealTooltip="显示账户"
            hideTooltip="隐藏账户"
          />
        </span>
      ) : tokenOverrides ? (
        "已登录，但只要下方保存的 token 可读取，就会优先使用该 token。"
      ) : (
        "已登录"
      );
    action = (
      <Button size="xs" variant="secondary" disabled={!canSignIn} onClick={() => void signOut()}>
        退出登录
      </Button>
    );
  } else if (waiting !== null) {
    subtitle = "在 GitHub 上授权此应用以完成登录。";
    action = (
      <Button
        size="xs"
        variant="ghost"
        onClick={() => {
          setState({ status: "idle" });
          void cancel({ environmentId, input: { provider: definition.kind, host } });
        }}
      >
        取消
      </Button>
    );
  } else {
    subtitle = "GitHub API 请求额度远高于个人 token 或 gh 登录。";
    action = (
      <Button
        size="xs"
        disabled={!canSignIn || state.status === "starting"}
        onClick={() => void signIn()}
      >
        {state.status === "starting" ? <Spinner /> : null}
        {state.status === "failed" ? "重试" : "使用 GitHub 登录"}
      </Button>
    );
  }

  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border bg-card",
        state.status === "failed" && !signedIn ? "border-destructive/40" : "border-border",
      )}
    >
      <div className="flex items-center gap-3 p-3">
        <AppMark signedIn={signedIn} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-row font-medium text-foreground">{appSignIn.appName}</p>
          <div className="text-xs text-muted-foreground">{subtitle}</div>
        </div>
        <div className="shrink-0">{action}</div>
      </div>

      {waiting !== null ? (
        <div className="grid gap-4 border-t border-border bg-muted/40 px-3 py-4 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-6">
          <div className="flex items-center gap-2">
            <DeviceCode code={waiting.userCode} />
            <Button
              size="xs"
              icon
              variant="ghost"
              aria-label="复制代码"
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          </div>
          <div className="grid gap-2 sm:justify-items-end">
            <Button
              size="sm"
              render={
                <a href={waiting.verificationUri} target="_blank" rel="noreferrer noopener" />
              }
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              复制验证码并打开 GitHub
              <ExternalLinkIcon aria-hidden className="size-3.5" />
            </Button>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-warning" />
              等待批准 · 验证码到期时间 {expiryTime(waiting.expiresAt)}
            </p>
          </div>
        </div>
      ) : null}

      {signedIn ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">可访问已安装此应用的账户和组织中的仓库。</span>
          <ExternalLink href={appSignIn.installUrl}>为组织安装</ExternalLink>
          <ExternalLink href={appSignIn.revokeUrl}>在 GitHub 上管理</ExternalLink>
        </div>
      ) : null}

      {state.status === "failed" && !signedIn ? (
        <div
          role="alert"
          className="space-y-0.5 border-t border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <p className="font-medium">{state.failure.title}</p>
          <p>{state.failure.description}</p>
          <VersionControlErrorDetail error={state.failure} />
        </div>
      ) : null}
    </div>
  );
}
