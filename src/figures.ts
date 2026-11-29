// Workshop drawings: inline SVG, drawn to scale from the project's real numbers.
// Plan views use the fixture frame: y up, X0 Y0 = the board's corner in the corner stop.

import { ARM, camDims, camHandle, clampReach, LEVER_R, leverLen, partDefs, partOutline, type FixtureSettings, type PartId } from "./core/fixtures";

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
export function outlines(s: FixtureSettings): Record<PartId, number[][]> {
  const key = JSON.stringify([s.pitch, s.bolt, s.tool, s.thick, s.clampStyle]);
  let o = outlineCache.get(key);
  if (!o) {
    const d = partDefs(s, s.tool / 2);
    o = { corner: partOutline(d.corner), side: partOutline(d.side), clamp: partOutline(d.clamp) };
    outlineCache.set(key, o);
  }
  return o;
}

// ---- where everything goes on the spoilboard

interface Placed { id: PartId; x: number; y: number; rot: number; bolts: [number, number][] } // rot in degrees, part frame -> world
export interface SetupLayout { W: number; H: number; parts: Placed[]; grid: [number, number] }

export function setupLayout(W: number, H: number, s: FixtureSettings): SetupLayout {
  const p = s.pitch, g0 = -ARM / 2; // grid passes through the corner stop's holes
  const gx = (k: number) => g0 + k * p;
  const parts: Placed[] = [];
  const defs = partDefs(s, s.tool / 2);
  const world = (pl: Placed, x: number, y: number): [number, number] => {
    const a = (pl.rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    return [pl.x + x * c - y * sn, pl.y + x * sn + y * c];
  };
  const add = (pl: Omit<Placed, "bolts">, bolts: [number, number][]) => parts.push({ ...pl, bolts: bolts.map(([x, y]) => world(pl as Placed, x, y)) });
  add({ id: "corner", x: 0, y: 0, rot: 0 }, defs.corner.bolts.slice(0, 3));

  // side stops continue the corner stop's faces: along the bottom and up the left side
  const SL = 2 * p + ARM, kStep = Math.ceil((SL + 10) / p);
  let kb = Math.ceil((2 * p + 10 + ARM / 2 - g0) / p), kl = kb; // first hole column clear of the corner stop's arm
  for (let i = 0; i < s.sides; i++) {
    const roomB = gx(kb) - ARM / 2 + SL * 0.5 < W, roomL = gx(kl) - ARM / 2 + SL * 0.5 < H;
    const wantB = (i % 2 === 0) === W >= H; // alternate, starting on the longer side
    if (roomB && (wantB || !roomL)) {
      add({ id: "side", x: gx(kb) - ARM / 2, y: -ARM, rot: 0 }, [[ARM / 2, ARM / 2], [ARM / 2 + p, ARM / 2]]);
      kb += kStep;
    } else if (roomL) {
      add({ id: "side", x: 0, y: gx(kl) - ARM / 2, rot: 90 }, [[ARM / 2, ARM / 2], [ARM / 2 + p, ARM / 2]]);
      kl += kStep;
    }
  }

  // clamps on the two free sides
  const cam = camDims(p), [rMin, rMax] = clampReach(p, s.clampStyle);
  const nRight = Math.ceil(s.clamps / 2), nTop = s.clamps - nRight;
  const spread = (len: number, k: number) => {
    const out: number[] = [];
    const cols: number[] = [];
    for (let q = 0; gx(q) < len + p; q++) if (gx(q) >= len * 0.12 && gx(q) <= len * 0.88) cols.push(gx(q));
    if (!cols.length) cols.push(gx(Math.max(0, Math.round((len / 2 - g0) / p))));
    for (let i = 0; i < k; i++) out.push(cols[Math.min(cols.length - 1, Math.round(((i + 0.5) / k) * cols.length - 0.5))]);
    return [...new Set(out)];
  };
  const pickHole = (edge: number) => {
    let best = gx(Math.ceil((edge + rMin + 1 - g0) / p)), bd = Infinity;
    for (let k = Math.ceil((edge + rMin - g0) / p); gx(k) - edge <= rMax; k++) {
      const d = gx(k) - edge;
      if (d < rMin + 1 || d > rMax - 1) continue;
      const score = Math.abs(d - (cam.R + cam.e * 0.55)); // well into the cam's travel
      if (score < bd) { bd = score; best = gx(k); }
    }
    return best;
  };
  // n = unit vector from the bolt toward the board, t = along the edge
  const placeCam = (bx: number, by: number, d: number, n: [number, number], t: [number, number]) => {
    const c = Math.max(-1, Math.min(1, (d - cam.R) / cam.e));
    // of the two turned positions, take the one whose handle points away from the board
    const vOf = (sg: number): [number, number] => { const sn = sg * Math.sqrt(1 - c * c); return [c * n[0] + sn * t[0], c * n[1] + sn * t[1]]; };
    const away = (v: [number, number]) => v[1] * n[0] - v[0] * n[1]; // handle direction . n
    const v = away(vOf(1)) <= away(vOf(-1)) ? vOf(1) : vOf(-1); // bolt -> disc centre
    const rot = (Math.atan2(-v[1], -v[0]) * 180) / Math.PI; // frame (-1,0) = centre -> ... hole->centre is (-e,0)
    add({ id: "clamp", x: bx + cam.e * v[0], y: by + cam.e * v[1], rot }, [[cam.e, 0]]);
  };
  if (s.clampStyle === "lever") {
    // lever: the first hole whose distance the slot covers; the bolt sits along the slot
    const L = leverLen(p) + LEVER_R;
    const bx = gx(Math.ceil((W + rMin - g0) / p)), reachX = bx - W;
    for (const y of spread(H, nRight)) add({ id: "clamp", x: bx + L - reachX, y, rot: 180 }, [[L - reachX, 0]]);
    const by = gx(Math.ceil((H + rMin - g0) / p)), reachY = by - H;
    for (const x of spread(W, nTop)) add({ id: "clamp", x, y: by + L - reachY, rot: 270 }, [[L - reachY, 0]]);
  } else {
    // cam: the hole the lobe covers best, turned so its edge just touches the board
    const bx = pickHole(W);
    for (const y of spread(H, nRight)) placeCam(bx, y, bx - W, [-1, 0], [0, 1]);
    const by = pickHole(H);
    for (const x of spread(W, nTop)) placeCam(x, by, by - H, [0, -1], [1, 0]);
  }
  return { W, H, parts, grid: [g0, p] };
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
}

/** Plan view of the spoilboard with the kit and the board, to scale. */
export function figSetup(o: SetupOpts, s: FixtureSettings): string {
  const lay = setupLayout(o.W, o.H, s);
  const out = outlines(s);
  let x0 = -ARM - 20, y0 = -ARM - 20, x1 = Math.max(o.W, 2 * s.pitch) + 20, y1 = Math.max(o.H, 2 * s.pitch) + 20;
  const shown = lay.parts.filter((pl) => pl.id === "corner" || o.stage >= 3);
  for (const pl of shown) {
    const a = (pl.rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a), l = out[pl.id][0];
    for (let i = 0; i < l.length; i += 2) {
      const X = pl.x + l[i] * c - l[i + 1] * sn, Y = pl.y + l[i] * sn + l[i + 1] * c;
      x0 = Math.min(x0, X - 12); y0 = Math.min(y0, Y - 12); x1 = Math.max(x1, X + 12); y1 = Math.max(y1, Y + 12);
    }
  }
  const f = { x0, y0, x1, y1 };
  const span = Math.max(x1 - x0, y1 - y0), lw = span / 400, fs = Math.max(span / 34, 6);
  let g = svgOpen(f, o.mini ? "fig mini" : "fig", "Plan view of the spoilboard");
  g += `<rect x="${n1(x0)}" y="${n1(-y1)}" width="${n1(x1 - x0)}" height="${n1(y1 - y0)}" fill="${BOARD_BG}"/>`;
  // grid holes
  const [g0, p] = lay.grid;
  for (let x = g0 - p * Math.floor((g0 - x0) / p); x <= x1; x += p) for (let y = g0 - p * Math.floor((g0 - y0) / p); y <= y1; y += p) {
    g += `<circle cx="${n1(x)}" cy="${n1(-y)}" r="${n1(Math.max(3.2, span / 160))}" fill="none" stroke="${RULE}" stroke-width="${n1(lw)}"/>`;
  }
  if (o.stage >= 2) {
    g += `<rect x="0" y="${n1(-o.H)}" width="${n1(o.W)}" height="${n1(o.H)}" fill="${o.boardColor}" stroke="${INK}" stroke-width="${n1(lw * 1.5)}"/>`;
    if (!o.mini) g += text(o.W / 2, o.H / 2 - fs / 3, o.boardLabel, fs, `text-anchor="middle" fill="${INK}" class="figlabel"`);
  }
  for (const pl of shown) {
    const a = (pl.rot * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    const d = pathOf(out[pl.id], (x, y) => T(pl.x + x * c - y * sn, pl.y + x * sn + y * c));
    g += `<path d="${d}" fill="${TURQ_S}" fill-rule="evenodd" stroke="${TURQ}" stroke-width="${n1(lw * 1.5)}"/>`;
  }
  for (const pl of shown) for (const [bx, by] of pl.bolts) {
    g += `<circle cx="${n1(bx)}" cy="${n1(-by)}" r="${n1(Math.max(4, span / 110))}" fill="${INK}"/>`;
  }
  if (o.stage === 2) {
    g += arrow(o.W * 0.55 + 25, o.H * 0.55 + 25, o.W * 0.2, o.H * 0.2, lw * 3);
  }
  if (o.stage >= 3) {
    const cam = camDims(s.pitch), [tx, ty] = camHandle(s.pitch, 1);
    for (const pl of lay.parts.filter((q) => q.id === "clamp")) {
      if (s.clampStyle === "lever") {
        // push along the lever toward the board, drawn beside it
        const a = (pl.rot * Math.PI) / 180, L = leverLen(s.pitch) + LEVER_R, tipX = pl.x + L * Math.cos(a), tipY = pl.y + L * Math.sin(a);
        const ox = Math.cos(a + Math.PI / 2) * 30, oy = Math.sin(a + Math.PI / 2) * 30;
        g += arrow(tipX + ox - Math.cos(a) * 22, tipY + oy - Math.sin(a) * 22, tipX + ox * 0.4 + Math.cos(a) * 2, tipY + oy * 0.4 + Math.sin(a) * 2, lw * 2.5);
        continue;
      }
      // turning direction: the one that moves the disc toward the board (handle end moves this way)
      const [bx, by] = pl.bolts[0];
      const at = (da: number) => { const a = ((pl.rot + da) * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
        // rotate the frame about the bolt (frame point (e,0))
        const px = tx - cam.e, py = ty; return [bx + px * c - py * sn, by + px * sn + py * c]; };
      const dist = (da: number) => { const a = ((pl.rot + da) * Math.PI) / 180; return Math.hypot(bx - cam.e * Math.cos(a) - lay.W / 2, by - cam.e * Math.sin(a) - lay.H / 2); };
      const dir = dist(8) < dist(-8) ? 1 : -1;
      const [x0a, y0a] = at(0), [x1a, y1a] = at(dir * 22);
      g += arrow(x0a, y0a, x1a, y1a, lw * 2.5);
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

/** The three parts as they come off the sheet, with names. */
export function figKit(s: FixtureSettings): string {
  const out = outlines(s), p = s.pitch, SL = 2 * p + ARM, cd = partDefs(s, s.tool / 2).clamp;
  const lever = s.clampStyle === "lever";
  const gap = 22, camX = 2 * p + ARM + gap - cd.x0;
  const sideX = lever ? 2 * p + ARM + gap : camX + cd.x1 + gap;
  const sideY = lever ? 2 * p : 0, camY = lever ? -cd.y0 + 6 : -cd.y0;
  const items: [PartId, number, number][] = [["corner", ARM, ARM], ["clamp", camX, camY], ["side", sideX, sideY]]; // id, where the part frame goes
  const f = { x0: -8, y0: -16, x1: Math.max(sideX + SL, camX + cd.x1) + 8, y1: Math.max(2 * p + ARM, cd.y1 - cd.y0) + 8 };
  const fs = (f.x1 - f.x0) / 34;
  let g = svgOpen(f, "fig", "The three fixture parts");
  for (const [id, dx, dy] of items) {
    g += `<path d="${pathOf(out[id], (x, y) => T(x + dx, y + dy))}" fill="${TURQ_S}" fill-rule="evenodd" stroke="${TURQ}" stroke-width="0.8"/>`;
  }
  g += text(ARM + 6, ARM + 24, "Corner stop", fs, `fill="${INK}" class="figlabel"`);
  g += text(sideX, sideY + (lever ? -8 : ARM + 8), `Side stop × ${s.sides}`, fs, `fill="${INK}" class="figlabel"`);
  g += text(camX + cd.x0, -12, `${cd.name} × ${s.clamps}`, fs, `fill="${INK}" class="figlabel"`);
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
export function figThumb(loops: Float32Array[], w: number, h: number, boardColor: string, cutColor: string, caption = "What the file cuts"): string {
  const pad = Math.max(w, h) * 0.06;
  const f = { x0: -pad, y0: -pad - Math.max(w, h) * 0.08, x1: w + pad, y1: h + pad };
  let g = `<svg class="fig mini" viewBox="${n1(f.x0)} ${n1(f.y0)} ${n1(f.x1 - f.x0)} ${n1(f.y1 - f.y0)}" role="img" aria-label="${esc(caption)}" xmlns="http://www.w3.org/2000/svg">`;
  const lw = Math.max(w, h) / 200;
  g += `<rect x="0" y="0" width="${n1(w)}" height="${n1(h)}" fill="${boardColor}" stroke="${INK}" stroke-width="${n1(lw)}"/>`;
  const d = loops.map((l) => { let s = ""; for (let i = 0; i < l.length; i += 2) s += `${i ? "L" : "M"}${n1(l[i])} ${n1(l[i + 1])}`; return s + "Z"; }).join("");
  g += `<path d="${d}" fill="${cutColor}" fill-rule="evenodd" stroke="${INK}" stroke-width="${n1(lw * 0.6)}"/>`;
  const r = Math.max(w, h) * 0.035;
  g += `<circle cx="0" cy="${n1(h)}" r="${n1(r)}" fill="none" stroke="${RED}" stroke-width="${n1(lw * 1.5)}"/>`;
  return g + "</svg>";
}

export type SectionKind = "glue" | "press" | "clamp" | "saw" | "surface";

/** Cross-sections for gluing and surfacing. */
export function figSection(kind: SectionKind, baseColor: string, plugColor: string): string {
  const f = { x0: 0, y0: 0, x1: 120, y1: 70 };
  let g = svgOpen(f, "fig mini", `Cross-section: ${kind}`);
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
    g += `<path d="M42 -28L48 -22H72L78 -28" fill="none" stroke="#e8d27a" stroke-width="2.2" stroke-linecap="round"/>`;
    g += plugBoard(52, true);
    g += arrow(60, 68, 60, 60, 1.2);
  } else if (kind === "press") {
    g += plugBoard(31.5, true);
    g += arrow(60, 66, 60, 46, 1.4);
  } else if (kind === "clamp") {
    g += plugBoard(31.5, true);
    g += `<path d="M14 -50h92v-4H14ZM14 -8h92v-4H14Z" fill="#8a8f93" stroke="${INK}" stroke-width="0.6"/><path d="M18 -54V-8M102 -54V-8" stroke="${INK}" stroke-width="1.4"/>`;
  } else if (kind === "saw") {
    g += plugBoard(31.5, true);
    g += `<path d="M10 -37H112" stroke="${RED}" stroke-width="0.8" stroke-dasharray="3 2"/>`;
    g += `<path d="M98 -40l12 -3v6Z" fill="${INK3}"/>`;
  }
  return g + "</svg>";
}
