import type { EnvironmentId, McpServerStatus, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { useEnvironmentQuery } from "../../state/query";
import { useServerConfigs } from "../../state/entities";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const labels: Record<McpServerStatus["status"], string> = {
  connected: "已连接",
  "needs-auth": "需要登录",
  disconnected: "未连接",
  pending: "正在连接",
  disabled: "已停用",
  unknown: "状态未知",
};

export function McpServerStatusList({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const supportsStatus =
    useServerConfigs().get(environmentId)?.environment.capabilities.mcpServerStatus === true;
  const query = useEnvironmentQuery(
    supportsStatus ? mcpAppEnvironment.serverStatus({ environmentId, input: { threadId } }) : null,
  );
  if (!supportsStatus) {
    return <p className="text-xs text-muted-foreground">后台服务版本较旧，不能查看 MCP 服务器。</p>;
  }
  if (query.error) {
    return <p className="text-xs text-destructive">无法获取 MCP 服务器。</p>;
  }
  if (!query.data) {
    return <p className="text-xs text-muted-foreground">正在获取 MCP 服务器…</p>;
  }
  if (query.data.status === "unsupported") {
    return <p className="text-xs text-muted-foreground">这个智能体不支持查看 MCP 服务器。</p>;
  }
  if (query.data.status === "unavailable") {
    return <p className="text-xs text-muted-foreground">会话未运行，无法获取 MCP 服务器。</p>;
  }
  if (query.data.servers.length === 0) {
    return <p className="text-xs text-muted-foreground">没有 MCP 服务器。</p>;
  }
  return (
    <ul className="divide-y divide-border/50 text-xs">
      {query.data.servers.map((server) => (
        <li key={server.name} className="flex min-w-0 items-baseline justify-between gap-3 py-1.5">
          <span className="min-w-0 truncate font-medium text-foreground">{server.name}</span>
          <span className="shrink-0 text-muted-foreground">
            {labels[server.status]}
            {server.toolCount === null ? null : ` · ${server.toolCount} 个工具`}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function McpServerStatusSection(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const [open, setOpen] = useState(false);
  return (
    <ThreadDetailsSection
      headingId="thread-details-mcp-heading"
      title="MCP 服务器"
      actions={
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          aria-label={open ? "收起 MCP 服务器" : "展开 MCP 服务器"}
          onClick={() => setOpen(!open)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          {open ? "收起" : "展开"}
        </Button>
      }
    >
      <div className="px-2.5">
        {open ? (
          <McpServerStatusList {...props} />
        ) : (
          <p className="text-xs text-muted-foreground">展开查看当前会话的 MCP 连接状态与工具数。</p>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
