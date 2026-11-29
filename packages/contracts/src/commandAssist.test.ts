import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  COMMAND_ASSIST_TIMEOUT_MS,
  CommandAssistRow,
  defaultCommandAssistRows,
  lookupCommandAssistRow,
} from "./commandAssist.ts";

const decodeAssistRow = Schema.decodeUnknownSync(CommandAssistRow);
const encodeAssistRow = Schema.encodeSync(CommandAssistRow);

const text = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "text-model",
};
const named = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "name-model",
};

describe("lookupCommandAssistRow", () => {
  it("uses text generation when the cell is empty, and skips a row that is off or has no model", () => {
    const rows = defaultCommandAssistRows();
    expect(lookupCommandAssistRow(rows, "naming", text)).toEqual({ _tag: "ready", model: text });
    expect(
      lookupCommandAssistRow(
        { ...rows, naming: { enabled: true, modelSelection: named } },
        "naming",
        text,
      ),
    ).toEqual({
      _tag: "ready",
      model: named,
    });
    expect(
      lookupCommandAssistRow(
        { ...rows, drift: { enabled: false, modelSelection: named } },
        "drift",
        text,
      ),
    ).toEqual({
      _tag: "skipped",
      reason: "off",
    });
    expect(lookupCommandAssistRow(rows, "activity", text)).toEqual({
      _tag: "skipped",
      reason: "off",
    });
    expect(
      lookupCommandAssistRow(
        { ...rows, activity: { enabled: true, modelSelection: null } },
        "activity",
        null,
      ),
    ).toEqual({
      _tag: "skipped",
      reason: "no-model",
    });
    expect(COMMAND_ASSIST_TIMEOUT_MS).toBe(15_000);
  });

  it("does not run an unknown step that settings kept", () => {
    expect(
      lookupCommandAssistRow(
        {
          ...defaultCommandAssistRows(),
          futureStep: { enabled: true, modelSelection: named },
        },
        "futureStep",
        text,
      ),
    ).toEqual({ _tag: "skipped", reason: "unknown" });
  });
});

describe("CommandAssistRow", () => {
  it("reads a row saved without a model as following text generation", () => {
    const decoded = decodeAssistRow({ enabled: true });
    expect(decoded).toEqual({ enabled: true, modelSelection: null });
    expect(encodeAssistRow(decoded)).toEqual({
      enabled: true,
      modelSelection: null,
    });
  });
});
