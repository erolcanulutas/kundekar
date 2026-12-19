// Workshop drawings: inline SVG, drawn to scale from the project's real numbers.
// Plan views use the fixture frame: y up, X0 Y0 = the board's corner in the corner stop.

import { ARM, camDims, camHandle, clampReach, LEVER_R, leverDims, partDefs, partOutline, counterboreOutline, placer, type FixtureSettings, type KitItem, type PartId, type Sheet } from "./core/fixtures";

const INK = "#231c15", INK3 = "#7a6b58", TURQ = "#1c6b66", TURQ_S = "#d4e3dc", RULE = "#c9b99b", BOARD_BG = "#ddcfb5", RED = "#a8402a";

const n1 = (v: number) => (Math.round(v * 10) / 10).toString();
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function pathOf(loops: number[][], tx: (x: number, y: number) => [number, number]): string {
  return loops.map((l) => {
    let d = "";
    for (let i = 0; i < l.length; i += 2) { const [x, y] = tx(l[i], l[i + 1]); d += `${i ? "L" : "M"}${n1(x)} ${n1(y)}`; }
    return d + "Z";
  }).join("");
}

// ---- fixture outlines, cached per setting set

const outlineCache = new Map<string, Record<PartId, number[][]>>();
const cbCache = new Map<string, Record<PartId, number[][]>>();
/** Each part's bolt-head pockets (part frame), cached like the outlines. */
export function cbOutlines(s: FixtureSettings): Record<PartId, number[][]> {
  const key = JSON.stringify([s.pitch, s.bolt, s.tool, s.thick, s.washer, s.cornerLen, s.sideLen, s.camDia, s.camHandle, s.leverLen]);
  let o = cbCache.get(key);
  if (!o) {
    const d = partDefs(s, s.tool / 2);
    o = { corner: counterboreOutline(d.corner, s), side: counterboreOutline(d.side, s), cam: counterboreOutline(d.cam, s), lever: counterboreOutline(d.lever, s) };
    cbCache.set(key, o);
  }
  return o;
}

export function outlines(s: FixtureSettings): Record<PartId, number[][]> {
  const key = JSON.stringify([s.pitch, s.bolt, s.tool, s.thick, s.cornerLen, s.sideLen, s.camDia, s.camHandle, s.leverLen]);
  let o = outlineCache.get(key);
  if (!o) {
    const d = partDefs(s, s.tool / 2);
    o = { corner: partOutline(d.corner), side: partOutline(d.side), cam: partOutline(d.cam), lever: partOutline(d.lever) };
    outlineCache.set(key, o);
  }
  return o;
}

// ---- where everything goes on the spoilboard

interface Placed { id: PartId; s: FixtureSettings; x: number; y: number; rot: number; bolts: [number, number][]; poly: number[] } // rot in degrees, part frame -> world
export interface SetupLayout { W: number; H: number; parts: Placed[]; grid: [number, number]; missing: number; table?: SpoilTable }
/** The spoilboard in plan (corner stop's inner corner = 0,0): its edges, and the holes start holeOff in from them. */
export interface SpoilTable { x0: number; y0: number; x1: number; y1: number; holeOff: number }

function inside(poly: number[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, n = poly.length / 2, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i], yi = poly[2 * i + 1], xj = poly[2 * j], yj = poly[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const overlaps = (a: number[], b: number[]) => {
  for (let i = 0; i < a.length; i += 2) if (inside(b, a[i], a[i + 1])) return true;
  for (let i = 0; i < b.length; i += 2) if (inside(a, b[i], b[i + 1])) return true;
  return false;
};

/** Where the set's parts go around a W x H board. Uses the first corner stop, every side stop and every clamp in the set. */
export function setupLayout(W: number, H: number, base: FixtureSettings, items: KitItem[], table?: SpoilTable): SetupLayout {
  const s = base;
  const p = s.pitch, g0 = -ARM / 2; // grid passes through the corner stop's holes
  const gx = (k: number) => g0 + k * p;
  const parts: Placed[] = [];
  const make = (id: PartId, ps: FixtureSettings, x: number, y: number, rot: number, bolts: [number, number][]): Placed => {
    const out = outlines(ps);
    const a = (rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    const w = (px: number, py: number): [number, number] => [x + px * c - py * sn, y + px * sn + py * c];
    const loop = out[id][0], poly: number[] = [];
    for (let i = 0; i < loop.length; i += 2) poly.push(...w(loop[i], loop[i + 1]));
    return { id, s: ps, x, y, rot, bolts: bolts.map(([bx, by]) => w(bx, by)), poly };
  };
  // the board, slightly shrunk: clamps may touch it, never sit on it
  const board = [0.8, 0.8, W - 0.8, 0.8, W - 0.8, H - 0.8, 0.8, H - 0.8];
  // on the spoilboard: every bolt on one of its holes, the part itself on the table
  const onTable = (pl: Placed) => {
    if (!table) return true;
    const t = table, e = 0.5;
    const holeOk = pl.bolts.every(([x, y]) => x >= t.x0 + t.holeOff - e && x <= t.x1 - t.holeOff + e && y >= t.y0 + t.holeOff - e && y <= t.y1 - t.holeOff + e);
    let partOk = true;
    for (let i = 0; i < pl.poly.length; i += 2) if (pl.poly[i] < t.x0 - 1 || pl.poly[i] > t.x1 + 1 || pl.poly[i + 1] < t.y0 - 1 || pl.poly[i + 1] > t.y1 + 1) { partOk = false; break; }
    return holeOk && partOk;
  };
  const free = (pl: Placed) => onTable(pl) && !overlaps(pl.poly, board) && parts.every((q) => !overlaps(pl.poly, q.poly));
  const cs = items.find((it) => it.id === "corner")?.s ?? s;
  parts.push(make("corner", cs, 0, 0, 0, partDefs(cs, s.tool / 2).corner.bolts.filter(([x, y]) => x < 0 || y < 0).slice(0, 3)));
  const expand = (id: PartId) => items.filter((it) => it.id === id).flatMap((it) => Array<FixtureSettings>(it.count).fill(it.s));

  // side stops continue the corner stop's faces: along the bottom and up the left side
  const sideList = expand("side");
  let kb = Math.ceil((cs.cornerLen + 10 + ARM / 2 - g0) / p), kl = kb; // first hole column clear of the corner stop's arm
  for (const [i, ss] of sideList.entries()) {
    const sd = partDefs(ss, s.tool / 2).side, SL = sd.x1, h0 = sd.bolts[0][0];
    const roomB = gx(kb) - h0 + SL * 0.5 < W, roomL = gx(kl) - h0 + SL * 0.5 < H;
    const wantB = (i % 2 === 0) === W >= H; // alternate, starting on the longer side
    const two = sd.bolts.slice(0, 2);
    const sb = make("side", ss, gx(kb) - h0, -ARM, 0, two), sl = make("side", ss, 0, gx(kl) - h0, 90, two);
    if (roomB && onTable(sb) && (wantB || !roomL || !onTable(sl))) { parts.push(sb); kb += Math.ceil((SL + 10) / p); }
    else if (roomL && onTable(sl)) { parts.push(sl); kl += Math.ceil((SL + 10) / p); }
  }

  // clamps on the two free sides (right: x = W, top: y = H), cams first, then levers
  type Side = { edge: number; len: number; n: [number, number]; t: [number, number]; at: (d: number, u: number) => [number, number] };
  const sidesOf: Side[] = [
    { edge: W, len: H, n: [-1, 0], t: [0, 1], at: (d, u) => [W + d, u] },
    { edge: H, len: W, n: [0, -1], t: [1, 0], at: (d, u) => [u, H + d] },
  ];
  // holes whose distance to the edge this clamp can cover, best first
  const holeDistances = (kind: "cam" | "lever", cs2: FixtureSettings, sd2: Side) => {
    const [rMin, rMax] = clampReach(kind, cs2), best = kind === "cam" ? camDims(cs2).R + camDims(cs2).e * 0.55 : (rMin + rMax) / 2;
    const ds: number[] = [];
    for (let k = Math.ceil((sd2.edge + rMin - g0) / p); gx(k) - sd2.edge <= rMax; k++) {
      const d = gx(k) - sd2.edge;
      if (d >= rMin + 0.5 && d <= rMax - 0.5) ds.push(d);
    }
    return ds.sort((a, b) => Math.abs(a - best) - Math.abs(b - best));
  };
  const placeOne = (kind: "cam" | "lever", s: FixtureSettings, sd2: Side, d: number, u: number, other = false): Placed | null => {
    const [bx, by] = sd2.at(d, u), n = sd2.n, t = sd2.t;
    const onEdge = (cu: number) => cu >= 4 && cu <= sd2.len - 4; // the pressing point must be on the board edge
    if (kind === "lever") {
      const L = leverDims(s).nose + LEVER_R, sPos = L - d; // bolt position along the slot
      if (!onEdge(u)) return null;
      const rot = (Math.atan2(n[1], n[0]) * 180) / Math.PI; // nose (frame +x) toward the board
      return make("lever", s, bx - sPos * n[0], by - sPos * n[1], rot, [[sPos, 0]]);
    }
    const cam = camDims(s), c = Math.max(-1, Math.min(1, (d - cam.R) / cam.e));
    // of the two turned positions, take the one whose handle points away from the board
    const vOf = (sg: number): [number, number] => { const sn = sg * Math.sqrt(1 - c * c); return [c * n[0] + sn * t[0], c * n[1] + sn * t[1]]; };
    const away = (v: [number, number]) => v[1] * n[0] - v[0] * n[1]; // handle direction . n
    const pref = away(vOf(1)) <= away(vOf(-1)) ? 1 : -1;
    const v = vOf(other ? -pref : pref); // bolt -> lobe centre; the other way round when the first doesn't fit
    const rot = (Math.atan2(-v[1], -v[0]) * 180) / Math.PI;
    if (!onEdge(u + cam.e * (v[0] * t[0] + v[1] * t[1]))) return null; // lobe centre and contact share the tangent position
    return make("cam", s, bx + cam.e * v[0], by + cam.e * v[1], rot, [[cam.e, 0]]);
  };
  const queue: ["cam" | "lever", FixtureSettings][] = [...expand("cam").map((x) => ["cam", x] as ["cam", FixtureSettings]), ...expand("lever").map((x) => ["lever", x] as ["lever", FixtureSettings])];
  const perSide = [Math.ceil(queue.length / 2), Math.floor(queue.length / 2)];
  let missing = 0;
  const slots: number[][] = sidesOf.map((sd2, i) => Array.from({ length: perSide[i] }, (_, k) => ((k + 0.5) / perSide[i]) * sd2.len));
  queue.forEach(([kind, ks], qi) => {
    const first = qi % 2;
    let done = false;
    for (const si of [first, 1 - first]) {
      const sd2 = sidesOf[si], want = slots[si].shift() ?? sd2.len / 2;
      const us: number[] = [];
      for (let q = 0; gx(q) <= sd2.len + p; q++) if (gx(q) >= -p && gx(q) <= sd2.len + p) us.push(gx(q));
      us.sort((a, b) => Math.abs(a - want) - Math.abs(b - want));
      for (const d of holeDistances(kind, ks, sd2)) {
        for (const u of us) {
          for (const other of kind === "cam" ? [false, true] : [false]) {
            const pl = placeOne(kind, ks, sd2, d, u, other);
            if (pl && free(pl)) { parts.push(pl); done = true; break; }
          }
          if (done) break;
        }
        if (done) break;
      }
      if (done) break;
    }
    if (!done) missing++;
  });
  return { W, H, parts, grid: [g0, p], missing, table };
}

// ---- drawings

interface Frame { x0: number; y0: number; x1: number; y1: number }
const svgOpen = (f: Frame, cls = "fig", label = "") =>
  `<svg class="${cls}" viewBox="${n1(f.x0)} ${n1(-f.y1)} ${n1(f.x1 - f.x0)} ${n1(f.y1 - f.y0)}" role="img"${label ? ` aria-label="${esc(label)}"` : ""} xmlns="http://www.w3.org/2000/svg">`;
const T = (x: number, y: number): [number, number] => [x, -y]; // y up -> SVG
const text = (x: number, y: number, s: string, size: number, opts = "") => `<text x="${n1(x)}" y="${n1(-y)}" font-size="${n1(size)}" ${opts}>${esc(s)}</text>`;
const arrow = (x0: number, y0: number, x1: number, y1: number, w: number, color = TURQ) => {
  const a = Math.atan2(y1 - y0, x1 - x0), h = w * 4;
  const p1 = [x1 - h * Math.cos(a - 0.45), y1 - h * Math.sin(a - 0.45)], p2 = [x1 - h * Math.cos(a + 0.45), y1 - h * Math.sin(a + 0.45)];
  return `<path d="M${n1(x0)} ${n1(-y0)}L${n1(x1)} ${n1(-y1)}M${n1(p1[0])} ${n1(-p1[1])}L${n1(x1)} ${n1(-y1)}L${n1(p2[0])} ${n1(-p2[1])}" fill="none" stroke="${color}" stroke-width="${n1(w)}" stroke-linecap="round" stroke-linejoin="round"/>`;
};

export interface SetupOpts {
  W: number; H: number;
  stage: 1 | 2 | 3 | 4; // 1 corner stop, 2 + board, 3 + stops and clamps, 4 everything with the zero marked
  boardColor: string;
  boardLabel: string;
  mini?: boolean;
  table?: SpoilTable; // the machine's spoilboard: clamps only on its holes
}

/** Plan view of the spoilboard with the kit and the board, to scale. */
export function figSetup(o: SetupOpts, s: FixtureSettings, items: KitItem[]): string {
  const lay = setupLayout(o.W, o.H, s, items, o.table);
  let x0 = -ARM - 20, y0 = -ARM - 20, x1 = Math.max(o.W, 2 * s.pitch) + 20, y1 = Math.max(o.H, 2 * s.pitch) + 20;
  const shown = lay.parts.filter((pl) => pl.id === "corner" || o.stage >= 3);
  for (const pl of shown) {
    for (let i = 0; i < pl.poly.length; i += 2) {
      const X = pl.poly[i], Y = pl.poly[i + 1];
      x0 = Math.min(x0, X - 12); y0 = Math.min(y0, Y - 12); x1 = Math.max(x1, X + 12); y1 = Math.max(y1, Y + 12);
    }
  }
  const f = { x0, y0, x1, y1 };
  const span = Math.max(x1 - x0, y1 - y0), lw = span / 400, fs = Math.max(span / 34, 6);
  let g = svgOpen(f, o.mini ? "fig mini" : "fig", "Plan view of the spoilboard");
  g += `<rect x="${n1(x0)}" y="${n1(-y1)}" width="${n1(x1 - x0)}" height="${n1(y1 - y0)}" fill="${BOARD_BG}"/>`;
  // grid holes
  const [g0, p] = lay.grid;
  const tb = o.table;
  if (tb) g += `<path d="M${n1(Math.max(x0, tb.x0))} ${n1(-Math.max(y0, tb.y0))}H${n1(Math.min(x1, tb.x1))}V${n1(-Math.min(y1, tb.y1))}H${n1(Math.max(x0, tb.x0))}Z" fill="none" stroke="${INK3}" stroke-width="${n1(lw * 2)}" stroke-dasharray="${n1(lw * 6)} ${n1(lw * 4)}"/>`;
  for (let x = g0 - p * Math.floor((g0 - x0) / p); x <= x1; x += p) for (let y = g0 - p * Math.floor((g0 - y0) / p); y <= y1; y += p) {
    if (tb && (x < tb.x0 + tb.holeOff - 0.5 || x > tb.x1 - tb.holeOff + 0.5 || y < tb.y0 + tb.holeOff - 0.5 || y > tb.y1 - tb.holeOff + 0.5)) continue; // no holes off the table
    g += `<circle cx="${n1(x)}" cy="${n1(-y)}" r="${n1(Math.max(3.2, span / 160))}" fill="none" stroke="${RULE}" stroke-width="${n1(lw)}"/>`;
  }
  if (o.stage >= 2) {
    g += `<rect x="0" y="${n1(-o.H)}" width="${n1(o.W)}" height="${n1(o.H)}" fill="${o.boardColor}" stroke="${INK}" stroke-width="${n1(lw * 1.5)}"/>`;
    if (!o.mini) g += text(o.W / 2, o.H / 2 - fs / 3, o.boardLabel, fs, `text-anchor="middle" fill="${INK}" class="figlabel"`);
  }
  for (const pl of shown) {
    const a = (pl.rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    const d = pathOf(outlines(pl.s)[pl.id], (x, y) => T(pl.x + x * c - y * sn, pl.y + x * sn + y * c));
    g += `<path d="${d}" fill="${TURQ_S}" fill-rule="evenodd" stroke="${TURQ}" stroke-width="${n1(lw * 1.5)}"/>`;
  }
  for (const pl of shown) for (const [bx, by] of pl.bolts) {
    g += `<circle cx="${n1(bx)}" cy="${n1(-by)}" r="${n1(Math.max(4, span / 110))}" fill="${INK}"/>`;
  }
  if (o.stage === 2) {
    g += arrow(o.W * 0.55 + 25, o.H * 0.55 + 25, o.W * 0.2, o.H * 0.2, lw * 3);
  }
  if (o.stage >= 3) {
    for (const pl of lay.parts) {
      const cam = camDims(pl.s), [tx, ty] = camHandle(pl.s, 1), L = leverDims(pl.s).nose + LEVER_R;
      if (pl.id === "lever") {
        // push along the lever toward the board, drawn beside it
        const a = (pl.rot * Math.PI) / 180, tipX = pl.x + L * Math.cos(a), tipY = pl.y + L * Math.sin(a);
        const ox = Math.cos(a + Math.PI / 2) * 30, oy = Math.sin(a + Math.PI / 2) * 30;
        g += arrow(tipX + ox - Math.cos(a) * 22, tipY + oy - Math.sin(a) * 22, tipX + ox * 0.4 + Math.cos(a) * 2, tipY + oy * 0.4 + Math.sin(a) * 2, lw * 2.5);
      } else if (pl.id === "cam") {
        // turning direction: the one that moves the lobe toward the board (the handle tip moves this way)
        const [bx, by] = pl.bolts[0];
        const at = (da: number) => {
          const a = ((pl.rot + da) * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
          const px = tx - cam.e, py = ty; // handle tip relative to the bolt, part frame
          return [bx + px * c - py * sn, by + px * sn + py * c];
        };
        const dist = (da: number) => { const a = ((pl.rot + da) * Math.PI) / 180; return Math.hypot(bx - cam.e * Math.cos(a) - lay.W / 2, by - cam.e * Math.sin(a) - lay.H / 2); };
        const dir = dist(8) < dist(-8) ? 1 : -1;
        const [x0a, y0a] = at(0), [x1a, y1a] = at(dir * 22);
        g += arrow(x0a, y0a, x1a, y1a, lw * 2.5);
      }
    }
  }
  if (o.stage >= 4 || o.mini) {
    const r = Math.max(7, span / 45);
    g += `<circle cx="0" cy="0" r="${n1(r)}" fill="none" stroke="${RED}" stroke-width="${n1(lw * 2.5)}"/><path d="M${n1(-r * 1.6)} 0H${n1(r * 1.6)}M0 ${n1(-r * 1.6)}V${n1(r * 1.6)}" stroke="${RED}" stroke-width="${n1(lw * 2)}"/>`;
    if (!o.mini) g += text(r * 1.3, r * 1.3, "X0 Y0", fs, `fill="${RED}" class="figlabel" font-weight="600"`);
  }
  if (!o.mini && o.stage >= 2) {
    g += text(o.W / 2, -ARM - 12, `${n1(o.W)} mm`, fs * 0.8, `text-anchor="middle" fill="${INK3}" class="figlabel"`);
  }
  return g + "</svg>";
}

/** The kit packed on its sheets, as the G-code cuts it (X0 Y0 at each sheet's bottom-left corner). */
export function figSheets(sheets: Sheet[], items: KitItem[]): string {
  const gap = 30;
  let x = 0, top = 0;
  const shapes: string[] = [];
  const fsz = Math.max(9, Math.max(...sheets.map((sh) => sh.w)) / 26);
  sheets.forEach((sh, k) => {
    shapes.push(`<rect x="${n1(x)}" y="${n1(-sh.h)}" width="${n1(sh.w)}" height="${n1(sh.h)}" fill="${BOARD_BG}" stroke="${INK3}" stroke-width="0.8"/>`);
    for (const pl of sh.parts) {
      const is = items[pl.item].s, at = placer(partDefs(is, is.tool / 2)[pl.id], pl), ox = x;
      const tx = (px: number, py: number): [number, number] => { const [sx, sy] = at(px, py); return T(ox + sx, sy); };
      shapes.push(`<path d="${pathOf(outlines(is)[pl.id], tx)}" fill="${TURQ_S}" fill-rule="evenodd" stroke="${TURQ}" stroke-width="0.8"/>`);
    }
    shapes.push(`<circle cx="${n1(x)}" cy="0" r="5" fill="none" stroke="${RED}" stroke-width="1.2"/>`);
    shapes.push(text(x, -(fsz + 3), `${sheets.length > 1 ? `Sheet ${k + 1}: ` : ""}${Math.ceil(sh.w)} × ${Math.ceil(sh.h)} × ${sh.thick} mm`, fsz, `fill="${INK}" class="figlabel"`));
    x += sh.w + gap; top = Math.max(top, sh.h);
  });
  const f = { x0: -6, y0: -(fsz * 1.5 + 6), x1: x - gap + 6, y1: top + 6 };
  return svgOpen(f, "fig", "The kit on its sheet") + shapes.join("") + "</svg>";
}

/** The four parts at the sizes being designed (the set itself is shown packed on its sheet). */
export function figKit(s: FixtureSettings): string {
  const out = outlines(s), d = partDefs(s, s.tool / 2), gap = 24;
  const items: [PartId, number, number, string][] = []; // id, where the part frame goes, label
  let x = 0, top = 0;
  const A = d.corner.x1 + ARM;
  items.push(["corner", ARM, ARM, "Corner stop"]); x = A + gap; top = A;
  {
    items.push(["cam", x - d.cam.x0, -d.cam.y0, "Cam clamp"]);
    x += d.cam.x1 - d.cam.x0 + gap; top = Math.max(top, d.cam.y1 - d.cam.y0);
  }
  const colW = Math.max(d.side.x1, d.lever.x1 - d.lever.x0);
  items.push(["side", x, 0, "Side stop"]);
  {
    const ly = ARM + gap - d.lever.y0;
    items.push(["lever", x - d.lever.x0, ly, "Lever clamp"]);
    top = Math.max(top, ly + d.lever.y1);
  }
  if (colW) x += colW;
  const f = { x0: -8, y0: -18, x1: x + 8, y1: top + 8 };
  const fs = Math.max(8, (f.x1 - f.x0) / 40);
  let g = svgOpen(f, "fig", "The parts of the kit");
  for (const [id, dx, dy, label] of items) {
    g += `<path d="${pathOf(out[id], (px, py) => T(px + dx, py + dy))}" fill="${TURQ_S}" fill-rule="evenodd" stroke="${TURQ}" stroke-width="0.8"/>`;
    const lx = id === "corner" ? ARM + 6 : dx + d[id].x0, lyy = id === "corner" ? ARM + 24 : dy + d[id].y0 - 12;
    g += text(lx, lyy, label, fs, `fill="${INK}" class="figlabel"`);
  }
  return g + "</svg>";
}

export type Bit = "end" | "v" | "surf";

/** Side view: a bit touching the top of the board, with the value to type into the Z DRO. */
export function figZero(bit: Bit, zText: string, xyText: string | null, boardColor: string): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", "Zeroing the bit");
  // board in section
  g += `<rect x="${xyText ? 16 : 6}" y="-28" width="${xyText ? 62 : 108}" height="18" fill="${boardColor}" stroke="${INK}" stroke-width="0.8"/>`;
  if (xyText) g += `<rect x="4" y="-24" width="12" height="14" fill="${TURQ_S}" stroke="${TURQ}" stroke-width="0.8"/>`;
  const bx = xyText ? 16 : 40;
  g += bitShape(bit, bx, 28);
  g += `<path d="M${bx - 14} -28H${bx + 22}" stroke="${RED}" stroke-width="0.8" stroke-dasharray="2 1.5"/>`;
  g += text(xyText ? 50 : 70, 52, zText, 7, `fill="${RED}" class="figlabel mono" font-weight="600"`);
  if (xyText) g += text(50, 42, xyText, 6.5, `fill="${INK}" class="figlabel"`);
  return g + "</svg>";
}

/**
 * Zeroing the surfacing bit, in section: the base with the plug board glued on top (its V shapes
 * down in the pocket), and the bit touching either the bare base beside it or the plug board's top.
 */
export function figZeroSurf(onPlug: boolean, zText: string, baseColor: string, plugColor: string, covers: boolean): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", onPlug ? "Zeroing on the plug board" : "Zeroing on the bare base");
  const px0 = covers ? 6 : 40; // the plug board's left edge
  g += `<rect x="6" y="-24" width="108" height="16" fill="${baseColor}" stroke="${INK}" stroke-width="0.8"/>`;
  // the plug board, glued on: its backing above the base, its shapes down in the pocket
  let teeth = "";
  for (const [a, b] of [[px0 + 10, px0 + 26], [px0 + 36, px0 + 46], [px0 + 54, px0 + 68]]) if (b < 112) teeth += `M${a} -24L${a + 3} -19H${b - 3}L${b} -24Z`;
  g += `<path d="${teeth}" fill="${plugColor}" stroke="${INK}" stroke-width="0.6"/>`;
  g += `<rect x="${px0}" y="-31" width="${114 - px0}" height="7" fill="${plugColor}" stroke="${INK}" stroke-width="0.8"/>`;
  g += text(6, 4, "base", 5, `fill="${INK}" class="figlabel"`) + text(114, 4, "plug board glued on", 5, `fill="${INK}" class="figlabel" text-anchor="end"`);
  const bx = onPlug ? 80 : 22, tip = onPlug ? 31 : 24;
  g += bitShape("surf", bx, tip);
  g += `<path d="M${bx - 18} ${-tip}H${bx + 18}" stroke="${RED}" stroke-width="0.8" stroke-dasharray="2 1.5"/>`;
  g += text(onPlug ? 6 : 42, 56, zText, 7, `fill="${RED}" class="figlabel mono" font-weight="600"`);
  g += text(onPlug ? 6 : 42, 46, onPlug ? "on the plug board's top" : "on the bare base", 5.5, `fill="${INK}" class="figlabel"`);
  return g + "</svg>";
}

function bitShape(bit: Bit, x: number, tipY: number): string {
  // drawn with the tip at (x, tipY) in y-up units
  const shank = (w: number, top: number) => `<rect x="${n1(x - w / 2)}" y="${n1(-(top))}" width="${n1(w)}" height="${n1(top - tipY - 12)}" fill="#8a8f93" stroke="${INK}" stroke-width="0.6"/>`;
  if (bit === "v") {
    return shank(6, 66) + `<path d="M${n1(x - 6)} ${n1(-(tipY + 12))}L${n1(x)} ${n1(-tipY)}L${n1(x + 6)} ${n1(-(tipY + 12))}Z" fill="#b9bdc0" stroke="${INK}" stroke-width="0.6"/>`;
  }
  if (bit === "surf") {
    return shank(6, 66) + `<rect x="${n1(x - 13)}" y="${n1(-(tipY + 12))}" width="26" height="12" fill="#b9bdc0" stroke="${INK}" stroke-width="0.6"/>`;
  }
  let flutes = "";
  for (let k = 0; k < 4; k++) flutes += `<path d="M${n1(x - 3)} ${n1(-(tipY + 2 + k * 3))}L${n1(x + 3)} ${n1(-(tipY + 4.5 + k * 3))}" stroke="${INK}" stroke-width="0.5"/>`;
  return shank(6, 66) + `<rect x="${n1(x - 3)}" y="${n1(-(tipY + 12))}" width="6" height="12" fill="#b9bdc0" stroke="${INK}" stroke-width="0.6"/>` + flutes;
}

/** What the file cuts, on the board it cuts into (board frame: y down, origin top-left). */
export function figThumb(loops: Float32Array[], w: number, h: number, boardColor: string, cutColor: string, caption = "What the file cuts", keep?: { x0: number; y0: number; x1: number; y1: number }): string {
  const pad = Math.max(w, h) * 0.06;
  const f = { x0: -pad, y0: -pad - Math.max(w, h) * 0.08, x1: w + pad, y1: h + pad };
  let g = `<svg class="fig mini" viewBox="${n1(f.x0)} ${n1(f.y0)} ${n1(f.x1 - f.x0)} ${n1(f.y1 - f.y0)}" role="img" aria-label="${esc(caption)}" xmlns="http://www.w3.org/2000/svg">`;
  const lw = Math.max(w, h) / 200;
  g += `<rect x="0" y="0" width="${n1(w)}" height="${n1(h)}" fill="${boardColor}" stroke="${INK}" stroke-width="${n1(lw)}"/>`;
  const d = loops.map((l) => { let s = ""; for (let i = 0; i < l.length; i += 2) s += `${i ? "L" : "M"}${n1(l[i])} ${n1(l[i + 1])}`; return s + "Z"; }).join("");
  g += `<path d="${d}" fill="${cutColor}" fill-rule="evenodd" stroke="${INK}" stroke-width="${n1(lw * 0.6)}"/>`;
  const r = Math.max(w, h) * 0.035;
  if (keep) {
    // the trim: what stays is outlined, what goes is hatched
    g += `<defs><pattern id="waste" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0V6" stroke="${RED}" stroke-width="${n1(lw * 1.2)}"/></pattern></defs>`;
    g += `<path d="M0 0H${n1(w)}V${n1(h)}H0ZM${n1(keep.x0)} ${n1(keep.y0)}V${n1(keep.y1)}H${n1(keep.x1)}V${n1(keep.y0)}Z" fill="url(#waste)" fill-rule="evenodd" opacity="0.8"/>`;
    g += `<rect x="${n1(keep.x0)}" y="${n1(keep.y0)}" width="${n1(keep.x1 - keep.x0)}" height="${n1(keep.y1 - keep.y0)}" fill="none" stroke="${RED}" stroke-width="${n1(lw * 1.6)}" stroke-dasharray="${n1(lw * 6)} ${n1(lw * 4)}"/>`;
  }
  g += `<circle cx="0" cy="${n1(h)}" r="${n1(r)}" fill="none" stroke="${RED}" stroke-width="${n1(lw * 1.5)}"/>`;
  return g + "</svg>";
}

export type SectionKind = "glue" | "press" | "clamp" | "saw" | "surface" | "tape";

/** Cross-sections for gluing and surfacing. */
export function figSection(kind: SectionKind, baseColor: string, plugColor: string): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", `Cross-section: ${kind}`);
  if (kind === "tape") {
    // spoilboard, blue tape on it, CA dots, blue tape on the board's back, the thin board
    g += `<rect x="4" y="-22" width="112" height="16" fill="#c9b48f" stroke="${INK}" stroke-width="0.6"/>`;
    g += text(60, 11, "spoilboard", 5, `fill="${INK3}" class="figlabel" text-anchor="middle"`);
    g += `<rect x="14" y="-24" width="92" height="2" fill="#4f86c6"/><rect x="14" y="-28.4" width="92" height="2" fill="#4f86c6"/>`;
    for (const x of [24, 44, 64, 84, 98]) g += `<ellipse cx="${x}" cy="-25.2" rx="3" ry="1.2" fill="#e8d27a"/>`;
    g += `<rect x="14" y="-34.4" width="92" height="6" fill="${plugColor}" stroke="${INK}" stroke-width="0.6"/>`;
    g += `<rect x="4" y="-40" width="10" height="34" fill="${TURQ_S}" stroke="${TURQ}" stroke-width="0.6"/>`;
    g += arrow(60, 58, 60, 40, 1.2);
    g += text(66, 50, "press 30 s", 5.5, `fill="${INK}" class="figlabel"`);
    g += text(66, 42, "blue tape + CA, or thin double-sided tape", 5, `fill="${INK3}" class="figlabel"`);
    return g + "</svg>";
  }
  // base with a V pocket (top at y = 30)
  const pocket = `M6 -30H40L48 -22H72L80 -30H114V-12H6Z`;
  const plugBoard = (yTop: number, flip: boolean) => {
    // plug board face down: its plug fills the pocket shape, its backing sits above
    const b = yTop; // underside of the backing
    const back = `<rect x="22" y="${n1(-(b + 12))}" width="76" height="12" fill="${plugColor}" stroke="${INK}" stroke-width="0.8"/>`;
    const plug = `<path d="M38 ${n1(-b)}L47 ${n1(-(b - 9))}H73L82 ${n1(-b)}Z" fill="${plugColor}" stroke="${INK}" stroke-width="0.8"/>`;
    return flip ? back + plug : back + plug;
  };
  if (kind === "surface") {
    g += `<path d="${pocket}" fill="${baseColor}" stroke="${INK}" stroke-width="0.8"/>`;
    g += `<path d="M40 -30L48 -22H72L80 -30Z" fill="${plugColor}" stroke="${INK}" stroke-width="0.6"/>`;
    g += `<path d="M34 -30h52v-4H34Z" fill="${plugColor}" opacity="0.35" stroke="${INK}" stroke-width="0.4" stroke-dasharray="1.5 1"/>`;
    g += bitShape("surf", 92, 30);
    g += arrow(70, 50, 30, 50, 1.2);
    g += `<path d="M6 -30H114" stroke="${RED}" stroke-width="0.6" stroke-dasharray="2 1.5"/>`;
    return g + "</svg>";
  }
  g += `<path d="${pocket}" fill="${baseColor}" stroke="${INK}" stroke-width="0.8"/>`;
  if (kind === "glue") {
    // glue spreads along the walls and floor corners as the brush goes round (SMIL, loops)
    const route = "M41.5 -28.6L47.6 -22.6H72.4L78.5 -28.6", len = 41;
    g += `<path d="${route}" fill="none" stroke="#e8c34f" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="${len}" stroke-dashoffset="${len}">
      <animate attributeName="stroke-dashoffset" values="${len};0;0" keyTimes="0;0.55;1" dur="3.2s" repeatCount="indefinite"/></path>`;
    // the brush, tip at its origin, handle up and to the right
    const brush = `<g transform="rotate(-38)"><path d="M-2.4 0Q0 2.2 2.4 0L2 -7H-2Z" fill="#c9a46b" stroke="${INK}" stroke-width="0.4"/>
      <rect x="-2.3" y="-11" width="4.6" height="4.2" fill="#a7adb2" stroke="${INK}" stroke-width="0.4"/>
      <rect x="-1.6" y="-34" width="3.2" height="23" rx="1.4" fill="#8b5a33" stroke="${INK}" stroke-width="0.4"/></g>`;
    g += `<g>${brush}<animateMotion path="M42 -28.6L47.8 -23H72.2L78 -28.6L72.2 -23H47.8Z" keyPoints="0;0.55;1" keyTimes="0;0.55;1" calcMode="linear" dur="3.2s" repeatCount="indefinite"/></g>`;
    g += text(60, 6, "brush glue into every corner and crevice", 5, `fill="${INK}" class="figlabel" text-anchor="middle"`);
  } else if (kind === "press") {
    g += plugBoard(31.5, true);
    // the plug seats on the V walls; its backing stays a little above the base, and that gap is surfaced off
    g += `<path d="M100 -31.6V-29.9" stroke="${RED}" stroke-width="0.6"/>` + text(114, 5, "small gap above the base: the walls seat first", 4.4, `fill="${RED}" class="figlabel" text-anchor="end"`);
    g += arrow(60, 66, 60, 46, 1.4);
  } else if (kind === "clamp") {
    g += plugBoard(31.5, true);
    // cauls on the plug board's back (top 43.5) and under the base (bottom 12), pulled together by the clamp screws
    g += `<path d="M14 -43.5h92v-4H14ZM14 -8h92v-4H14Z" fill="#8a8f93" stroke="${INK}" stroke-width="0.6"/><path d="M18 -51V-8M102 -51V-8" stroke="${INK}" stroke-width="1.4"/>`;
    g += arrow(60, 56, 60, 48.5, 1) + arrow(60, 1, 60, 8.5, 1);
  } else if (kind === "saw") {
    g += plugBoard(31.5, true);
    g += `<path d="M10 -37H112" stroke="${RED}" stroke-width="0.8" stroke-dasharray="3 2"/>`;
    g += `<path d="M98 -40l12 -3v6Z" fill="${INK3}"/>`;
  }
  return g + "</svg>";
}

export type TapeStep = "spoil" | "back" | "flip" | "ca" | "press" | "lift" | "carpet";

/** Holding a thin board down with tape: one cross-section per step. */
export function figTape(step: TapeStep, boardColor: string): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", `Thin board, tape: ${step}`);
  const BLUE = "#4f86c6", CA = "#e8d27a";
  const spoil = `<rect x="4" y="-22" width="112" height="16" fill="#c9b48f" stroke="${INK}" stroke-width="0.6"/>`;
  const stop = `<rect x="4" y="-26" width="11" height="4" fill="${TURQ_S}" stroke="${TURQ}" stroke-width="0.6"/>`; // a low corner stop, under the board's top
  const tapeLow = `<rect x="16" y="-24" width="90" height="2" fill="${BLUE}"/>`;
  const board = (y: number, tilt = 0) => `<g transform="rotate(${tilt} 16 ${-y})"><rect x="16" y="${-y - 6}" width="90" height="6" fill="${boardColor}" stroke="${INK}" stroke-width="0.6"/><rect x="16" y="${-y}" width="90" height="2" fill="${BLUE}"/></g>`;
  const dots = [22, 30, 38, 46, 54, 62, 70, 78, 86, 94, 100].map((x) => `<ellipse cx="${x}" cy="-25.2" rx="2.4" ry="1.1" fill="${CA}"/>`).join("");
  // the board face down on the bench, its back (taped) up
  const faceDown = (y: number) => `<rect x="16" y="${-y - 6}" width="90" height="6" fill="${boardColor}" stroke="${INK}" stroke-width="0.6"/><rect x="16" y="${-y - 8}" width="90" height="2" fill="${BLUE}"/>`;
  const label = (x: number, y: number, t: string, anchor = "start") => text(x, y, t, 5.5, `fill="${INK}" class="figlabel" text-anchor="${anchor}"`);
  g += spoil + stop;
  if (step === "spoil") {
    g += tapeLow + label(60, 8, "blue tape on the spoilboard, rubbed flat", "middle");
  } else if (step === "back") {
    g += tapeLow + faceDown(40) + label(60, 58, "board face down: blue tape on its back", "middle");
  } else if (step === "flip") {
    g += tapeLow + `<g transform="rotate(-150 61 -46)">${faceDown(43)}</g>`;
    g += `<path d="M28 -62 A 34 18 0 0 1 96 -62" stroke="${INK}" stroke-width="0.9" fill="none"/>` + arrow(94, 63, 97, 60, 0.9);
    g += label(60, 8, "flip it over: tape side down", "middle");
  } else if (step === "ca") {
    g += tapeLow + dots + label(60, 34, "CA dots spread over the whole tape", "middle") + label(60, 42, "(a few mm in from its edges)", "middle");
  } else if (step === "press") {
    g += tapeLow + dots.replace(/ry="1.2"/g, 'ry="0.8"') + board(24.4);
    g += arrow(60, 60, 60, 38, 1.2) + label(66, 50, "push into the corner, press 30 s");
    g += arrow(30, 46, 18, 34, 1) + label(32, 47, "activator: sets at once");
  } else if (step === "lift") {
    g += tapeLow + board(26, -6);
    g += `<path d="M112 -27l-22 4l1 3l22 -4Z" fill="#8a8f93" stroke="${INK}" stroke-width="0.5"/>`;
    g += label(60, 50, "putty knife under the board, then peel the tape", "middle");
  } else {
    g += `<rect x="16" y="-26" width="90" height="4" fill="#e9e4d8" stroke="${INK3}" stroke-width="0.4" stroke-dasharray="2 1"/>` + board(30.4).replace(new RegExp(BLUE, "g"), "#e9e4d8");
    g += arrow(60, 60, 60, 42, 1.2) + label(66, 52, "thin double-sided tape, press hard");
  }
  return g + "</svg>";
}

/** Side view at the corner: the board against the stop, and how much lower the stop is. */
export function figStopHeight(boardT: number, stopH: number, boardColor: string): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", `Corner stop ${stopH} mm against a ${boardT} mm board`);
  const k = 30 / Math.max(boardT, stopH, 1); // mm -> drawing units
  const base = 14, bt = boardT * k, sh = stopH * k;
  g += `<rect x="4" y="${-base}" width="112" height="8" fill="#c9b48f" stroke="${INK}" stroke-width="0.6"/>`;
  g += `<rect x="14" y="${-(base + sh)}" width="26" height="${n1(sh)}" fill="${TURQ_S}" stroke="${TURQ}" stroke-width="0.8"/>`;
  g += `<rect x="40" y="${-(base + bt)}" width="66" height="${n1(bt)}" fill="${boardColor}" stroke="${INK}" stroke-width="0.8"/>`;
  const lower = boardT - stopH;
  g += `<path d="M8 ${n1(-(base + bt))}H112" stroke="${RED}" stroke-width="0.6" stroke-dasharray="2 1.5"/>`;
  g += text(110, base + bt + 3, "board top: the cutter's level", 4.8, `fill="${RED}" class="figlabel" text-anchor="end"`);
  g += text(27, base + sh / 2 - 1.5, `${n1(stopH)}`, 5.5, `fill="${TURQ}" class="figlabel" text-anchor="middle" font-weight="600"`);
  g += text(73, base + bt / 2 - 1.5, `${n1(boardT)} mm`, 5.5, `fill="${INK}" class="figlabel" text-anchor="middle"`);
  g += text(60, 4, lower > 0 ? `stop ${n1(lower)} mm below the top` : `stop ${n1(-lower)} mm ABOVE the top`, 5.5, `fill="${lower > 0 ? INK : RED}" class="figlabel" text-anchor="middle" font-weight="600"`);
  return g + "</svg>";
}
