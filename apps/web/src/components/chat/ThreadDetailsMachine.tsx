import { FolderGit2Icon, MonitorIcon } from "lucide-react";
import type { ReactNode } from "react";

import { buildMachineRows, type MachineRowsInput } from "./threadDetailsMachine.logic";
import { ThreadDetailsZone, ThreadDetailsZoneRow } from "./ThreadDetailsZone";

/**
 * 电脑与工作树: which computer the session runs on and which worktree it works in. The branch,
 * the editor and the project scripts come in as `children`, since they act on that worktree.
 */
export function ThreadDetailsMachine({
  where,
  children,
}: {
  /** Null while the session has not started, when the pickers in `children` say it instead. */
  where: MachineRowsInput | null;
  children?: ReactNode;
}) {
  const rows = where === null ? [] : buildMachineRows(where);
  return (
    <ThreadDetailsZone id="machine" title="电脑与工作树">
      {rows.map((row) => (
        <ThreadDetailsZoneRow
          key={row.id}
          icon={row.id === "computer" ? <MonitorIcon /> : <FolderGit2Icon />}
          label={row.label}
          value={row.value}
          tooltip={row.title}
          className="ade-details-row--kv"
        />
      ))}
      {children}
    </ThreadDetailsZone>
  );
}
