// Machine / bit settings and the V-carve geometry derived from them.

import type { Wood } from "./woods";

export type SizeMode = "image" | "board"; // height follows the image, or the board is entered
export type FitMode = "contain" | "cover" | "stretch" | "custom";

export interface MachineSettings {
  widthMm: number; // base board width
  heightMm: number; // base board height (entered in "board" mode, derived in "image" mode)
  marginMm: number; // plain base-wood border around the artwork
  sizeMode: SizeMode;
  fit: FitMode; // how the image sits on an entered board
  imgX: number; // "custom" placement: image top-left on the board, mm
  imgY: number;
  imgWidthMm: number; // "custom" placement: image width, mm (height keeps the image's proportions)
  imgRot: number; // the image turned by this many degrees (counter-clockwise); its bounding box is what gets placed
  vAngle: number; // included angle of the V-bit, degrees
  pocketDepth: number; // mm
  glueGap: number; // extra plug depth so the plug bottoms out on the walls, mm
  surfacePerRound: number; // material removed by each surfacing pass, mm
  surfComp: number; // 1 = cut each round's inlay wider by the surfacing still to come, so it ends at the drawn size
  minRetained: number; // thinnest inlay edge still worth keeping, mm
  minLineMm: number; // thinnest line / narrowest region kept (never below what the bit can hold)
  minAreaMm2: number; // islands smaller than this are filled by the surrounding wood
  colorWeight: number; // 0 = "Light & dark" (lightness only), 1 = "Color" (full perceptual distance), 2 = "Image tones" (picked per tone)
  toneCount: number; // image tones: how many colours to look for at most
  smoothing: number; // 0 = raw pixel edges, 1 = strongly rounded region borders
  cureHours: number; // glue cure time before surfacing
  // Tools and feeds (mm, mm/min). One file per tool per operation.
  vFeed: number;
  vPlunge: number;
  vStep: number; // spacing of V-carve contours
  vDia: number; // V-bit: cutting diameter at the top of the cone
  vTip: number; // flat at the tip (0 = sharp)
  vFlutes: number;
  vShank: number;
  rpm: number; // before each tool had its own: the starting value for vRpm, millRpm, surfRpm and fxRpm
  vRpm: number; // spindle speed of each tool
  millRpm: number;
  surfRpm: number;
  fxRpm: number;
  millOn: number; // 1 = clear pocket floors with a flat end mill, 0 = V-bit only
  millDia: number;
  millFlutes: number;
  millLen: number; // cutting (flute) length
  millShank: number;
  millFeed: number;
  millPlunge: number;
  millStepdown: number;
  millStepover: number; // % of diameter
  surfDia: number;
  surfFlutes: number;
  surfShank: number;
  surfFeed: number;
  surfStepdown: number;
  surfStepover: number; // % of diameter
  feedPreset: number;
  surfZero: number;
  bigStock: number; // 1 = the base board is bigger than the piece: the piece is cut out of it at the end
  stockW: number; // that board, mm
  stockH: number;
  pieceX: number; // the piece's bottom-left corner, this far in from the board's corner (= the corner stop's), mm
  pieceY: number;
  cutShape: number; // the cut-out: 0 = rectangle, 1 = ellipse, 2 = round the artwork
  cutRadius: number; // rectangle: corner radius, mm
  cutBand: number; // round the artwork: this far out from it, mm
  toolChange: number; // 0 = one file per tool, 1 = manual change at M6, 2 = automatic tool changer
  toolLen: number; // after a change: 0 = the controller's M6 macro measures the tool, 1 = G43 H# offsets, 2 = stop (M0) to touch off Z
  tMill: number; // tool numbers (0 = not set)
  tV: number;
  tSurf: number;
  tKit: number;
  plugCut: number; // 1 = lower only a band round the plug and cut it out of its board; 0 = lower the whole board
  plugBand: number; // that band, mm // surfacing Z0: 0 = the bare base beside the plug, 1 = the top of the glued plug board // 0 careful, 1 standard, 2 aggressive: feeds and depths per pass follow the bits; -1 = typed by hand
  safeZ: number;
  zeroMode: number; // 0 = zero X/Y on the board's corner each time, 1 = machine coordinates of the corner stop (G10/G54)
  zeroX: number; // corner stop offset: machine X/Y of the stop's inner corner (the boards' corner)
  zeroY: number;
  machineX: number; // the machine's work area, mm
  machineY: number;
  flavor: "mach3" | "generic";
  // Workholding kit (corner stop, side stops, offset clamps) cut from sheet stock
  fxThick: number;
  fxPitch: number; // spoilboard hole grid
  fxBolt: number; // M5 / M6 / M8
  fxTool: number;
  fxFeed: number;
  fxPlunge: number;
  fxStepdown: number;
  fxStepover: number; // % of the kit cutter, bolt-head pockets
  fxWasher: number; // 1 = bolt pockets take a washer under the head
  fxHold: number; // how the kit's sheet is held while it is cut: 0 = tape and CA, 1 = washers or screws at its edges
  fxStock: number; // 1 = the kit is laid out on a sheet the user already has (fxStockW x fxStockH)
  fxStockW: number;
  fxStockH: number;
  fxHoleOff: number; // the first spoilboard hole, from the table's corner (X and Y)
  fxCorners: number; // how many corner stops
  fxCornerLen: number; // corner stop arm length
  fxSide: number; // how many side stops
  fxSideLen: number;
  fxCams: number; // cam clamps: round lobe, curved handle
  fxCamDia: number;
  fxCamHandle: number;
  fxLevers: number; // lever clamps: slot, round nose
  fxLeverLen: number;
}

export type NumericSetting = { [K in keyof MachineSettings]: MachineSettings[K] extends number ? K : never }[keyof MachineSettings];

/** Settings that belong to one artwork: its size and placement, how its image is simplified, and its board. Everything else is the workshop's (machine, bits, feeds, depths, kit) and is shared by every project. */
export const PROJECT_KEYS: readonly (keyof MachineSettings)[] = ["widthMm", "heightMm", "marginMm", "sizeMode", "fit", "imgX", "imgY", "imgWidthMm", "imgRot", "minLineMm", "colorWeight", "toneCount", "smoothing", "bigStock", "stockW", "stockH", "pieceX", "pieceY", "cutShape", "cutRadius", "cutBand"];
/** The workshop part of a project's settings. */
export function shopPart(s: MachineSettings): Partial<MachineSettings> {
  return Object.fromEntries(Object.entries(s).filter(([k]) => !(PROJECT_KEYS as readonly string[]).includes(k))) as Partial<MachineSettings>;
}

export const DEFAULT_SETTINGS: MachineSettings = {
  widthMm: 297,
  heightMm: 210,
  marginMm: 0,
  sizeMode: "image",
  fit: "contain",
  imgX: 0,
  imgY: 0,
  imgWidthMm: 0,
  imgRot: 0,
  vAngle: 90,
  pocketDepth: 2,
  glueGap: 0.5,
  surfacePerRound: 0.1,
  surfComp: 1,
  minRetained: 0.5,
  minLineMm: 2,
  minAreaMm2: 4,
  colorWeight: 0,
  toneCount: 8,
  smoothing: 0.7,
  cureHours: 24,
  vFeed: 1000,
  vPlunge: 300,
  vStep: 0.15,
  vDia: 12.7,
  vTip: 0,
  vFlutes: 2,
  vShank: 6.35,
  rpm: 18000,
  vRpm: 18000,
  millRpm: 18000,
  surfRpm: 16000,
  fxRpm: 18000,
  millOn: 1,
  millDia: 3.175,
  millFlutes: 2,
  millLen: 12,
  millShank: 3.175,
  millFeed: 1200,
  millPlunge: 300,
  millStepdown: 1,
  millStepover: 40,
  surfDia: 22,
  surfFlutes: 2,
  surfShank: 6.35,
  surfFeed: 2000,
  surfStepdown: 0.5,
  surfStepover: 40,
  feedPreset: -1,
  surfZero: 0,
  bigStock: 0,
  stockW: 400,
  stockH: 300,
  pieceX: 10,
  pieceY: 10,
  cutShape: 0,
  cutRadius: 0,
  cutBand: 5,
  toolChange: 0,
  toolLen: 0,
  tMill: 0,
  tV: 0,
  tSurf: 0,
  tKit: 0,
  plugCut: 1,
  plugBand: 3, // projects keep the feeds they had until a preset is chosen
  safeZ: 5,
  zeroMode: 0,
  zeroX: 70, // with the machine homed to the table corner: first hole 50 mm in, inner corner 20 mm past it
  zeroY: 70,
  machineX: 600,
  machineY: 400,
  flavor: "mach3",
  fxThick: 12,
  fxPitch: 50,
  fxBolt: 6,
  fxTool: 3.175,
  fxFeed: 1000,
  fxPlunge: 300,
  fxStepdown: 2,
  fxStepover: 45,
  fxWasher: 1,
  fxHold: 0,
  fxStock: 0,
  fxStockW: 400,
  fxStockH: 300,
  fxHoleOff: 50,
  fxCorners: 1,
  fxCornerLen: 100,
  fxSide: 2,
  fxSideLen: 140,
  fxCams: 2,
  fxCamDia: 76,
  fxCamHandle: 90,
  fxLevers: 2,
  fxLeverLen: 145,
};

export const SIZE_PRESETS: { label: string; widthMm: number; heightMm: number }[] = [
  { label: "Coaster", widthMm: 100, heightMm: 100 },
  { label: "A5", widthMm: 210, heightMm: 148 },
  { label: "A4", widthMm: 297, heightMm: 210 },
  { label: "A3", widthMm: 420, heightMm: 297 },
  { label: "Poster", widthMm: 600, heightMm: 400 },
];

export interface Rect { x: number; y: number; w: number; h: number }

/** The bounding box of a w x h image turned by deg degrees. */
export function rotatedSize(w: number, h: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  return [w * c + h * s, w * s + h * c];
}
/** An angle in (-180, 180]. */
export const normAngle = (d: number) => { const a = ((((d + 180) % 360) + 360) % 360) - 180; return a === -180 ? 180 : a; };

/** Board size, the artwork area inside the border, and where the image is drawn (all mm). */
export function boardLayout(s: MachineSettings, imgW: number, imgH: number): { wMm: number; hMm: number; art: Rect; draw: Rect } {
  const m = Math.max(0, s.marginMm);
  const ar = imgH / imgW;
  if (s.sizeMode === "image") {
    const artW = Math.max(1, s.widthMm - 2 * m), artH = artW * ar;
    const art = { x: m, y: m, w: artW, h: artH };
    return { wMm: s.widthMm, hMm: artH + 2 * m, art, draw: art };
  }
  const art = { x: m, y: m, w: Math.max(1, s.widthMm - 2 * m), h: Math.max(1, s.heightMm - 2 * m) };
  if (s.fit === "stretch") return { wMm: s.widthMm, hMm: s.heightMm, art, draw: art };
  if (s.fit === "custom" && s.imgWidthMm > 0) {
    return { wMm: s.widthMm, hMm: s.heightMm, art, draw: { x: s.imgX, y: s.imgY, w: s.imgWidthMm, h: s.imgWidthMm * ar } };
  }
  const k = s.fit === "cover" ? Math.max(art.w / imgW, art.h / imgH) : Math.min(art.w / imgW, art.h / imgH); // "custom" not yet sized: start as Fit
  const dw = imgW * k, dh = imgH * k;
  return { wMm: s.widthMm, hMm: s.heightMm, art, draw: { x: art.x + (art.w - dw) / 2, y: art.y + (art.h - dh) / 2, w: dw, h: dh } };
}

export const V_ANGLES = [30, 60, 90, 120];

export const FEED_PRESETS = ["Careful", "Standard", "Aggressive"] as const;
/** Settings a preset writes. */
export const FEED_KEYS = ["vFeed", "vPlunge", "millFeed", "millPlunge", "millStepdown", "millStepover", "surfFeed", "surfStepdown", "surfStepover"] as const;
/** Settings a preset reads: change one and the preset is worked out again. */
export const BIT_KEYS = ["vRpm", "millRpm", "surfRpm", "vAngle", "vDia", "vFlutes", "pocketDepth", "millDia", "millFlutes", "millLen", "surfDia", "surfFlutes"] as const;

/**
 * Feeds and depths per pass from the bits, for hardwood: chip load (mm per tooth) grows with the
 * cutter's diameter and is capped; feed = rpm x flutes x chip load. A V-bit is rated on the width it
 * actually cuts at the pocket's depth.
 */
export function presetFeeds(s: MachineSettings, k: number) {
  const ck = [0.006, 0.01, 0.015][k], cap = [0.05, 0.08, 0.11][k], plunge = [0.25, 0.33, 0.5][k];
  const chip = (d: number) => Math.min(cap, Math.max(0.008, d * ck));
  const feed = (d: number, fl: number, rpm: number) => Math.min(8000, Math.max(100, Math.round((rpm * Math.max(1, fl) * chip(d)) / 50) * 50));
  const r10 = (v: number) => Math.max(20, Math.round(v / 10) * 10);
  const tan = Math.tan(((Math.min(s.vAngle, 120) / 2) * Math.PI) / 180);
  const vEff = Math.min(s.vDia, Math.max(1, 2 * s.pocketDepth * tan));
  const vFeed = feed(vEff, s.vFlutes, s.vRpm), millFeed = feed(s.millDia, s.millFlutes, s.millRpm), surfFeed = feed(s.surfDia, s.surfFlutes, s.surfRpm);
  return {
    vFeed, vPlunge: r10(vFeed * plunge),
    millFeed, millPlunge: r10(millFeed * plunge),
    millStepdown: Math.max(0.2, Math.round(Math.min(s.millDia * [0.25, 0.5, 0.8][k], s.millLen * 0.8) * 10) / 10),
    millStepover: [35, 45, 55][k],
    surfFeed, surfStepdown: [0.3, 0.5, 1][k], surfStepover: [35, 45, 60][k],
    chips: { v: chip(vEff), mill: chip(s.millDia), surf: chip(s.surfDia) },
  };
}

export interface Derived {
  surfTotal: number; // worst case: removed above the first inlay after the last round
  needDepth: number; // depth an edge must reach to survive all surfacing
  minFeatureFine: number; // narrowest region the bit can hold at needDepth
  minFeature: number; // what cleanup actually uses: max(user's thinnest line, bit limit)
  plugDepth: number;
  warnings: string[];
}

export function derive(s: MachineSettings, base: Wood, tones: Wood[]): Derived {
  const tan = Math.tan(((s.vAngle / 2) * Math.PI) / 180);
  const rounds = Math.max(1, tones.length); // upper bound until round planning runs
  const surfTotal = rounds * s.surfacePerRound;
  const needDepth = s.minRetained + surfTotal;
  // With surfacing made up for, an edge is cut wider by exactly what surfacing takes off, so only the
  // depth it must keep at the end counts; without, the whole surfacing allowance does.
  const minFeatureFine = 2 * tan * (s.surfComp ? s.minRetained : needDepth);
  const minFeature = Math.max(s.minLineMm, minFeatureFine);
  const plugDepth = s.pocketDepth + s.glueGap;
  const warnings: string[] = [];

  if (s.pocketDepth < needDepth) {
    warnings.push(
      `Pocket depth ${fmt(s.pocketDepth)} mm is shallower than the ${fmt(needDepth)} mm needed to survive ${rounds} surfacing passes.`,
    );
  }
  for (const t of tones) {
    if (t.thickness < plugDepth + 0.5) {
      warnings.push(`${t.name} is ${fmt(t.thickness)} mm thick; plugs need at least ${fmt(plugDepth + 0.5)} mm (plug depth + 0.5 mm backing).`);
    }
  }
  if (s.bigStock && (s.pieceX + s.widthMm > s.stockW - 1 || s.pieceY + s.heightMm > s.stockH - 1)) {
    warnings.push(`The piece (${fmt(s.widthMm, 0)} × ${fmt(s.heightMm, 0)} mm, ${fmt(s.pieceX, 0)} / ${fmt(s.pieceY, 0)} mm in from the corner) doesn't fit on the ${fmt(s.stockW, 0)} × ${fmt(s.stockH, 0)} mm board, with room for the cut-out round it.`);
  }
  if (s.bigStock) {
    // how far past the piece the cutters reach: the cut-out's end mill (both its sides of the line), the
    // artwork band when the edge follows the artwork, and the surfacing (2 mm round the piece + 0.5 mm)
    const R = s.millDia / 2, cut = (s.cutShape === 2 ? s.cutBand : 0) + 2 * R, surf = 2.5;
    const need = Math.max(cut, surf) + 0.5;
    const sides: [string, number][] = [["left", s.pieceX], ["front", s.pieceY], ["right", s.stockW - s.pieceX - s.widthMm], ["back", s.stockH - s.pieceY - s.heightMm]];
    const short = sides.filter(([, m]) => m < need);
    if (short.length) warnings.push(`The cut-out reaches ${fmt(need, 1)} mm past the piece, but on the ${short.map(([n, m]) => `${n} only ${fmt(Math.max(0, m), 1)} mm`).join(", ")} of board is left: the end mill would run off the board into the stops or clamps there. Move the piece in (step 1) or use a bigger board.`);
  }
  const bw = s.bigStock ? s.stockW : s.widthMm, bh = s.bigStock ? s.stockH : s.heightMm;
  if (bw > s.machineX || bh > s.machineY) {
    const turned = bw <= s.machineY && bh <= s.machineX;
    warnings.push(`The board (${fmt(bw, 0)} × ${fmt(bh, 0)} mm) is bigger than the machine's work area (${fmt(s.machineX, 0)} × ${fmt(s.machineY, 0)} mm)${turned ? ". Turn the board a quarter: swap width and height in step 1." : "."}`);
  }
  // the bits themselves
  const vReach = Math.max(0, (s.vDia - s.vTip) / 2) / tan; // how deep the cone goes
  if (vReach < plugDepth) warnings.push(`The ${fmt(s.vDia)} mm V-bit's cone is only ${fmt(vReach)} mm deep at ${s.vAngle}°, but plugs are cut ${fmt(plugDepth)} mm deep: its shank would rub the walls. Use a wider V-bit or shallower pockets.`);
  if (s.vTip > 0) warnings.push(`The V-bit has a ${fmt(s.vTip)} mm flat tip; the files assume a sharp point, so lines thinner than ${fmt(s.vTip)} mm won't come out and walls sit ${fmt(s.vTip / 2)} mm off.`);
  if (s.millOn && s.millLen < s.pocketDepth) warnings.push(`The end mill cuts only ${fmt(s.millLen)} mm deep, less than the ${fmt(s.pocketDepth)} mm pocket.`);
  if (s.millOn && s.millStepdown > s.millLen) warnings.push(`Depth per pass (${fmt(s.millStepdown)} mm) is more than the end mill's cutting length (${fmt(s.millLen)} mm).`);
  if (s.millOn && s.millShank < s.millDia - 0.01) warnings.push(`The end mill's shank (${fmt(s.millShank)} mm) is thinner than its cutter (${fmt(s.millDia)} mm): check the numbers, the shank holds it.`);
  if (s.toolChange === 2) {
    const miss = [s.millOn && !s.tMill ? "end mill" : "", !s.tV ? "V-bit" : "", !s.tSurf ? "surfacing bit" : ""].filter(Boolean);
    if (miss.length) warnings.push(`Automatic tool changer: enter the tool number of the ${miss.join(", ")} (Tool changes). Files can't be made without them.`);
  }
  const left = base.thickness - surfTotal - s.pocketDepth;
  if (left < 4) {
    warnings.push(`Only ${fmt(left)} mm of ${base.name} would remain under the pockets. Use a thicker base or shallower pockets.`);
  }
  return { surfTotal, needDepth, minFeatureFine, minFeature, plugDepth, warnings };
}

export function fmt(n: number, d = 2): string {
  return (Math.round(n * 10 ** d) / 10 ** d).toString();
}

/** Working resolution: fine enough for the smallest feature, bounded for speed. */
export function pxPerMm(widthMm: number, heightMm: number): number {
  return Math.min(8, 1600 / Math.max(widthMm, heightMm));
}
