// Workholding kit cut from sheet stock on the same machine: an L-shaped corner
// stop, straight side stops, cam clamps and slotted lever clamps, all bolted into the
// spoilboard's hole grid.
//
// Parts are described as "inside" tests in their own millimetre frame (y up),
// rasterised to a signed distance field and traced, so any union / cut-out works
// and the tool offsets come from the same field. Holes and slots are cut first,
// the outline last, with tabs so parts stay put until the end.

import { fieldFromMask, iso, type Cut, type Field } from "./toolpaths";

export type PartId = "corner" | "side" | "cam" | "lever";
export const PART_IDS: PartId[] = ["corner", "side", "cam", "lever"];

export interface FixtureSettings {
  thick: number; // sheet thickness
  pitch: number; // spoilboard hole grid
  bolt: number; // 5, 6 or 8 (metric bolt size)
  tool: number; // flat end mill diameter
  feed: number;
  plunge: number;
  stepdown: number;
  cornerLen: number; // corner stop: arm length from the inner corner
  sides: number; // side stops in the kit
  sideLen: number;
  cams: number; // cam clamps: round lobe, curved handle
  camDia: number;
  camHandle: number; // handle length beyond the lobe
  levers: number; // lever clamps: slot and round nose
  leverLen: number;
}

/** Ready-made sizes; every number can also be typed in. */
export const SIZES: Record<PartId, Record<"S" | "M" | "L", Partial<FixtureSettings>>> = {
  corner: { S: { cornerLen: 80 }, M: { cornerLen: 100 }, L: { cornerLen: 150 } },
  side: { S: { sideLen: 90 }, M: { sideLen: 140 }, L: { sideLen: 240 } },
  cam: { S: { camDia: 60, camHandle: 70 }, M: { camDia: 76, camHandle: 90 }, L: { camDia: 96, camHandle: 120 } },
  lever: { S: { leverLen: 110 }, M: { leverLen: 145 }, L: { leverLen: 190 } },
};

export const BOLTS: Record<number, { clear: number; head: number; headH: number }> = {
  5: { clear: 5.5, head: 8.5, headH: 5 },
  6: { clear: 6.5, head: 10, headH: 6 },
  8: { clear: 8.5, head: 13, headH: 8 },
};

export const ARM = 40; // width of the stops
const STD_LENGTHS = [10, 12, 16, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80];

export interface PartDef {
  id: PartId;
  name: string;
  x0: number; y0: number; x1: number; y1: number; // bbox, part frame
  material: (x: number, y: number) => boolean; // solid after through holes
  counterbore: (x: number, y: number) => boolean; // pocket from the top, cbDepth deep
  noTab: (x: number, y: number) => boolean; // reference faces: keep tabs away
  bolts: [number, number][]; // bolt centres (lever: the two ends of its slot)
}

const disc = (cx: number, cy: number, r: number) => (x: number, y: number) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
/** Stadium around segment a-b. */
const capsule = (ax: number, ay: number, bx: number, by: number, r: number) => (x: number, y: number) => {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-12;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
  return (ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2 <= r * r;
};
/** Rectangle with rounded corners. */
const rrect = (x0: number, y0: number, x1: number, y1: number, r: number) => (x: number, y: number) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + r, Math.min(x1 - r, x)), cy = Math.max(y0 + r, Math.min(y1 - r, y));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const any = (fs: ((x: number, y: number) => boolean)[]) => (x: number, y: number) => fs.some((f) => f(x, y));

/** Depth of the counterbore for the bolt head; 0 when the sheet is too thin for one. */
export function cbDepth(s: FixtureSettings): number {
  const d = Math.min(BOLTS[s.bolt].headH + 0.5, s.thick - 5);
  return d >= 2 ? d : 0;
}

/** Bolt to buy: through the part below the counterbore plus ~12 mm of thread in the spoilboard. */
export function boltLength(s: FixtureSettings): string {
  const need = s.thick - cbDepth(s) + 12;
  const L = STD_LENGTHS.find((l) => l >= need) ?? Math.ceil(need / 5) * 5;
  return `M${s.bolt} × ${L} socket head`;
}

/**
 * Cam clamp: a round lobe of radius R whose bolt hole sits e off centre, and a
 * curved handle that tapers to a rounded tip. Turning it moves the lobe's edge
 * between R - e and R + e from the bolt. When 2e covers a grid pitch, some hole
 * always reaches.
 */
export function camDims(s: FixtureSettings) {
  const R = s.camDia / 2, hh = BOLTS[s.bolt].head / 2 + 0.5;
  const e = Math.max(2, Math.min(s.pitch / 2 + 1, R - hh - 6));
  const L = s.camHandle;
  // handle centre line: quadratic Bezier from inside the lobe, curving back over the hole side
  const P0: [number, number] = [-R * 0.1, R * 0.45], P1: [number, number] = [R * 0.75, R + L * 0.45], P2: [number, number] = [-L * 0.2, R + L];
  return { R, e, L, P0, P1, P2, root: R * 0.6, tip: Math.max(5, R * 0.18) };
}
export function camHandle(s: FixtureSettings, t: number): [number, number, number] {
  const c = camDims(s), u = 1 - t;
  return [u * u * c.P0[0] + 2 * u * t * c.P1[0] + t * t * c.P2[0], u * u * c.P0[1] + 2 * u * t * c.P1[1] + t * t * c.P2[1], c.root + (c.tip - c.root) * Math.pow(t, 0.8)];
}

/** Lever clamp: a slot (up to one grid pitch) behind a round nose. */
export const LEVER_R = ARM / 2;
export function leverDims(s: FixtureSettings) {
  const nose = Math.max(30, s.leverLen - 2 * LEVER_R); // slot back end to nose centre
  const slot = Math.max(0, Math.min(s.pitch, nose - 15));
  return { nose, slot };
}

/** Distance range from a bolt to the board edge the clamp can press. */
export function clampReach(kind: "cam" | "lever", s: FixtureSettings): [number, number] {
  if (kind === "lever") { const { nose, slot } = leverDims(s); return [nose + LEVER_R - slot, nose + LEVER_R]; }
  const { R, e } = camDims(s);
  return [R - e, R + e];
}

/** Bolt holes along a stop of length len, one pitch apart, centred. */
function holesAlong(len: number, p: number, margin: number): number[] {
  const n = Math.max(1, Math.floor((len - 2 * margin) / p + 1e-9) + 1);
  const start = (len - (n - 1) * p) / 2;
  return Array.from({ length: n }, (_, k) => start + k * p);
}

export function partDefs(s: FixtureSettings, R: number): Record<PartId, PartDef> {
  const p = s.pitch, b = BOLTS[s.bolt], hc = b.clear / 2, hh = b.head / 2 + 0.5;
  const cb = cbDepth(s) > 0;
  const holeTest = (hs: [number, number][], r: number) => (x: number, y: number) => hs.some(([cx, cy]) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r);

  // Corner stop: inner corner at (0,0), the board sits in x >= 0, y >= 0. Holes from the corner hole outwards.
  const A = Math.max(p * 0.6, s.cornerLen), w = ARM, h = -w / 2;
  const cHoles: [number, number][] = [[h, h]];
  for (let k = 1; h + k * p <= A - 12; k++) cHoles.push([h + k * p, h], [h, h + k * p]);
  const rr = R + 0.75, ra = rr * 0.45; // relief so the board's corner never meets the cutter's fillet
  const cornerSolid = any([rrect(-w, -w, A, 0, 5), rrect(-w, -w, 0, A, 5)]);
  const cornerRelief = disc(-ra, -ra, rr);
  const cHole = holeTest(cHoles, hc), cCb = holeTest(cHoles, hh);
  const corner: PartDef = {
    id: "corner", name: "Corner stop",
    x0: -w, y0: -w, x1: A, y1: A,
    material: (x, y) => cornerSolid(x, y) && !cornerRelief(x, y) && !cHole(x, y),
    counterbore: (x, y) => cb && cCb(x, y),
    noTab: (x, y) => x > -3 && y > -3, // the two inner faces the board butts against
    bolts: cHoles,
  };

  // Side stop: a straight fence, both long faces are references.
  const SL = Math.max(ARM + 10, s.sideLen);
  const sHoles = holesAlong(SL, p, w / 2).map((x): [number, number] => [x, w / 2]);
  const sideSolid = rrect(0, 0, SL, w, 3);
  const sHole = holeTest(sHoles, hc), sCb = holeTest(sHoles, hh);
  const side: PartDef = {
    id: "side", name: "Side stop",
    x0: 0, y0: 0, x1: SL, y1: w,
    material: (x, y) => sideSolid(x, y) && !sHole(x, y),
    counterbore: (x, y) => cb && sCb(x, y),
    noTab: (x) => x > 8 && x < SL - 8, // tabs on the short ends only
    bolts: sHoles,
  };

  // Lever: slide it until the nose touches the board, swing it toward square to wedge, tighten.
  const lv = leverDims(s);
  const lBody = capsule(0, 0, lv.nose, 0, LEVER_R);
  const slot = capsule(0, 0, lv.slot, 0, hc), slotCb = capsule(0, 0, lv.slot, 0, hh);
  const lever: PartDef = {
    id: "lever", name: "Lever clamp",
    x0: -LEVER_R, y0: -LEVER_R, x1: lv.nose + LEVER_R, y1: LEVER_R,
    material: (x, y) => lBody(x, y) && !slot(x, y),
    counterbore: (x, y) => cb && slotCb(x, y),
    noTab: (x) => x > lv.nose - 4 || x < 0, // nose and back end stay smooth
    bolts: [[0, 0], [lv.slot, 0]],
  };

  // Cam: lobe centred at (0,0), bolt hole at (e,0), curved handle sweeping up from the lobe.
  const cam = camDims(s);
  const blobs: [number, number, number][] = [];
  for (let k = 0; k <= 160; k++) blobs.push(camHandle(s, k / 160));
  let hx0 = Infinity, hx1 = -Infinity, hy1 = -Infinity;
  for (const [x, y, r] of blobs) { hx0 = Math.min(hx0, x - r); hx1 = Math.max(hx1, x + r); hy1 = Math.max(hy1, y + r); }
  const handle = (x: number, y: number) => blobs.some(([cx, cy, r]) => Math.abs(y - cy) <= r && (x - cx) ** 2 + (y - cy) ** 2 <= r * r);
  const camPart: PartDef = {
    id: "cam", name: "Cam clamp",
    x0: Math.min(-cam.R, hx0), y0: -cam.R, x1: Math.max(cam.R, hx1), y1: hy1,
    material: (x, y) => (x * x + y * y <= cam.R * cam.R || handle(x, y)) && (x - cam.e) ** 2 + y * y > hc * hc,
    counterbore: (x, y) => cb && (x - cam.e) ** 2 + y * y <= hh * hh,
    noTab: (x, y) => x * x + y * y < (cam.R + 3) ** 2, // the lobe presses the board: tabs on the handle only
    bolts: [[cam.e, 0]],
  };
  return { corner, side, cam: camPart, lever };
}

function fieldOf(def: PartDef, test: (x: number, y: number) => boolean, res: number, m: number): Field {
  const ox = def.x0 - m, oy = def.y0 - m;
  const W = Math.ceil((def.x1 - def.x0 + 2 * m) / res), H = Math.ceil((def.y1 - def.y0 + 2 * m) / res);
  const mask = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) {
    const y = oy + (j + 0.5) * res;
    for (let i = 0; i < W; i++) if (test(ox + (i + 0.5) * res, y)) mask[j * W + i] = 1;
  }
  return fieldFromMask(mask, W, H, res, ox, oy);
}

const loopArea = (l: number[]) => {
  let a = 0;
  for (let i = 0, n = l.length / 2, k = n - 1; i < n; k = i++) a += l[2 * k] * l[2 * i + 1] - l[2 * i] * l[2 * k + 1];
  return a / 2;
};

/** Part outline (y up, part frame) for drawings: outer loop first, then holes. */
export function partOutline(def: PartDef, res = 0.25): number[][] {
  const f = fieldOf(def, def.material, res, 2);
  const loops = iso(f, -1, 0, false, 0.05);
  return loops.sort((a, b) => Math.abs(loopArea(b)) - Math.abs(loopArea(a)));
}

/** Resample a closed loop to points at most `step` apart; returns the points without repeating the first. */
function resample(l: number[], step: number): number[] {
  const o: number[] = [];
  const n = l.length / 2;
  for (let i = 0; i < n; i++) {
    const ax = l[2 * i], ay = l[2 * i + 1], bx = l[(2 * i + 2) % l.length], by = l[(2 * i + 3) % l.length];
    const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let q = 0; q < k; q++) o.push(ax + ((bx - ax) * q) / k, ay + ((by - ay) * q) / k);
  }
  return o;
}

/**
 * One continuous path down a closed loop: each lap descends one step, then a
 * flat lap at the bottom. `floor(x, y)` raises the path where tabs stay.
 */
function spiralDown(loop: number[], zFrom: number, zTo: number, stepdown: number, floor?: (i: number) => number): { pts: number[]; zs: number[] } {
  const pts = resample(loop, 1);
  const n = pts.length / 2;
  const seg: number[] = [0];
  for (let i = 1; i <= n; i++) seg.push(seg[i - 1] + Math.hypot(pts[(2 * i) % (2 * n)] - pts[2 * i - 2], pts[(2 * i + 1) % (2 * n)] - pts[2 * i - 1]));
  const per = seg[n];
  const laps = Math.max(1, Math.ceil((zFrom - zTo) / stepdown - 1e-9));
  const P: number[] = [], Z: number[] = [];
  for (let lap = 0; lap <= laps; lap++) {
    for (let i = 0; i < n; i++) {
      const t = lap === laps ? 1 : (lap + seg[i] / per) / laps;
      const z = zFrom + (zTo - zFrom) * Math.min(1, t);
      P.push(pts[2 * i], pts[2 * i + 1]);
      Z.push(floor ? Math.max(z, floor(i)) : z);
    }
  }
  P.push(pts[0], pts[1]); // close the flat lap
  Z.push(floor ? Math.max(zTo, floor(0)) : zTo);
  return { pts: P, zs: Z };
}

export interface FixtureJob {
  cuts: Cut[]; // board frame (y down), ready for writeGcode with stockH = sheetH
  sheetW: number;
  sheetH: number;
  tabs: number;
}

/** Toolpaths for `count` copies of a part laid out in a row on one sheet. */
export function fixtureToolpaths(id: PartId, count: number, s: FixtureSettings): FixtureJob {
  const R = s.tool / 2;
  const def = partDefs(s, R)[id];
  const res = 0.1, m = R + 2;
  const T = s.thick, zEnd = -(T + 0.2); // 0.2 mm into the spoilboard so parts come free
  const tabH = Math.max(1.5, Math.min(3, T * 0.25)), tabTop = -T + tabH, tabLen = 6 + s.tool;
  const cbd = cbDepth(s);

  const fm = fieldOf(def, def.material, res, m);
  const toolLoops = iso(fm, 1, R, true, 0.01).sort((a, b) => Math.abs(loopArea(b)) - Math.abs(loopArea(a)));
  // the outer loop surrounds the part; the rest run inside holes and slots
  const outer = toolLoops[0], holes = toolLoops.slice(1);

  // counterbores: concentric clearing passes, from the centre outwards
  const cbLevels: number[][][] = [];
  if (cbd > 0) {
    const fc = fieldOf(def, def.counterbore, res, m);
    for (let l = R; ; l += s.tool * 0.45) {
      const paths = iso(fc, -1, l, false, 0.01);
      if (!paths.length) break;
      cbLevels.push(paths);
    }
    cbLevels.reverse();
  }

  // tab positions on the outer loop, kept off reference faces
  const op = resample(outer, 1), on = op.length / 2;
  const arc: number[] = [0];
  for (let i = 1; i < on; i++) arc.push(arc[i - 1] + Math.hypot(op[2 * i] - op[2 * i - 2], op[2 * i + 1] - op[2 * i - 1]));
  const per = arc[on - 1] + Math.hypot(op[0] - op[2 * on - 2], op[1] - op[2 * on - 1]);
  const nTabs = Math.max(2, Math.round(per / 130));
  const ok = (i: number) => !def.noTab(op[2 * i], op[2 * i + 1]);
  const centres: number[] = [];
  for (let k = 0; k < nTabs; k++) {
    const want = ((k + 0.5) * per) / nTabs;
    let best = -1, bd = Infinity;
    for (let i = 0; i < on; i++) {
      if (!ok(i)) continue;
      const d = Math.min(Math.abs(arc[i] - want), per - Math.abs(arc[i] - want));
      const far = centres.every((c) => Math.min(Math.abs(arc[i] - c), per - Math.abs(arc[i] - c)) > tabLen * 2);
      if (d < bd && far) { bd = d; best = i; }
    }
    if (best >= 0) centres.push(arc[best]);
  }
  const inTab = (i: number) => centres.some((c) => {
    const d = Math.min(Math.abs(arc[i] - c), per - Math.abs(arc[i] - c));
    return d <= tabLen / 2;
  });

  // layout: copies side by side along X (long side horizontal)
  const pw = def.x1 - def.x0, ph = def.y1 - def.y0;
  const gap = s.tool + 6, margin = s.tool + 5;
  const cols = count > 3 ? Math.ceil(count / 2) : count, rows = Math.ceil(count / cols);
  const sheetW = 2 * margin + cols * pw + (cols - 1) * gap, sheetH = 2 * margin + rows * ph + (rows - 1) * gap;
  const place = (c: number) => (x: number, y: number): [number, number] =>
    [margin + (c % cols) * (pw + gap) + (x - def.x0), sheetH - (margin + Math.floor(c / cols) * (ph + gap) + (y - def.y0))];
  const map = (pts: number[], c: number) => {
    const f = place(c), o: number[] = [];
    for (let i = 0; i < pts.length; i += 2) o.push(...f(pts[i], pts[i + 1]));
    return o;
  };

  const cuts: Cut[] = [];
  if (cbLevels.length) {
    const passes = Math.max(1, Math.ceil(cbd / s.stepdown - 1e-9));
    for (let k = 1; k <= passes; k++) {
      const z = -(cbd * k) / passes;
      for (const level of cbLevels) {
        const paths: number[][] = [];
        for (let c = 0; c < count; c++) for (const l of level) paths.push(map(l, c));
        cuts.push({ z, paths, closed: true });
      }
    }
  }
  const insideCb = (l: number[]) => {
    let x = 0, y = 0;
    for (let i = 0; i < l.length; i += 2) { x += l[i]; y += l[i + 1]; }
    return cbd > 0 && def.counterbore(x / (l.length / 2), y / (l.length / 2));
  };
  const holePaths: number[][] = [], holeZs: number[][] = [];
  for (let c = 0; c < count; c++) for (const l of holes) {
    const sp = spiralDown(l, insideCb(l) ? -cbd : 0, zEnd, s.stepdown);
    holePaths.push(map(sp.pts, c)); holeZs.push(sp.zs);
  }
  if (holePaths.length) cuts.push({ z: zEnd, paths: holePaths, closed: false, zs: holeZs });
  const outerPaths: number[][] = [], outerZs: number[][] = [];
  for (let c = 0; c < count; c++) {
    const sp = spiralDown(op, 0, zEnd, s.stepdown, (i) => (inTab(i) ? tabTop : -Infinity));
    outerPaths.push(map(sp.pts, c)); outerZs.push(sp.zs);
  }
  cuts.push({ z: zEnd, paths: outerPaths, closed: false, zs: outerZs });
  return { cuts, sheetW, sheetH, tabs: centres.length };
}
