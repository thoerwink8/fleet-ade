// @effect-diagnostics nodeBuiltinImport:off - reads the source files the dev server warms.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { STARTUP_LAZY_ENTRIES } from "../vite/warmBundledDev";

const webRoot = NodePath.dirname(
  NodeURL.fileURLToPath(new URL("../package.json", import.meta.url)),
);

it("warms every module the thread and draft routes render, under names that exist", () => {
  // Vite skips a warmup file it cannot find without a word, so a rename would drop it silently.
  for (const entry of STARTUP_LAZY_ENTRIES) {
    expect(NodeFS.existsSync(NodePath.join(webRoot, entry)), entry).toBe(true);
  }

  // The routes render the chat view through a lazy import, which warming a route never reaches.
  const loader = "src/components/chatViewLoader.ts";
  const source = NodeFS.readFileSync(NodePath.join(webRoot, loader), "utf8");
  const lazyTargets = [
    ...new Set(
      [...source.matchAll(/import\("(\.[^"]+)"\)/g)].map((match) =>
        NodePath.posix.join(NodePath.posix.dirname(loader), `${match[1]}.tsx`),
      ),
    ),
  ];
  expect(lazyTargets).toEqual(["src/components/ChatView.tsx"]);
  expect(STARTUP_LAZY_ENTRIES).toEqual(
    expect.arrayContaining([
      ...lazyTargets,
      "src/routes/_chat.$environmentId.$threadId.tsx",
      "src/routes/_chat.draft.$draftId.tsx",
    ]),
  );
});

it("has unbundled dev warm the same list as bundled dev", () => {
  // Loading vite.config.ts runs its port and env probes, so its warmup is read as source.
  const config = NodeFS.readFileSync(NodePath.join(webRoot, "vite.config.ts"), "utf8");
  const clientFiles = /warmup:\s*\{\s*clientFiles:\s*([^\n]+)/.exec(config)?.[1]?.trim();
  expect(clientFiles).toBe("STARTUP_LAZY_ENTRIES.map((entry) => `./${entry}`),");
});
