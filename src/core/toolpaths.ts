// Toolpaths for V-carve inlays, all derived from one signed distance field.
//
// sd(p) = distance from p to the shape's outline, negative inside, in mm.
//
// Pocket (V-bit of half-angle a, t = tan a): the ideal surface has depth
//   min(D, -sd / t)   inside the shape.
// Cutting along the contour sd = -l at depth l / t puts the cone's flank exactly
// on the wall, so walls are exact whatever the contour spacing; spacing only
// leaves small ridges on the floor and along the centre line of narrow parts.
//
// Plug (cut face down, start depth S, total depth Pd): cut depth
//   clamp(S + sd / t, 0, Pd)  everywhere,
// so the plug's top is the outline shrunk by S*t, and when flipped into the
// pocket its top stops S below the surface: glue gap = D - S.
//
// An end mill of radius R clears the flat floor along contours at distance
// >= (wall width) + R, so it never touches the V walls.

import { edt, INF } from "./simplify";

export interface Cut {
  z: number; // depth of this group of paths (machine Z, mm)
  paths: number[][]; // x,y pairs in board mm (y down, as in the SVG)
  closed: boolean;
  zs?: number[][]; // optional per-point Z for each path (variable-depth passes)
  cleared?: number; // already cut down to this Z where each path starts: rapid down to just above it
}

export interface Field {
  sd: Float32Array;
  W: number;
  H: number;
  res: number;
  ox: number; // mm of pixel (0,0)'s corner
  oy: number;
  maxSd: number;
  minSd: number;
}

/** Signed distance field of even-odd filled loops over a rectangle, sampled at pixel centres. */
export function signedField(loops: ArrayLike<number>[], ox: number, oy: number, wMm: number, hMm: number, res: number): Field {
  const W = Math.max(3, Math.ceil(wMm / res)), H = Math.max(3, Math.ceil(hMm / res));
  const n = W * H;
  const mask = new Uint8Array(n);
  const xs: number[] = [];
  for (let j = 0; j < H; j++) {
    const y = oy + (j + 0.5) * res;
    xs.length = 0;
    for (const l of loops) {
      const m = l.length / 2;
      for (let a = 0, b = m - 1; a < m; b = a++) {
        const ya = l[2 * a + 1], yb = l[2 * b + 1];
        if ((ya > y) !== (yb > y)) xs.push(l[2 * a] + ((y - ya) * (l[2 * b] - l[2 * a])) / (yb - ya));
      }
    }
    xs.sort((p, q) => p - q);
    for (let q = 0; q + 1 < xs.length; q += 2) {
      const i0 = Math.max(0, Math.ceil((xs[q] - ox) / res - 0.5)), i1 = Math.min(W - 1, Math.floor((xs[q + 1] - ox) / res - 0.5));
      for (let i = i0; i <= i1; i++) mask[j * W + i] = 1;
    }
  }
  return fieldFromMask(mask, W, H, res, ox, oy);
}

/** Signed distance field from a pixel mask (1 = inside), pixel (0,0)'s corner at ox, oy. */
export function fieldFromMask(mask: Uint8Array, W: number, H: number, res: number, ox: number, oy: number): Field {
  const n = W * H;
  const fin = new Float32Array(n), fout = new Float32Array(n);
  for (let i = 0; i < n; i++) { fin[i] = mask[i] ? INF : 0; fout[i] = mask[i] ? 0 : INF; }
  edt(fin, W, H);
  edt(fout, W, H);
  const sd = new Float32Array(n);
  let maxSd = -Infinity, minSd = Infinity;
  for (let i = 0; i < n; i++) {
    // The outline lies half a pixel from the nearest pixel centre of the other side.
    const v = mask[i] ? -(Math.sqrt(fin[i]) - 0.5) * res : (Math.sqrt(fout[i]) - 0.5) * res;
    sd[i] = v;
    if (v > maxSd) maxSd = v;
    if (v < minSd) minSd = v;
  }
  return { sd, W, H, res, ox, oy, maxSd, minSd };
}

// ---- iso-contours (marching squares, same scheme as the outline tracer)

const T = 0, R_ = 1, B = 2, L = 3;
const CASES: number[][][] = [[], [[L, B]], [[B, R_]], [[L, R_]], [[T, R_]], [], [[T, B]], [[T, L]], [[T, L]], [[T, B]], [], [[T, R_]], [[L, R_]], [[R_, B]], [[L, B]], []];
const CX = [0, 1, 1, 0], CY = [0, 0, 1, 1], CBIT = [8, 4, 2, 1];

/**
 * Closed loops around { v >= level }, where v = sign * sd. Outside the field the
 * value is padIn ? +inf : -inf. Returns loops in mm, simplified to tol.
 */
export function iso(f: Field, sign: 1 | -1, level: number, padIn: boolean, tol: number): number[][] {
  const { W, H } = f;
  const W2 = W + 2, H2 = H + 2;
  const lv = level + 1e-6;
  const pad = padIn ? INF : -INF;
  const val = (x: number, y: number) => (x < 1 || y < 1 || x > W || y > H ? pad : sign * f.sd[(y - 1) * W + (x - 1)]);
  const next = new Map<number, number>();
  const px = new Map<number, number>(), py = new Map<number, number>();
  const eid = (e: number, x: number, y: number) =>
    e === T ? 2 * (y * W2 + x) : e === B ? 2 * ((y + 1) * W2 + x) : e === L ? 2 * (y * W2 + x) + 1 : 2 * (y * W2 + x + 1) + 1;
  const ept = (e: number, x: number, y: number, c: number[], id: number) => {
    if (px.has(id)) return;
    const t = (a: number, b: number) => (a === b ? 0.5 : Math.max(0, Math.min(1, (lv - a) / (b - a))));
    let X: number, Y: number;
    if (e === T) { X = x + t(c[0], c[1]); Y = y; }
    else if (e === B) { X = x + t(c[3], c[2]); Y = y + 1; }
    else if (e === L) { X = x; Y = y + t(c[0], c[3]); }
    else { X = x + 1; Y = y + t(c[1], c[2]); }
    px.set(id, X); py.set(id, Y);
  };
  for (let y = 0; y < H2 - 1; y++) {
    for (let x = 0; x < W2 - 1; x++) {
      const c = [val(x, y), val(x + 1, y), val(x + 1, y + 1), val(x, y + 1)];
      const code = (c[0] >= lv ? 8 : 0) | (c[1] >= lv ? 4 : 0) | (c[2] >= lv ? 2 : 0) | (c[3] >= lv ? 1 : 0);
      if (code === 0 || code === 15) continue;
      let segs = CASES[code];
      if (code === 5 || code === 10) {
        const finite = c.map((v) => Math.max(-1e6, Math.min(1e6, v)));
        const centre = (finite[0] + finite[1] + finite[2] + finite[3]) / 4 >= lv;
        segs = code === 5 ? (centre ? [[T, L], [B, R_]] : [[T, R_], [L, B]]) : (centre ? [[T, R_], [L, B]] : [[T, L], [B, R_]]);
      }
      for (const [a, b] of segs) {
        const ea = eid(a, x, y), eb = eid(b, x, y);
        ept(a, x, y, c, ea); ept(b, x, y, c, eb);
        const ax = px.get(ea)!, ay = py.get(ea)!, dx = px.get(eb)! - ax, dy = py.get(eb)! - ay;
        const cr = [0, 0, 0, 0];
        let pos = 0, neg = 0;
        for (let q = 0; q < 4; q++) {
          cr[q] = dx * (y + CY[q] - ay) - dy * (x + CX[q] - ax);
          if (cr[q] > 1e-9) pos++; else if (cr[q] < -1e-9) neg++;
        }
        const lone = pos === 0 ? -1 : neg === 0 ? 1 : pos <= neg ? 1 : -1;
        let pick = -1, best = -1;
        for (let q = 0; q < 4; q++) {
          const side = cr[q] > 1e-9 ? 1 : cr[q] < -1e-9 ? -1 : 0;
          if (side === lone && Math.abs(cr[q]) > best) { best = Math.abs(cr[q]); pick = q; }
        }
        if (pick < 0) continue;
        const inside = (code & CBIT[pick]) !== 0;
        if ((lone > 0) === inside) next.set(ea, eb); else next.set(eb, ea);
      }
    }
  }
  const out: number[][] = [];
  for (const start of next.keys()) {
    if (!next.has(start)) continue;
    const pts: number[] = [];
    let cur: number | undefined = start;
    while (cur !== undefined && next.has(cur)) {
      // padded grid point i sits at pixel i-1's centre
      pts.push(f.ox + (px.get(cur)! - 0.5) * f.res, f.oy + (py.get(cur)! - 0.5) * f.res);
      const nx: number = next.get(cur)!;
      next.delete(cur);
      cur = nx;
    }
    if (pts.length >= 6) out.push(simplifyClosed(pts, tol));
  }
  return out;
}

function simplifyClosed(p: number[], tol: number): number[] {
  const n = p.length / 2;
  if (n < 4) return p;
  const keep = new Uint8Array(n + 1);
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = (p[2 * i] - p[0]) ** 2 + (p[2 * i + 1] - p[1]) ** 2; if (d > fd) { fd = d; far = i; } }
  keep[0] = keep[far] = keep[n] = 1;
  const X = (i: number) => p[2 * (i % n)], Y = (i: number) => p[2 * (i % n) + 1];
  const st: [number, number][] = [[0, far], [far, n]];
  while (st.length) {
    const [a, b] = st.pop()!;
    const ax = X(a), ay = Y(a), dx = X(b) - ax, dy = Y(b) - ay, l2 = dx * dx + dy * dy || 1e-12;
    let idx = -1, md = tol * tol;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((X(i) - ax) * dx + (Y(i) - ay) * dy) / l2));
      const d = (ax + t * dx - X(i)) ** 2 + (ay + t * dy - Y(i)) ** 2;
      if (d > md) { md = d; idx = i; }
    }
    if (idx >= 0) { keep[idx] = 1; st.push([a, idx], [idx, b]); }
  }
  const o: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) o.push(p[2 * i], p[2 * i + 1]);
  return o;
}

// ---- what the passes actually cut, and the leftover

/** Achieved depth (below zTop) after V passes (cones) and flat end-mill passes (discs). */
function stamp(got: Float32Array, f: Field, cuts: Cut[], zTop: number, tool: { tan: number } | { R: number }) {
  const { W, H, res, ox, oy } = f;
  for (const c of cuts) {
    c.paths.forEach((p, pi) => {
      const n = p.length / 2, zs = c.zs?.[pi];
      const segs = c.closed ? n : n - 1;
      for (let k = 0; k < Math.max(1, segs); k++) {
        const k2 = n === 1 ? 0 : (k + 1) % n;
        const ax = p[2 * k], ay = p[2 * k + 1], bx = p[2 * k2], by = p[2 * k2 + 1];
        const da = zTop - (zs ? zs[k] : c.z), db = zTop - (zs ? zs[k2] : c.z);
        const reach = "tan" in tool ? Math.max(da, db) * tool.tan : tool.R;
        const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - ox) / res)), i1 = Math.min(W - 1, Math.ceil((Math.max(ax, bx) + reach - ox) / res));
        const j0 = Math.max(0, Math.floor((Math.min(ay, by) - reach - oy) / res)), j1 = Math.min(H - 1, Math.ceil((Math.max(ay, by) + reach - oy) / res));
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-12;
        for (let j = j0; j <= j1; j++) {
          const py = oy + (j + 0.5) * res;
          for (let i = i0; i <= i1; i++) {
            const px = ox + (i + 0.5) * res;
            const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
            const d = Math.hypot(ax + t * dx - px, ay + t * dy - py);
            const dep = da + t * (db - da);
            const cut = "tan" in tool ? dep - d / tool.tan : d <= tool.R ? dep : 0;
            if (cut > got[j * W + i]) got[j * W + i] = cut;
          }
        }
      }
    });
  }
}

/** Zhang-Suen thinning, in place (1 = foreground). */
function thin(m: Uint8Array, W: number, H: number) {
  const del: number[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      del.length = 0;
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!m[i]) continue;
        const p2 = m[i - W], p3 = m[i - W + 1], p4 = m[i + 1], p5 = m[i + W + 1], p6 = m[i + W], p7 = m[i + W - 1], p8 = m[i - 1], p9 = m[i - W - 1];
        const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (b < 2 || b > 6) continue;
        const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
        let a = 0;
        for (let q = 0; q < 8; q++) if (!seq[q] && seq[q + 1]) a++;
        if (a !== 1) continue;
        if (step === 0 ? p2 * p4 * p6 || p4 * p6 * p8 : p2 * p4 * p8 || p2 * p6 * p8) continue;
        del.push(i);
      }
      for (const i of del) m[i] = 0;
      if (del.length) changed = true;
    }
  }
}

/** 8-connected skeleton -> polylines (pixel indices). */
function traceSkeleton(m: Uint8Array, W: number, H: number): number[][] {
  const nb = (i: number) => {
    const x = i % W, y = (i / W) | 0, o: number[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && m[yy * W + xx]) o.push(yy * W + xx);
    }
    return o;
  };
  const used = new Set<string>();
  const ek = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  const lines: number[][] = [];
  const walk = (start: number, next: number) => {
    const line = [start, next];
    used.add(ek(start, next));
    let prev = start, cur = next;
    for (;;) {
      const ns = nb(cur).filter((q) => q !== prev && !used.has(ek(cur, q)));
      if (nb(cur).length !== 2 || !ns.length) break; // junction or end
      used.add(ek(cur, ns[0]));
      line.push(ns[0]);
      prev = cur; cur = ns[0];
    }
    lines.push(line);
  };
  const pts: number[] = [];
  for (let i = 0; i < W * H; i++) if (m[i]) pts.push(i);
  for (const i of pts) { const n = nb(i); if (n.length !== 2) for (const q of n) if (!used.has(ek(i, q))) walk(i, q); if (!n.length) lines.push([i]); }
  for (const i of pts) for (const q of nb(i)) if (!used.has(ek(i, q))) walk(i, q); // loops
  return lines;
}

/**
 * Leftover cleanup: wherever the passes so far fall short of the ideal depth,
 * thin the shortfall to its centre line and run the V-bit along it with the
 * tip at the ideal depth of each point (never an overcut: the cone meets the
 * surface exactly at the outline). Repeats a few times on what is still left.
 */
function leftoverCuts(f: Field, sign: 1 | -1, done: { v: Cut[]; clear: Cut[]; R: number }, tan: number, depthOf: (v: number) => number, zTop: number): Cut[] {
  const { W, H, res, ox, oy } = f;
  const got = new Float32Array(W * H);
  stamp(got, f, done.v, zTop, { tan });
  if (done.R > 0) stamp(got, f, done.clear, zTop, { R: done.R });
  const out: Cut[] = [];
  for (let iter = 0; iter < 3; iter++) {
    const m = new Uint8Array(W * H);
    let any = false;
    for (let i = 0; i < W * H; i++) {
      const want = depthOf(sign * f.sd[i]);
      // 0.08 mm: above the ~0.05 mm the field and contour discretisation leave on good walls
      if (want > 0.02 && want - got[i] > 0.08) { m[i] = 1; any = true; }
    }
    if (!any) break;
    thin(m, W, H);
    const lines = traceSkeleton(m, W, H);
    if (!lines.length) break;
    const paths: number[][] = [], zs: number[][] = [];
    for (const line of lines) {
      if (line.length < 3) continue; // specks: a few hundredths of a mm, not worth a plunge
      const p: number[] = [], z: number[] = [];
      for (const i of line) { p.push(ox + ((i % W) + 0.5) * res, oy + (((i / W) | 0) + 0.5) * res); z.push(zTop - depthOf(sign * f.sd[i])); }
      if (p.length === 2) { p.push(p[0] + 0.01, p[1]); z.push(z[0]); }
      paths.push(p); zs.push(z);
    }
    if (!paths.length) break;
    const cut: Cut = { z: Math.min(...zs.map((a) => Math.min(...a))), paths, closed: false, zs };
    out.push(cut);
    stamp(got, f, [cut], zTop, { tan });
  }
  return out;
}

// ---- toolpath generators

export interface VParams { angle: number; step: number } // V-bit included angle (deg), contour spacing (mm)
export interface MillParams { dia: number; stepover: number; stepdown: number } // end mill; stepover as a fraction of dia
const RES = 0.1; // mm per field pixel
const TOL = 0.01; // mm path simplification

function bboxOf(loops: ArrayLike<number>[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of loops) for (let i = 0; i < l.length; i += 2) {
    x0 = Math.min(x0, l[i]); x1 = Math.max(x1, l[i]); y0 = Math.min(y0, l[i + 1]); y1 = Math.max(y1, l[i + 1]);
  }
  return { x0, y0, x1, y1 };
}

function resFor(wMm: number, hMm: number) {
  return Math.max(RES, Math.sqrt((wMm * hMm) / 9e6)); // keep fields under ~9 M pixels
}

/** Does segment a-b cross any of these loops (touching at a doesn't count)? */
function crossesLoops(loops: { pts: number[]; bb: number[] }[], ax: number, ay: number, bx: number, by: number): boolean {
  const sx0 = Math.min(ax, bx), sx1 = Math.max(ax, bx), sy0 = Math.min(ay, by), sy1 = Math.max(ay, by);
  const dx = bx - ax, dy = by - ay;
  for (const l of loops) {
    if (l.bb[0] > sx1 || l.bb[2] < sx0 || l.bb[1] > sy1 || l.bb[3] < sy0) continue;
    const p = l.pts, n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const cx = p[2 * j], cy = p[2 * j + 1], ex = p[2 * i] - cx, ey = p[2 * i + 1] - cy;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-12) continue;
      const t = ((cx - ax) * ey - (cy - ay) * ex) / den, u = ((cx - ax) * dy - (cy - ay) * dx) / den;
      if (t > 1e-4 && t <= 1 && u >= 0 && u <= 1) return true;
    }
  }
  return false;
}

/**
 * Nested contour levels (each level's region inside the one before, each level deeper) as continuous
 * passes: every island is cut from its outer contour inward. The bit steps over to the next contour at
 * the depth of the one it leaves (that ground is inside the region it may cut at that depth), ramps
 * down along the new contour, and goes round the ramped stretch again at full depth. It lifts only
 * between islands, not between levels.
 */
export function chainLevels(levels: Cut[], step: number): Cut[] {
  type Loop = { pts: number[]; bb: number[]; done: boolean };
  const bbOf = (p: number[]) => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); } return [x0, y0, x1, y1]; };
  const lv: Loop[][] = levels.map((c) => c.paths.filter((p) => p.length >= 6).map((p) => ({ pts: p, bb: bbOf(p), done: false })));
  const reach = step * 2.5 + 0.05; // farther than this, the next contour belongs to something else
  const out: Cut[] = [];
  for (let k0 = 0; k0 < lv.length; k0++) for (const first of lv[k0]) {
    if (first.done) continue;
    first.done = true;
    const xy: number[] = [], zs: number[] = [];
    const z0 = levels[k0].z, p0 = first.pts;
    for (let i = 0; i < p0.length; i += 2) { xy.push(p0[i], p0[i + 1]); zs.push(z0); }
    xy.push(p0[0], p0[1]); zs.push(z0);
    let k = k0, cx = p0[0], cy = p0[1];
    while (k + 1 < lv.length) {
      let best: Loop | null = null, bi = 0, bd = reach * reach;
      for (const c of lv[k + 1]) {
        if (c.done || cx < c.bb[0] - reach || cx > c.bb[2] + reach || cy < c.bb[1] - reach || cy > c.bb[3] + reach) continue;
        for (let i = 0; i < c.pts.length; i += 2) {
          const d = (c.pts[i] - cx) ** 2 + (c.pts[i + 1] - cy) ** 2;
          if (d < bd) { bd = d; best = c; bi = i; }
        }
      }
      if (!best) break;
      const nx = best.pts[bi], ny = best.pts[bi + 1];
      if (crossesLoops(lv[k], cx, cy, nx, ny)) break; // the step would leave the region: lift instead
      best.done = true;
      const za = levels[k].z, zb = levels[k + 1].z;
      const q = [...best.pts.slice(bi), ...best.pts.slice(0, bi)], n = q.length / 2;
      let per = 0;
      for (let i = 1; i <= n; i++) per += Math.hypot(q[(i % n) * 2] - q[(i - 1) * 2], q[(i % n) * 2 + 1] - q[(i - 1) * 2 + 1]);
      const ramp = Math.max(1e-6, Math.min(2, per * 0.5));
      xy.push(nx, ny); zs.push(za); // step over at the depth just cut
      let acc = 0;
      for (let i = 1; i <= n; i++) {
        const j = (i % n) * 2, h = ((i - 1) % n) * 2;
        acc += Math.hypot(q[j] - q[h], q[j + 1] - q[h + 1]);
        xy.push(q[j], q[j + 1]); zs.push(za + (zb - za) * Math.min(1, acc / ramp));
      }
      acc = 0; // the ramped stretch again, at full depth
      for (let i = 1; i <= n && acc < ramp; i++) {
        const j = (i % n) * 2, h = ((i - 1) % n) * 2;
        acc += Math.hypot(q[j] - q[h], q[j + 1] - q[h + 1]);
        xy.push(q[j], q[j + 1]); zs.push(zb);
      }
      cx = xy[xy.length - 2]; cy = xy[xy.length - 1];
      k++;
    }
    out.push({ z: z0, paths: [xy], closed: false, zs: [zs] });
  }
  return out;
}

/**
 * Join V-bit paths into longer ones. Every V path runs with its tip on the ideal surface (each point at
 * the ideal depth for its distance from the outline), so a short move between two paths that also
 * follows that surface cuts nothing that isn't meant to go: inside the pocket it takes the depth that
 * point should have anyway, and over a wall between two pockets (outside the outline) it passes just
 * above the top. The bit then stays in the work instead of lifting and plunging for every short path.
 */
function linkOnSurface(cuts: Cut[], f: Field, sign: 1 | -1, depthOf: (v: number) => number, zTop: number, maxLink = 3): Cut[] {
  const { W, H, res, ox, oy, sd } = f;
  // the shallower of the four pixels around a point: never deeper than any of them allows
  const zAt = (x: number, y: number) => {
    const fx = (x - ox) / res - 0.5, fy = (y - oy) / res - 0.5;
    const i0 = Math.max(0, Math.min(W - 1, Math.floor(fx))), j0 = Math.max(0, Math.min(H - 1, Math.floor(fy)));
    const i1 = Math.min(W - 1, i0 + 1), j1 = Math.min(H - 1, j0 + 1);
    const d = Math.min(depthOf(sign * sd[j0 * W + i0]), depthOf(sign * sd[j0 * W + i1]), depthOf(sign * sd[j1 * W + i0]), depthOf(sign * sd[j1 * W + i1]));
    return d < 0.02 ? zTop + 0.3 : zTop - d; // over a wall: just above the top
  };
  type P = { xy: number[]; z: number[] };
  const all: P[] = [];
  for (const c of cuts) c.paths.forEach((p, i) => {
    if (p.length < 2) return;
    const xy = c.closed ? [...p, p[0], p[1]] : p.slice();
    const z = c.zs?.[i] ? (c.closed ? [...c.zs[i], c.zs[i][0]] : c.zs[i].slice()) : new Array(xy.length / 2).fill(c.z);
    all.push({ xy, z });
  });
  if (!all.length) return [];
  const used = new Uint8Array(all.length);
  const chains: P[] = [];
  let cur: P | null = null;
  for (let left = all.length; left > 0; left--) {
    const ex = cur ? cur.xy[cur.xy.length - 2] : 0, ey = cur ? cur.xy[cur.xy.length - 1] : 0;
    let bi = -1, bd = Infinity, rev = false;
    for (let i = 0; i < all.length; i++) {
      if (used[i]) continue;
      const p = all[i].xy, n = p.length;
      const d0 = (p[0] - ex) ** 2 + (p[1] - ey) ** 2, d1 = (p[n - 2] - ex) ** 2 + (p[n - 1] - ey) ** 2;
      if (d0 < bd) { bd = d0; bi = i; rev = false; }
      if (d1 < bd) { bd = d1; bi = i; rev = true; }
      if (!cur) break; // the first chain starts anywhere
    }
    used[bi] = 1;
    let { xy, z } = all[bi];
    if (rev) {
      const rx: number[] = [], rz: number[] = [];
      for (let k = xy.length - 2; k >= 0; k -= 2) rx.push(xy[k], xy[k + 1]);
      for (let k = z.length - 1; k >= 0; k--) rz.push(z[k]);
      xy = rx; z = rz;
    }
    if (cur && Math.sqrt(bd) <= maxLink) {
      // the link, sampled along the surface
      const sx = xy[0], sy = xy[1], L = Math.sqrt(bd), steps = Math.max(1, Math.ceil(L / (res * 0.7)));
      for (let s = 1; s < steps; s++) { const t = s / steps, x = ex + (sx - ex) * t, y = ey + (sy - ey) * t; cur.xy.push(x, y); cur.z.push(zAt(x, y)); }
      for (let k = 0; k < xy.length; k++) cur.xy.push(xy[k]); // no spread: these arrays get long
      for (let k = 0; k < z.length; k++) cur.z.push(z[k]);
    } else {
      cur = { xy: xy.slice(), z: z.slice() };
      chains.push(cur);
    }
  }
  let zMin = Infinity;
  for (const c of chains) for (const v of c.z) if (v < zMin) zMin = v;
  return [{ z: zMin, paths: chains.map((c) => c.xy), closed: false, zs: chains.map((c) => c.z) }];
}

/**
 * Pocket into the base: end-mill floor clearing (optional), V-bit wall contours, leftover cleanup.
 * extra: surfacing still to come over this inlay (mm). The ideal depth becomes min(D, -sd/tan + extra):
 * the walls start extra*tan outside the drawn outline, so once that much is surfaced off the edge is
 * back on the drawing. Done on the depth, not by growing the shape, so thin ridges between two parts of
 * the same pocket survive as ridges.
 */
export function pocketToolpaths(loops: Float32Array[], depth: number, v: VParams, mill: MillParams | null, zTop: number, extra = 0) {
  const tan = Math.tan(((v.angle / 2) * Math.PI) / 180);
  const R = mill ? mill.dia / 2 : 0;
  const b = bboxOf(loops);
  const e = Math.max(0, Math.min(extra, depth * 0.95)), grow = e * tan;
  const m = 2 + grow;
  const res = resFor(b.x1 - b.x0 + 2 * m, b.y1 - b.y0 + 2 * m);
  const f = signedField(loops, b.x0 - m, b.y0 - m, b.x1 - b.x0 + 2 * m, b.y1 - b.y0 + 2 * m, res);
  const wall = (depth - e) * tan; // inside the outline, where the full depth is reached
  const vcuts: Cut[] = [];
  const vMax = mill ? wall : -f.minSd; // with an end mill, the V-bit only does the walls
  for (let l = -grow + v.step; l <= vMax + 1e-9; l += v.step) {
    const paths = iso(f, -1, l, false, TOL);
    if (!paths.length) break;
    vcuts.push({ z: zTop - Math.min(depth, l / tan + e), paths, closed: true });
  }
  const clear: Cut[] = [];
  if (mill) {
    const levels: number[][][] = [];
    for (let l = wall + R; ; l += mill.dia * mill.stepover) {
      const paths = iso(f, -1, l, false, TOL);
      if (!paths.length) break;
      levels.push(paths);
    }
    const passes = Math.max(1, Math.ceil(depth / mill.stepdown - 1e-9));
    for (let k = 1; k <= passes; k++) {
      const z = zTop - (depth * k) / passes;
      for (let i = levels.length - 1; i >= 0; i--) clear.push({ z, paths: levels[i], closed: true }); // centre outwards
    }
  }
  const ideal = (d: number) => Math.min(depth, Math.max(0, d / tan + e));
  const left = leftoverCuts(f, -1, { v: vcuts, clear, R }, tan, ideal, zTop);
  return { v: linkOnSurface([...chainLevels(vcuts, v.step), ...left], f, -1, ideal, zTop), clear };
}

/**
 * Plug on its own board (wMm x hMm), cut face down. Everything around the plug
 * shapes is lowered to plugDepth so the board clears the base when glued.
 */
export function plugToolpaths(loops: Float32Array[], wMm: number, hMm: number, startDepth: number, plugDepth: number, v: VParams, mill: MillParams | null, band = 0, thick = 0) {
  const tan = Math.tan(((v.angle / 2) * Math.PI) / 180);
  const R = mill ? mill.dia / 2 : 0;
  const m = R + 1;
  const res = resFor(wMm + 2 * m, hMm + 2 * m);
  const f = signedField(loops, -m, -m, wMm + 2 * m, hMm + 2 * m, res);
  const S = startDepth, Pd = plugDepth;
  const vcuts: Cut[] = [];
  const vMax = mill ? (Pd - S) * tan : f.maxSd;
  for (let l = -S * tan + v.step; l <= vMax + 1e-9; l += v.step) {
    if (l > f.maxSd) break;
    const paths = iso(f, 1, l, true, TOL);
    if (!paths.length) break;
    vcuts.push({ z: -Math.min(Pd, Math.max(0, S + l / tan)), paths, closed: true });
  }
  const clear: Cut[] = [];
  if (mill) {
    const levels: number[][][] = [];
    const reachOut = band > 0 ? band : f.maxSd; // cut out: only the band around the plug is lowered
    const l0 = (Pd - S) * tan + R, dl = mill.dia * mill.stepover;
    const ls: number[] = [];
    for (let l = l0; l <= reachOut + 1e-9; l += dl) ls.push(l);
    if (band > 0 && (!ls.length || ls[ls.length - 1] < band - 0.01)) ls.push(Math.max(l0, band)); // the band's outer edge exactly
    for (const l of ls) {
      const paths = iso(f, 1, l, true, TOL);
      if (paths.length) levels.push(paths);
    }
    const passes = Math.max(1, Math.ceil(Pd / mill.stepdown - 1e-9));
    for (let k = 1; k <= passes; k++) {
      const z = -(Pd * k) / passes;
      for (const paths of levels) clear.push({ z, paths, closed: true }); // from the plugs outwards
    }
  }
  // beyond the band (when cutting out) the board stays as it is: nothing to clean up there
  const ideal = (sd: number) => (band > 0 && mill && sd > band ? 0 : Math.min(Pd, Math.max(0, S + sd / tan)));
  const left = leftoverCuts(f, 1, { v: vcuts, clear, R }, tan, ideal, 0);
  const cutout = band > 0 && mill && thick > 0 ? profileToolpaths(iso(f, 1, band + R, true, TOL), thick, mill) : [];
  return { v: linkOnSurface([...chainLevels(vcuts, v.step), ...left], f, 1, ideal, 0), clear, cutout };
}

/**
 * Zigzag surfacing of the whole board from zStart down to zEnd. The cutter runs past the edges,
 * unless inset >= 0: then its centre stays that far inside them (fixtures taller than the cut).
 */
export function surfacingToolpaths(wMm: number, hMm: number, mill: MillParams, zStart: number, zEnd: number, inset = -1): Cut[] {
  const R = mill.dia / 2, step = mill.dia * mill.stepover;
  const x0 = inset >= 0 ? inset : -R - 1, x1 = inset >= 0 ? wMm - inset : wMm + R + 1;
  const y0 = inset >= 0 ? inset : 0, y1 = inset >= 0 ? hMm - inset : hMm;
  const ys: number[] = [];
  for (let y = y0; y < y1 + step; y += step) ys.push(Math.min(y, y1));
  const zig: number[] = [];
  ys.forEach((y, i) => { if (i % 2) zig.push(x1, y, x0, y); else zig.push(x0, y, x1, y); });
  const cuts: Cut[] = [];
  const passes = Math.max(1, Math.ceil((zStart - zEnd) / mill.stepdown - 1e-9));
  for (let k = 1; k <= passes; k++) cuts.push({ z: zStart - ((zStart - zEnd) * k) / passes, paths: [zig], closed: false });
  return cuts;
}

/**
 * Trim a plug board to what lands on the base: a cut through the board along each side of
 * `keep` (board coords, y down) that lies inside it, the cutter on the waste side. Each line is
 * one continuous path, ramping down a step per run and back, with tabs on the last passes.
 */
/**
 * Cut through along closed loops (the tool's centre on them): a continuous ramp, one stepdown per lap,
 * a last lap at the bottom, with tabs left standing so the pieces stay put until the end.
 */
export function profileToolpaths(loops: number[][], thick: number, mill: MillParams, zTop = 0): Cut[] {
  const zEnd = -(thick + 0.1); // 0.1 mm into what is below
  const tabH = Math.max(1, Math.min(2.5, thick * 0.3)), tabTop = -thick + tabH, tabLen = 6 + mill.dia;
  const paths: number[][] = [], zs: number[][] = [];
  for (const l0 of loops) {
    if (l0.length < 6) continue;
    // points at most 1 mm apart, so ramps and tabs land where they should
    const l: number[] = [];
    for (let i = 0, n = l0.length / 2; i < n; i++) {
      const ax = l0[2 * i], ay = l0[2 * i + 1], bx = l0[(2 * i + 2) % l0.length], by = l0[(2 * i + 3) % l0.length];
      const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay)));
      for (let s = 0; s < k; s++) l.push(ax + ((bx - ax) * s) / k, ay + ((by - ay) * s) / k);
    }
    const n = l.length / 2, cum = [0];
    for (let i = 1; i <= n; i++) cum.push(cum[i - 1] + Math.hypot(l[(i % n) * 2] - l[(i - 1) * 2], l[(i % n) * 2 + 1] - l[(i - 1) * 2 + 1]));
    const per = cum[n];
    if (per < 1) continue;
    const nTabs = per < 30 ? 0 : Math.max(3, Math.round(per / 80));
    const inTab = (s: number) => { for (let k = 0; k < nTabs; k++) if (Math.abs(s - ((k + 0.5) * per) / nTabs) <= tabLen / 2) return true; return false; };
    const passes = Math.max(1, Math.ceil(-zEnd / mill.stepdown - 1e-9));
    const P: number[] = [], Z: number[] = [];
    for (let k = 0; k <= passes; k++) {
      for (let i = k === 0 ? 0 : 1; i <= n; i++) {
        const j = (i % n) * 2, s = cum[i];
        const z = k === passes ? zEnd : zEnd * Math.min(1, (k + s / per) / passes);
        P.push(l[j], l[j + 1]); Z.push(zTop + (nTabs && inTab(s % per) ? Math.max(z, tabTop) : z));
      }
    }
    paths.push(P); zs.push(Z);
  }
  return paths.length ? [{ z: zTop + zEnd, paths, closed: false, zs }] : [];
}

/**
 * Cutting the finished piece (w x h, board coords) out of a bigger board: the tool's centre path round
 * a rectangle (corner radius r), an ellipse, or the artwork (every round's pockets) band mm out.
 */
export function pieceOutline(w: number, h: number, shape: number, r: number, band: number, R: number, rounds: Float32Array[][]): number[][] {
  if (shape === 1) {
    const a = w / 2 + R, b = h / 2 + R, n = Math.max(64, Math.ceil((Math.PI * (a + b)) / 1));
    const l: number[] = [];
    for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2; l.push(w / 2 + a * Math.cos(t), h / 2 + b * Math.sin(t)); }
    return [l];
  }
  if (shape === 2 && rounds.length) {
    // distance to the union of every round's pockets: the smallest of the distances to each
    const m = band + R + 3, res = Math.max(0.25, resFor(w + 2 * m, h + 2 * m)); // a cut-out line needs no finer
    const fs = rounds.filter((l) => l.length).map((l) => signedField(l, -m, -m, w + 2 * m, h + 2 * m, res));
    if (fs.length) {
      const f = { ...fs[0], sd: Float32Array.from(fs[0].sd) };
      for (const g of fs.slice(1)) for (let i = 0; i < f.sd.length; i++) if (g.sd[i] < f.sd[i]) f.sd[i] = g.sd[i];
      const loops = iso(f, 1, band + R, true, TOL);
      // only the outer loops: gaps inside the artwork stay part of the piece
      const inside = (l: number[], x: number, y: number) => { let c = false; for (let i = 0, n = l.length / 2, j = n - 1; i < n; j = i++) { const xi = l[2 * i], yi = l[2 * i + 1], xj = l[2 * j], yj = l[2 * j + 1]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
      const outer = loops.filter((l, i) => !loops.some((o, j) => j !== i && inside(o, l[0], l[1])));
      if (outer.length) return outer;
    }
  }
  // rectangle: corners rounded to r, the tool's centre R further out
  const rr = Math.max(0, Math.min(r, w / 2, h / 2)) + R, l: number[] = [];
  const corner = (cx: number, cy: number, a0: number) => { for (let k = 0; k <= 8; k++) { const t = a0 + (k / 8) * (Math.PI / 2); l.push(cx + rr * Math.cos(t), cy + rr * Math.sin(t)); } };
  const i = rr - R; // corner centres sit r in from the piece's corners
  corner(w - i, h - i, 0); corner(i, h - i, Math.PI / 2); corner(i, i, Math.PI); corner(w - i, i, (3 * Math.PI) / 2);
  return [l];
}

export function trimToolpaths(wMm: number, hMm: number, keep: { x0: number; y0: number; x1: number; y1: number }, thick: number, mill: MillParams): Cut[] {
  const R = mill.dia / 2, zEnd = -(thick + 0.1);
  const tabH = Math.max(1, Math.min(2.5, thick * 0.3)), tabTop = -thick + tabH, tabLen = 6 + mill.dia;
  const lines: [number, number, number, number][] = [];
  const ext = R + 1;
  if (keep.x0 > 0.5) lines.push([keep.x0 - R, -ext, keep.x0 - R, hMm + ext]);
  if (keep.x1 < wMm - 0.5) lines.push([keep.x1 + R, -ext, keep.x1 + R, hMm + ext]);
  if (keep.y0 > 0.5) lines.push([-ext, keep.y0 - R, wMm + ext, keep.y0 - R]);
  if (keep.y1 < hMm - 0.5) lines.push([-ext, keep.y1 + R, wMm + ext, keep.y1 + R]);
  const paths: number[][] = [], zs: number[][] = [];
  for (const [ax, ay, bx, by] of lines) {
    const len = Math.hypot(bx - ax, by - ay), n = Math.max(2, Math.ceil(len));
    const nTabs = Math.max(2, Math.round(len / 90));
    const inTab = (s: number) => {
      for (let k = 0; k < nTabs; k++) if (Math.abs(s - ((k + 0.5) * len) / nTabs) <= tabLen / 2) return true;
      return false;
    };
    const passes = Math.max(1, Math.ceil((-zEnd) / mill.stepdown - 1e-9));
    const P: number[] = [], Z: number[] = [];
    for (let k = 0; k <= passes; k++) {
      const fwd = k % 2 === 0;
      for (let i = 0; i <= n; i++) {
        if (k > 0 && i === 0) continue; // continues from the end of the last run
        const u = fwd ? i / n : 1 - i / n;
        const s = u * len;
        // ramp: each run goes one step deeper along its length; the last run stays at the bottom
        const z = k === passes ? zEnd : zEnd * Math.min(1, (k + i / n) / passes);
        P.push(ax + (bx - ax) * u, ay + (by - ay) * u);
        Z.push(inTab(s) ? Math.max(z, tabTop) : z);
      }
    }
    paths.push(P); zs.push(Z);
  }
  return lines.length ? [{ z: zEnd, paths, closed: false, zs }] : [];
}
