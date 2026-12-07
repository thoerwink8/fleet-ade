import { useAtomValue } from "@effect/atom-react";
import {
  ENVIRONMENT_NAME_MAX_LENGTH,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { MenuItem } from "../ui/menu";
import { toastManager } from "../ui/toast";

export function resolveEnvironmentRenameLock(input: {
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
  readonly permitted: boolean;
}): string | null {
  if (input.serverConfig === null) {
    return "连接这台电脑后即可改名。";
  }
  if (input.serverConfig.environment.capabilities.environmentName !== true) {
    return "请先更新这台电脑上的 Fleet ADE，再改名。";
  }
  if (!input.permitted) {
    return "你在这台电脑上的会话无法更改其设置。";
  }
  return null;
}

export function EnvironmentRenameMenuItem({
  environmentId,
  serverConfig,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
  readonly onSelect: () => void;
}) {
  const permitted = useAtomValue(
    serverEnvironment.setEnvironmentName.permissionAtom(environmentId),
  );
  const lock = resolveEnvironmentRenameLock({ serverConfig, permitted });
  return (
    <MenuItem disabled={lock !== null} title={lock ?? undefined} onClick={onSelect}>
      改名…
    </MenuItem>
  );
}

/** The name is kept by the computer itself, so every device that connects to it shows the new one. */
export function RenameEnvironmentDialog({
  environmentId,
  currentLabel,
  hasCustomName,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly currentLabel: string;
  readonly hasCustomName: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const setName = useAtomCommand(serverEnvironment.setEnvironmentName);
  const [draft, setDraft] = useState(currentLabel);
  const [saving, setSaving] = useState(false);
  const trimmed = draft.trim();
  const canSave = trimmed.length > 0 && trimmed !== currentLabel && !saving;

  const save = async (name: string | null) => {
    setSaving(true);
    const result = await setName({ environmentId, input: { name } });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: `已改名为 ${result.value.label}` });
      onOpenChange(false);
      return;
    }
    toastManager.add({
      type: "error",
      title: "无法改名",
      description: "这台电脑没有保存新名称，请稍后重试。",
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(currentLabel);
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>改名</DialogTitle>
          <DialogDescription>
            名称保存在这台电脑上，所有连接到它的设备都会显示新名称。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSave) void save(trimmed);
            }}
          >
            <Label htmlFor="rename-environment-name">名称</Label>
            <Input
              id="rename-environment-name"
              value={draft}
              maxLength={ENVIRONMENT_NAME_MAX_LENGTH}
              onChange={(event) => setDraft(event.target.value)}
              autoFocus
            />
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          {hasCustomName ? (
            <Button variant="secondary" disabled={saving} onClick={() => void save(null)}>
              恢复为电脑名
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button disabled={!canSave} onClick={() => void save(trimmed)}>
            保存
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
