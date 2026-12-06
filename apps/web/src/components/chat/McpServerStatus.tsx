import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { useEnvironmentQuery } from "../../state/query";

export function McpServerStatusList({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const query = useEnvironmentQuery(
    mcpAppEnvironment.serverStatus({ environmentId, input: { threadId } }),
  );
  if (query.error) return <p>无法获取 MCP 状态。</p>;
  if (!query.data) return <p>正在获取 MCP 状态…</p>;
  if (query.data.status === "unsupported") return <p>这个智能体不支持查看 MCP 状态。</p>;
  if (query.data.status === "unavailable") return <p>会话未运行，无法获取 MCP 状态。</p>;
  if (query.data.servers.length === 0) return <p>没有 MCP 服务。</p>;
  const labels = {
    connected: "已连接",
    "needs-auth": "需要登录",
    disconnected: "未连接",
    pending: "正在连接",
    disabled: "已停用",
    unknown: "状态未知",
  };
  return (
    <ul>
      {query.data.servers.map((server) => (
        <li key={server.name} className="min-w-0 break-all py-1">
          <span>{server.name}</span>
          <span> · {labels[server.status]}</span>
          {server.toolCount === null ? null : <span> · {server.toolCount} 个工具</span>}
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
    <section className="p-2 text-sm">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        MCP 状态
      </button>
      {open ? <McpServerStatusList {...props} /> : null}
    </section>
  );
}
