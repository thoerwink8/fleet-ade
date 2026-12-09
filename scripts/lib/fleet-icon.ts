/**
 * Single source of truth for the Fleet ADE app icon: two thick single-line strokes with round
 * caps, a long near-black lead stroke and a shorter orange follower. No text, gradients or shadows.
 *
 * Geometry is authored on a 1932x1932 canvas. The large mark is used from 33px up; the small mark
 * (32px and below) has thicker strokes and one hump per stroke so both strokes stay apart at 16px.
 */

export const FLEET_ICON_CANVAS = 1932;
export const FLEET_ICON_CORNER_RADIUS = 400;
/** Largest rendition size that uses the small mark. */
export const FLEET_ICON_SMALL_MAX_SIZE = 32;

const INK = "#151617";
const PAPER = "#F2EEE6";
const ACCENT = "#E05A30";

export type FleetIconChannel = "production" | "nightly" | "development";

export interface FleetIconPalette {
  readonly background: string;
  readonly lead: string;
  readonly follower: string;
}

/**
 * Channels are told apart by background only (cream, ink, orange), so they differ at taskbar size
 * without any text.
 */
export const FLEET_ICON_PALETTES: Readonly<Record<FleetIconChannel, FleetIconPalette>> = {
  production: { background: PAPER, lead: INK, follower: ACCENT },
  nightly: { background: INK, lead: PAPER, follower: ACCENT },
  development: { background: ACCENT, lead: INK, follower: PAPER },
};

export interface FleetIconStrokes {
  /** Zoom about the canvas centre so the mark fills the plate. */
  readonly zoom: number;
  /** Shift after zooming, in canvas units. */
  readonly shiftX: number;
  readonly shiftY: number;
  readonly strokeWidth: number;
  readonly lead: string;
  readonly follower: string;
}

export const FLEET_ICON_LARGE_STROKES: FleetIconStrokes = {
  // Bounding box of both strokes is about 63.5% of the plate, a little above centre.
  zoom: 0.892,
  shiftX: -3.3,
  shiftY: -45.8,
  strokeWidth: 96,
  lead: "M330 1400 C600 1300 650 1010 735 800 C800 640 870 590 945 590 C1100 590 1130 830 1300 830 C1420 830 1520 740 1610 640",
  follower:
    "M760 1330 C830 1230 850 1090 885 990 C910 920 935 890 970 890 C1070 890 1110 1050 1250 1050 C1320 1050 1380 1025 1440 985",
};

export const FLEET_ICON_SMALL_STROKES: FleetIconStrokes = {
  zoom: 1.15,
  shiftX: 0,
  shiftY: 0,
  strokeWidth: 140,
  lead: "M340 1420 C640 1340 720 560 1000 560 C1220 560 1240 840 1590 640",
  follower: "M790 1370 C960 1290 960 1000 1070 1000 C1170 1000 1220 1130 1360 1090",
};

export function strokesForSize(size: number): FleetIconStrokes {
  return size <= FLEET_ICON_SMALL_MAX_SIZE ? FLEET_ICON_SMALL_STROKES : FLEET_ICON_LARGE_STROKES;
}

const zoomTransform = (strokes: FleetIconStrokes): string => {
  const { zoom } = strokes;
  const centre = FLEET_ICON_CANVAS / 2;
  const offset = centre * (1 - zoom);
  return `translate(${offset + strokes.shiftX} ${offset + strokes.shiftY}) scale(${zoom})`;
};

function strokePath(d: string, color: string, strokes: FleetIconStrokes): string {
  return `<path transform="${zoomTransform(strokes)}" d="${d}" fill="none" stroke="${color}" stroke-width="${strokes.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

export function leadStrokeSvg(color: string, strokes: FleetIconStrokes): string {
  return strokePath(strokes.lead, color, strokes);
}

export function followerStrokeSvg(color: string, strokes: FleetIconStrokes): string {
  return strokePath(strokes.follower, color, strokes);
}

/** Transparent single-layer SVG for an Icon Composer layer. */
export function layerSvg(layer: "lead" | "follower", palette: FleetIconPalette): string {
  const body =
    layer === "lead"
      ? leadStrokeSvg(palette.lead, FLEET_ICON_LARGE_STROKES)
      : followerStrokeSvg(palette.follower, FLEET_ICON_LARGE_STROKES);
  return `<svg width="1024" height="1024" viewBox="0 0 ${FLEET_ICON_CANVAS} ${FLEET_ICON_CANVAS}" fill="none" xmlns="http://www.w3.org/2000/svg">\n${body}\n</svg>\n`;
}

export type FleetIconShape = "rounded" | "square";

/** Standalone mark: background plate plus both strokes. `bodyInset` keeps a transparent margin. */
export function markSvg(options: {
  readonly palette: FleetIconPalette;
  readonly strokes: FleetIconStrokes;
  readonly shape: FleetIconShape;
  readonly pixelSize: number;
  readonly bodyInsetFraction?: number;
}): string {
  const { palette, strokes, shape, pixelSize } = options;
  const inset = options.bodyInsetFraction ?? 0;
  const rx = shape === "rounded" ? ` rx="${FLEET_ICON_CORNER_RADIUS}"` : "";
  const scale = 1 - inset * 2;
  const offset = FLEET_ICON_CANVAS * inset;
  return (
    `<svg width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${FLEET_ICON_CANVAS} ${FLEET_ICON_CANVAS}" xmlns="http://www.w3.org/2000/svg">\n` +
    `<g transform="translate(${offset} ${offset}) scale(${scale})">\n` +
    `<rect width="${FLEET_ICON_CANVAS}" height="${FLEET_ICON_CANVAS}"${rx} fill="${palette.background}"/>\n` +
    `${leadStrokeSvg(palette.lead, strokes)}\n${followerStrokeSvg(palette.follower, strokes)}\n` +
    `</g>\n</svg>\n`
  );
}

const hexToSrgbComponents = (hex: string): string =>
  [1, 3, 5].map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(",");

export function iconComposerProjectJson(palette: FleetIconPalette): string {
  const layer = (name: "Lead" | "Follower", image: string) => ({
    "image-name": image,
    name,
    position: { scale: 1, "translation-in-points": [0, 0] },
  });
  const json = JSON.stringify(
    {
      fill: { solid: `srgb:${hexToSrgbComponents(palette.background)},1.00000` },
      groups: [
        {
          layers: [layer("Follower", "follower.svg"), layer("Lead", "lead.svg")],
          shadow: { kind: "neutral", opacity: 0.5 },
          translucency: { enabled: false, value: 0.5 },
        },
      ],
      "supported-platforms": { circles: ["watchOS"], squares: "shared" },
    },
    null,
    2,
  );
  // Short arrays stay on one line, the way the repository formatter writes them.
  const collapsed = json.replace(/\[\s+([^[\]{}]*?)\s+\]/g, (_match, items: string) => {
    return `[${items.replace(/\s*\n\s*/g, " ")}]`;
  });
  return `${collapsed}\n`;
}
