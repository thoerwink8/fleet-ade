import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ENVIRONMENT_NAME_MAX_LENGTH,
  ExecutionEnvironmentDescriptor,
  SetEnvironmentNameInput,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeSetNameInput = Schema.decodeUnknownSync(SetEnvironmentNameInput);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("drops retired capabilities from older servers", () => {
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: {
          repositoryIdentity: true,
          triage: true,
          desktopAppUpdate: true,
          desktopAppChannelSwitch: true,
        },
      }).capabilities,
    ).toEqual({ repositoryIdentity: true });
  });

  it("decodes the environment name capability and omits it for older servers", () => {
    expect(decodeDescriptor(descriptor).capabilities.environmentName).toBeUndefined();
    expect(
      decodeDescriptor({
        ...descriptor,
        label: "Studio Mac",
        capabilities: { ...descriptor.capabilities, environmentName: true },
      }),
    ).toMatchObject({ label: "Studio Mac", capabilities: { environmentName: true } });
  });

  it("decodes mcpServerStatus when present and omits it for older servers", () => {
    expect(decodeDescriptor(descriptor).capabilities.mcpServerStatus).toBeUndefined();
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, mcpServerStatus: true },
      }).capabilities.mcpServerStatus,
    ).toBe(true);
  });

  it("decodes a desktop-managed installation without an updater", () => {
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, desktopAppInstall: true },
      }).capabilities.desktopAppInstall,
    ).toBe(true);
  });

  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("SetEnvironmentNameInput", () => {
  it("trims a name, takes null to reset it, and refuses empty or long names", () => {
    expect(decodeSetNameInput({ name: "  Studio Mac " })).toEqual({ name: "Studio Mac" });
    expect(decodeSetNameInput({ name: null })).toEqual({ name: null });
    expect(() => decodeSetNameInput({ name: "   " })).toThrow();
    expect(() =>
      decodeSetNameInput({ name: "x".repeat(ENVIRONMENT_NAME_MAX_LENGTH + 1) }),
    ).toThrow();
  });
});
