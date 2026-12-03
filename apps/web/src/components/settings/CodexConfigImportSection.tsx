import { useAtomValue } from "@effect/atom-react";
import type {
  CodexConfigProvider,
  EnvironmentId,
  ImportedCodexConfigProvider,
} from "@t3tools/contracts";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import {
  describeCodexConfigEntry,
  describeCodexConfigImportFailure,
} from "./codexConfigImport.logic";
import { SettingsRow } from "./settingsLayout";

type ListState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly entries: ReadonlyArray<CodexConfigProvider> }
  | { readonly status: "failed"; readonly message: string };

/**
 * Adds a compatible-endpoint agent from a provider in the Codex config on the computer the
 * server runs on. The server creates the agent and keeps the key, so nothing here ever holds it.
 */
export function CodexConfigImportSection({
  environmentId,
  instanceId,
  instanceIdError,
  displayName,
  disabled,
  onImported,
}: {
  readonly environmentId: EnvironmentId;
  /** The id the new agent will get; the dialog's identity step owns it. */
  readonly instanceId: string;
  readonly instanceIdError: string | null;
  readonly displayName: string;
  readonly disabled: boolean;
  readonly onImported: (result: ImportedCodexConfigProvider) => void;
}) {
  const canImport = useAtomValue(
    serverEnvironment.importCodexConfigProvider.permissionAtom(environmentId),
  );
  const listProviders = useAtomCommand(serverEnvironment.listCodexConfigProviders, {
    reportFailure: false,
  });
  const importProvider = useAtomCommand(serverEnvironment.importCodexConfigProvider, {
    reportFailure: false,
  });
  const [list, setList] = useState<ListState>({ status: "idle" });
  const [selected, setSelected] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  if (!canImport) return null;

  const failureMessage = (cause: Cause.Cause<unknown>) =>
    describeCodexConfigImportFailure(Option.getOrUndefined(Cause.findErrorOption(cause)));

  const read = async () => {
    setList({ status: "loading" });
    setSelected(null);
    setImportError(null);
    const result = await listProviders({ environmentId, input: {} });
    setList(
      result._tag === "Success"
        ? { status: "loaded", entries: result.value }
        : { status: "failed", message: failureMessage(result.cause) },
    );
  };

  const run = async () => {
    if (selected === null || instanceIdError !== null) return;
    setImporting(true);
    setImportError(null);
    const result = await importProvider({
      environmentId,
      input: { name: selected, instanceId: ProviderInstanceId.make(instanceId), displayName },
    });
    setImporting(false);
    if (result._tag === "Success") onImported(result.value);
    else setImportError(failureMessage(result.cause));
  };

  const entries = list.status === "loaded" ? list.entries : [];
  const selectedEntry = entries.find((entry) => entry.name === selected);
  const canRun =
    selectedEntry !== undefined &&
    describeCodexConfigEntry(selectedEntry).importable &&
    instanceIdError === null &&
    !importing &&
    !disabled;

  return (
    <SettingsRow
      title="从本机 Codex 配置导入"
      description="读取运行这个智能体的电脑上的 Codex 配置文件，原文件不会被修改。密钥只保存在那台电脑上，不会发到这个页面。"
      status={
        list.status === "failed" ? (
          <span role="alert" className="text-destructive">
            {list.message}
          </span>
        ) : undefined
      }
      control={
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={disabled || list.status === "loading" || importing}
          onClick={() => void read()}
        >
          {list.status === "loading" ? <Spinner /> : null}
          {list.status === "loaded" ? "重新读取" : "读取"}
        </Button>
      }
    >
      {list.status === "loaded" ? (
        entries.length === 0 ? (
          <p className="mt-3 pb-2 text-sm text-muted-foreground">这份配置里没有可导入的接口。</p>
        ) : (
          <div className="mt-3 min-w-0 space-y-2 pb-2">
            <RadioGroup
              aria-label="要导入的接口"
              disabled={disabled || importing}
              value={selected ?? ""}
              onValueChange={(value) => {
                setSelected(value);
                setImportError(null);
              }}
            >
              {entries.map((entry) => {
                const view = describeCodexConfigEntry(entry);
                return (
                  <label
                    key={entry.name}
                    className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm"
                  >
                    <Radio value={entry.name} disabled={!view.importable} />
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="break-all font-medium">{view.name}</span>
                        {!view.importable ? <Badge variant="warning">Codex 用不了</Badge> : null}
                      </span>
                      <span className="block break-all font-mono text-xs text-muted-foreground">
                        {view.address}
                      </span>
                      {view.blocker !== null ? (
                        <span className="block text-xs text-muted-foreground">{view.blocker}</span>
                      ) : null}
                      <span className="block text-xs text-muted-foreground">{view.keyNote}</span>
                      {view.headerNote !== null ? (
                        <span className="block text-xs text-muted-foreground">
                          {view.headerNote}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </RadioGroup>
            {importError !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {importError}
              </p>
            ) : instanceIdError !== null ? (
              <p role="status" className="text-sm text-destructive">
                {instanceIdError}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button type="button" size="sm" disabled={!canRun} onClick={() => void run()}>
                {importing ? <Spinner /> : null}
                {importing ? "正在导入…" : "导入并添加"}
              </Button>
            </div>
          </div>
        )
      ) : null}
    </SettingsRow>
  );
}
