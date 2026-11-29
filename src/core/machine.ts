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
  rpm: number;
  millOn: number; // 1 = clear pocket floors with a flat end mill, 0 = V-bit only
  millDia: number;
  millFeed: number;
  millPlunge: number;
  millStepdown: number;
  millStepover: number; // % of diameter
  surfDia: number;
  surfFeed: number;
  surfStepdown: number;
  surfStepover: number; // % of diameter
  safeZ: number;
  zeroMode: number; // 0 = zero X/Y on the board's corner each time, 1 = machine coordinates of the corner stop (G10/G54)
  zeroHoleX: number; // machine X/Y of the corner stop's corner bolt (its inner corner is 20 mm further in X and Y)
  zeroHoleY: number;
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
  fxWasher: number; // 1 = bolt pockets take a washer under the head
  fxHold: number; // how the kit's sheet is held while it is cut: 0 = tape and CA, 1 = washers or screws at its edges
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

export const DEFAULT_SETTINGS: MachineSettings = {
  widthMm: 297,
  heightMm: 210,
  marginMm: 0,
  sizeMode: "image",
  fit: "contain",
  imgX: 0,
  imgY: 0,
  imgWidthMm: 0,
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
  rpm: 18000,
  millOn: 1,
  millDia: 3.175,
  millFeed: 1200,
  millPlunge: 300,
  millStepdown: 1,
  millStepover: 40,
  surfDia: 22,
  surfFeed: 2000,
  surfStepdown: 0.5,
  surfStepover: 40,
  safeZ: 5,
  zeroMode: 0,
  zeroHoleX: 50, // with the machine homed to the table corner, the corner stop sits on the first hole
  zeroHoleY: 50,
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
  fxWasher: 1,
  fxHold: 0,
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
  if (s.widthMm > s.machineX || s.heightMm > s.machineY) {
    const turned = s.widthMm <= s.machineY && s.heightMm <= s.machineX;
    warnings.push(`The board (${fmt(s.widthMm, 0)} × ${fmt(s.heightMm, 0)} mm) is bigger than the machine's work area (${fmt(s.machineX, 0)} × ${fmt(s.machineY, 0)} mm)${turned ? ". Turn the board a quarter: swap width and height in step 1." : "."}`);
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
