import { useAtomValue } from "@effect/atom-react";
import type { CodexConfigProvider, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { describeCodexConfigImportFailure } from "./codexConfigImport.logic";
import {
  buildCodexEndpointOptions,
  readCodexEndpoint,
  withCodexEndpoint,
} from "./codexEndpoint.logic";
import { SettingsRow } from "./settingsLayout";

type ListState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly entries: ReadonlyArray<CodexConfigProvider> }
  | { readonly status: "failed"; readonly message: string };

/**
 * Lets a Codex agent use a provider of the Codex config on the computer the server runs on
 * instead of an account login. Only the provider's name is saved here; the server reads the rest
 * of that file when it starts Codex, so no key is ever held by this page.
 */
export function CodexEndpointSection({
  environmentId,
  instanceId,
  config,
  readOnly,
  onConfigChange,
}: {
  readonly environmentId: EnvironmentId;
  /** Whose Codex home to read: the list is the config this agent will run with. */
  readonly instanceId: ProviderInstanceId;
  readonly config: Record<string, unknown> | undefined;
  readonly readOnly: boolean;
  readonly onConfigChange: (next: Record<string, unknown>) => Promise<boolean> | void;
}) {
  const canList = useAtomValue(
    serverEnvironment.importCodexConfigProvider.permissionAtom(environmentId),
  );
  const listProviders = useAtomCommand(serverEnvironment.listCodexConfigProviders, {
    reportFailure: false,
  });
  const [list, setList] = useState<ListState>({ status: "idle" });
  const selected = readCodexEndpoint(config);

  // Read the config when the person opens the list, so it is as current as their next look at it.
  const read = async () => {
    setList({ status: "loading" });
    const result = await listProviders({ environmentId, input: { instanceId } });
    setList(
      result._tag === "Success"
        ? { status: "loaded", entries: result.value }
        : {
            status: "failed",
            message: describeCodexConfigImportFailure(
              Option.getOrUndefined(Cause.findErrorOption(result.cause)),
            ),
          },
    );
  };

  if (!canList) return null;

  const options = buildCodexEndpointOptions(list.status === "loaded" ? list.entries : [], selected);
  const current = options.find((option) => option.value === selected);

  return (
    <SettingsRow
      title="选择接入点"
      description="不登录也能用 Codex：选择运行这个智能体的电脑上 Codex 配置里的一项，只显示名字，密钥不会显示。选“账号登录”则照常用 Codex 账号。"
      status={
        list.status === "failed" ? (
          <span role="status" className="text-muted-foreground">
            {list.message}
          </span>
        ) : undefined
      }
      control={
        <Select
          value={selected}
          disabled={readOnly}
          onOpenChange={(open) => {
            if (open && list.status !== "loading") void read();
          }}
          onValueChange={(next) => {
            if (typeof next === "string") void onConfigChange(withCodexEndpoint(config, next));
          }}
        >
          <SelectTrigger aria-label="接入点" size="sm" className="min-w-44">
            <SelectValue>{current?.label ?? selected}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
