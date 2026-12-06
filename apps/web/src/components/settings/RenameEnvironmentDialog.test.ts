import type { ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveEnvironmentRenameLock } from "./RenameEnvironmentDialog";

const config = (environmentName?: true) =>
  ({ environment: { capabilities: { environmentName } } }) as unknown as ServerConfig;

describe("resolveEnvironmentRenameLock", () => {
  it.each([
    { name: "no config yet", serverConfig: null, permitted: true, locked: true },
    { name: "older server", serverConfig: config(), permitted: true, locked: true },
    { name: "no settings grant", serverConfig: config(true), permitted: false, locked: true },
    { name: "supported and granted", serverConfig: config(true), permitted: true, locked: false },
  ])("$name", ({ serverConfig, permitted, locked }) => {
    expect(resolveEnvironmentRenameLock({ serverConfig, permitted }) !== null).toBe(locked);
  });
});
