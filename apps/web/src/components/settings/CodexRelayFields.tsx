import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { AlertTriangleIcon, CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useState, type ClipboardEvent } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { DraftInput, DraftTextarea } from "../ui/draft-input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { RELAY_PRESETS } from "./codexRelayPresets";
import {
  applyRelayPaste,
  describeRelayCheck,
  makeRelayHeaderRow,
  relayFromDraft,
  setRelayHeaderSensitive,
  shouldRefreshModelsAfterTest,
  type RelayCheckPresentation,
  type RelayFormDraft,
  type RelayFormError,
  type RelayHeaderRow,
  type RelayProtocol,
} from "./codexRelayForm.logic";
import { SecretInput } from "./SecretInput";
import { SecretSettingsControl, type ProviderSettingsFieldModel } from "./ProviderSettingsForm";
import { SettingsRow } from "./settingsLayout";

const API_KEY_FIELD: ProviderSettingsFieldModel = {
  key: "apiKey",
  control: "password",
  label: "密钥",
  clearWhenEmpty: "omit",
  secret: true,
  acceptsSecretReference: true,
};

type TestState =
  | { readonly status: "testing"; readonly key: string }
  | { readonly status: "done"; readonly key: string; readonly shown: RelayCheckPresentation }
  | { readonly status: "failed"; readonly key: string; readonly detail: string };

const TEST_UNAVAILABLE_DETAIL = "无法测试：没有已保存的密钥或请求头值可用，请重新填写后再试。";

function RelayTestRow({
  environmentId,
  draft,
  instanceId,
  protocol,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly draft: RelayFormDraft;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly protocol: RelayProtocol;
  readonly disabled: boolean;
}) {
  const canTestCodex = useAtomValue(serverEnvironment.testCodexRelay.permissionAtom(environmentId));
  const canTestClaude = useAtomValue(
    serverEnvironment.testClaudeRelay.permissionAtom(environmentId),
  );
  const canTest = protocol === "anthropic" ? canTestClaude : canTestCodex;
  const testCodexRelay = useAtomCommand(serverEnvironment.testCodexRelay);
  const testClaudeRelay = useAtomCommand(serverEnvironment.testClaudeRelay);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [state, setState] = useState<TestState | null>(null);
  const [attempted, setAttempted] = useState(false);
  const built = relayFromDraft(draft, protocol);
  // A result belongs to the values it tested; editing the form hides it.
  const key = JSON.stringify([instanceId, built.ok ? built.relay : null]);
  const current = state?.key === key ? state : null;
  const testing = current?.status === "testing";

  const run = async () => {
    setAttempted(true);
    if (!built.ok) return;
    setState({ status: "testing", key });
    const input = { ...(instanceId === undefined ? {} : { instanceId }), relay: built.relay };
    // Only a Codex relay carries headers, and only its endpoint takes them.
    const response =
      "headers" in built.relay
        ? await testCodexRelay({ environmentId, input: { ...input, relay: built.relay } })
        : await testClaudeRelay({ environmentId, input: { ...input, relay: built.relay } });
    if (response._tag === "Success" && shouldRefreshModelsAfterTest(response.value, instanceId)) {
      // The picker reads the instance's model list from the server; nothing here waits on it.
      void refreshProviders({ environmentId, input: { instanceId } });
    }
    setState(
      response._tag === "Success"
        ? { status: "done", key, shown: describeRelayCheck(response.value, protocol) }
        : { status: "failed", key, detail: TEST_UNAVAILABLE_DETAIL },
    );
  };

  return (
    <SettingsRow
      title="测试"
      description="向接口发一个空请求，不消耗额度。测试的是表单里现在的值，不必先保存。"
      status={
        current?.status === "done" ? (
          <span
            role="status"
            className={current.shown.tone === "ok" ? "text-success-foreground" : "text-destructive"}
          >
            {current.shown.title}：{current.shown.detail}
          </span>
        ) : current?.status === "failed" ? (
          <span role="status" className="text-destructive">
            {current.detail}
          </span>
        ) : !built.ok && attempted ? (
          <span role="status" className="text-destructive">
            {built.error}
          </span>
        ) : undefined
      }
      control={
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={disabled || !canTest || testing}
          onClick={() => void run()}
        >
          {testing ? (
            <Spinner />
          ) : current?.status === "done" ? (
            current.shown.tone === "ok" ? (
              <CheckIcon />
            ) : (
              <AlertTriangleIcon />
            )
          ) : null}
          {testing ? "正在测试…" : "测试"}
        </Button>
      }
    />
  );
}

function RelayHeaderEditor({
  row,
  index,
  onChange,
  onRemove,
}: {
  readonly row: RelayHeaderRow;
  readonly index: number;
  readonly onChange: (next: RelayHeaderRow) => void;
  readonly onRemove: () => void;
}) {
  const label = `请求头 ${index + 1}`;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <DraftInput
        size="sm"
        font="mono"
        className="min-w-0 flex-1 basis-32"
        value={row.name}
        placeholder="名称"
        onCommit={(name) => onChange({ ...row, name })}
        aria-label={`${label} 名称`}
        spellCheck={false}
      />
      {row.sensitive ? (
        <SecretInput
          size="sm"
          className="min-w-0 flex-1 basis-40"
          configured={row.value !== ""}
          value=""
          onCommit={(value) => onChange({ ...row, value })}
          aria-label={`${label} 值`}
        />
      ) : (
        <DraftInput
          size="sm"
          font="mono"
          className="min-w-0 flex-1 basis-40"
          value={row.value}
          placeholder="值"
          onCommit={(value) => onChange({ ...row, value })}
          aria-label={`${label} 值`}
          spellCheck={false}
        />
      )}
      <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Switch
          checked={row.sensitive}
          onCheckedChange={(checked) => onChange(setRelayHeaderSensitive(row, Boolean(checked)))}
          aria-label={`${label} 敏感`}
        />
        敏感
      </label>
      <Button
        type="button"
        size="xs"
        icon
        variant="danger-ghost"
        onClick={onRemove}
        aria-label={`移除${label}`}
      >
        <XIcon />
      </Button>
    </div>
  );
}

/** The fields of a Codex instance that talks to an OpenAI-compatible endpoint, plus its test. */
export function CodexRelayFields({
  protocol = "openai",
  environmentId,
  idPrefix,
  draft,
  onChange,
  instanceId,
  models,
  readOnly = false,
  formError,
}: {
  /** Claude Code's endpoint speaks the Anthropic API and takes no extra headers; Codex's speaks OpenAI's. */
  readonly protocol?: RelayProtocol;
  readonly environmentId: EnvironmentId;
  readonly idPrefix: string;
  readonly draft: RelayFormDraft;
  readonly onChange: (next: RelayFormDraft) => void;
  /** The saved instance whose stored credentials back any placeholder in `draft`. */
  readonly instanceId?: ProviderInstanceId | undefined;
  /** Manually entered model names, when this form is where they are edited. */
  readonly models?: { readonly text: string; readonly onChange: (text: string) => void };
  readonly readOnly?: boolean;
  readonly formError?: RelayFormError | null | undefined;
}) {
  const updateHeader = (id: string, next: RelayHeaderRow) =>
    onChange({
      ...draft,
      headers: draft.headers.map((row) => (row.id === id ? next : row)),
    });
  const fillFromPaste = (event: ClipboardEvent<HTMLElement>) => {
    if (readOnly) return;
    const next = applyRelayPaste(draft, event.clipboardData.getData("text"));
    if (next === null) return;
    event.preventDefault();
    onChange(next);
    // The focused input keeps its own draft until it blurs, so leave it to show the filled value.
    if (event.target instanceof HTMLElement) event.target.blur();
  };
  return (
    <>
      {/* The presets are addresses that serve the Responses protocol; Claude Code needs the Messages one. */}
      {instanceId === undefined && !readOnly && protocol === "openai" ? (
        <SettingsRow
          title="常用地址"
          description="点一下填入接口地址，密钥仍要自己填。也可以把“地址 + 密钥”整段粘进下面任一框，会自动拆开。"
        >
          <div className="mt-3 flex min-w-0 flex-wrap gap-1.5 pb-2">
            {RELAY_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => onChange({ ...draft, baseUrl: preset.baseUrl })}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </SettingsRow>
      ) : null}
      <SettingsRow
        title={<label htmlFor={`${idPrefix}-base-url`}>接口地址</label>}
        description={
          <span id={`${idPrefix}-base-url-description`}>
            {protocol === "anthropic"
              ? "Anthropic 兼容接口的地址，通常不带 /v1。"
              : "OpenAI 兼容接口的地址，通常以 /v1 结尾。"}
          </span>
        }
        status={
          formError?.field === "address" ? (
            <span role="alert" className="text-destructive">
              {formError.error}
            </span>
          ) : undefined
        }
        control={
          <DraftInput
            id={`${idPrefix}-base-url`}
            aria-describedby={`${idPrefix}-base-url-description`}
            size="sm"
            font="mono"
            className="w-full max-w-full @min-[32rem]/settings-row:w-80"
            value={draft.baseUrl}
            placeholder={
              protocol === "anthropic"
                ? "https://relay.example.com"
                : "https://relay.example.com/v1"
            }
            disabled={readOnly}
            aria-invalid={formError?.field === "address" ? true : undefined}
            onCommit={(baseUrl) =>
              // The key named by a variable was imported for the old address; a new one asks for its own key.
              onChange({
                ...draft,
                baseUrl,
                ...(baseUrl.trim() === draft.baseUrl.trim() ? {} : { apiKeyEnv: undefined }),
              })
            }
            onPaste={fillFromPaste}
            spellCheck={false}
          />
        }
      />
      <SettingsRow
        title="密钥"
        description={
          protocol === "anthropic"
            ? "必填。保存在这台电脑上，不会再显示。"
            : draft.apiKeyEnv !== undefined
              ? `现在使用这台电脑上的环境变量 ${draft.apiKeyEnv}。填写后改用这里的密钥；保存在这台电脑上，不会再显示。`
              : "可留空，本机代理通常不需要。保存在这台电脑上，不会再显示。"
        }
        status={
          formError?.field === "apiKey" ? (
            <span role="alert" className="text-destructive">
              {formError.error}
            </span>
          ) : undefined
        }
        control={
          <div className="contents" onPaste={fillFromPaste}>
            <SecretSettingsControl
              field={API_KEY_FIELD}
              value={{ apiKey: draft.apiKey }}
              inputId={`${idPrefix}-api-key`}
              descriptionId={undefined}
              environmentId={environmentId}
              onChange={(next) =>
                onChange({
                  ...draft,
                  apiKey: (next?.apiKey ?? undefined) as RelayFormDraft["apiKey"],
                })
              }
            />
          </div>
        }
      />
      {protocol === "openai" ? (
        <SettingsRow
          title="额外请求头"
          description="随每个请求一起发送。标为敏感的值和密钥一样保存，不会再显示。"
          status={
            formError?.field === "header" ? (
              <span role="alert" className="text-destructive">
                {formError.error}
              </span>
            ) : undefined
          }
          control={
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={readOnly}
              onClick={() =>
                onChange({ ...draft, headers: [...draft.headers, makeRelayHeaderRow()] })
              }
            >
              <PlusIcon />
              添加请求头
            </Button>
          }
        >
          {draft.headers.length > 0 ? (
            <div className="mt-3 min-w-0 space-y-2 pb-2">
              {draft.headers.map((row, index) => (
                <RelayHeaderEditor
                  key={row.id}
                  row={row}
                  index={index}
                  onChange={(next) => updateHeader(row.id, next)}
                  onRemove={() =>
                    onChange({
                      ...draft,
                      headers: draft.headers.filter((entry) => entry.id !== row.id),
                    })
                  }
                />
              ))}
            </div>
          ) : null}
        </SettingsRow>
      ) : null}
      {models ? (
        <SettingsRow
          title={<label htmlFor={`${idPrefix}-models`}>手填模型</label>}
          description="接口提供的模型名，每行一个。添加后可在智能体的“模型”里继续增删。"
          control={
            <DraftTextarea
              id={`${idPrefix}-models`}
              className="w-full max-w-full @min-[32rem]/settings-row:w-[min(24rem,50cqw)]"
              value={models.text}
              placeholder="model-name"
              onCommit={(text) => models.onChange(text)}
              spellCheck={false}
            />
          }
        />
      ) : null}
      <RelayTestRow
        environmentId={environmentId}
        draft={draft}
        instanceId={instanceId}
        protocol={protocol}
        disabled={readOnly}
      />
    </>
  );
}
