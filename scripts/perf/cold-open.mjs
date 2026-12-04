// Cold-opens one thread in a fresh browser context and reports the three longest
// renderer tasks with the app frames sampled inside them, mapped back to sources.
// Run against a production build (`pnpm start`) so the bundle has source maps.
//
// Usage: node scripts/perf/cold-open.mjs --origin http://127.0.0.1:3773 \
//          --thread <environmentId>/<threadId> [--runs 7] [--base-dir .t3]
// Prints one JSON line per run, then a summary: median first row over the runs after the first.
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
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
const runs = Number(argValue("--runs", "7"));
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
  // `pair` prints the origin of the start banner, which differs from --origin when that port is taken.
  return match[1].replace(/^https?:\/\/[^/]+/, origin);
}

// Base64-VLQ decode of one source-map segment into its signed fields.
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeVlq(segment) {
  const values = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64.indexOf(char);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    values.push(value & 1 ? -(value >> 1) : value >> 1);
    value = 0;
    shift = 0;
  }
  return values;
}

// Per generated line, the segments as {genCol, source, line}. Source index, original line and
// original column are cumulative across the whole file; only the generated column resets per line.
function parseMappings(raw) {
  const lines = [];
  let source = 0;
  let originalLine = 0;
  let originalCol = 0;
  for (const line of raw.mappings.split(";")) {
    const segments = [];
    let genCol = 0;
    for (const segment of line.split(",")) {
      if (!segment) continue;
      const [dCol, dSource, dLine, dOriginalCol] = decodeVlq(segment);
      genCol += dCol;
      if (dSource === undefined) continue;
      source += dSource;
      originalLine += dLine;
      originalCol += dOriginalCol;
      segments.push({ genCol, source: raw.sources[source], line: originalLine + 1 });
    }
    lines.push(segments);
  }
  return lines;
}

const mapCache = new Map();
function loadMap(file) {
  if (!mapCache.has(file)) {
    const path = NodePath.join(repoRoot, "apps/server/dist/client/assets", `${file}.map`);
    mapCache.set(file, NodeFS.existsSync(path) ? parseMappings(JSON.parse(NodeFS.readFileSync(path, "utf8"))) : null);
  }
  return mapCache.get(file);
}

// The last segment at or before the generated column is the mapping for that call site.
function sourceOf(frame) {
  const url = frame.url ?? "";
  const file = decodeURIComponent(url.split("/").pop() ?? "");
  const generatedLine = frame.lineNumber;
  const generatedCol = frame.columnNumber ?? 0;
  if (!url.includes("/assets/")) return file ? `${file}:${generatedLine + 1}` : "(native)";
  const segments = loadMap(file)?.[generatedLine];
  if (!segments?.length) return `${file}:${generatedLine + 1}`;
  let best = segments[0];
  for (const segment of segments) if (segment.genCol <= generatedCol) best = segment;
  return `${best.source.replace(/^.*?\/src\//, "src/")}:${best.line}`;
}

const initScript = () => {
  const observer = new MutationObserver(() => {
    if (!document.querySelector("[data-timeline-row-kind]")) return;
    performance.mark("first-timeline-row");
    observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true });
};

async function coldOpen(token) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(initScript);
    const cdp = await context.newCDPSession(page);
    const traceEvents = [];
    cdp.on("Tracing.dataCollected", (event) => traceEvents.push(...event.value));
    const traceDone = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));

    await page.goto(token, { waitUntil: "domcontentloaded" });
    await page.waitForURL((value) => !value.pathname.startsWith("/pair"), { timeout: 30000 });
    await page.waitForTimeout(500);
    await cdp.send("Tracing.start", {
      transferMode: "ReportEvents",
      traceConfig: {
        recordMode: "recordAsMuchAsPossible",
        includedCategories: [
          "devtools.timeline",
          "disabled-by-default-devtools.timeline",
          "disabled-by-default-v8.cpu_profiler",
          "blink.user_timing",
          "v8.execute",
        ],
      },
    });
    await page.goto(`${origin}${threadPath}`, { waitUntil: "commit" });
    await page.waitForSelector("[data-timeline-row-kind]", { timeout: 60000 });
    await page.waitForTimeout(1000);
    await cdp.send("Tracing.end");
    await traceDone;
    return analyze(traceEvents);
  } finally {
    await browser.close();
  }
}

function analyze(events) {
  const rowMark = events.find((e) => e.name === "first-timeline-row");
  const nav = events
    .filter((e) => e.name === "navigationStart" && e.ph === "R" && e.ts <= rowMark.ts)
    .at(-1);
  const { pid, tid } = nav;
  const navTs = nav.ts;
  const tasks = events
    .filter(
      (e) =>
        e.name === "RunTask" &&
        e.ph === "X" &&
        e.pid === pid &&
        e.tid === tid &&
        e.ts >= navTs &&
        e.dur >= 50000,
    )
    .sort((a, b) => b.dur - a.dur)
    .slice(0, 3);

  const nodes = new Map();
  const parent = new Map();
  const samples = [];
  const profileStart = events.find((e) => e.name === "Profile" && e.pid === pid)?.args?.data?.startTime;
  for (const e of events) {
    if (e.name !== "ProfileChunk" || e.pid !== pid) continue;
    const data = e.args.data;
    for (const node of data.cpuProfile?.nodes ?? []) {
      nodes.set(node.id, node);
      for (const child of node.children ?? []) parent.set(child, node.id);
    }
    let t = samples.length ? samples.at(-1).t : profileStart;
    const ids = data.cpuProfile?.samples ?? [];
    const deltas = data.timeDeltas ?? [];
    for (let i = 0; i < ids.length; i++) {
      t += deltas[i] ?? 0;
      samples.push({ t, id: ids[i] });
    }
  }
  const stackOf = (id) => {
    const stack = [];
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const node = nodes.get(cur);
      if (node) stack.push(node.callFrame);
    }
    return stack;
  };

  return {
    firstRowMs: Math.round((rowMark.ts - navTs) / 1000),
    longTasks: tasks.map((task) => {
      const inTask = samples.filter((s) => s.t >= task.ts && s.t < task.ts + task.dur);
      const msPerSample = inTask.length ? task.dur / 1000 / inTask.length : 0;
      const frames = new Map();
      for (const sample of inTask) {
        // The deepest app-bundle frame is the code that drove the work; library and native leaves are noise here.
        const app = stackOf(sample.id).find((f) => (f.url ?? "").includes("/assets/") && f.functionName);
        if (!app) continue;
        const key = `${app.functionName || "(anon)"} ${sourceOf(app)}`;
        frames.set(key, (frames.get(key) ?? 0) + msPerSample);
      }
      return {
        startMs: Math.round((task.ts - navTs) / 1000),
        durMs: Math.round(task.dur / 1000),
        appFrames: [...frames.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([name, ms]) => ({ ms: Math.round(ms), name })),
      };
    }),
  };
}

const results = [];
for (let run = 1; run <= runs; run++) {
  const result = await coldOpen(pairUrl());
  results.push({ run, ...result });
  console.log(JSON.stringify({ run, firstRowMs: result.firstRowMs }));
}
const warm = results.slice(1).map((r) => r.firstRowMs).sort((a, b) => a - b);
console.log(
  JSON.stringify({
    medianFirstRowMsDroppingFirst: warm[Math.floor(warm.length / 2)],
    all: results.map((r) => r.firstRowMs),
    longTasksPerRun: results.map((r) => ({ run: r.run, firstRowMs: r.firstRowMs, longTasks: r.longTasks })),
  }),
);
