// Nesting the workholding kit: real part shapes, four turns each, many orders.
//
// Every part's outline, grown by half the gap the cutter needs between parts,
// is rasterised once per turn. Parts are then dropped bottom-left onto an
// occupancy grid, one after another; the turn that keeps the used rectangle
// smallest wins. Random orders and turn choices are tried until the time runs
// out, and the layout on the fewest, smallest sheets is kept.

import { kitGap, kitMargin, partDefs, partFootprint, placer, type FixtureSettings, type KitItem, type Placement, type Rot, type Sheet } from "./fixtures";

const ROTS: Rot[] = [0, 90, 180, 270];

interface Mask {
  w: number; h: number; // in cells
  a: Int16Array; b: Int16Array; // per row: first and last occupied cell (a > b: empty row)
  ox: number; oy: number; // mm from the turned part's bbox corner to cell (0,0)'s corner
  pw: number; ph: number; // turned part bbox, mm
}

function inPoly(poly: number[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, n = poly.length / 2, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i], yi = poly[2 * i + 1], xj = poly[2 * j], yj = poly[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function buildMask(poly: number[], g: number, pw: number, ph: number): Mask {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < poly.length; i += 2) { x0 = Math.min(x0, poly[i]); x1 = Math.max(x1, poly[i]); y0 = Math.min(y0, poly[i + 1]); y1 = Math.max(y1, poly[i + 1]); }
  const ox = Math.floor(x0 / g) * g, oy = Math.floor(y0 / g) * g;
  const w = Math.ceil((x1 - ox) / g) + 1, h = Math.ceil((y1 - oy) / g) + 1;
  const a = new Int16Array(h).fill(w), b = new Int16Array(h).fill(-1);
  // a cell counts if its centre is inside the outline grown by most of a cell (conservative)
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const cx = ox + (i + 0.5) * g, cy = oy + (j + 0.5) * g;
    if (inPoly(poly, cx, cy)) { if (i < a[j]) a[j] = i; if (i > b[j]) b[j] = i; }
  }
  return { w, h, a, b, ox, oy, pw, ph };
}

/** Rows are filled solid between their first and last cell: parts never nest inside each other's holes. */
class Grid {
  occ: Uint8Array;
  constructor(public W: number, public H: number) { this.occ = new Uint8Array(W * H); }
  /** Last occupied cell in row y between x0 and x1, or -1. */
  lastIn(y: number, x0: number, x1: number): number {
    const r = y * this.W;
    for (let x = x1; x >= x0; x--) if (this.occ[r + x]) return x;
    return -1;
  }
  /** Lowest, then leftmost free spot for the mask, or null. */
  drop(m: Mask): [number, number] | null {
    for (let y = 0; y + m.h <= this.H; y++) {
      let x = 0;
      scan: while (x + m.w <= this.W) {
        for (let j = 0; j < m.h; j++) {
          if (m.a[j] > m.b[j]) continue;
          const hit = this.lastIn(y + j, x + m.a[j], x + m.b[j]);
          if (hit >= 0) { x = hit - m.a[j] + 1; continue scan; } // jump past what is in the way
        }
        return [x, y];
      }
    }
    return null;
  }
  put(m: Mask, x: number, y: number) {
    for (let j = 0; j < m.h; j++) {
      if (m.a[j] > m.b[j]) continue;
      this.occ.fill(1, (y + j) * this.W + x + m.a[j], (y + j) * this.W + x + m.b[j] + 1);
    }
  }
}

export interface NestResult { sheets: Sheet[]; tries: number; area: number; score: number }

/**
 * How good a layout is, lower is better: fewest sheets; then as little as possible on the extra
 * sheets of each thickness (the first sheet of a thickness is cut anyway, the others are what it
 * costs to be short of room); then the least sheet in all.
 */
export function layoutScore(sheets: Sheet[]): number {
  let extra = 0, total = 0;
  const seen = new Set<number>();
  for (const sh of sheets) {
    total += sh.w * sh.h;
    if (seen.has(sh.thick)) extra += sh.w * sh.h + 1e5 * sh.parts.length; // fewer parts there first, then less room
    seen.add(sh.thick);
  }
  return sheets.length * 1e15 + extra * 1e4 + total;
}

/** A seeded random number generator, so a layout can be repeated. */
function rng(seed: number) {
  let t = seed >>> 0;
  return () => { t += 0x6d2b79f5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Search for a tight layout within maxW x maxH for budgetMs. onBetter is called
 * with every improvement, so a page can show progress.
 */
export function nestKit(items: KitItem[], s: FixtureSettings, maxW: number, maxH: number, budgetMs: number, onBetter?: (r: NestResult) => void, seed = 12345): NestResult {
  const pad = kitGap(s) / 2, mg = kitMargin(s);
  const defs = items.map((it) => partDefs(it.s, it.s.tool / 2)[it.id]);
  const area = Math.max(1, (maxW - 2 * mg + 2 * pad) * (maxH - 2 * mg + 2 * pad));
  const g = area > 6e5 ? 2 : area > 1.5e5 ? 1.5 : 1; // cell size, mm
  const GW = Math.floor((maxW - 2 * mg + 2 * pad) / g), GH = Math.floor((maxH - 2 * mg + 2 * pad) / g);

  // masks per part and turn (outline grown by pad plus most of a cell, so cell centres are conservative)
  const masks = new Map<number, Mask[]>();
  for (const [n, it] of items.entries()) {
    const d = defs[n], fp = partFootprint(d, pad + g * 0.75);
    masks.set(n, ROTS.map((rot) => {
      const at = placer(d, { item: n, id: it.id, x: 0, y: 0, rot }), poly: number[] = [];
      for (let i = 0; i < fp.length; i += 2) poly.push(...at(fp[i], fp[i + 1]));
      const turned = rot === 90 || rot === 270;
      const w = d.x1 - d.x0, h = d.y1 - d.y0;
      return buildMask(poly, g, turned ? h : w, turned ? w : h);
    }));
  }
  const list: number[] = []; // item index per part
  for (const [n, it] of items.entries()) for (let k = 0; k < it.count; k++) list.push(n);
  const partArea = (n: number) => { const d = defs[n]; return (d.x1 - d.x0) * (d.y1 - d.y0); };

  const layout = (order: number[], rotsFor: (n: number, k: number) => Rot[]): { sheets: Sheet[]; score: number } | null => {
    const sheets: Sheet[] = [];
    let grid = new Grid(GW, GH), cur: Sheet = { w: 0, h: 0, thick: items[order[0]]?.s.thick ?? s.thick, parts: [] };
    sheets.push(cur);
    let usedW = 0, usedH = 0;
    for (let k = 0; k < order.length; k++) {
      const n = order[k], id = items[n].id;
      if (items[n].s.thick !== cur.thick) { // a new thickness starts a new sheet
        grid = new Grid(GW, GH); cur = { w: 0, h: 0, thick: items[n].s.thick, parts: [] }; sheets.push(cur); usedW = 0; usedH = 0;
      }
      type Cand = { rot: Rot; x: number; y: number; m: Mask; score: number };
      let best = null as Cand | null;
      for (let attempt = 0; attempt < 2 && !best; attempt++) {
        for (const rot of rotsFor(n, k)) {
          const m = masks.get(n)![ROTS.indexOf(rot)];
          const spot = grid.drop(m);
          if (!spot) continue;
          const [x, y] = spot;
          const nw = Math.max(usedW, x + m.w), nh = Math.max(usedH, y + m.h);
          const score = nw * nh + 0.01 * (y * GW + x);
          if (!best || score < best.score) best = { rot, x, y, m, score };
        }
        if (!best) {
          if (!cur.parts.length) return null; // does not fit an empty sheet
          grid = new Grid(GW, GH); cur = { w: 0, h: 0, thick: cur.thick, parts: [] }; sheets.push(cur); usedW = 0; usedH = 0;
        }
      }
      if (!best) return null;
      grid.put(best.m, best.x, best.y);
      usedW = Math.max(usedW, best.x + best.m.w); usedH = Math.max(usedH, best.y + best.m.h);
      // cell (x, y) corner on the sheet: grid origin is at mg - pad
      const px = mg - pad + best.x * g - best.m.ox, py = mg - pad + best.y * g - best.m.oy;
      cur.parts.push({ item: n, id, x: px, y: py, rot: best.rot });
    }
    let total = 0;
    for (const sh of sheets) {
      for (const pl of sh.parts) {
        const m = masks.get(pl.item)![ROTS.indexOf(pl.rot)];
        sh.w = Math.max(sh.w, pl.x + m.pw + mg); sh.h = Math.max(sh.h, pl.y + m.ph + mg);
      }
      total += sh.w * sh.h;
    }
    void total;
    return { sheets, score: layoutScore(sheets) };
  };

  const t0 = performance.now();
  const rand = rng(seed);
  let best: { sheets: Sheet[]; score: number } | null = null;
  let tries = 0;
  const consider = (r: { sheets: Sheet[]; score: number } | null) => {
    tries++;
    if (r && (!best || r.score < best.score - 1e-6)) {
      best = r;
      onBetter?.({ sheets: r.sheets, tries, area: r.sheets.reduce((a, sh) => a + sh.w * sh.h, 0), score: r.score });
    }
  };
  // first: biggest parts first, every turn allowed
  const thickOf = (n: number) => items[n].s.thick;
  const byArea = [...list].sort((a, b) => thickOf(b) - thickOf(a) || partArea(b) - partArea(a));
  consider(layout(byArea, () => ROTS));
  // then random orders (biased toward big parts first) and random turn subsets
  while (performance.now() - t0 < budgetMs) {
    const order = list.map((n) => ({ n, k: partArea(n) * (0.4 + rand()) })).sort((a, b) => thickOf(b.n) - thickOf(a.n) || b.k - a.k).map((o) => o.n);
    if (rand() < 0.3) { // swap two parts of the same thickness
      const i = Math.floor(rand() * order.length), j = Math.floor(rand() * order.length);
      if (thickOf(order[i]) === thickOf(order[j])) [order[i], order[j]] = [order[j], order[i]];
    }
    const pick = list.map(() => ROTS.filter(() => rand() < 0.6));
    consider(layout(order, (_id, k) => (pick[k].length ? pick[k] : ROTS)));
  }
  const b = best as { sheets: Sheet[]; score: number } | null;
  return { sheets: b?.sheets ?? [], tries, area: b ? b.sheets.reduce((a, sh) => a + sh.w * sh.h, 0) : 0, score: b?.score ?? Infinity };
}

export type { Placement };
