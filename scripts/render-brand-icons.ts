#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone one-shot render script, no Effect runtime.

/**
 * Renders the Fleet ADE icon set from `lib/fleet-icon.ts` with a headless Chromium, for machines
 * without Icon Composer (`icons:export`). Its macOS PNG has no Icon Composer drop shadow.
 * Set BRAND_ICON_BROWSER to a Chromium executable to override discovery.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";
import {
  FLEET_ICON_LARGE_STROKES,
  FLEET_ICON_PALETTES,
  iconComposerProjectJson,
  layerSvg,
  markSvg,
  strokesForSize,
  type FleetIconChannel,
  type FleetIconShape,
} from "./lib/fleet-icon.ts";
import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const repositoryRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

const BROWSER_CANDIDATES = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/microsoft-edge",
];

function resolveBrowser(): string {
  const configured = process.env.BRAND_ICON_BROWSER?.trim();
  if (configured) {
    if (!NodeFS.existsSync(configured)) {
      throw new Error(`BRAND_ICON_BROWSER does not exist: ${configured}`);
    }
    return configured;
  }
  const found = BROWSER_CANDIDATES.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("No Chromium found. Install Edge or Chrome, or set BRAND_ICON_BROWSER.");
  }
  return found;
}

interface ChannelLayout {
  readonly channel: FleetIconChannel;
  readonly projectDir: string;
  readonly masterSvg: string;
  readonly ios: string;
  readonly macos: string;
  readonly universal: string;
  readonly appleTouch: string;
  readonly webIcon192: string;
  readonly webIcon512: string;
  readonly favicon16: string;
  readonly favicon32: string;
  readonly faviconIco: string;
  readonly windowsIco: string;
}

const P = BRAND_ASSET_PATHS;
const CHANNELS: ReadonlyArray<ChannelLayout> = [
  {
    channel: "development",
    projectDir: P.developmentIconComposerProject,
    masterSvg: "assets/dev/fleet-dev-mark.svg",
    ios: P.developmentIosIconPng,
    macos: P.developmentDesktopIconPng,
    universal: P.developmentUniversalIconPng,
    appleTouch: P.developmentWebAppleTouchIconPng,
    webIcon192: P.developmentWebIcon192Png,
    webIcon512: P.developmentWebIcon512Png,
    favicon16: P.developmentWebFavicon16Png,
    favicon32: P.developmentWebFavicon32Png,
    faviconIco: P.developmentWebFaviconIco,
    windowsIco: P.developmentWindowsIconIco,
  },
  {
    channel: "nightly",
    projectDir: P.nightlyIconComposerProject,
    masterSvg: "assets/nightly/fleet-nightly-mark.svg",
    ios: P.nightlyIosIconPng,
    macos: P.nightlyMacIconPng,
    universal: P.nightlyLinuxIconPng,
    appleTouch: P.nightlyWebAppleTouchIconPng,
    webIcon192: P.nightlyWebIcon192Png,
    webIcon512: P.nightlyWebIcon512Png,
    favicon16: P.nightlyWebFavicon16Png,
    favicon32: P.nightlyWebFavicon32Png,
    faviconIco: P.nightlyWebFaviconIco,
    windowsIco: P.nightlyWindowsIconIco,
  },
  {
    channel: "production",
    projectDir: P.productionIconComposerProject,
    masterSvg: "assets/prod/logo.svg",
    ios: P.productionIosIconPng,
    macos: P.productionMacIconPng,
    universal: P.productionLinuxIconPng,
    appleTouch: P.productionWebAppleTouchIconPng,
    webIcon192: P.productionWebIcon192Png,
    webIcon512: P.productionWebIcon512Png,
    favicon16: P.productionWebFavicon16Png,
    favicon32: P.productionWebFavicon32Png,
    faviconIco: P.productionWebFaviconIco,
    windowsIco: P.productionWindowsIconIco,
  },
];

const absolute = (relativePath: string) => NodePath.join(repositoryRoot, relativePath);

function writeText(relativePath: string, contents: string): void {
  NodeFS.mkdirSync(NodePath.dirname(absolute(relativePath)), { recursive: true });
  NodeFS.writeFileSync(absolute(relativePath), contents);
}

function writeBinary(relativePath: string, contents: Buffer): void {
  NodeFS.mkdirSync(NodePath.dirname(absolute(relativePath)), { recursive: true });
  NodeFS.writeFileSync(absolute(relativePath), contents);
}

interface RenderRequest {
  readonly channel: FleetIconChannel;
  readonly size: number;
  readonly shape: FleetIconShape;
  /** Classic macOS body: 824 of 1024, centred, transparent margin. */
  readonly macBody?: boolean;
}

function renderPng(browser: string, workDirectory: string, request: RenderRequest): Buffer {
  const { channel, size, shape } = request;
  const svg = markSvg({
    palette: FLEET_ICON_PALETTES[channel],
    strokes: strokesForSize(size),
    shape,
    pixelSize: size,
    ...(request.macBody ? { bodyInsetFraction: 100 / 1024 } : {}),
  });
  const name = `${channel}-${shape}-${size}${request.macBody ? "-mac" : ""}`;
  const htmlPath = NodePath.join(workDirectory, `${name}.html`);
  const pngPath = NodePath.join(workDirectory, `${name}.png`);
  NodeFS.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><style>html,body{margin:0;overflow:hidden;background:transparent}svg{display:block}</style></head><body>${svg}</body></html>`,
  );
  const result = NodeChildProcess.spawnSync(
    browser,
    [
      "--headless",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      "--default-background-color=00000000",
      `--user-data-dir=${NodePath.join(workDirectory, "profile")}`,
      `--screenshot=${pngPath}`,
      `--window-size=${size},${size}`,
      `file:///${htmlPath.replaceAll("\\", "/")}`,
    ],
    { encoding: "utf8", timeout: 30_000, windowsHide: true },
  );
  if (!NodeFS.existsSync(pngPath)) {
    throw new Error(
      `Browser produced no PNG for ${name} (exit ${String(result.status)}): ${result.stderr.slice(-400)}`,
    );
  }
  const contents = NodeFS.readFileSync(pngPath);
  const dimensions = readPngDimensions(contents);
  if (dimensions.width !== size || dimensions.height !== size) {
    throw new Error(
      `Expected ${size}x${size} for ${name}, got ${dimensions.width}x${dimensions.height}.`,
    );
  }
  return contents;
}

function main(): void {
  const browser = resolveBrowser();
  const workDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fleet-icon-render-"));
  console.log(`Rendering with ${browser}`);
  try {
    const generated = new Map<string, Buffer>();
    for (const layout of CHANNELS) {
      const palette = FLEET_ICON_PALETTES[layout.channel];

      // Icon Composer project: solid background fill plus two transparent stroke layers.
      for (const stale of [
        "text.svg",
        "background.svg",
        "annotations.svg",
        "cloud-lower-left.svg",
        "cloud-upper-right.svg",
      ]) {
        NodeFS.rmSync(absolute(`${layout.projectDir}/Assets/${stale}`), { force: true });
      }
      writeText(`${layout.projectDir}/Assets/lead.svg`, layerSvg("lead", palette));
      writeText(`${layout.projectDir}/Assets/follower.svg`, layerSvg("follower", palette));
      writeText(`${layout.projectDir}/icon.json`, iconComposerProjectJson(palette));
      writeText(
        layout.masterSvg,
        markSvg({
          palette,
          strokes: FLEET_ICON_LARGE_STROKES,
          shape: "rounded",
          pixelSize: 1024,
        }),
      );

      const png = (size: number, shape: FleetIconShape, macBody = false) =>
        renderPng(browser, workDirectory, { channel: layout.channel, size, shape, macBody });
      const icoRenditions = WINDOWS_ICON_SIZES.map((size) => ({
        size,
        contents: png(size, "rounded"),
      }));
      const ico = encodePngIco(icoRenditions);
      const rounded1024 = png(1024, "rounded");
      generated.set(layout.ios, png(1024, "square"));
      generated.set(layout.macos, png(1024, "rounded", true));
      generated.set(layout.universal, rounded1024);
      generated.set(layout.appleTouch, png(180, "square"));
      generated.set(layout.webIcon192, png(192, "rounded"));
      generated.set(layout.webIcon512, png(512, "rounded"));
      generated.set(layout.favicon16, icoRenditions.find((r) => r.size === 16)!.contents);
      generated.set(layout.favicon32, icoRenditions.find((r) => r.size === 32)!.contents);
      generated.set(layout.faviconIco, ico);
      generated.set(layout.windowsIco, ico);
      console.log(`Rendered ${layout.channel}`);
    }
    for (const override of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
      const source = generated.get(override.sourceRelativePath);
      if (source === undefined) throw new Error(`Missing ${override.sourceRelativePath}`);
      generated.set(override.targetRelativePath, source);
    }
    for (const [relativePath, contents] of generated) writeBinary(relativePath, contents);
    console.log(`Wrote ${generated.size} icon files.`);
  } finally {
    NodeFS.rmSync(workDirectory, { recursive: true, force: true });
  }
}

main();
