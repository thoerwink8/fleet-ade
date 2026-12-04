// Cold-opens one thread against a react-profiling build (T3CODE_REACT_PROFILING=1) and ranks
// rendered components by fiber actualDuration, split per commit, so the cost of first paint can
// be attributed to concrete components. Numbers come from an unminified profiling bundle, so
// they rank components but do not reproduce production wall time.
//
// Usage: node scripts/perf/cold-open-react-profile.mjs --origin http://127.0.0.1:3773 \
//          --thread <environmentId>/<threadId> [--runs 3] [--base-dir .t3]
// Prints one JSON line per run with per-commit rows and an aggregate ranking.
import { execFileSync } from "node:child_process";
import * as NodePath from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const { chromium } = require(NodePath.join(repoRoot, "scripts/node_modules/playwright-core"));

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const origin = argValue("--origin", "http://127.0.0.1:3773");
const [environmentId, threadId] = (argValue("--thread", "") ?? "").split("/");
if (!environmentId || !threadId) throw new Error("--thread <environmentId>/<threadId> is required");
const runs = Number(argValue("--runs", "3"));
const baseDir = argValue("--base-dir", ".t3");
const threadPath = `/${environmentId}/${encodeURIComponent(threadId)}`;

function pairUrl() {
  const out = execFileSync(
    process.execPath,
    ["apps/server/src/bin.ts", "pair", "--base-dir", baseDir],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  ).replace(/\x1b\[[0-9;]*m/g, "");
  const match = out.match(/Pairing URL: (\S+)/);
  if (!match) throw new Error("pair output has no pairing URL");
  return match[1];
}

// Walks each committed fiber tree in onCommitFiberRoot and keeps only per-component aggregates.
// exclusive = actualDuration minus the first component descendant on every child path, so host
// diffing time lands on the component above it rather than disappearing.
const initScript = () => {
  const records = [];
  window.__t3RenderProfile = records;
  const nameOf = (fiber) => {
    const type = fiber.type;
    if (typeof type === "function") return type.displayName || type.name || "(anon)";
    if (type && typeof type === "object") {
      if (typeof type.type === "function")
        return type.type.displayName || type.type.name || "(memo)";
      if (typeof type.render === "function")
        return type.render.displayName || type.render.name || "(forwardRef)";
      if (type.displayName) return type.displayName;
    }
    return "(unnamed:" + fiber.tag + ")";
  };
  // React 19.3 work tags: 0 function, 1 class, 11 forwardRef, 14 memo, 15 simple memo.
  // Tag 10 is a context provider, not a component.
  const isComponent = (fiber) =>
    fiber.tag === 0 ||
    fiber.tag === 1 ||
    fiber.tag === 11 ||
    fiber.tag === 14 ||
    fiber.tag === 15;

  const hook = {
    renderers: new Map(),
    supportsFiber: true,
    inject() {},
    checkDCE() {},
    onCommitFiberRoot(_id, root) {
      const rows = new Map();
      // walk returns the inclusive duration of the subtree down to the first components,
      // so non-component fibers pass time through to their owner.
      const walk = (fiber) => {
        if (!fiber) return 0;
        if (isComponent(fiber)) {
          const inclusive = fiber.actualDuration || 0;
          const name = nameOf(fiber);
          const row = rows.get(name) || { count: 0, exclusiveMs: 0, maxInclusiveMs: 0 };
          row.count++;
          row.maxInclusiveMs = Math.max(row.maxInclusiveMs, inclusive);
          let childInclusive = 0;
          for (let child = fiber.child; child; child = child.sibling) childInclusive += walk(child);
          row.exclusiveMs += inclusive - childInclusive;
          rows.set(name, row);
          return inclusive;
        }
        let sum = 0;
        for (let child = fiber.child; child; child = child.sibling) sum += walk(child);
        return sum;
      };
      const total = walk(root.current);
      records.push({
        atMs: Math.round(performance.now()),
        totalMs: Math.round(total * 100) / 100,
        components: [...rows.entries()]
          .map(([name, row]) => ({
            name,
            count: row.count,
            exclusiveMs: Math.round(row.exclusiveMs * 100) / 100,
            maxInclusiveMs: Math.round(row.maxInclusiveMs * 100) / 100,
          }))
          .sort((a, b) => b.exclusiveMs - a.exclusiveMs),
      });
    },
    onCommitFiberUnmount() {},
    onScheduleFiberRoot() {},
  };
  Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
    configurable: true,
    writable: true,
    value: hook,
  });
};

async function coldOpen(token) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(initScript);
    await page.goto(token, { waitUntil: "domcontentloaded" });
    await page.waitForURL((value) => !value.pathname.startsWith("/pair"), { timeout: 30000 });
    await page.waitForTimeout(500);
    const navStart = Date.now();
    // Drop the pairing page's commits; the array lives on the same window across navigations.
    await page.evaluate(() => {
      window.__t3RenderProfile.length = 0;
    });
    await page.goto(`${origin}${threadPath}`, { waitUntil: "commit" });
    await page.waitForSelector("[data-timeline-row-kind]", { timeout: 60000 });
    await page.waitForTimeout(1000);
    const commits = await page.evaluate(() => window.__t3RenderProfile);
    return { firstRowMsApprox: Date.now() - navStart - 1000, commits };
  } finally {
    await browser.close();
  }
}

function summarize(commits) {
  const aggregate = new Map();
  for (const commit of commits) {
    for (const row of commit.components) {
      const acc = aggregate.get(row.name) || { count: 0, exclusiveMs: 0, maxInclusiveMs: 0 };
      acc.count += row.count;
      acc.exclusiveMs = Math.round((acc.exclusiveMs + row.exclusiveMs) * 100) / 100;
      acc.maxInclusiveMs = Math.max(acc.maxInclusiveMs, row.maxInclusiveMs);
      aggregate.set(row.name, acc);
    }
  }
  return {
    commitCount: commits.length,
    commitsOver8ms: commits
      .filter((commit) => commit.totalMs >= 8)
      .map((commit) => ({
        atMs: commit.atMs,
        totalMs: commit.totalMs,
        top: commit.components.slice(0, 8),
      })),
    topByExclusive: [...aggregate.entries()]
      .map(([name, row]) => ({ name, ...row }))
      .sort((a, b) => b.exclusiveMs - a.exclusiveMs)
      .slice(0, 12),
  };
}

for (let run = 1; run <= runs; run++) {
  const { commits } = await coldOpen(pairUrl());
  console.log(JSON.stringify({ run, commitCount: commits.length, ...summarize(commits) }));
}
