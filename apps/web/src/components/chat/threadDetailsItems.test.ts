import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);
const usage = THREAD_DETAILS_ITEMS.find((item) => item.id === "usage")!;
const automations = THREAD_DETAILS_ITEMS.find((item) => item.id === "automations")!;

describe("thread details items", () => {
  it.each([
    { legacy: false, items: {}, usage: false, context: true },
    { legacy: true, items: {}, usage: true, context: true },
    { legacy: true, items: { usage: false }, usage: false, context: true },
    { legacy: false, items: { usage: true, retired: false }, usage: true, context: true },
    { legacy: false, items: { context: false }, usage: false, context: false },
    { legacy: true, items: { context: false }, usage: true, context: false },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.automations).toBe(true);
  });

  it("stores only choices that differ from the default", () => {
    const legacyOn = { threadDetailsItems: {}, threadDetailsUsageEnabled: true };
    expect(setThreadDetailsItem(legacyOn, usage, false)).toEqual({ usage: false });
    expect(setThreadDetailsItem(legacyOn, usage, true)).toEqual({});

    const hidden = { threadDetailsItems: { automations: false }, threadDetailsUsageEnabled: false };
    expect(setThreadDetailsItem(hidden, automations, true)).toEqual({});
  });

  it.each([true, false])(
    "decodes settings saved with the retired lineage item (%s) and ignores it",
    (saved) => {
      const settings = decodeClientSettings({
        threadDetailsItems: { lineage: saved, usage: true },
      });
      expect(settings.threadDetailsItems).toEqual({ lineage: saved, usage: true });
      const visibility = resolveThreadDetailsVisibility(settings);
      expect(Object.keys(visibility)).not.toContain("lineage");
      expect(visibility.usage).toBe(true);
      expect(THREAD_DETAILS_ITEMS.map((item) => item.id)).not.toContain("lineage");
    },
  );
});
