import { describe, expect, it } from "vite-plus/test";

import { createWindowControlConsent } from "./windowControlConsent";

describe("window control consent", () => {
  it.each([
    [false, "1", false],
    [true, undefined, false],
    [true, "1", true],
  ] as const)("initializes dev=%s flag=%s", (dev, flag, expected) => {
    expect(createWindowControlConsent(dev, flag).allowed).toBe(expected);
  });

  it("revokes consent and starts a fresh window without the previous grant", () => {
    const consent = createWindowControlConsent(false, undefined);
    const changes: boolean[] = [];
    const unsubscribe = consent.subscribe((allowed) => changes.push(allowed));
    consent.toggle();
    expect(consent.allowed).toBe(true);
    expect(createWindowControlConsent(false, undefined).allowed).toBe(false);
    consent.toggle();
    unsubscribe();
    consent.toggle();
    expect(changes).toEqual([true, false]);
  });
});
