/// <reference lib="webworker" />
// Generates G-code files off the main thread.
import { writeGcode, type Flavor } from "./core/gcode";
import { packKit, sheetToolpaths, type FixtureSettings, type KitItem, type Sheet } from "./core/fixtures";
import { plugToolpaths, pocketToolpaths, surfacingToolpaths, trimToolpaths, type MillParams, type VParams } from "./core/toolpaths";

/** hit: how far (mm) the cutter reaches past the stock's edge while below the fixtures' top; 0 = clear. */
export interface GcodeFile { name: string; text: string; seconds: number; hit?: number; strip?: number } // strip: how far the cutter came down along the stop's edges

export interface GcodeRequest {
  id: number;
  op: "pocket" | "plug" | "surface" | "fixture";
  fixture?: { items: KitItem[]; s: FixtureSettings; maxW: number; maxH: number; name: string; sheets?: Sheet[] };
  loops: Float32Array[];
  stockW: number;
  stockH: number;
  v: VParams;
  vFeed: number;
  vPlunge: number;
  mill: (MillParams & { feed: number; plunge: number }) | null;
  surf: MillParams & { feed: number; plunge: number };
  rpm: number;
  safeZ: number;
  flavor: Flavor;
  // pocket
  depth: number;
  zTop: number;
  extra?: number; // surfacing still to come over this round's inlay: the pocket is cut that much wider
  // plug
  startDepth: number;
  plugDepth: number;
  // surface
  zStart: number;
  zEnd: number;
  // naming and notes
  prefix: string; // e.g. "project-R1-"
  wood: string;
  title: string;
  zeroNote: string;
  fixtureTop?: number; // Z (in this file's frame) of the top of the corner stop and clamps around the stock
  cutout?: { band: number; thick: number }; // plug: lower only a band round the plug, then cut the piece out
  trim?: { x0: number; y0: number; x1: number; y1: number; thick: number; mill: MillParams & { feed: number; plunge: number } }; // plug: cut the board down to what lands on the base
  stopEdges?: boolean; // plug board in a low corner stop: along its left and bottom edges stay above the stop
  workOffset?: { x: number; y: number };
}

export interface GcodeResponse { id: number; files?: GcodeFile[]; error?: string }

const ext = (f: Flavor) => (f === "mach3" ? "tap" : "nc");
const mm = (v: number) => String(Math.round(v * 10) / 10);

self.onmessage = (e: MessageEvent<GcodeRequest>) => {
  const q = e.data;
  try {
    const files: GcodeFile[] = [];
    type Cuts = Parameters<typeof writeGcode>[0]["cuts"];
    // how far the cutter (its radius at that Z) reaches past the stock's edge while below the fixtures' top
    const edgeHit = (cuts: Cuts, radius: (z: number) => number) => {
      const top = q.fixtureTop;
      if (top === undefined) return 0;
      let hit = 0;
      for (const c of cuts) c.paths.forEach((p, pi) => {
        const zs = c.zs?.[pi];
        for (let k = 0; k < p.length; k += 2) {
          const z = zs ? zs[k / 2] : c.z;
          if (z >= top) continue;
          const r = radius(z), x = p[k], y = p[k + 1];
          hit = Math.max(hit, r - x, r - y, x + r - q.stockW, y + r - q.stockH);
        }
      });
      return hit > 0.05 ? hit : 0;
    };
    // Along the stop's two edges (left, and bottom = board y near stockH) the cutter may not go below the stop's top.
    // Paths become open with a Z per point, raised where the cutter would reach past those edges.
    const keepAbove = (cuts: Cuts, radius: (z: number) => number): { cuts: Cuts; strip?: number } => {
      if (!q.stopEdges || q.fixtureTop === undefined) return { cuts };
      const top = q.fixtureTop + 0.2;
      let lowest = Infinity, touched = false;
      const out = cuts.map((c) => {
        const paths: number[][] = [], zs: number[][] = [];
        c.paths.forEach((p, pi) => {
          const pz = c.zs?.[pi], pts = c.closed ? [...p, p[0], p[1]] : p, z: number[] = [];
          for (let k = 0; k < pts.length; k += 2) {
            let zk = pz ? pz[Math.min(pz.length - 1, k / 2)] : c.z;
            const r = radius(zk);
            if ((pts[k] - r < 0 || pts[k + 1] + r > q.stockH) && zk < top) { zk = top; touched = true; lowest = Math.min(lowest, -zk); }
            z.push(zk);
          }
          paths.push(pts); zs.push(z);
        });
        return { z: c.z, paths, closed: false, zs } as Cuts[number];
      });
      return { cuts: out, strip: touched ? lowest : undefined };
    };
    const add = (name: string, tool: string, cuts0: Cuts, feed: number, plunge: number, approachZ: number, radius: (z: number) => number) => {
      if (!cuts0.length) return;
      const { cuts, strip } = keepAbove(cuts0, radius);
      const out = writeGcode({
        title: `Kundekar - ${q.title}`,
        notes: [`Tool: ${tool}`, q.zeroNote],
        cuts, stockH: q.stockH, feed, plunge, rpm: q.rpm, safeZ: q.safeZ, approachZ, flavor: q.flavor, workOffset: q.workOffset,
      });
      const lines = out.text.split("\n");
      lines.splice(1, 0, `(Estimated time about ${Math.max(1, Math.round(out.seconds / 60))} min)`);
      if (strip !== undefined) lines.splice(2, 0, `(Along the corner stop's two edges the cutter goes ${Math.round(strip * 10) / 10} mm down at most, staying above the stop.)`);
      files.push({ name: `${q.prefix}${name}.${ext(q.flavor)}`, text: lines.join("\n"), seconds: out.seconds, hit: q.stopEdges ? 0 : edgeHit(cuts, radius), strip });
    };
    const tan = Math.tan((q.v.angle / 2) * Math.PI / 180);
    const vR = (zTop: number) => (z: number) => Math.max(0, zTop - z) * tan;
    const millR = () => (q.mill ? q.mill.dia / 2 : 0);
    const vName = `V${q.v.angle}`, vTool = `${q.v.angle} deg V-bit`;
    if (q.op === "pocket") {
      const t = pocketToolpaths(q.loops, q.depth, q.v, q.mill, q.zTop, q.extra ?? 0);
      if (q.mill) add(`1-pocket-clear-${mm(q.mill.dia)}mm`, `${mm(q.mill.dia)} mm flat end mill`, t.clear, q.mill.feed, q.mill.plunge, q.zTop + 1, millR);
      add(`2-pocket-${vName}`, vTool, t.v, q.vFeed, q.vPlunge, q.zTop + 1, vR(q.zTop));
    } else if (q.op === "plug") {
      const t = plugToolpaths(q.loops, q.stockW, q.stockH, q.startDepth, q.plugDepth, q.v, q.mill, q.cutout?.band ?? 0, q.cutout?.thick ?? 0);
      if (q.mill) add(`3-plug-${q.wood}-clear-${mm(q.mill.dia)}mm`, `${mm(q.mill.dia)} mm flat end mill`, t.clear, q.mill.feed, q.mill.plunge, 1, millR);
      add(`4-plug-${q.wood}-${vName}`, vTool, t.v, q.vFeed, q.vPlunge, 1, vR(0));
      if (q.cutout && q.mill && t.cutout.length) {
        q.zeroNote += ` Cuts the plug out of the board ${mm(q.cutout.band)} mm round its shapes, through, with tabs: cut the tabs with a knife; the rest of the board is left for later.`;
        add(`4b-plug-${q.wood}-cutout-${mm(q.mill.dia)}mm`, `${mm(q.mill.dia)} mm flat end mill`, t.cutout, q.mill.feed, q.mill.plunge, 1, millR);
      } else if (q.trim) {
        const tm = q.trim.mill;
        const cuts = trimToolpaths(q.stockW, q.stockH, q.trim, q.trim.thick, tm);
        if (cuts.length) {
          q.zeroNote += ` Trims the plug board to ${mm(q.trim.x1 - q.trim.x0)} x ${mm(q.trim.y1 - q.trim.y0)} mm, what lands on the base: cut through, with tabs; cut the tabs with a knife.`;
          add(`4b-plug-${q.wood}-trim-${mm(tm.dia)}mm`, `${mm(tm.dia)} mm flat end mill`, cuts, tm.feed, tm.plunge, 1, () => tm.dia / 2);
        }
      }
    } else if (q.op === "fixture") {
      // one file per sheet; the parts are packed into the work area
      const fx = q.fixture!;
      const sheets = fx.sheets?.length ? fx.sheets : packKit(fx.items, fx.s, fx.maxW, fx.maxH);
      const label = (id: string) => (id === "cam" || id === "lever" ? id + " clamp" : id === "side" ? "side stop" : "corner stop");
      sheets.forEach((sheet, k) => {
        const job = sheetToolpaths(sheet, fx.items, fx.s);
        const counts = new Map<string, number>();
        for (const p of sheet.parts) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
        const list = [...counts].map(([id, n]) => `${n} x ${label(id)}`).join(", ");
        const out = writeGcode({
          title: `Kundekar - ${q.title}${sheets.length > 1 ? ` - sheet ${k + 1} of ${sheets.length}` : ""}`,
          notes: [`Parts: ${list}.`, `Tool: ${mm(fx.s.tool)} mm flat end mill`,
            `Stock: a ${mm(sheet.thick)} mm sheet at least ${Math.ceil(job.sheetW)} x ${Math.ceil(job.sheetH)} mm on a sacrificial surface. Zero X0 Y0 at its bottom-left corner, Z0 on its top.`,
            fx.s.border ? `Hold it with washers or screws within ${mm(fx.s.border)} mm of its edges: the parts stay that far in.` : "Hold it with tape and CA (nothing at the edges): the parts come close to them.",
            `Cuts 0.2 mm into the surface below. ${job.tabs} tabs per part hold the parts: cut them with a knife and sand flush.`],
          cuts: job.cuts, stockH: job.sheetH, feed: fx.s.feed, plunge: fx.s.plunge, rpm: q.rpm, safeZ: q.safeZ, approachZ: 1, flavor: q.flavor,
        });
        const lines = out.text.split("\n");
        lines.splice(1, 0, `(Estimated time about ${Math.max(1, Math.round(out.seconds / 60))} min)`);
        const thicks = new Set(sheets.map((x) => x.thick));
        files.push({ name: `${q.prefix}${fx.name}${thicks.size > 1 ? `-${mm(sheet.thick)}mm` : ""}${sheets.length > 1 ? `-sheet${k + 1}` : ""}.${ext(q.flavor)}`, text: lines.join("\n"), seconds: out.seconds });
      });
    } else {
      // fixtures taller than the surfacing cut: keep the cutter 0.5 mm inside the board's edges
      // The cutter's edge passes only 0.5 mm past the board's edges, so it never reaches the bolts and
      // clamps beyond them; the very tips of the corners stay (sand them).
      const cuts = surfacingToolpaths(q.stockW, q.stockH, q.surf, q.zStart, q.zEnd, Math.max(0, q.surf.dia / 2 - 0.5));
      q.zeroNote += " The cutter's edge passes 0.5 mm past the board's edges, not further: bolts and clamps beyond stay clear. Sand the corner tips flush.";
      add(`5-surface-${mm(q.surf.dia)}mm`, `${mm(q.surf.dia)} mm surfacing bit`, cuts, q.surf.feed, q.surf.plunge, q.zStart + 1, () => q.surf.dia / 2 - 0.55); // the deliberate 0.5 mm overhang is not a collision
    }
    (self as unknown as Worker).postMessage({ id: q.id, files } satisfies GcodeResponse);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: q.id, error: String(err) } satisfies GcodeResponse);
  }
};
