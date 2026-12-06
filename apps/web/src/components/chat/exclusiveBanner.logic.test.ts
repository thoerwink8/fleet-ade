import { describe, expect, it } from "vite-plus/test";

import { resolveExclusiveBanner } from "./exclusiveBanner.logic";

describe("resolveExclusiveBanner", () => {
  it.each([
    { offline: false, failure: false, expected: null },
    { offline: false, failure: true, expected: "failure" },
    { offline: true, failure: false, expected: "offline" },
    { offline: true, failure: true, expected: "offline" },
  ] as const)(
    "offline=$offline failure=$failure shows $expected",
    ({ offline, failure, expected }) => {
      expect(resolveExclusiveBanner({ offline, failure })).toBe(expected);
    },
  );

  it("shows the failure again once the connection is back, with no new failure needed", () => {
    const failure = true;
    const whileOffline = resolveExclusiveBanner({ offline: true, failure });
    const afterReconnect = resolveExclusiveBanner({ offline: false, failure });
    expect([whileOffline, afterReconnect]).toEqual(["offline", "failure"]);
  });
});
