import "./style.css";
import {
  boardLayout, BIT_KEYS, normAngle, rotatedSize, DEFAULT_SETTINGS, derive, FEED_KEYS, FEED_PRESETS, fmt, presetFeeds, pxPerMm, SIZE_PRESETS, V_ANGLES, type Derived, type FitMode, type NumericSetting, type SizeMode,
} from "./core/machine";
import { blurPassesFor, loopToPath2D, loopToSvg, type WoodOutline } from "./core/vectorize";
import { buildRounds, type RoundShape } from "./core/rounds";
import { pieceOutline } from "./core/toolpaths";
import type { Edit, PxEdit } from "./core/edits";
import { removeBackground } from "./ai";
import { paintSeamlessTile, paintSwatch, seedFor } from "./core/grain";
import { planRounds, type SimplifyResult } from "./core/simplify";
import {
  MAX_TONES, newUid, presetById, TONE_THICKNESS, WOOD_KITS, WOOD_PRESETS, woodFromPreset, woodsFromKit, type Wood,
} from "./core/woods";
import {
  exportProject, fileName, importProject, lastProjectId, newProject, shopProfile, store, type Project,
} from "./project";
import ProcessWorker from "./worker?worker";
import GcodeWorker from "./gcode.worker?worker";
import NestWorker from "./nest.worker?worker";
import type { NestRequest, NestResponse } from "./nest.worker";
import type { GcodeFile, GcodeRequest, GcodeResponse, ToolChange } from "./gcode.worker";
import type { JobRequest, JobResponse } from "./worker";
import type { Tone } from "./core/simplify";
import type { Part3D, SimSpec, StepInfo, Story, Viewer } from "./scene3d";
import { ARM, BOLTS, boltLength, camDims, cbDepth, pocket, clampReach, packKit, PART_NAMES, partDefs, placer, SIZES, sizeLabel, sizeOf, type FixtureSettings, type KitEntry, type KitItem, type PartId, type Sheet } from "./core/fixtures";
import { type SpoilTable, cbOutlines, figZeroSurf, figStopHeight, figTape, figKit, figSection, figSetup, figSheets, figThumb, figZero, outlines, setupLayout } from "./figures";

// ---------------------------------------------------------------- state

type View = "original" | "woods" | "inlay" | "3d";
type Zoom = "fit" | "real" | "custom";

interface Work { w: number; h: number; ppm: number; wMm: number; hMm: number; rgba: ImageData; sourcePx: number; imgPerMm: number }
interface Result { res: SimplifyResult; flat: ImageData; inlay: ImageData; outlines: WoodOutline[]; paths: Path2D[]; ms: number }

let P: Project;
let bitmap: ImageBitmap | null = null;
let bitmapOf: Blob | null = null;
let imageUrl: string | null = null;
let work: Work | null = null;
let result: Result | null = null;
let view: View = "inlay";
let zoom: Zoom = "fit";
let customScale = 1; // screen px per mm when zoom === "custom"
let busy = false;
let pending = false;
let jobId = 0;
let workVersion = 0; // bumps whenever the working image changes
let sentKey = ""; // base key of the image the worker last received
let maskBitmap: ImageBitmap | null = null;
let maskOf: Blob | null = null;
let aiStatus = "";
let imgTones: Tone[] = []; // image tones mode: the colours the worker found...
let imgToneWood: number[] = []; // ...and the wood each became

type Tool = "fill" | "merge" | "brush" | "lasso";
let tool: Tool = "fill";
let activeWood = ""; // uid
let brushMm = 3;
let redo: Edit[] = [];
let spaceHeld = false;
let maskTool: "keep" | "cut" | null = null; // image step: fixing the AI mask

/** Is a drawing tool active on the stage (so the left button draws instead of panning)? */
function toolActive(): boolean {
  return P.step === "refine" || (P.step === "image" && !!maskTool && P.maskOn);
}

const CAL_KEY = "kundekar.cssPxPerMm";
let cssPxPerMm = Number(localStorage.getItem(CAL_KEY)) || 96 / 25.4;

const worker = new ProcessWorker();

// ---------------------------------------------------------------- helpers

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
}

// No native confirm(): browsers let users silence it, after which it always
// returns false. Changes apply immediately and the toast offers Undo instead.
function toast(msg: string, action?: { label: string; run: () => void }) {
  document.querySelectorAll(".toast").forEach((x) => x.remove());
  const t = document.createElement("div");
  t.className = "toast";
  t.setAttribute("role", "status");
  t.append(msg);
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { t.remove(); action.run(); };
    t.append(b);
  }
  document.body.append(t);
  setTimeout(() => t.remove(), action ? 8000 : 2600);
}

function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function allWoods(): Wood[] {
  return [P.base, ...P.tones];
}

function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: number | undefined;
  return (...a: A) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); };
}

const STAR = `<svg viewBox="-12 -12 24 24" aria-hidden="true"><g stroke="currentColor" stroke-width=".9" stroke-linejoin="round">
  <rect x="-7.5" y="-7.5" width="15" height="15" fill="#e6d2a8"/><rect x="-7.5" y="-7.5" width="15" height="15" fill="#e6d2a8" transform="rotate(45)"/>
  <polygon points="0,-4.6 3.25,-3.25 4.6,0 3.25,3.25 0,4.6 -3.25,3.25 -4.6,0 -3.25,-3.25" fill="#5b3e2a"/></g></svg>`;

// ---------------------------------------------------------------- steps

interface Step {
  id: string;
  title: string;
  sub: string;
  phase: string;
  view: View;
  /** null = may continue; otherwise the reason it can't yet. */
  blocker: () => string | null;
  render: () => string;
}

const STEPS: Step[] = [
  {
    id: "image", title: "Image & size", sub: "Artwork, board size", phase: "Setup", view: "original",
    blocker: () => (P.image ? null : "Add an image to continue."), render: renderImage,
  },
  { id: "stock", title: "Wood stock", sub: "Base + tone boards", phase: "Setup", view: "inlay", blocker: () => null, render: renderStock },
  { id: "machine", title: "Machine & bits", sub: "Your CNC, bits, feeds, depths", phase: "Setup", view: "inlay", blocker: () => null, render: renderMachine },
  {
    id: "simplify", title: "Simplify", sub: "Wood regions", phase: "Setup", view: "inlay",
    blocker: () => (work ? null : "Add an image in step 1 first."), render: renderSimplify,
  },
  {
    id: "refine", title: "Refine", sub: "Fix regions by hand", phase: "Setup", view: "woods",
    blocker: () => (result ? null : "Wait for the preview to finish."),
    render: renderRefine,
  },
  { id: "fixing", title: "Fixing", sub: "Workholding kit, set-up", phase: "Workshop", view: "3d", blocker: () => null, render: renderFixing },
  {
    id: "rounds", title: "Rounds", sub: "Pocket · plug · glue · surface", phase: "Workshop", view: "3d",
    blocker: () => "This is the last step.",
    render: renderRounds,
  },
];

function stepIndex(id = P.step) {
  return Math.max(0, STEPS.findIndex((s) => s.id === id));
}

/** A step can be opened when every step before it can be left. */
function reachable(i: number): boolean {
  for (let j = 0; j < i; j++) if (STEPS[j].blocker()) return false;
  return true;
}

function goTo(id: string) {
  P.step = id;
  if (id === "rounds") { const plan = roundPlan(); if (plan) selRound = firstOpenRound(plan.shapes); }
  view = STEPS[stepIndex()].view;
  if (!result && view !== "original" && view !== "3d") view = "original";
  touch(false);
  renderAll();
  $(".panel")!.scrollTop = 0;
}

function next() {
  const i = stepIndex();
  if (STEPS[i].blocker()) return;
  if (!P.done[STEPS[i].id]) {
    P.done[STEPS[i].id] = Date.now();
    P.log.push({ t: Date.now(), text: `${STEPS[i].title} done` });
  }
  goTo(STEPS[i + 1].id);
}

// ---------------------------------------------------------------- persistence

let saveTimer: number | undefined;
function touch(reprocess: boolean) {
  P.updated = Date.now();
  $(".saved")?.classList.add("dirty");
  const s = $(".saved");
  if (s) s.textContent = "Saving…";
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(save, 400);
  if (reprocess) scheduleProcess();
}

async function save() {
  clearTimeout(saveTimer);
  shopProfile.set(P.settings, P.kit);
  await store.put(P);
  lastProjectId.set(P.id);
  const s = $(".saved");
  if (s) {
    s.classList.remove("dirty");
    s.textContent = "Saved " + new Date(P.updated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
}

async function loadProject(p: Project) {
  P = p;
  P.settings = { ...DEFAULT_SETTINGS, ...p.settings }; // projects saved before a setting existed
  // the workshop is the same for every project: its latest settings and kit (the first time, they come from this project)
  const shop = shopProfile.get();
  if (shop) { Object.assign(P.settings, shop.settings); if (shop.kit) P.kit = shop.kit; }
  // one spindle speed for every tool, before each had its own: start each from it
  const had = { ...p.settings, ...shop?.settings } as Partial<typeof P.settings>;
  for (const k of ["vRpm", "millRpm", "surfRpm", "fxRpm"] as const) if (had[k] === undefined && had.rpm !== undefined) P.settings[k] = had.rpm;
  else shopProfile.set(P.settings, P.kit);
  const old = p.settings as Partial<typeof P.settings> & { simplify?: number; zeroHoleX?: number; zeroHoleY?: number };
  for (const k of Object.keys(P.done ?? {})) {
    const m = k.match(/^r(\d+):pocket$/);
    if (m && P.done[k]) for (const t of ["base", "clear", "v"]) P.done[`r${m[1]}:${t}`] ??= P.done[k];
  }
  if (old.zeroX === undefined && old.zeroHoleX !== undefined) { P.settings.zeroX = old.zeroHoleX + ARM / 2; P.settings.zeroY = (old.zeroHoleY ?? 50) + ARM / 2; }
  if (old.minLineMm === undefined && old.simplify) {
    // Before v0.2 the line width was "bit limit × simplification".
    P.settings.minLineMm = Math.round(derive(P.settings, P.base, P.tones).minFeatureFine * old.simplify * 10) / 10;
  }
  // The "match by" slider became a two-way choice: snap old in-between values.
  P.settings.colorWeight = P.settings.colorWeight >= 1.5 ? 2 : P.settings.colorWeight >= 0.5 ? 1 : 0;
  P.edits ??= [];
  P.mask ??= null;
  P.maskOn ??= false;
  P.maskFixes ??= [];
  maskTool = null;
  redo = [];
  result = null;
  work = null;
  lastProjectId.set(p.id);
  await prepareImage();
  view = STEPS[stepIndex()].view;
  if (!work) view = "original";
  renderAll();
  scheduleProcess(0);
}

// ---------------------------------------------------------------- image + processing

async function prepareImage() {
  if (!P.image) {
    bitmap = null; bitmapOf = null; work = null;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
    return;
  }
  if (bitmapOf !== P.image) {
    bitmap = await createImageBitmap(P.image);
    bitmapOf = P.image;
    const old = imageUrl;
    imageUrl = URL.createObjectURL(P.image);
    // the panel may have been drawn with the old URL while the bitmap loaded: point it at the new one
    $$<HTMLImageElement>(".imgmeta img").forEach((i) => { i.src = imageUrl!; });
    if (old) URL.revokeObjectURL(old);
  }
  if (maskOf !== P.mask) {
    maskBitmap = P.mask ? await createImageBitmap(P.mask) : null;
    maskOf = P.mask;
  }
  prepareWork();
}

function prepareWork() {
  if (!bitmap) { work = null; return; }
  const [bw, bh] = rotatedSize(bitmap.width, bitmap.height, P.settings.imgRot);
  const g = boardLayout(P.settings, bw, bh);
  if (P.settings.sizeMode === "image") P.settings.heightMm = Math.round(g.hMm * 10) / 10;
  const ppm = pxPerMm(g.wMm, g.hMm);
  const w = Math.max(8, Math.round(g.wMm * ppm)), h = Math.max(8, Math.round(g.hMm * ppm));
  const sx = w / g.wMm, sy = h / g.hMm;
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.art.x * sx, g.art.y * sy, g.art.w * sx, g.art.h * sy);
  ctx.clip(); // "fill" crops to the artwork area; the border stays transparent = base wood
  // the turned image fills the draw box (its bounding box); the corners it leaves stay transparent = base wood
  const rad = (-P.settings.imgRot * Math.PI) / 180; // counter-clockwise on screen
  const turned = (c2: OffscreenCanvasRenderingContext2D, x: number, y: number, w: number, h: number, src: ImageBitmap) => {
    c2.save();
    c2.translate(x + w / 2, y + h / 2);
    c2.scale(w / bw, h / bh);
    c2.rotate(rad);
    c2.drawImage(src, -bitmap!.width / 2, -bitmap!.height / 2, bitmap!.width, bitmap!.height);
    c2.restore();
  };
  turned(ctx, g.draw.x * sx, g.draw.y * sy, g.draw.w * sx, g.draw.h * sy, bitmap);
  if (P.maskOn && maskBitmap) {
    // Background removed: keep the subject; the rest turns transparent = base wood.
    const dw = Math.max(1, Math.round(g.draw.w * sx)), dh = Math.max(1, Math.round(g.draw.h * sy));
    const mc = new OffscreenCanvas(dw, dh);
    const m = mc.getContext("2d")!;
    turned(m, 0, 0, dw, dh, maskBitmap);
    for (const f of P.maskFixes) {
      m.beginPath();
      for (let i = 0; i < f.pts.length; i += 2) m.lineTo(f.pts[i] * dw, f.pts[i + 1] * dh);
      m.closePath();
      m.globalCompositeOperation = f.mode === "keep" ? "source-over" : "destination-out";
      m.fillStyle = "#fff";
      m.fill();
    }
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mc, g.draw.x * sx, g.draw.y * sy, g.draw.w * sx, g.draw.h * sy);
    ctx.globalCompositeOperation = "source-over";
  }
  ctx.restore();
  workVersion++;
  work = {
    w, h, ppm: sx, wMm: g.wMm, hMm: g.hMm, rgba: ctx.getImageData(0, 0, w, h),
    sourcePx: Math.max(1, (g.draw.w * sx) / bw), imgPerMm: bw / g.draw.w,
  };
}

let processTimer: number | undefined;
function scheduleProcess(delay = 300) {
  clearTimeout(processTimer);
  processTimer = window.setTimeout(runJob, delay);
}

function runJob() {
  if (!work) { result = null; renderStage(); refreshLive(); return; }
  if (busy) { pending = true; return; }
  busy = true;
  pending = false;
  const d = derive(P.settings, P.base, P.tones);
  const woods = allWoods();
  // Everything except the hand edits: if unchanged, the worker reuses its regions.
  const toneChoices = (P.toneChoices ?? []).map((c) => ({ lab: c.lab, wood: c.uid === "none" ? -1 : woods.findIndex((w) => w.uid === c.uid) })).filter((c, i) => c.wood >= 0 || P.toneChoices![i].uid === "none");
  const baseKey = JSON.stringify([workVersion, P.settings, woods.map((w) => [w.uid, w.color]), d.minFeature, P.settings.colorWeight >= 2 ? toneChoices : 0]);
  const req: JobRequest = {
    id: ++jobId,
    baseKey,
    rgba: baseKey === sentKey ? null : work.rgba.data.slice(),
    edits: resolveEdits(),
    width: work.w,
    height: work.h,
    pxPerMm: work.ppm,
    woods: woods.map((w) => ({ color: w.color, figure: w.figure, seed: seedFor(w.uid) })),
    minFeatureMm: d.minFeature,
    minAreaMm2: P.settings.minAreaMm2,
    colorWeight: P.settings.colorWeight,
    smoothing: P.settings.smoothing,
    sourcePx: work.sourcePx,
    maxTones: P.settings.toneCount,
    imageKey: workVersion,
    toneChoices,
  };
  sentKey = baseKey;
  worker.postMessage(req, req.rgba ? [req.rgba.buffer] : []);
  updateStatus();
}

/** Hand edits in working pixels; edits for a removed wood are skipped. */
function resolveEdits(): PxEdit[] {
  const g = placement();
  if (!g || !work) return [];
  const index = new Map(allWoods().map((w, i) => [w.uid, i]));
  const ppm = work.ppm, X = (u: number) => (g.draw.x + u * g.draw.w) * ppm, Y = (v: number) => (g.draw.y + v * g.draw.h) * ppm;
  const px = (pts: number[]) => pts.map((t, i) => (i % 2 ? Y(t) : X(t)));
  const out: PxEdit[] = [];
  for (const e of P.edits) {
    if (e.t === "merge") { out.push({ t: "merge", x: X(e.u), y: Y(e.v) }); continue; }
    const lab = index.get(e.wood);
    if (lab === undefined) continue;
    if (e.t === "fill") out.push({ t: "fill", x: X(e.u), y: Y(e.v), lab });
    else if (e.t === "brush") out.push({ t: "brush", pts: px(e.pts), r: e.r * g.draw.w * ppm, lab });
    else out.push({ t: "lasso", pts: px(e.pts), lab });
  }
  return out;
}

worker.onmessage = (e: MessageEvent<JobResponse>) => {
  const r = e.data;
  busy = false;
  if (r.needRgba) { sentKey = ""; runJob(); return; } // worker lost its cache: send the image again
  if (r.error) {
    toast("Processing failed: " + r.error);
  } else if (r.id === jobId && work && r.result && r.flat && r.inlay && r.outlines && r.flat.length === work.w * work.h * 4 && r.result.stats.length === allWoods().length) {
    const firstResult = !result;
    const tonesChanged = JSON.stringify([r.tones, r.toneWood]) !== JSON.stringify([imgTones, imgToneWood]);
    imgTones = r.tones ?? []; imgToneWood = r.toneWood ?? [];
    if (tonesChanged && P.step === "simplify" && P.settings.colorWeight >= 2) setTimeout(renderPanel, 0);
    result = {
      res: r.result,
      outlines: r.outlines,
      paths: r.outlines.map((o) => { const p = new Path2D(); for (const l of o.loops) loopToPath2D(p, l); return p; }),
      flat: new ImageData(r.flat as Uint8ClampedArray<ArrayBuffer>, work.w, work.h),
      inlay: new ImageData(r.inlay as Uint8ClampedArray<ArrayBuffer>, work.w, work.h),
      ms: r.ms ?? 0,
    };
    if (firstResult && P.step !== "image") view = STEPS[stepIndex()].view;
    renderStage();
    clearInk();
    refreshLive();
    renderRail(); // steps that needed a result may have become reachable
    renderFoot();
    if (P.step === "rounds") {
      const plan = roundPlan();
      if (firstResult && plan) { selRound = firstOpenRound(plan.shapes); drawVector(); }
      renderPanel();
    }
  }
  if (pending) runJob();
  else updateStatus();
};

/** The AI mask, its fixes and the hand edits all belong to one image. */
function forgetImageWork() {
  P.mask = null; P.maskOn = false; P.maskFixes = [];
  P.edits = []; redo = [];
  maskTool = null;
}

async function setImage(file: Blob, name: string) {
  if (!file.type.startsWith("image/")) { toast("That file is not an image."); return; }
  forgetImageWork();
  P.image = file;
  P.imageName = name;
  P.log.push({ t: Date.now(), text: `Image: ${name}` });
  result = null;
  try {
    await prepareImage();
  } catch {
    P.image = null; P.imageName = null;
    await prepareImage();
    toast("Could not read that image.");
  }
  view = "original";
  touch(true);
  renderAll();
}

// ---------------------------------------------------------------- shell

function renderAll() {
  app.innerHTML = `
    <header class="mast">
      <a class="brand" href="./" aria-label="Kündekâr home">${STAR}<div><h1>Kündekâr</h1><small>V-carve inlay workshop</small></div></a>
      <div class="proj">
        <label class="sr" for="pname">Project name</label>
        <input id="pname" type="text" value="${esc(P.name)}" maxlength="80" />
        <span class="saved">Saved</span>
      </div>
      <div class="mast-actions">
        <button class="btn ghost small" data-act="projects">Projects</button>
        <button class="btn ghost small" data-act="export" title="Download this project as a file">Export</button>
        <button class="btn ghost small" data-act="import" title="Open a project file">Import</button>
        <input type="file" id="importFile" accept=".json,application/json" hidden />
      </div>
    </header>
    <nav class="rail" aria-label="Steps"></nav>
    <main class="bench">
      <section class="panel" aria-live="polite"></section>
      <section class="stage" aria-label="Preview"></section>
    </main>
    <footer class="foot"></footer>`;
  renderRail();
  renderPanel();
  renderStageShell();
  renderFoot();
  bindShell();
}

function renderRail() {
  let html = "", phase = "";
  STEPS.forEach((s, i) => {
    if (s.phase !== phase) { phase = s.phase; html += `<div class="phase">${phase}</div>`; }
    const cur = s.id === P.step ? ` aria-current="step"` : "";
    const done = P.done[s.id] ? " done" : "";
    const dis = reachable(i) ? "" : " disabled";
    const num = P.done[s.id] && s.id !== P.step ? "✓" : String(i + 1).padStart(2, "0");
    html += `<button class="${done}" data-goto="${s.id}"${cur}${dis}><span class="num">${num}</span><span class="t">${s.title}</span><span class="s">${s.sub}</span></button>`;
  });
  $(".rail")!.innerHTML = html;
}

function renderFoot() {
  const i = stepIndex();
  const blocker = STEPS[i].blocker();
  $(".foot")!.innerHTML = `
    <button class="btn" data-act="back" ${i === 0 ? "disabled" : ""}>← Back</button>
    <span class="where">Step ${i + 1} of ${STEPS.length}</span>
    <span class="why">${blocker ? esc(blocker) : ""}</span>
    ${STEPS[i + 1] ? `<button class="btn primary" data-act="next" ${blocker ? "disabled" : ""}>Next: ${STEPS[i + 1].title} →</button>` : ""}`;
}

let panelStep = "";
function renderPanel() {
  const step = STEPS[stepIndex()], panel = $(".panel")!;
  const same = panelStep === step.id;
  // which <details> are open, by summary text (and how many came before with the same text)
  const keyOf = (els: HTMLDetailsElement[]) => { const seen = new Map<string, number>(); return els.map((d) => { const t = d.querySelector("summary")?.textContent ?? ""; const n = seen.get(t) ?? 0; seen.set(t, n + 1); return t + "#" + n; }); };
  const before = [...panel.querySelectorAll<HTMLDetailsElement>("details")], open = new Map(keyOf(before).map((k, i) => [k, before[i].open]));
  const scroll = panel.scrollTop, winScroll = window.scrollY, focusId = (document.activeElement as HTMLElement | null)?.id;
  panel.innerHTML = step.render();
  if (same) {
    const after = [...panel.querySelectorAll<HTMLDetailsElement>("details")];
    keyOf(after).forEach((k, i) => { const o = open.get(k); if (o !== undefined) after[i].open = o; });
  }
  applyCollapsed();
  bindPanel();
  refreshLive();
  if (same) {
    panel.scrollTop = scroll; window.scrollTo(window.scrollX, winScroll);
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
  }
  panelStep = step.id;
}

// Panel sections fold away by their heading; the choice is kept on this computer (the kit is cut once).
const secKey = (h: HTMLElement) => `kundekar.sec:${P.step}:${(h.firstChild?.textContent ?? "").trim()}`;
function applyCollapsed() {
  $$<HTMLElement>(".panel .sec > h3").forEach((h) => {
    h.tabIndex = 0; h.setAttribute("role", "button");
    const shut = localStorage.getItem(secKey(h)) === "1";
    h.parentElement!.classList.toggle("collapsed", shut);
    h.setAttribute("aria-expanded", String(!shut));
  });
}
function toggleSection(h: HTMLElement) {
  const shut = !h.parentElement!.classList.contains("collapsed");
  localStorage.setItem(secKey(h), shut ? "1" : "0");
  h.parentElement!.classList.toggle("collapsed", shut);
  h.setAttribute("aria-expanded", String(!shut));
}

function head(i: number, title: string, text: string) {
  return `<div class="panel-head"><div class="kicker">Step ${String(i).padStart(2, "0")} · ${STEPS[i - 1].phase}</div><h2>${title}</h2><p>${text}</p></div>`;
}

// ---------------------------------------------------------------- step panels

function presetOptions(w: Wood): string {
  const opts = WOOD_PRESETS.map((p) => `<option value="${p.id}" ${p.id === w.presetId ? "selected" : ""}>${p.name}</option>`).join("");
  return `${opts}<option value="" ${w.presetId ? "" : "selected"}>Custom wood…</option>`;
}

function woodCard(w: Wood, idx: number, isBase: boolean): string {
  const preset = presetById(w.presetId);
  return `<li class="wood ${isBase ? "base" : ""}" data-uid="${w.uid}">
    <div class="end"><canvas width="44" height="120" data-swatch="${w.uid}"></canvas><span class="idx">${isBase ? "BASE" : "T" + idx}</span></div>
    <div class="body">
      <div class="row"><select data-act="preset" aria-label="Species">${presetOptions(w)}</select></div>
      ${preset
        ? `<div class="local">${esc(preset.local)}</div>`
        : `<div class="row"><input type="text" data-act="name" value="${esc(w.name)}" aria-label="Wood name" maxlength="40" /></div>`}
      <div class="row">
        <input type="color" data-act="color" value="${w.color}" aria-label="Color of your board" title="Color of your board" />
        <label class="thick"><input type="number" data-act="thick" min="1" max="40" step="0.5" value="${w.thickness}" aria-label="Thickness" /><span class="unit">mm</span></label>
        <span class="profile" title="Edge view, to scale"><i style="height:${clamp(w.thickness * 1.6, 2, 22)}px;background:${w.color}"></i></span>
        <span class="acts">${isBase ? "" : `
          <button class="btn ghost small" data-act="mkbase" title="Use as base board">⇅ base</button>
          <button class="btn ghost small danger" data-act="remove" title="Remove" aria-label="Remove ${esc(w.name)}">✕</button>`}</span>
      </div>
    </div></li>`;
}

function renderStock(): string {
  const kits = WOOD_KITS.map((k) => {
    const bars = [k.base, ...k.tones].map((id) => `<i style="background:${presetById(id)!.color}"></i>`).join("");
    return `<button class="kit" data-kit="${k.id}" title="${esc(k.description)}"><span class="bars">${bars}</span><b>${k.name}</b></button>`;
  }).join("");
  return `${head(2, "Wood stock", "Choose the boards you really have. The base is the ~10 mm board everything is inlaid into; tone woods are the thinner boards the plugs are cut from. Set each color to match your actual board.")}
    <div class="sec"><h3>Start from a kit <span>replaces the list</span></h3><div class="kits">${kits}</div></div>
    <div class="sec"><h3>Your boards <span>${1 + P.tones.length} colors</span></h3>
      <div class="tag-label"><span>Base board</span></div>
      <ul class="woods">${woodCard(P.base, 0, true)}</ul>
      <div class="tag-label"><span>Tone woods</span><span>${P.tones.length} / ${MAX_TONES}</span></div>
      <ul class="woods">${P.tones.map((t, i) => woodCard(t, i + 1, false)).join("")}</ul>
      <p><button class="btn small" data-act="addTone" ${P.tones.length >= MAX_TONES ? "disabled" : ""}>+ Add tone wood</button></p>
    </div>
    <div class="sec" data-live="warns"></div>`;
}

function renderImage(): string {
  const s = P.settings;
  const img = P.image && bitmap
    ? `<div class="imgmeta"><img src="${imageUrl}" alt="" /><div><b>${esc(P.imageName ?? "Image")}</b>
         <div class="muted mono">${bitmap.width} × ${bitmap.height} px</div>
         <p style="margin:6px 0 0"><button class="btn small" data-act="pick">Replace</button>
         <button class="btn small ghost danger" data-act="clearImage">Remove</button></p></div></div>`
    : `<div class="drop" data-act="pick" tabindex="0" role="button"><b>Drop an image here</b>
         <span class="muted">or click to choose · or paste with Ctrl+V<br/>PNG, JPG, WebP · transparent areas become base wood</span></div>`;
  const board = s.sizeMode === "board";
  const chips = SIZE_PRESETS.map((p, i) => `<button class="chip" data-preset="${i}">${p.label} · ${board ? `${p.widthMm}×${p.heightMm}` : p.widthMm}</button>`).join("");
  const modes: [SizeMode, string][] = [["image", "Follow the image"], ["board", "Enter board size"]];
  const fits: [FitMode, string, string][] = [
    ["contain", "Fit", "Whole image visible; leftover space becomes base wood."],
    ["cover", "Fill", "Image fills the board; the overflow is cropped."],
    ["stretch", "Stretch", "Image is distorted to the board's proportions."],
    ["custom", "Free", "Your own size and position. Drag the image on the preview; drag a corner to resize."],
  ];
  return `${head(1, "Image & size", "Detailed artwork is welcome: it will be reduced to your woods in step 4. Size the base board to match the image, or enter your board and place the image on it.")}
    <div class="sec"><h3>Artwork</h3>${img}<input type="file" id="imageFile" accept="image/*" hidden /></div>
    ${P.image ? `<div class="sec"><h3>Background <span>AI · runs in your browser</span></h3>
      ${P.mask
        ? `<label class="check"><input type="checkbox" data-act="maskOn" ${P.maskOn ? "checked" : ""} /> Remove background (keep the subject only)</label>
           ${P.maskOn ? `<div class="field" style="margin:12px 0 0"><label>Fix the mask</label>
             <span class="seg" role="group" aria-label="Fix the mask">
               <button data-masktool="keep" aria-pressed="${maskTool === "keep"}">+ Keep area</button><button data-masktool="cut" aria-pressed="${maskTool === "cut"}">− Cut area</button></span>
             <span class="hint">${maskTool
               ? `Draw around the area on the preview. <b>${maskTool === "keep" ? "Keep" : "Cut"}</b> stays selected for more; click it again when done. Hold <kbd>Space</kbd> to pan.`
               : "The AI missed a part (a shoulder, a hand)? Choose <b>Keep area</b> and draw around it. Left something it shouldn't? Use <b>Cut area</b>."}</span></div>` : ""}
           <p style="margin:8px 0 0;display:flex;gap:6px;flex-wrap:wrap">
             ${P.maskFixes.length ? `<button class="btn small" data-act="undoMaskFix">↶ Undo last fix (${P.maskFixes.length})</button>` : ""}
             <button class="btn small ghost danger" data-act="dropMask">Discard the mask</button></p>`
        : `<button class="btn small" data-act="removeBg" ${aiStatus ? "disabled" : ""}>✦ Remove background</button>`}
      <p class="hint" data-live="aiStatus">${aiStatus ? esc(aiStatus) : "Finds the person (or main subject); everything else becomes base wood. Works best on people and clear subjects. The first use downloads a ~45 MB model; your image is never uploaded."}</p>
    </div>` : ""}
    ${P.image ? `<div class="sec"><h3>Turn the image <span>any angle</span></h3>
      <div class="field range"><label for="r-imgRot">Angle</label><output class="mono" data-live="rotOut">${fmt(s.imgRot, 0)}°</output>
        <input id="r-imgRot" type="range" min="-180" max="180" step="1" value="${s.imgRot}" data-set="imgRot" /></div>
      <div class="field"><span class="seg" role="group" aria-label="Turn by a quarter"><button data-rot="90">↺ 90°</button><button data-rot="-90">↻ 90°</button><button data-rot="0">Straight</button></span>
        <span><input id="f-imgRot" type="number" min="-180" max="180" step="0.5" value="${s.imgRot}" data-set="imgRot" aria-label="Angle in degrees" /><span class="unit">°</span></span>
        <span class="hint">Counter-clockwise. Whatever the turned image leaves empty in its corners becomes base wood.</span></div>
    </div>` : ""}
    <div class="sec"><h3>Base board size</h3>
      <div class="field"><span class="seg" role="group" aria-label="Size mode">${modes.map(([m, l]) => `<button data-sizemode="${m}" aria-pressed="${s.sizeMode === m}">${l}</button>`).join("")}</span></div>
      <div class="chips" style="margin-bottom:12px">${chips}</div>
      <div class="field"><label for="f-widthMm">Width</label><span><input id="f-widthMm" type="number" min="20" max="2000" step="1" value="${s.widthMm}" data-set="widthMm" /><span class="unit">mm</span></span></div>
      <div class="field"><label for="f-heightMm">Height</label><span>${board
        ? `<input id="f-heightMm" type="number" min="20" max="2000" step="1" value="${s.heightMm}" data-set="heightMm" /><span class="unit">mm</span>`
        : `<output class="mono" data-live="hOut"></output>`}</span>
        <span class="hint">${board ? "" : "Follows the image's proportions."}</span></div>
      <div class="field"><label>Board</label><span class="seg" role="group" aria-label="Board orientation">
        <button data-orient="landscape" aria-pressed="${s.widthMm >= s.heightMm}">▭ Landscape</button><button data-orient="portrait" aria-pressed="${s.widthMm < s.heightMm}">▯ Portrait</button></span>
        <span class="hint">${board ? "Turns the board a quarter (width and height swap); the image stays upright." : "Turns the board a quarter, with the image on it."}</span></div>
      <div class="field"><label for="f-marginMm">Border</label><span><input id="f-marginMm" type="number" min="0" max="200" step="1" value="${s.marginMm}" data-set="marginMm" /><span class="unit">mm</span></span>
        <span class="hint">Plain base wood around the artwork, e.g. room for registration pins.</span></div>
      ${board ? "" : `<p class="muted" style="font-size:12.5px;margin:4px 0 0">To resize or move the image on a board of fixed size, choose <b>Enter board size</b>.</p>`}
    </div>
    <div class="sec"><h3>Bigger base board <span>cut the piece out at the end</span></h3>
      <label class="check"><input type="checkbox" data-act="bigStock" ${s.bigStock ? "checked" : ""} /> My base board is bigger than the piece</label>
      ${s.bigStock ? `<span class="hint" style="display:block;margin:4px 0 10px">The board goes in the corner stop as it is. Every file works on the piece, this far in from the board's corner (and from the corner stop offset, if you use one), and the last step cuts the piece out.</span>
        ${numField("stockW", "Board width", "", 20, 5000, 1)}${numField("stockH", "Board height", "", 20, 5000, 1)}
        ${numField("pieceX", "Piece in from the left", "Leave room for the cut-out (the end mill's width) and the clamps.", 0, 2000, 1)}${numField("pieceY", "Piece in from the front", "", 0, 2000, 1)}
        <div class="field"><label>Cut out along</label><span class="seg" role="group" aria-label="Cut-out shape">
          <button data-cutshape="0" aria-pressed="${s.cutShape === 0}">Rectangle</button><button data-cutshape="1" aria-pressed="${s.cutShape === 1}">Ellipse</button><button data-cutshape="2" aria-pressed="${s.cutShape === 2}">Round the artwork</button></span></div>
        ${s.cutShape === 0 ? numField("cutRadius", "Corner radius", "0 for square corners (they come out rounded to the end mill's radius).", 0, 500, 0.5) : ""}
        ${s.cutShape === 1 ? `<span class="hint">The ellipse fits the piece's ${fmt(s.widthMm, 0)} × ${fmt(s.heightMm, 0)} mm: equal sides make a circle.</span>` : ""}
        ${s.cutShape === 2 ? numField("cutBand", "Distance from the artwork", "The edge follows the inlay's outline this far out.", 1, 50, 0.5) : ""}` : ""}
    </div>
    ${board ? `<div class="sec"><h3>Image on the board</h3>
      <div class="field"><span class="seg" role="group" aria-label="Image placement">${fits.map(([f, l]) => `<button data-fit="${f}" aria-pressed="${s.fit === f}">${l}</button>`).join("")}</span>
      <span class="hint">${fits.find((f) => f[0] === s.fit)![2]}</span></div>
      <div class="field"><label for="f-imgWidthMm">Image width</label><span><input id="f-imgWidthMm" type="number" min="5" max="5000" step="1" data-place="imgWidthMm" /><span class="unit">mm</span></span>
        <span class="hint" data-live="imgHOut"></span></div>
      <div class="field"><label for="f-imgX">From left</label><span><input id="f-imgX" type="number" min="-5000" max="5000" step="1" data-place="imgX" /><span class="unit">mm</span></span></div>
      <div class="field"><label for="f-imgY">From top</label><span><input id="f-imgY" type="number" min="-5000" max="5000" step="1" data-place="imgY" /><span class="unit">mm</span></span></div>
      <p style="margin:0"><button class="btn small" data-act="centerImg">Center on board</button></p>
    </div>` : ""}
    <div class="sec"><h3>Result</h3><dl class="readout" data-live="size"></dl></div>`;
}

function numField(key: NumericSetting, label: string, hint: string, min: number, max: number, step: number, unit = "mm") {
  return `<div class="field"><label for="f-${key}">${label}</label>
    <span><input id="f-${key}" type="number" min="${min}" max="${max}" step="${step}" value="${P.settings[key]}" data-set="${key}" /><span class="unit">${unit}</span></span>
    <span class="hint">${hint}</span></div>`;
}

function renderMachine(): string {
  const s = P.settings;
  const angles = V_ANGLES.map((a) => `<button data-angle="${a}" aria-pressed="${a === s.vAngle}">${a}°</button>`).join("");
  const tan = Math.tan(((s.vAngle / 2) * Math.PI) / 180);
  return `${head(3, "Machine & bits", "Your CNC is set up here: its work area, spindle, G-code format and how X0 Y0 is found, then each bit's size and the feeds it runs at (or pick Careful, Standard or Aggressive and the feeds follow the bits). The depths decide how fine the inlay can be: a V-bit cuts narrower where it cuts shallower, and every surfacing pass shaves earlier inlays thinner.")}
    <div class="sec"><h3>Your CNC</h3>
      ${numField("machineX", "Work area X", "How far your machine travels left to right.", 50, 5000, 1)}
      ${numField("machineY", "Work area Y", "Front to back. Boards and the kit's sheets are checked against this.", 50, 5000, 1)}
      ${numField("safeZ", "Safe height", "Rapid moves above the work and clamps.", 1, 100, 1)}
      <div class="field"><label>G-code files</label><span class="seg" role="group" aria-label="G-code flavour">
        <button data-flavor="mach3" aria-pressed="${s.flavor === "mach3"}">Mach3 (.tap)</button><button data-flavor="generic" aria-pressed="${s.flavor === "generic"}">Generic (.nc)</button></span>
        <span class="hint">Metric, absolute. Generic suits GRBL and most controllers. Tool changes are set at the bottom of this page.</span></div>
      <div class="field"><label>X0 Y0</label>
        <span class="seg" role="group" aria-label="How X0 Y0 is found"><button data-zero="0" aria-pressed="${!s.zeroMode}">Touch off on the corner</button><button data-zero="1" aria-pressed="${!!s.zeroMode}">Corner stop offset</button></span>
        <span class="hint">${s.zeroMode
          ? "The corner stop stays bolted down, so its inner corner (where every board's corner sits) has fixed machine coordinates. Find them once: jog to that corner as if touching off and read the machine position (not the work position) off your controller. Every base-board file then sets X0 Y0 itself (G10 L2 P1, G54): home the machine before each file and only touch off Z."
          : "Before each file, jog to the corner stop's inner corner (the board's corner) and zero X and Y there. Every board goes in the same corner, so it is the same point every time."}</span></div>
      ${s.zeroMode ? `${numField("zeroX", "Corner stop offset X", "Machine X of the stop's inner corner.", -5000, 5000, 0.01)}${numField("zeroY", "Corner stop offset Y", "Machine Y of the stop's inner corner.", -5000, 5000, 0.01)}` : ""}
    </div>
    <div class="sec"><h3>Cross-section <span>to scale, top of the base board</span></h3><div data-live="section"></div></div>
    <div class="sec"><h3>V-bit <span>pockets and plugs</span></h3>
      <div class="field"><label>Angle</label><span class="seg" role="group" aria-label="V-bit angle">${angles}</span>
      <span><input type="number" min="10" max="150" step="1" value="${s.vAngle}" data-set="vAngle" aria-label="Custom angle" /><span class="unit">°</span></span>
      <span class="hint">90° is the default for inlays; 60° holds finer detail but needs more passes.</span></div>
      ${numField("vDia", "Cutting diameter", `Across the top of the cone. Its cone reaches ${fmt(Math.max(0, (s.vDia - s.vTip) / 2) / tan, 1)} mm deep; plugs need ${fmt(s.pocketDepth + s.glueGap, 1)} mm.`, 1, 50, 0.05)}
      ${numField("vTip", "Flat tip", "0 for a sharp point. Some engraving bits have a small flat.", 0, 5, 0.05)}
      ${numField("vFlutes", "Flutes", "", 1, 6, 1, "")}
      ${numField("vRpm", "Spindle speed", "This bit's files run the spindle at this speed; the presets work its feeds out from it.", 1000, 60000, 500, "rpm")}
      ${numField("vShank", "Shank", "Kept for your notes.", 1, 20, 0.05)}
      ${numField("vFeed", "Feed", "", 50, 10000, 50, "mm/min")}
      ${numField("vPlunge", "Plunge", "", 20, 5000, 10, "mm/min")}
      ${numField("vStep", "Contour spacing", "Distance between V-carve passes. Walls come out exact either way; smaller leaves smaller ridges on the floor.", 0.05, 1, 0.05)}
    </div>
    <div class="sec"><h3>Clearing end mill</h3>
      <label class="check" style="margin-bottom:10px"><input type="checkbox" data-act="millOn" ${s.millOn ? "checked" : ""} /> Clear wide floors with a flat end mill (much faster)</label>
      ${s.millOn ? `${numField("millDia", "Diameter", "", 0.5, 25, 0.025)}
      ${numField("millFlutes", "Flutes", "", 1, 6, 1, "")}
      ${numField("millRpm", "Spindle speed", "", 1000, 60000, 500, "rpm")}
      ${numField("millLen", "Cutting length", "How deep its flutes reach.", 1, 80, 0.5)}
      ${numField("millShank", "Shank", "", 1, 20, 0.05)}
      ${numField("millFeed", "Feed", "", 50, 10000, 50, "mm/min")}
      ${numField("millPlunge", "Plunge", "", 20, 5000, 10, "mm/min")}
      ${numField("millStepdown", "Depth per pass", "", 0.1, 10, 0.1)}
      ${numField("millStepover", "Stepover", "", 10, 90, 5, "%")}` : ""}
    </div>
    <div class="sec"><h3>Surfacing bit</h3>
      ${numField("surfDia", "Diameter", "", 3, 80, 0.5)}
      ${numField("surfFlutes", "Flutes", "Cutting inserts or flutes.", 1, 8, 1, "")}
      ${numField("surfRpm", "Spindle speed", "Big surfacing cutters usually run slower.", 1000, 60000, 500, "rpm")}
      ${numField("surfShank", "Shank", "", 1, 20, 0.05)}
      ${numField("surfFeed", "Feed", "", 50, 10000, 50, "mm/min")}
      ${numField("surfStepdown", "Depth per pass", "The glued plug board stands proud; it is flattened in passes this deep.", 0.05, 5, 0.05)}
      ${numField("surfStepover", "Stepover", "", 10, 90, 5, "%")}
    </div>
    <div class="sec"><h3>Depths</h3>
      ${numField("pocketDepth", "Pocket depth", "How deep pockets are cut into the base.", 0.5, 6, 0.1)}
      ${numField("glueGap", "Glue gap", "Plugs are cut this much deeper so they bottom out on the walls, not the floor.", 0, 2, 0.1)}
      ${numField("surfacePerRound", "Surfacing per round", "Removed from the base each time you flatten after gluing.", 0.02, 1, 0.01)}
      ${numField("minRetained", "Thinnest edge kept", "The shallowest inlay edge worth keeping after all surfacing.", 0.1, 3, 0.1)}
      <label class="check" style="margin:4px 0 4px"><input type="checkbox" data-act="surfComp" ${s.surfComp ? "checked" : ""} /> Make up for surfacing</label>
      <span class="hint" style="display:block;margin-bottom:10px">V-carved walls lean in, so every 0.1 mm surfaced off moves each inlay edge in by 0.1 × tan(half the bit angle) and lines get thinner. ${s.surfComp
        ? "On: each round is cut wider by exactly the surfacing still to come over it, so after the last surfacing every line is the width you drew. Thin lines can then go down to the bit's limit for the edge depth alone."
        : "Off: shapes are cut as drawn and end up thinner by the surfacing; the thinnest line allowed also has to cover all of it."}</span>
    </div>
    <div class="sec"><h3>Feeds and speeds <span>from the bits above</span></h3>
      <div class="field"><span class="seg" role="group" aria-label="Feed preset">${FEED_PRESETS.map((n, k) => `<button data-preset-feed="${k}" aria-pressed="${s.feedPreset === k}">${n}</button>`).join("")}</span>
        <span class="hint">Sets every feed, plunge, depth per pass and stepover from the bits' diameters and flutes and your spindle speed, for hardwood. <b>Careful</b> for a light machine, a new bit or hard maple; <b>Aggressive</b> for a rigid machine and sharp bits. Change a bit and the feeds follow; type a feed yourself and it stays as you typed it.</span></div>
      <dl class="readout" data-live="chips">${chipReadout()}</dl>
    </div>
    <div class="sec"><h3>Tool changes</h3>
      <div class="field"><label>Changing bits</label><span class="seg" role="group" aria-label="Tool changes" style="flex-wrap:wrap">
        <button data-toolchange="0" aria-pressed="${!s.toolChange}">One file per bit</button><button data-toolchange="1" aria-pressed="${s.toolChange === 1}">By hand at M6</button><button data-toolchange="2" aria-pressed="${s.toolChange === 2}">Automatic (ATC)</button></span>
        <span class="hint">${!s.toolChange
          ? "Each bit gets its own file; between files you change the bit and touch off Z. Works on every controller."
          : s.toolChange === 1
            ? "A step's files become one: the clear, then T# M6 where the machine stops for you to change the bit, then the V-carve. Your controller must handle M6 (Mach3, Mach4, LinuxCNC, grblHAL, UCCNC do; plain GRBL needs gSender's tool change or a sender that pauses at M6)."
            : "A step's files become one, and the changer swaps the bits at each T# M6: RapidChange, a pneumatic ATC spindle, or any changer your controller drives from M6. Enter each bit's pocket number below; files can't be made without them."}</span></div>
      ${s.toolChange ? `<div class="field"><label>After a change</label><span class="seg" role="group" aria-label="Tool length" style="flex-wrap:wrap">
        <button data-toollen="0" aria-pressed="${!s.toolLen}">M6 macro measures it</button><button data-toollen="1" aria-pressed="${s.toolLen === 1}">G43 H# offsets</button><button data-toollen="2" aria-pressed="${s.toolLen === 2}">Stop to touch off Z</button></span>
        <span class="hint">${!s.toolLen
          ? "Your M6 macro measures the new bit on a tool setter (RapidChange and most ATC set-ups do), so Z carries over."
          : s.toolLen === 1
            ? "The file calls G43 H# with the tool's number: the lengths must be in your controller's tool table."
            : "The file stops (M0) after each change: touch off Z on the same surface and set the same Z, then resume."}</span></div>
      ${numField("tMill", "End mill: tool number", s.toolChange === 2 ? "Required." : "Empty: T1.", 0, 999, 1, "")}
      ${numField("tV", "V-bit: tool number", s.toolChange === 2 ? "Required." : "Empty: T2.", 0, 999, 1, "")}
      ${numField("tSurf", "Surfacing bit: tool number", s.toolChange === 2 ? "Required." : "Empty: T3.", 0, 999, 1, "")}
      ${numField("tKit", "Kit end mill: tool number", "For the workholding kit's files. Empty: the end mill's number.", 0, 999, 1, "")}` : ""}
    </div>
    <div class="sec"><h3>What this means</h3><dl class="readout" data-live="derived"></dl></div>
    <div class="sec" data-live="warns"></div>`;
}

/** Image tones: each colour found in the picture, and the wood it becomes (a select per tone). */
function toneList(): string {
  const woods = allWoods();
  const rows = imgTones.map((t, i) => {
    const pinned = (P.toneChoices ?? []).some((c) => (c.lab[0] - t.lab[0]) ** 2 + 2 * ((c.lab[1] - t.lab[1]) ** 2 + (c.lab[2] - t.lab[2]) ** 2) < 144);
    const opts = woods.map((w, j) => `<option value="${w.uid}" ${imgToneWood[i] === j ? "selected" : ""}>${esc(w.name)}${j === 0 ? " (base)" : ""}</option>`).join("")
      + `<option value="none" ${imgToneWood[i] < 0 ? "selected" : ""}>None: filled from around</option>`;
    const wc = woods[imgToneWood[i]]?.color;
    return `<li class="${imgToneWood[i] < 0 ? "none" : ""}"><span class="tone-sw" style="background:${t.hex}" title="${t.hex}"></span><span class="tone-arrow">→</span>
      <span class="tone-sw wood ${wc ? "" : "empty"}" style="${wc ? `background:${wc}` : ""}"></span>
      <select data-tone="${i}" aria-label="Wood for this colour">${opts}</select>
      <span class="tone-n mono">${t.share < 0.01 ? "<1" : Math.round(t.share * 100)}%${pinned ? " ·" : ""}</span></li>`;
  }).join("");
  return `<div class="field tones"><label>Colours in the image</label>
      ${imgTones.length ? `<ul class="tonelist">${rows}</ul>` : `<p class="muted busy">Finding the colours</p>`}
      <span class="hint">Pick the wood for each colour. A dot after the share marks your own choice. Two colours can share a wood; <b>None</b> leaves a colour out and lets the woods around it fill its place (stray specks, shadows, outlines).
        ${(P.toneChoices ?? []).length ? `<button class="btn small ghost" data-act="toneReset">Back to automatic</button>` : ""}</span></div>
    <div class="field range"><label for="r-tones">Look for up to</label><output class="mono">${s0().toneCount} colours</output>
      <input id="r-tones" type="range" min="2" max="14" step="1" value="${s0().toneCount}" data-set="toneCount" />
      <span class="hint">More finds smaller or subtler colours; similar ones are merged anyway.</span></div>`;
}
const s0 = () => P.settings;

function renderSimplify(): string {
  const s = P.settings;
  return `${head(4, "Simplify", "The image is reduced to your woods. Lines that are too thin and areas that are too small are merged into the woods around them.")}
    <div class="sec"><h3>Controls</h3>
      <div class="field range"><label for="r-line">Thinnest line</label><output class="mono" data-live="lineOut"></output>
        <input id="r-line" type="range" min="0" max="10" step="0.1" value="${s.minLineMm}" data-set="minLineMm" />
        <span class="hint">Lines, strips and necks thinner than this disappear into their neighbours. It never goes below what your bit can hold.</span></div>
      <div class="field range"><label for="r-area">Smallest area</label><output class="mono" data-live="areaOut"></output>
        <input id="r-area" type="range" min="0" max="100" step="0.5" value="${s.minAreaMm2}" data-set="minAreaMm2" />
        <span class="hint">Dots and islands smaller than this are filled by the wood around them.</span></div>
      <div class="field"><label>Match by</label>
        <span class="seg" role="group" aria-label="Match by">
          <button data-match="0" aria-pressed="${s.colorWeight < 0.5}">Light &amp; dark</button><button data-match="1" aria-pressed="${s.colorWeight >= 0.5 && s.colorWeight < 1.5}">Color</button><button data-match="2" aria-pressed="${s.colorWeight >= 1.5}">Image tones</button></span>
        <span class="hint">${s.colorWeight < 0.5
          ? "For photos and portraits: dark parts get the dark woods, light parts the light woods. Every wood gets its own band of lightness."
          : s.colorWeight < 1.5 ? "For colourful drawings: each area gets the wood closest in colour. Woods with no matching colour in the image stay unused."
          : "For drawings with a few flat colours: the image's own colours are found first, even small or pale ones like cheeks, and you pick the wood for each."}</span></div>
      ${s.colorWeight >= 1.5 ? toneList() : ""}
      <div class="field range"><label for="r-smooth">Edge smoothing</label><output class="mono" data-live="smoothOut"></output>
        <input id="r-smooth" type="range" min="0" max="1" step="0.05" value="${s.smoothing}" data-set="smoothing" />
        <span class="hint">Rounds off jagged, pixel-stepped borders. Higher also softens sharp corners.</span></div>
    </div>
    <div class="sec"><h3>Wood usage</h3><div data-live="stats"></div></div>
    <div class="sec"><h3>Round plan <span>preview</span></h3><div data-live="rounds"></div></div>
    <div class="sec" data-live="warns"></div>`;
}

const TOOLS: [Tool, string, string][] = [
  ["fill", "Fill", "Click a region to change it to the selected wood."],
  ["merge", "Remove", "Click a region to remove it: the wood around it fills in."],
  ["brush", "Brush", "Paint with the selected wood."],
  ["lasso", "Lasso", "Draw around an area to turn it all into the selected wood, e.g. the base wood to clear a background."],
];

function renderRefine(): string {
  const woods = allWoods();
  if (!woods.some((w) => w.uid === activeWood)) activeWood = woods[1]?.uid ?? woods[0].uid;
  const palette = woods.map((w, i) => `<button class="woodpick" data-pick-wood="${w.uid}" aria-pressed="${w.uid === activeWood}">
      <span class="dot" style="background:${w.color}"></span>${esc(w.name)}${i === 0 ? ' <span class="muted">(base)</span>' : ""}</button>`).join("");
  return `${head(5, "Refine", "Fix what the automatic pass got wrong. Edits stay attached to the image and are re-applied when you change woods or settings. The thinnest-line and smallest-area rules still apply.")}
    <div class="sec"><h3>Tool</h3>
      <div class="field"><span class="seg" role="group" aria-label="Tool">${TOOLS.map(([t, l]) => `<button data-tool="${t}" aria-pressed="${t === tool}">${l}</button>`).join("")}</span>
      <span class="hint">${TOOLS.find((t) => t[0] === tool)![2]} Hold <kbd>Space</kbd> and drag (or use the middle button) to pan; the wheel zooms.</span></div>
    </div>
    ${tool === "merge" ? "" : `<div class="sec"><h3>Wood</h3><div class="palette">${palette}</div></div>`}
    ${tool === "brush" ? `<div class="sec"><div class="field range"><label for="r-brush">Brush size</label><output class="mono">${fmt(brushMm * 2, 1)} mm</output>
      <input id="r-brush" type="range" min="0.5" max="20" step="0.5" value="${brushMm}" data-brush /></div></div>` : ""}
    <div class="sec"><h3>History <span>${P.edits.length} edit${P.edits.length === 1 ? "" : "s"}</span></h3>
      <p style="margin:0;display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn small" data-act="undo" ${P.edits.length ? "" : "disabled"} title="Ctrl+Z">↶ Undo</button>
        <button class="btn small" data-act="redo" ${redo.length ? "" : "disabled"} title="Ctrl+Y">↷ Redo</button>
        <button class="btn small ghost danger" data-act="clearEdits" ${P.edits.length ? "" : "disabled"}>Clear all edits</button></p>
    </div>
    <div class="sec"><h3>Wood usage</h3><div data-live="stats"></div></div>
    <div class="sec" data-live="warns"></div>`;
}

function pushEdit(e: Edit) {
  P.edits.push(e);
  redo = [];
  touch(false);
  scheduleProcess(0);
  if (P.step === "refine") renderPanel();
}

function undoMaskFix() {
  if (!P.maskFixes.pop()) return;
  sizeChanged(P.step === "image");
}

function undoEdit() {
  if (P.step === "image") { undoMaskFix(); return; }
  const e = P.edits.pop();
  if (!e) return;
  redo.push(e);
  touch(false); scheduleProcess(0);
  if (P.step === "refine") renderPanel();
}

function redoEdit() {
  const e = redo.pop();
  if (!e) return;
  P.edits.push(e);
  touch(false); scheduleProcess(0);
  if (P.step === "refine") renderPanel();
}

// ---------------------------------------------------------------- rounds

let selRound = 0;
let roundCache: { of: Result; shapes: RoundShape[]; pocketPaths: Path2D[] } | null = null;

/** Round order and the pocket / plug shapes, computed once per result. */
function roundPlan() {
  if (!result || !work) return null;
  if (roundCache?.of === result) return roundCache;
  const d = derive(P.settings, P.base, P.tones);
  const order = planRounds(result.res.adjacency, result.res.stats);
  const shapes = buildRounds(result.res.labels, work.w, work.h, allWoods().length, work.ppm, order,
    blurPassesFor(d.minFeature, work.ppm, P.settings.smoothing));
  const pocketPaths = shapes.map((r) => { const p = new Path2D(); r.pocket.forEach((l) => loopToPath2D(p, l)); return p; });
  roundCache = { of: result, shapes, pocketPaths };
  return roundCache;
}

function roundTasks(i: number, r: RoundShape): string[] {
  const woods = allWoods();
  return [`r${i}:base`, ...(P.settings.millOn ? [`r${i}:clear`] : []), `r${i}:v`, ...r.plugs.map((p) => `r${i}:plug:${woods[p.wood].uid}`), `r${i}:glue`, `r${i}:surface`];
}

function firstOpenRound(shapes: RoundShape[]): number {
  const i = shapes.findIndex((r, n) => roundTasks(n, r).some((k) => !P.done[k]));
  return i < 0 ? Math.max(0, shapes.length - 1) : i;
}

const when = (t: number) => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });

function cureText(i: number): string {
  const glued = P.done[`r${i}:glue`];
  const hrs = P.settings.cureHours;
  if (!glued) return `Let the glue cure ${fmt(hrs, 1)} h before surfacing.`;
  const ready = glued + hrs * 3600e3, left = ready - Date.now();
  if (left <= 0) return `Glued ${when(glued)}. Cured: ready to surface.`;
  const mins = Math.ceil(left / 60e3);
  return `Glued ${when(glued)}. Ready ${when(ready)} (in ${Math.floor(mins / 60)} h ${mins % 60} min).`;
}
setInterval(() => {
  if (P?.step === "rounds") $$<HTMLElement>("[data-cure]").forEach((el) => (el.textContent = cureText(Number(el.dataset.cure))));
}, 30000);

function bbox(loops: Float32Array[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of loops) for (let i = 0; i < l.length; i += 2) {
    x0 = Math.min(x0, l[i]); x1 = Math.max(x1, l[i]); y0 = Math.min(y0, l[i + 1]); y1 = Math.max(y1, l[i + 1]);
  }
  return { x0, y0, x1, y1 };
}

/** Rounds task (by key) -> the 3D view's step of the same name. */
const S3_TITLE: Record<string, string> = { base: "Base in", clear: "Clear", v: "V-carve", plug: "Plug", glue: "Glue", surface: "Surface" };
let s3Hi = ""; // the task highlighted for the 3D step shown

/** Show the 3D step of this name, as if it were clicked under the 3D view. */
function showS3Step(title: string) {
  const go = () => { const k = s3Steps.findIndex((st) => st.title === title); if (k >= 0) viewer?.goto(k, true); };
  if (view !== "3d") { view = "3d"; renderStageShell(); setTimeout(go, 500); } else go();
}

let cutoutMemo: { key: string; loops: Float32Array[] } | null = null;
/** The cut-out's tool path on the bigger board (base coords), for the 3D view. */
function cutoutPath(): Float32Array[] | undefined {
  const plan = roundPlan(), s = P.settings;
  if (!plan || !work) return undefined;
  const key = JSON.stringify([jobId, s.cutShape, s.cutRadius, s.cutBand, s.millDia, s.pieceX, s.pieceY, s.stockW, s.stockH]);
  if (cutoutMemo?.key !== key) {
    const loops = pieceOutline(work.wMm, work.hMm, s.cutShape, s.cutRadius, s.cutBand, s.millDia / 2, plan.shapes.map((r) => r.pocket));
    cutoutMemo = { key, loops: onStock(loops.map((l) => Float32Array.from(l))) };
  }
  return cutoutMemo.loops;
}

/** After the last round: cut the piece out of the bigger board. */
function pieceCard(n: number): string {
  const s = P.settings, T = P.base.thickness - n * s.surfacePerRound, key = "final:cutout", done = !!P.done[key];
  const shape = ["a rectangle" + (s.cutRadius > 0 ? `, corners rounded ${fmt(s.cutRadius)} mm` : ""), "an ellipse", `${fmt(s.cutBand)} mm round the artwork`][s.cutShape] ?? "a rectangle";
  return `<section class="round sel ${done ? "done" : ""}"><div class="rhead" style="cursor:default"><span class="rn">✂</span><span class="rw">Cut the piece out</span><span class="rs">${done ? "✓ done" : ""}</span></div>
    <ol class="tasks"><li class="task ${done ? "done" : ""}"><div class="tline"><input type="checkbox" data-task="${key}" ${done ? "checked" : ""} aria-label="Done" /><b>Cut out</b></div>
      <div class="tdesc">${fmt(s.millDia, 1)} mm end mill, through the ${fmt(T, 1)} mm board and 0.1 mm into what is below, along ${shape}. Small tabs hold the piece: cut them with a knife and sand flush. The shape is set in step 1.</div>
      <p class="tfiles"><button class="btn small" data-nc="piece">↓ Cut out (end mill)</button></p></li></ol></section>`;
}

/** The cut-out file for the piece on a bigger board. */
async function downloadPiece(btn: HTMLButtonElement) {
  const plan = roundPlan();
  if (!plan || !work) return;
  const s = P.settings, st = stock(), n = plan.shapes.length;
  const miss = missingTool(["mill"]);
  if (miss) { toast(miss); return; }
  const mill = { dia: s.millDia, stepover: s.millStepover / 100, stepdown: s.millStepdown, feed: s.millFeed, plunge: s.millPlunge };
  const xyNote = s.zeroMode ? "X0 Y0 is set by this file from machine coordinates: home the machine first." : "Zero X0 Y0 on the corner stop's inner corner, the board's bottom-left corner.";
  const req: GcodeRequest = {
    id: ++gcodeSeq, op: "piece", loops: [], stockW: work.wMm, stockH: work.hMm,
    v: { angle: s.vAngle, step: s.vStep }, vFeed: s.vFeed, vPlunge: s.vPlunge, mill,
    surf: { dia: s.surfDia, stepover: s.surfStepover / 100, stepdown: s.surfStepdown, feed: s.surfFeed, plunge: s.millPlunge },
    rpm: s.millRpm, rpms: rpms(), safeZ: s.safeZ, flavor: s.flavor, depth: 0, zTop: 0, startDepth: 0, plugDepth: 0, zStart: 0, zEnd: 0,
    prefix: `${fileName(P).replace(".kundekar.json", "")}-`, wood: "", title: `${P.name} - cutting the piece out`,
    zeroNote: `Stock: the base board, back in the corner stop. ${xyNote} Z0 = its ORIGINAL top surface (it is now ${fmt(n * s.surfacePerRound, 2)} mm lower: touch the top and set Z = ${fmt(-n * s.surfacePerRound, 2)}). Cuts through, with tabs.`,
    shift: { x: st.offX, y: st.offY }, workOffset: s.zeroMode ? machineZero() : undefined, tools: toolChange(),
    piece: { shape: s.cutShape, radius: s.cutRadius, band: s.cutBand, thick: P.base.thickness - n * s.surfacePerRound, zTop: -n * s.surfacePerRound, rounds: plan.shapes.map((r) => r.pocket) },
  };
  const key = JSON.stringify(["piece", jobId, s, P.base.thickness, n]);
  let files = gcodeCache.get(key);
  if (!files) {
    const res = await generateWith(btn, req);
    if (!res) return;
    if (res.error || !res.files?.length) { toast("G-code failed: " + (res.error ?? "no output")); return; }
    files = res.files; gcodeCache.set(key, files);
  }
  download(new Blob([files[0].text], { type: "text/plain" }), files[0].name);
  toast(`${files[0].name}: about ${Math.max(1, Math.round(files[0].seconds / 60))} min of cutting. Simulate it before running.`);
}

function renderRounds(): string {
  const plan = roundPlan();
  const intro = head(7, "Rounds", "Each round: cut the pocket, cut the mirrored plug, glue, let it cure, surface flat. Tick each step as you go; progress is saved, so you can come back tomorrow.");
  if (!plan) return `${intro}<div class="sec"><p class="muted busy">Preparing the plan</p></div>`;
  const { shapes } = plan;
  if (!shapes.length) return `${intro}<div class="sec"><p>Only the base wood is left, so there is nothing to inlay. Lower the thinnest line or smallest area in step 4.</p></div>`;
  if (selRound >= shapes.length) selRound = firstOpenRound(shapes);
  const s = P.settings, woods = allWoods(), T = P.base.thickness, n = shapes.length;
  const D = s.pocketDepth, sr = s.surfacePerRound, plugD = D + s.glueGap;
  const nextKey = shapes.flatMap((r, i) => roundTasks(i, r)).find((k) => !P.done[k]);
  const fx = fxSettings(), baseC = P.base.color;
  const zTxt = (i: number) => `Z = ${fmt(-i * sr)}`;
  const howto = (key: string, frames: [string, string][]) => `<details class="howto" ${key === nextKey ? "open" : ""}><summary>Show me how</summary>
      <ol class="figs">${frames.map(([svg, cap]) => fig(svg, cap)).join("")}</ol></details>`;
  let stepNo = 0, lastNo = 0;
  /** Step numbers as the 3D view counts them; plugs of one round share theirs. */
  const no = (same = false) => (same ? lastNo : (lastNo = ++stepNo));
  const tick = (key: string, title: string, body: string, extra = "") => `
    <li class="task ${P.done[key] ? "done" : ""}" data-s3title="${S3_TITLE[key.split(":")[1]] ?? ""}"><div class="tline"><input type="checkbox" data-task="${key}" ${P.done[key] ? "checked" : ""} aria-label="Done" /><button class="tname" data-s3go="${S3_TITLE[key.split(":")[1]] ?? ""}" title="Show this step in 3D">${title}</button></div>
      <div class="tdesc">${body}</div>${extra}</li>`;
  const cards = shapes.map((r, i) => {
    const keys = roundTasks(i, r), doneN = keys.filter((k) => P.done[k]).length;
    const state = doneN === keys.length ? "✓ done" : doneN ? `${doneN} / ${keys.length}` : i === firstOpenRound(shapes) ? "next" : "";
    const names = r.woods.map((j) => `<span><span class="dot" style="background:${woods[j].color}"></span>${esc(woods[j].name)}</span>`).join(" ");
    const head = `<button class="rhead" data-round="${i}" aria-expanded="${i === selRound}"><span class="rn">R${i + 1}</span><span class="rw">${names}</span><span class="rs">${state}</span></button>`;
    if (i !== selRound) return `<section class="round ${doneN === keys.length ? "done" : ""}">${head}</section>`;
    const b = bbox(r.pocket);
    const top = T - i * sr;
    stepNo = 0;
    const baseNo = no(), clearNo = s.millOn ? no() : 0, vNo = no(), plugNo = no(), glueNo = no(), surfNo = no();
    const plugs = r.plugs.map((p) => {
      const w = woods[p.wood];
      const pk = `r${i}:plug:${w.uid}`;
      return tick(pk, `${plugNo} · Plug: ${esc(w.name)} <span class="muted">(mirrored)</span>`,
        `From a ${fmt(w.thickness)} mm ${esc(w.name)} board at least <b>${fmt(p.w, 0)} × ${fmt(p.h, 0)} mm</b>, taped down anywhere (see the steps). V-bit ${s.vAngle}°, plug depth <b>${fmt(plugD)} mm</b> (pocket + ${fmt(s.glueGap)} mm glue gap). ${fmt(p.areaMm2 / 100, 1)} cm².
          ${s.millOn ? `<div class="zpick"><b>Around the plug</b><span class="seg" role="group" aria-label="Around the plug">
            <button data-plugcut="1" aria-pressed="${!!s.plugCut}">Cut it out</button><button data-plugcut="0" aria-pressed="${!s.plugCut}">Lower the whole board</button></span>
            <span class="hint">${s.plugCut
              ? `Only a band ${fmt(s.plugBand)} mm wide round the plug's shapes is lowered, then the end mill cuts the piece out of the board, with tabs. Much less clearing, and the rest of the board stays whole for another plug.`
              : "Everything round the plug's shapes is lowered to the plug depth, out to the board's edges. Slower, and the board is used up."}</span>
            ${s.plugCut ? numField("plugBand", "Band round the plug", "", 1, 10, 0.5) : ""}</div>` : ""}`,
        `<p class="tfiles">${oneFile() ? `<button class="btn small" data-nc="plug:${i}:all:${p.wood}">↓ Plug: every bit in one file</button>` : `${s.millOn ? `<button class="btn small" data-nc="plug:${i}:clear:${p.wood}">↓ Clear (end mill)</button>` : ""}
           <button class="btn small" data-nc="plug:${i}:v:${p.wood}">↓ V-carve (V-bit)</button>`}
           ${oneFile() ? "" : cutsOut() ? `<button class="btn small" data-nc="plug:${i}:cutout:${p.wood}">↓ Cut out (end mill)</button>` : plugKeep(p, work!.wMm, work!.hMm).trim ? `<button class="btn small" data-nc="plug:${i}:trim:${p.wood}">↓ Trim (end mill)</button>` : ""}
           <button class="btn small ghost" data-dl="plug:${i}:${p.wood}">SVG</button></p>${howto(pk, [
             w.thickness < THIN_MM
               ? [figTape("press", w.color), `Tape the ${fmt(w.thickness)} mm ${esc(w.name)} board into the ${fmt(plugStop(w.thickness).thick)} mm corner stop: blue tape and CA (step 6, Thin boards), no clamps. Along the stop's two edges the cutter stays above the stop and leaves a thin strip, low enough to clear the base when you glue.${plugStop(w.thickness).inSet ? "" : ` The set has no corner stop this low yet: add a ${fmt(plugStop(w.thickness).thick)} mm one in step 6.`}`]
               : [figTape("carpet", w.color), `Tape the ${esc(w.name)} board down anywhere on the spoilboard, thin double-sided tape or blue tape and CA. ${cutsOut() ? "The files only work round the plug, so the board can be bigger than it needs to be; keep the corner stop and clamps away from the plug." : "No corner stop or clamps at its edges: the clearing pass runs right to them."} Where the plug sits doesn't matter, it finds its own way into the pocket.`],
             ...(s.millOn ? [[figZero("end", "Z = 0", "X0 Y0 on its corner", w.color), `${fmt(s.millDia, 1)} mm end mill: zero X/Y on the plug board's own bottom-left corner, Z on its top. Run the clear file.`] as [string, string]] : []),
             [figZero("v", "Z = 0", s.millOn ? null : "X0 Y0 on its corner", w.color), `${s.vAngle}° V-bit${s.millOn ? ": keep X/Y, touch the top again, Z = 0" : ": zero X/Y on the plug board's corner, Z on its top"}. Run the V-carve file.`],
             [figThumb(p.loops, p.w, p.h, "#b9a98d", w.color), "The plug stands up, already mirrored."],
             ...(cutsOut() ? [[figThumb(p.loops, p.w, p.h, "#b9a98d", w.color, "Cut out"), `Run the cut-out file with the end mill: it cuts through ${fmt(s.plugBand)} mm round the plug's shapes and leaves small tabs. Cut the tabs with a knife and lift the piece out; the rest of the board is left for later.`] as [string, string]] : []),
             ...(!cutsOut() && plugKeep(p, work!.wMm, work!.hMm).trim ? [[figThumb(p.loops, p.w, p.h, "#b9a98d", w.color, "Trim", plugKeep(p, work!.wMm, work!.hMm).keep),
               `Run the trim file with the end mill: it cuts off the hatched edges, which would stick out past the base when the plug is glued. Small tabs hold them until the end: cut the tabs with a knife.`] as [string, string]] : []),
             [figTape("lift", w.color), "Lift the plug board off with a putty knife and peel the tape."],
           ])}`);
    }).join("");
    return `<section class="round sel ${doneN === keys.length ? "done" : ""}">${head}
      <ol class="tasks">
        ${tick(`r${i}:base`, `${baseNo} · Base in`,
          `${holdFor(P.base.thickness).taped ? "Tape" : "Clamp"} the ${esc(P.base.name)} (${fmt(top)} mm thick now) in the corner stop, the same way round as always. ${s.zeroMode ? `X0 Y0 comes from the corner stop offset (X ${fmt(s.zeroX, 2)}, Y ${fmt(s.zeroY, 2)}): home the machine.` : "X0 Y0 is the stop's inner corner, the board's corner."}`,
          howto(`r${i}:base`, [
             holdFor(P.base.thickness).taped
               ? [figTape("press", baseC), `Tape the ${esc(P.base.name)} down, pushed into the ${fmt(holdFor(P.base.thickness).corner)} mm corner stop: blue tape and CA, no clamps (step 6, Thin boards).`]
               : [figSetup({ W: stock().W, H: stock().H, stage: 3, boardColor: baseC, boardLabel: P.base.name, mini: true, table: spoilTable() }, fx, holdItems(P.base.thickness)), `Clamp the ${esc(P.base.name)} in the corner stop (step 6).`],
             [figStopHeight(P.base.thickness - i * sr, holdFor(P.base.thickness).corner, baseC), holdFor(P.base.thickness).corner < P.base.thickness - i * sr
               ? `Check at the corner: the ${fmt(holdFor(P.base.thickness).corner)} mm stop stays below the board's top, so nothing there is in the cutter's way.`
               : `Check at the corner: the ${fmt(holdFor(P.base.thickness).corner)} mm stop stands above the board's top. Keep the cutter away from it, or use a lower stop (step 6).`],
           ]))}
        ${s.millOn ? tick(`r${i}:clear`, `${clearNo} · Clear`,
          `${fmt(s.millDia, 1)} mm end mill: clears the wide floors of the pocket, ${fmt(D)} mm deep. ${fmt(r.pocketAreaMm2 / 100, 1)} cm² of pocket, from X ${fmt(b.x0, 0)}–${fmt(b.x1, 0)} and Y ${fmt(b.y0, 0)}–${fmt(b.y1, 0)} mm (board's top-left corner).`,
          `<p class="tfiles">${oneFile() ? `<button class="btn small" data-nc="pocket:${i}:all">↓ Pocket: clear, then V-carve (one file)</button>` : `<button class="btn small" data-nc="pocket:${i}:clear">↓ Clear (${fmt(s.millDia, 1)} mm end mill)</button>`}</p>${howto(`r${i}:clear`, [
             [figZero("end", zTxt(i), xyFig(), baseC), `${fmt(s.millDia, 1)} mm end mill: ${xyHow()}, touch the top and set <b>${zTxt(i)}</b>. Run the clear file.`],
           ])}`) : ""}
        ${tick(`r${i}:v`, `${vNo} · V-carve`,
          `${s.vAngle}° V-bit: cuts the pocket walls, <b>${fmt(D)} mm deep</b> from the current top: Z <b>${fmt(-(i * sr + D))}</b> from the original top.${s.surfComp ? ` Cut ${fmt((n - i) * sr * Math.tan((s.vAngle / 2) * Math.PI / 180), 2)} mm wider per side for the ${fmt((n - i) * sr, 2)} mm still to be surfaced off: the drawn size comes back after the last surfacing.` : ""}`,
          `<p class="tfiles">${oneFile() && s.millOn ? `<span class="hint">In the pocket file above: after the clear it changes to the V-bit (T${toolChange()!.t.v || "?"}).</span>` : `<button class="btn small" data-nc="pocket:${i}:${oneFile() ? "all" : "v"}">↓ V-carve (${s.vAngle}° V-bit)</button>`}
             <button class="btn small ghost" data-dl="pocket:${i}">SVG</button></p>${howto(`r${i}:v`, [
             [figZero("v", zTxt(i), s.millOn ? null : xyFig(), baseC), `${s.vAngle}° V-bit: ${s.millOn ? "keep X/Y, " : `${xyHow()}, `}touch the top and set <b>${zTxt(i)}</b>. Run the V-carve file.`],
             [figThumb(r.pocket, work!.wMm, work!.hMm, baseC, "#3b3027"), "The pocket, seen from above."],
           ])}`)}
        ${plugs}
        ${tick(`r${i}:glue`, `${glueNo} · Glue`, `<span data-cure="${i}">${cureText(i)}</span>`, howto(`r${i}:glue`, [
          [figSection("glue", baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC), `Unclamp the base. With a small stiff brush, work glue thinly over the pocket walls and into every corner and crevice${r.plugs.length > 1 ? " (the pockets of all this round's plugs)" : ""}: a dry spot shows as a gap after surfacing. Brush the plug's sides too if they look dry.`],
          [figSection("press", baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC), "Flip the plug board face down and press it in until it seats on the walls."],
          [figSection("clamp", baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC), `Clamp evenly and leave it ${fmt(s.cureHours, 1)} h.`],
        ]))}
        ${(() => {
          const covers = plugCovers(i), fromPlug = surfFromPlug(i), top = plugTopZ(i) + i * sr; // plug top above today's base top
          const depth = top + sr + (fromPlug ? SURF_SEAT : 0);
          return tick(`r${i}:surface`, `${surfNo} · Surface`,
          `The file starts at the plug board's top, about ${fmt(top, 1)} mm above the base, and comes down in ${fmt(s.surfStepdown, 2)} mm passes: through the plug board's backing, then ${fmt(sr)} mm of the base${fromPlug ? ` (and ${fmt(SURF_SEAT, 1)} mm more, see below)` : ""}. The board is then ${fmt(T - (i + 1) * sr - (fromPlug ? SURF_SEAT : 0), 2)} mm thick.
            <div class="zpick"><b>Z0 for this file</b><span class="seg" role="group" aria-label="Z0 for surfacing">
              <button data-surfzero="1" aria-pressed="${fromPlug}">Top of the plug board</button><button data-surfzero="0" aria-pressed="${!fromPlug}" ${covers ? "disabled" : ""}>Bare base beside the plug</button></span>
              <span class="hint">${covers
                ? `The plug board covers the whole base, so there is no bare base to touch: Z0 goes on the plug board's top. How high it sits depends on how far the plug went in; the file goes ${fmt(SURF_SEAT, 1)} mm deeper than planned (${fmt(depth, 2)} mm in all) so the base is surely reached.`
                : fromPlug
                  ? `Touch the plug board's top. How high it sits depends on how far the plug went in, so the file goes ${fmt(SURF_SEAT, 1)} mm deeper than planned (${fmt(depth, 2)} mm in all). The base reference is exact; use this when the base is hard to reach.`
                  : "Exact: the base's own top is the reference, wherever the plug ended up."}</span></div>
            <p class="hint" style="margin:6px 0 0">Plug stock only a little thicker than the plug needs (${fmt(s.pocketDepth + s.glueGap + 1, 1)} mm: plug depth + 1 mm) keeps this quick. Thicker stock is better resawn or planed before the plug is cut.</p>`,
          `<p class="tfiles"><button class="btn small" data-nc="surface:${i}:surface">↓ Surfacing (${fmt(s.surfDia, 1)} mm bit)</button></p>${howto(`r${i}:surface`, [
            [figSetup({ W: stock().W, H: stock().H, stage: 3, boardColor: baseC, boardLabel: P.base.name, mini: true, table: spoilTable() }, fx, holdItems(P.base.thickness)), holdFor(P.base.thickness).taped ? "Tape the base back down in the corner, the same way round." : "Clamp the base back in the corner, the same way round."],
            fromPlug
              ? [figZeroSurf(true, "Z = 0", baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC, covers), `Surfacing bit: touch the top of the plug board and set <b>Z = 0</b>.`]
              : [figZeroSurf(false, zTxt(i), baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC, covers), `Surfacing bit: touch the bare ${esc(P.base.name)} beside the plug and set <b>${zTxt(i)}</b>.`],
            [figSection("surface", baseC, woods[r.plugs[0]?.wood ?? 1]?.color ?? baseC), "Run the surfacing file: the board is flat again."],
          ])}`);
        })()}
      </ol></section>`;
  }).join("");
  const d = derive(s, P.base, P.tones);
  return `${intro}
    <div class="sec"><h3>Plan <span>${n} round${n === 1 ? "" : "s"}</span></h3>
      <dl class="readout">
        <dt>Base after the last round</dt><dd>${fmt(T - n * sr)} mm</dd>
        <dt>Depth the first inlay keeps</dt><dd>≈ ${fmt(D - n * sr)} mm</dd>
        <dt>Z after a bit change</dt><dd>as shown</dd>
        <dt>X0 Y0</dt><dd>${s.zeroMode ? `corner stop offset X ${fmt(s.zeroX, 2)} · Y ${fmt(s.zeroY, 2)}` : "touch off on the corner"}</dd>
      </dl>
      <p class="hint" style="margin:4px 0 0">How X0 Y0 is found is set in step 3, Machine & bits: <button class="btn small ghost" data-goto="machine">change</button></p>
      <div class="field" style="margin-top:10px"><label for="f-cureHours">Glue cure time</label><span><input id="f-cureHours" type="number" min="0.5" max="168" step="0.5" value="${s.cureHours}" data-set="cureHours" /><span class="unit">h</span></span></div>
      ${[...d.warnings, ...collisionWarnings()].length ? `<ul class="warns">${[...d.warnings, ...collisionWarnings()].map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
    </div>
    <div class="sec rounds-list">${cards}${stock().big ? pieceCard(n) : ""}</div>
    <div class="sec"><p class="muted" style="font-size:12.5px;margin:0">Changing the image, woods or settings after you start cutting changes this plan. Export the project as a backup before you begin. G-code is metric, X0 Y0 at the corner stop. SVG files are in millimetres for other CAM.</p></div>`;
}

// ---------------------------------------------------------------- fixing: the workholding kit

function fxSettings(): FixtureSettings {
  const s = P.settings;
  return { thick: s.fxThick, pitch: s.fxPitch, bolt: s.fxBolt, tool: s.fxTool, feed: s.fxFeed, plunge: s.fxPlunge, stepdown: s.fxStepdown, stepover: s.fxStepover, washer: !!s.fxWasher, border: s.fxHold ? 25 : 0,
    corners: s.fxCorners, cornerLen: s.fxCornerLen, sides: s.fxSide, sideLen: s.fxSideLen, cams: s.fxCams, camDia: s.fxCamDia, camHandle: s.fxCamHandle, levers: s.fxLevers, leverLen: s.fxLeverLen };
}

/** Kit size fields in the project settings, by fixture setting name. */
const FX_KEYS: Partial<Record<keyof FixtureSettings, NumericSetting>> = {
  cornerLen: "fxCornerLen", sideLen: "fxSideLen", camDia: "fxCamDia", camHandle: "fxCamHandle", leverLen: "fxLeverLen",
};
/** The set to cut, one line per part and size. Projects without one start from the default set. */
function kitEntries(): KitEntry[] {
  if (!P.kit) {
    const f = fxSettings();
    P.kit = ([["corner", f.corners], ["side", f.sides], ["cam", f.cams], ["lever", f.levers]] as [PartId, number][])
      .filter(([, n]) => n > 0).map(([id, count]) => ({ uid: newUid(), id, size: sizeOf(id, f), count }));
    const tw = thinWood();
    if (tw) P.kit.push({ uid: newUid(), id: "corner", size: { ...sizeOf("corner", f), thick: lowStop(tw.thickness) }, count: 1 });
  }
  return P.kit;
}
/** An entry's size as cut: every part is the sheet thickness, except a corner stop made lower on purpose (for thin boards). */
const sizeNow = (e: KitEntry, f: FixtureSettings): KitEntry["size"] => ({ ...e.size, thick: e.id === "corner" && (e.size.thick ?? f.thick) < f.thick ? e.size.thick : f.thick });
const kitItems = (f: FixtureSettings): KitItem[] => kitEntries().filter((e) => e.count > 0).map((e) => ({ id: e.id, count: e.count, s: { ...f, ...sizeNow(e, f) } }));
const sameSize = (a: KitEntry["size"], b: KitEntry["size"]) => Object.keys({ ...a, ...b }).every((k) => a[k as keyof typeof a] === b[k as keyof typeof b]);
/** The kit is laid out within the work area, less a little room for clamping the sheet. */
/** Where the kit can be cut: the machine's reach, 10 mm in from each side. */
const kitReach = () => [Math.max(100, P.settings.machineX - 20), Math.max(100, P.settings.machineY - 20)] as const;
/** The sheet the kit is laid out on: the user's own sheet (as much of it as the machine reaches), or as big as the machine reaches. */
const kitArea = () => {
  const s = P.settings, [mw, mh] = kitReach();
  if (!s.fxStock) return [mw, mh] as const;
  const t = sheetTurned();
  return t ? [Math.min(s.fxStockH, mw), Math.min(s.fxStockW, mh)] as const : [Math.min(s.fxStockW, mw), Math.min(s.fxStockH, mh)] as const;
};
/** Lay the user's sheet a quarter turned (long side along the other axis) when more of it is then within reach. */
function sheetTurned(): boolean {
  const s = P.settings, [mw, mh] = kitReach();
  const asIs = Math.min(s.fxStockW, mw) * Math.min(s.fxStockH, mh), turned = Math.min(s.fxStockH, mw) * Math.min(s.fxStockW, mh);
  return turned > asIs + 1;
}
/** With the user's own sheet, every sheet is drawn and zeroed at its real size. */
const ownSheets = (sheets: Sheet[]) => P.settings.fxStock ? sheets.map((sh) => ({ ...sh, w: Math.max(sh.w, kitArea()[0]), h: Math.max(sh.h, kitArea()[1]) })) : sheets;

/** Below this, edge clamps bow a board: hold it down with tape instead. */
const THIN_MM = 6;

/**
 * What holds a board of thickness T: the tallest corner stop in the set that stays 1 mm under
 * its top (else the lowest one), plus side stops and clamps unless the board is thin (taped).
 * h = how high the tallest of them stands, from the spoilboard.
 */
function holdFor(T: number): { corner: number; clamps: number; h: number; taped: boolean; inSet: boolean } {
  const f = fxSettings(), items = kitItems(f);
  const corners = items.filter((x) => x.id === "corner").map((x) => x.s.thick);
  if (!corners.length) corners.push(f.thick);
  const fit = corners.filter((t) => t <= T - 1);
  // No stop in the set stays under the board: never use a taller one; the drawings show the
  // recommended one (thin boards: the Thin boards height, else 1 mm under the top) and step 6 offers it.
  const corner = fit.length ? Math.max(...fit) : T < THIN_MM ? lowStop(T) : Math.floor(T - 1);
  // A low corner stop means tape, not clamps: thin boards would bow, and a clamp can't press
  // a board into a stop lower than its own push.
  const taped = T < THIN_MM || corner < THIN_MM;
  const clamps = taped ? 0 : Math.max(0, ...items.filter((x) => x.id !== "corner").map((x) => x.s.thick));
  return { corner, clamps, h: Math.max(corner, clamps), taped, inSet: fit.length > 0 };
}

/** The parts that hold a board of thickness T, the corner stop first; just that stop when the board is taped. */
function holdItems(T: number): KitItem[] {
  const f = fxSettings(), all = kitItems(f), h = holdFor(T);
  const corner = all.find((x) => x.id === "corner" && x.s.thick === h.corner) ?? { id: "corner" as const, count: 1, s: { ...f, thick: h.corner } };
  return h.taped ? [corner] : [corner, ...all.filter((x) => x.id !== "corner")];
}
/** Corner of the corner stop in machine coordinates (machine-zero mode). */
const machineZero = () => ({ x: P.settings.zeroX, y: P.settings.zeroY });
/** Texts for zeroing X/Y, by mode. */
const xyHow = () => (P.settings.zeroMode ? "home the machine (X/Y come from the file)" : "zero X/Y on the corner");
const xyFig = () => (P.settings.zeroMode ? "X/Y from the file" : "X0 Y0 on the corner");

/** Cuts that run past the board's edge below the top of the parts holding it. */
function collisionWarnings(): string[] {
  const s = P.settings, w: string[] = [], T = P.base.thickness, n = Math.max(1, P.tones.length);
  const hb = holdFor(T);
  const surfZ = T - n * s.surfacePerRound; // the base's top after the last surfacing, from the spoilboard
  if (hb.h > surfZ - 0.2) {
    w.push(`The ${hb.clamps ? "clamps" : "corner stop"} holding the ${fmt(T)} mm ${P.base.name} stand ${fmt(hb.h)} mm high, above its surface after surfacing (${fmt(surfZ, 1)} mm). The surfacing cutter's edge passes 0.5 mm past the board's edges, so where a clamp touches the board it takes 0.5 mm off the clamp's nose. Parts from sheet thinner than ${fmt(Math.floor(surfZ - 0.5), 0)} mm stay out of its way.`);
  }
  return w;
}

function fxWarnings(): string[] {
  const f = fxSettings(), b = BOLTS[f.bolt], w: string[] = [...collisionWarnings()];
  if (P.settings.fxStock) {
    const s = P.settings, [rw, rh] = kitReach(), [aw, ah] = kitArea();
    const tw = sheetTurned() ? s.fxStockH : s.fxStockW, th = sheetTurned() ? s.fxStockW : s.fxStockH;
    if (tw > rw || th > rh) w.push(`Your machine reaches ${fmt(rw, 0)} × ${fmt(rh, 0)} mm (the work area in step 3, ${fmt(s.machineX, 0)} × ${fmt(s.machineY, 0)} mm, less 10 mm each side), so only ${fmt(aw, 0)} × ${fmt(ah, 0)} mm of your ${fmt(s.fxStockW, 0)} × ${fmt(s.fxStockH, 0)} mm sheet can be cut${sheetTurned() ? `, laid with its ${fmt(s.fxStockH, 0)} mm side along X` : ""}; parts that don't fit there go on a second sheet. If your machine reaches further, correct the work area in step 3.`);
    const mg = Math.max(f.tool + 5, f.border), big = kitItems(f).filter((it) => {
      const d = partDefs(it.s, it.s.tool / 2)[it.id], pw = d.x1 - d.x0, ph = d.y1 - d.y0;
      return !((pw <= aw - 2 * mg && ph <= ah - 2 * mg) || (ph <= aw - 2 * mg && pw <= ah - 2 * mg));
    });
    if (big.length) w.push(`Too big for your sheet, even turned: ${[...new Set(big.map((it) => PART_NAMES[it.id]))].join(", ")}. With ${fmt(mg, 0)} mm kept clear round the edge, the sheet needs to be bigger, or make the part smaller.`);
  }
  if (f.tool > b.clear - 0.3) w.push(`A ${fmt(f.tool)} mm cutter can't cut the ${fmt(b.clear)} mm bolt holes. Use a smaller end mill.`);
  const thinnest = Math.min(P.base.thickness, ...P.tones.map((t) => t.thickness));
  const over = f.thick - thinnest;
  if (over > 0 && P.settings.safeZ < over + 3) {
    w.push(`The kit stands ${fmt(over)} mm above your thinnest board (${fmt(thinnest)} mm). Raise Safe height in step 3 to at least ${fmt(over + 3)} mm, or cut the kit from thinner sheet.`);
  }
  const pk = pocket(f), cbd = cbDepth(f);
  if (!cbd) w.push(`A ${fmt(f.thick)} mm sheet is too thin to sink the bolt heads; they stand ${fmt(pk.need - 0.5)} mm proud.`);
  else if (cbd < pk.need - 0.01) w.push(`The pockets can only go ${fmt(cbd)} mm deep in a ${fmt(f.thick)} mm sheet (5 mm stays under the head), so the heads stand ${fmt(pk.need - cbd)} mm proud. Use a thicker sheet${f.washer ? " or leave the washers out" : ""} if bits or clamps pass over them.`);
  const items = kitItems(f);
  const hb = holdFor(P.base.thickness);
  if (!hb.inSet) w.push(`No corner stop in the set is lower than the ${fmt(P.base.thickness)} mm ${P.base.name}: a stop taller than the board would be in the cutter's way. The drawings show a ${fmt(hb.corner)} mm one; add it to the set (button above the set list).`);
  for (const it of items.filter((x) => x.id === "cam" && 2 * camDims(x.s).e < f.pitch)) {
    const [a, c] = clampReach("cam", it.s);
    w.push(`Cams with a ⌀${fmt(it.s.camDia, 0)} mm lobe reach ${fmt(a, 0)}–${fmt(c, 0)} mm from a hole, less than the ${fmt(f.pitch, 0)} mm grid: on some boards no hole is in reach. A lobe of at least ${fmt(f.pitch + 2 * (pocket(f).dia / 2 + 6), 0)} mm always reaches.`);
  }
  if (!items.some((x) => x.id === "corner")) w.push("The set has no corner stop. Every board is placed against it: add one, or keep the one you already have.");
  const { W, H } = stock();
  const missing = setupLayout(W, H, f, holdItems(P.base.thickness), spoilTable()).missing;
  if (missing) w.push(`${missing} clamp${missing > 1 ? "s don't" : " doesn't"} fit around this board on your spoilboard (${fmt(P.settings.machineX, 0)} × ${fmt(P.settings.machineY, 0)} mm, holes from ${fmt(P.settings.fxHoleOff, 0)} mm in): too many for its size, no hole in reach, or no room left between the board and the table's edge.`);
  return w;
}

/** The spoilboard in plan, from the machine's work area: the corner stop sits on its front-left hole. */
function spoilTable(): SpoilTable {
  const s = P.settings, x0 = -ARM / 2 - s.fxHoleOff, y0 = -ARM / 2 - s.fxHoleOff;
  return { x0, y0, x1: x0 + s.machineX, y1: y0 + s.machineY, holeOff: s.fxHoleOff };
}

const fig = (svg: string, cap: string) => `<li><button class="figbtn" data-fig aria-label="Enlarge">${svg}</button><span>${cap}</span></li>`;

// ---- nesting the set: searched in a worker, on the user's machine; the best layout so far is shown

let nestWorker: Worker | null = null;
let nestSeq = 0;
let nest: { key: string; sheets: Sheet[]; tries: number; area: number; score: number; running: boolean } | null = null;
let oneSheet: { until: number } | null = null; // searching until the set fits on one sheet

/**
 * Could the set fit one sheet at all? The parts' own area (outlines, plus half the cutter gap
 * around each) against the work area inside the margins; and one sheet holds one thickness only.
 */
function oneSheetPossible(f: FixtureSettings, items: KitItem[]): { ok: boolean; need: number; have: number } {
  const [mw, mh] = kitArea(), mg = Math.max(f.tool + 5, f.border), gap = f.tool + 6;
  const have = (mw - 2 * mg) * (mh - 2 * mg);
  let need = 0;
  for (const it of items) {
    const loop = outlines(it.s)[it.id][0] ?? [];
    let a = 0, per = 0;
    for (let i = 0, n = loop.length / 2, k = n - 1; i < n; k = i++) {
      a += loop[2 * k] * loop[2 * i + 1] - loop[2 * i] * loop[2 * k + 1];
      per += Math.hypot(loop[2 * i] - loop[2 * k], loop[2 * i + 1] - loop[2 * k + 1]);
    }
    need += it.count * (Math.abs(a) / 2 + (per * gap) / 2);
  }
  const thick = new Set(items.map((it) => it.s.thick)).size;
  return { ok: thick === 1 && need <= have, need, have };
}

function nestKey(f: FixtureSettings, items: KitItem[], mw: number, mh: number) {
  return JSON.stringify([items, { ...f, feed: 0, plunge: 0, stepdown: 0 }, mw, mh]); // feeds don't change the layout
}

function startNest(budgetMs: number) {
  const f = fxSettings(), items = kitItems(f), [mw, mh] = kitArea(), key = nestKey(f, items, mw, mh);
  if (!items.length) return;
  nestWorker?.terminate();
  nestWorker = new NestWorker();
  const id = ++nestSeq, prev = nest?.key === key ? nest : null;
  nest = { key, sheets: prev?.sheets ?? [], tries: prev?.tries ?? 0, area: prev?.area ?? Infinity, score: prev?.score ?? Infinity, running: true };
  const baseTries = nest.tries;
  nestWorker.onmessage = (e: MessageEvent<NestResponse>) => {
    const r = e.data;
    if (r.id !== nestSeq || !nest || nest.key !== key) return;
    // a new search never replaces a better layout already found
    const better = r.sheets.length && (!nest.sheets.length || r.score < nest.score - 1e-6);
    if (better) { nest.sheets = r.sheets; nest.area = r.area; nest.score = r.score; }
    nest.tries = baseTries + r.tries;
    if (r.done) {
      nest.running = false; nestWorker?.terminate(); nestWorker = null;
      // "until one sheet": keep going with fresh seeds while the time lasts
      if (oneSheet) {
        if (nest.sheets.length === 1) { toast(`It fits on one sheet, after ${nest.tries} layouts.`); oneSheet = null; }
        else if (Date.now() < oneSheet.until) { startNest(6000); return; }
        else { toast(`No one-sheet layout found in ${nest.tries} layouts. Try again, make the parts smaller, or cut the set on two sheets.`); oneSheet = null; }
      }
    }
    if (P.step === "fixing" && !$("[data-fxset][data-busy]")) $$('[data-live="fxsheet"]').forEach((el) => (el.innerHTML = fixingLive().sheet));
    if (r.done && P.step === "fixing" && view === "3d" && fix3d === "kit" && !viewer?.playing()) render3d(); // show the better layout
  };
  nestWorker.postMessage({ id, items, s: f, maxW: mw, maxH: mh, budgetMs, seed: Math.floor(Math.random() * 2 ** 31) } satisfies NestRequest);
}

/** The layout the set is cut with: the best found so far, or simple shelves while the search starts. */
function kitSheets(f: FixtureSettings): { sheets: Sheet[]; searched: boolean } {
  const items = kitItems(f), [mw, mh] = kitArea(), key = nestKey(f, items, mw, mh);
  if (nest?.key !== key) { nest = null; setTimeout(() => { if (!nest && P.step === "fixing") startNest(2500); }, 0); }
  if (nest?.key === key && nest.sheets.length) return { sheets: ownSheets(nest.sheets), searched: true };
  return { sheets: ownSheets(packKit(items, f, mw, mh)), searched: false };
}

function boltCount(items: KitItem[]) { return items.reduce((a, it) => a + it.count * (it.id === "corner" ? 3 : it.id === "side" ? 2 : 1), 0); }

function fixingLive(): { kit: string; steps: string; info: string; warns: string; sheet: string } {
  const f = fxSettings();
  const { W, H } = stock();
  const base = { W, H, boardColor: P.base.color, boardLabel: P.base.name, table: spoilTable() };
  const cb = cbDepth(f);
  const warns = fxWarnings();
  const items = kitItems(f);
  const reach = (id: "cam" | "lever") => [...new Set(items.filter((x) => x.id === id).map((x) => clampReach(id, x.s).map((v) => fmt(v, 0)).join("–")))].join(", ");
  return {
    kit: `<button class="figbtn wide" data-fig aria-label="Enlarge">${figKit(f)}</button>`,
    sheet: (() => {
      if (!items.length) return `<p class="muted">The set is empty: add parts above.</p>`;
      const { sheets, searched } = kitSheets(f);
      const n = items.reduce((a, it) => a + it.count, 0);
      const cm2 = Math.round(sheets.reduce((a, sh) => a + sh.w * sh.h, 0) / 100);
      const status = nest?.running ? `<span class="busy">Searching on this computer: ${nest.tries} layouts tried</span>`
        : searched ? `Best of ${nest!.tries} layouts tried · ${cm2} cm² of sheet <button class="btn small ghost" data-fxnest>Search longer</button>` : "";
      const thicks = new Set(items.map((it) => it.s.thick)).size, fit = oneSheetPossible(f, items);
      const one = sheets.length <= 1 ? ""
        : oneSheet ? `<p class="hint"><button class="btn small" data-fxone>Stop searching</button> Looking for a one-sheet layout, up to ${Math.max(0, Math.ceil((oneSheet.until - Date.now()) / 1000))} s more.</p>`
        : thicks > 1 ? `<p class="hint">The set uses ${thicks} sheet thicknesses (${[...new Set(items.map((it) => it.s.thick))].sort((a, b) => b - a).map((t) => `${fmt(t)} mm: ${[...new Set(items.filter((it) => it.s.thick === t).map((it) => PART_NAMES[it.id].toLowerCase() + "s"))].join(", ")}`).join("; ")}), so it needs at least ${thicks} sheets.</p>`
        : !fit.ok ? `<p class="hint">One sheet can't hold it: the parts need about ${Math.round(fit.need / 100)} cm², the work area has ${Math.round(fit.have / 100)} cm² inside the margins.</p>`
        : `<p class="hint"><button class="btn small" data-fxone>Search until it fits on one sheet</button> Keeps trying new layouts, up to 2 minutes.</p>`;
      return `<button class="figbtn wide" data-fig aria-label="Enlarge">${figSheets(sheets, items)}</button>
        <p class="hint nest-status">${status}</p>
        ${one}
        <p class="kp-files"><button class="btn small" data-s3kit>▶ Show it in 3D</button><button class="btn primary small" data-fxset ${nest?.running ? "disabled" : ""}>↓ Whole set: ${n} part${n > 1 ? "s" : ""}, ${sheets.length > 1 ? `${sheets.length} sheets (one file each)` : "one G-code"}</button></p>
        <p class="hint">${P.settings.fxStock ? (sheets.length > 1 ? `Your ${fmt(P.settings.fxStockW, 0)} × ${fmt(P.settings.fxStockH, 0)} mm sheet holds part of the set: cut ${sheets.length} sheets of that size (or bigger), one file each.` : `Fits your ${fmt(P.settings.fxStockW, 0)} × ${fmt(P.settings.fxStockH, 0)} mm sheet.`) + (sheetTurned() ? ` Lay the sheet turned: its ${fmt(P.settings.fxStockH, 0)} mm side along X (left to right), as drawn.` : "") : sheets.length > 1 ? `Your work area (${fmt(P.settings.machineX, 0)} × ${fmt(P.settings.machineY, 0)} mm, step 3) is too small for one sheet, so the set is split.` : `Fits your work area (${fmt(P.settings.machineX, 0)} × ${fmt(P.settings.machineY, 0)} mm, set in step 3).`}</p>`;
    })(),
    info: `<dt>Bolts to buy</dt><dd>${boltCount(items)} × ${boltLength(f)}</dd>
      <dt>Bolt holes</dt><dd>⌀ ${fmt(BOLTS[f.bolt].clear)} mm through</dd>
      ${cb ? `<dt>Pockets for the ${f.washer ? "head and washer" : "head"}</dt><dd>⌀ ${fmt(pocket(f).dia)} × ${fmt(cb)} mm, flat</dd>` : ""}
      ${f.washer ? `<dt>Washers</dt><dd>${boltCount(items)} × M${f.bolt} DIN 125</dd>` : ""}
      ${reach("cam") ? `<dt>Cam reach</dt><dd>${reach("cam")} mm from a hole</dd>` : ""}
      ${reach("lever") ? `<dt>Lever reach</dt><dd>${reach("lever")} mm from a hole</dd>` : ""}`,
    steps: [
      ...(() => { const hi = holdItems(P.base.thickness), taped = holdFor(P.base.thickness).taped; return [
      fig(figSetup({ ...base, stage: 1 }, f, hi), "Bolt the corner stop into the hole grid with three bolts. It stays there for the whole project: every file starts from its inner corner."),
      fig(figSetup({ ...base, stage: 2 }, f, hi), `Push the ${esc(P.base.name)} into the corner until both edges touch the stop.`),
      fig(figStopHeight(P.base.thickness, holdFor(P.base.thickness).corner, P.base.color), holdFor(P.base.thickness).corner < P.base.thickness
        ? `At the corner: the ${fmt(holdFor(P.base.thickness).corner)} mm stop is ${fmt(P.base.thickness - holdFor(P.base.thickness).corner)} mm lower than the board, out of the cutter's way.`
        : `At the corner: the ${fmt(holdFor(P.base.thickness).corner)} mm stop stands above the ${fmt(P.base.thickness)} mm board. The files keep the cutter clear of it, but a stop lower than the board is safer.`),
      taped
        ? fig(figTape("press", P.base.color), `The corner stop is ${fmt(holdFor(P.base.thickness).corner)} mm, lower than the clamps could press against, so the board is taped instead: blue tape and CA (section 3), pushed into the corner and pressed 30 s. No side stops or clamps.`)
        : fig(figSetup({ ...base, stage: 3 }, f, hi), "Bolt the side stops in line with the corner stop. Put each clamp on the hole drawn."
        + (items.some((x) => x.id === "cam") ? " Cam clamp: turn it by the handle until the round lobe presses the board, hold it there and tighten the bolt hard. The tight bolt is what holds it: the round lobe doesn't lock by itself, so a loose bolt lets it turn back. Where you want the firmest hold, use a lever clamp." : "")
        + (items.some((x) => x.id === "lever") ? " Lever clamp: slide it until the nose touches the board, swing it toward square so it presses, then tighten." : "")),
      fig(figZero("end", "Z = 0", P.settings.zeroMode ? "X/Y from the file" : "X0 Y0 on the corner", P.base.color), (P.settings.zeroMode ? `X0 Y0 is the corner stop offset (step 3: X ${fmt(P.settings.zeroX, 2)}, Y ${fmt(P.settings.zeroY, 2)}): the files set it themselves, so home the machine first.` : "Zero X and Y on the stop's inner corner, which is the board's corner.") + " Touch the top for Z. The Rounds step tells you the Z to type after each bit change."),
      fig(figSetup({ ...base, stage: 4 }, f, hi), "Every round the base goes back into this corner the same way, so the files line up. Plug boards don't need the corner: they are taped down anywhere (section 3)."),
      ]; })(),
    ].join(""),
    warns: warns.length ? `<ul class="warns">${warns.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "",
  };
}

function renderFixing(): string {
  const s = P.settings;
  const bolts = [5, 6, 8].map((b) => `<button data-fxbolt="${b}" aria-pressed="${s.fxBolt === b}">M${b}</button>`).join("");
  const f = fxSettings();
  const sizeSeg = (id: PartId) => {
    const cur = (["S", "M", "L"] as const).find((k) => Object.entries(SIZES[id][k]).every(([key, v]) => f[key as keyof FixtureSettings] === v));
    return `<span class="seg" role="group" aria-label="Size">${(["S", "M", "L"] as const).map((k) => `<button data-fxsize="${id}:${k}" aria-pressed="${cur === k}">${k}</button>`).join("")}</span>`;
  };
  const part = (id: PartId, name: string, what: string, dims: string) => `<div class="kitpart">
      <div class="kp-head"><b>${name}</b>${sizeSeg(id)}</div>
      <p class="hint">${what}</p>
      ${dims}
      <p class="kp-files"><button class="btn small" data-fxadd="${id}">+ Add to set</button><button class="btn small ghost" data-fxsvg="${id}">SVG</button></p>
    </div>`;
  const entries = kitEntries();
  const setList = entries.length
    ? `<ul class="setlist">${entries.map((e) => `<li><span class="sl-name"><b>${PART_NAMES[e.id]}</b><span class="muted">${sizeLabel(e.id, sizeNow(e, fxSettings()))}</span></span>
        <span class="sl-n"><button class="btn small ghost" data-kitstep="${e.uid}:-1" aria-label="One fewer" ${e.count <= 1 ? "disabled" : ""}>−</button><input type="number" min="1" max="50" step="1" value="${e.count}" data-kitcount="${e.uid}" aria-label="How many" /><button class="btn small ghost" data-kitstep="${e.uid}:1" aria-label="One more">+</button></span>
        <button class="btn small ghost danger" data-kitdel="${e.uid}" aria-label="Remove from the set">✕</button></li>`).join("")}</ul>`
    : `<p class="muted">Nothing in the set yet: pick a size above and press <b>Add to set</b>.</p>`;
  return `${head(6, "Fixing", "Every board goes into the same corner, held the same way, so all files line up across days of gluing. Cut this kit once from sheet stock; it bolts into your spoilboard's hole grid.")}
    <div class="sec"><h3>1 · The kit <span>cut it on your machine</span></h3>
      <div data-live="fxkit"></div>
      ${numField("fxThick", "Sheet thickness", "Plywood or MDF. Not thicker than your thinnest board, or raise Safe height.", 3, 40, 0.5)}
      ${numField("fxPitch", "Spoilboard hole grid", "Distance between the threaded holes or inserts.", 20, 200, 1)}
      ${numField("fxHoleOff", "First hole from the corner", "From the spoilboard's front-left corner to the first hole, in X and Y. The corner stop goes on that hole, so its inner corner is this + 20 mm in from the table's corner.", 5, 500, 1)}
      <div class="field"><label>Bolts</label><span class="seg" role="group" aria-label="Bolt size">${bolts}</span><span class="hint">The thread in your spoilboard. Holes are drilled for M${s.fxBolt} socket head bolts.</span></div>
      <div class="field"><label>Washer under the head</label><span class="seg" role="group" aria-label="Washer"><button data-fxwasher="1" aria-pressed="${!!s.fxWasher}">Yes</button><button data-fxwasher="0" aria-pressed="${!s.fxWasher}">No</button></span>
        <span class="hint">Each bolt sits in a flat-bottomed pocket, sunk below the top. With a washer the pocket is wider (⌀${fmt(BOLTS[s.fxBolt].washer + 1)} instead of ⌀${fmt(BOLTS[s.fxBolt].head + 1)} mm) and ${fmt(BOLTS[s.fxBolt].washerT)} mm deeper; the washer spreads the load so the head doesn't dig into soft plywood.</span></div>
      ${part("corner", "Corner stop", "The board's corner sits in it. One per machine.", numField("fxCornerLen", "Arm length", "From the inner corner.", 40, 400, 5))}
      ${part("side", "Side stop", "Extends the corner's faces along long boards.", numField("fxSideLen", "Length", "", 50, 600, 5))}
      ${part("cam", "Cam clamp", "Round lobe, curved handle: turn it until the lobe presses the board, hold it and tighten the bolt hard. Reaches the board from any hole; the tight bolt does the holding, so it never stays put on its own.",
        numField("fxCamDia", "Lobe diameter", "Bigger lobes reach further from a hole.", 40, 160, 1) + numField("fxCamHandle", "Handle length", "Beyond the lobe.", 30, 200, 5))}
      ${part("lever", "Lever clamp", "Slot and round nose: slide it to the board, swing it to wedge, then tighten.", numField("fxLeverLen", "Length", "", 80, 400, 5))}
      <details class="more"><summary>Cutter for the kit</summary>
        ${numField("fxTool", "End mill diameter", "", 1, 12, 0.025)}
        ${numField("fxRpm", "Spindle speed", "", 1000, 60000, 500, "rpm")}
        ${numField("fxFeed", "Feed", "", 50, 10000, 50, "mm/min")}
        ${numField("fxPlunge", "Plunge", "", 20, 5000, 10, "mm/min")}
        ${numField("fxStepdown", "Depth per lap", "Holes and outlines are cut as a continuous ramp, this much deeper each lap.", 0.2, 10, 0.1)}
        ${numField("fxStepover", "Stepover", "Only the flat pockets for the bolt heads are cleared side to side; holes and outlines are one cutter wide, so they have none.", 10, 90, 5, "%")}
      </details>
      <dl class="readout" data-live="fxinfo"></dl>
      ${(() => { const hb = holdFor(P.base.thickness); return hb.inSet ? "" : `<p class="hint"><button class="btn small" data-fxthin="${hb.corner}">+ Add a ${fmt(hb.corner)} mm corner stop</button> lower than the ${fmt(P.base.thickness)} mm ${esc(P.base.name)}, so it stays out of the cutter's way.</p>`; })()}
      <div class="setbox"><h4>The set <span>${entries.reduce((a, e) => a + e.count, 0)} parts</span></h4>${setList}</div>
      <div class="kitset"><h4>Cut the set</h4>
        <div class="field"><label>Holding the sheet</label><span class="seg" role="group" aria-label="Holding the sheet">
          <button data-fxhold="0" aria-pressed="${!s.fxHold}">Tape + CA</button><button data-fxhold="1" aria-pressed="${!!s.fxHold}">Washers or screws</button></span>
          <span class="hint">${s.fxHold
            ? `Bolt big washers (M6 × 30 mm) into the spoilboard holes just outside the sheet so they overlap its edge by about 10 mm, or screw through its edge into the spoilboard. The parts are laid out 25 mm in from every edge, clear of them, and the kit's files travel at least ${washerClear()} mm above the sheet (Safe height${P.settings.safeZ >= washerClear() ? "" : `, ${fmt(P.settings.safeZ)} mm in step 3, is raised for them`}) so the bit clears the bolt heads.`
            : "Blue painter's tape on the spoilboard and on the sheet's back (face down on the bench), CA dots spread evenly over the spoilboard tape, then flip the sheet over onto it and press 30 s. Nothing at the edges, so the parts can sit close to them. Lift the sheet with a putty knife afterwards."}
            Zero X0 Y0 on the sheet's bottom-left corner and Z0 on its top.</span></div>
        <div class="field"><label>Sheet size</label><span class="seg" role="group" aria-label="Sheet size">
          <button data-fxstock="0" aria-pressed="${!s.fxStock}">Fit to the parts</button><button data-fxstock="1" aria-pressed="${!!s.fxStock}">My own sheet</button></span>
          <span class="hint">${s.fxStock ? "The parts are laid out on your sheet; whatever doesn't fit goes on a second sheet of the same size." : "The parts are packed as tight as they go; the drawing below gives the sheet size to cut."}</span></div>
        ${s.fxStock ? numField("fxStockW", "Sheet width", "Left to right on the machine (X).", 50, 5000, 1) + numField("fxStockH", "Sheet depth", "Front to back (Y).", 50, 5000, 1) : ""}
        <div data-live="fxsheet"></div></div>
      <p class="muted" style="font-size:12.5px;margin:8px 0 0">Each file cuts its parts from one sheet: zero X0 Y0 on the sheet's bottom-left corner, Z0 on its top. It cuts 0.1 mm into what is underneath; small tabs hold the parts until the end. Cut the tabs, sand them flush, and keep the kit with your machine.</p>
      <div data-live="fxwarns"></div>
    </div>
    <div class="sec"><h3>2 · Set up the base board <span>drawn to scale</span></h3>
      <ol class="figs big" data-live="fxsteps"></ol>
    </div>
      ${(() => {
        const thin = [P.base, ...P.tones].filter((w) => w.thickness < THIN_MM);
        const c = thin[0]?.color ?? P.tones[0]?.color ?? P.base.color;
        const minT = thin.length ? Math.min(...thin.map((w) => w.thickness)) : 4;
        const low = lowStop(minT); // low enough for plug boards too
        const hasLow = kitItems(fxSettings()).some((x) => x.id === "corner" && x.s.thick <= low + 1e-6);
        return `<div class="sec"><h3>3 · Thin boards <span>${thin.length ? thin.map((w) => `${esc(w.name)} ${fmt(w.thickness)} mm`).join(", ") : `under ${THIN_MM} mm`}</span></h3>
          <p class="hint"><button class="btn small" data-s3thin>▶ Show it in 3D</button></p>
          <p>Under ${THIN_MM} mm, a board bows when clamps press its edges and the cut goes uneven, and the cutters run past its edges low enough to hit a full-height corner stop. So for thin boards:</p>
          <ol class="figs">
            ${fig(figTape("spoil", c), "Rub blue painter's tape onto the spoilboard where the board goes, tight against the corner stop.")}
            ${fig(figTape("back", c), "Lay the board face down and tape its back the same way, rubbed flat. The two tapes are what the glue holds; the wood never touches it.")}
            ${fig(figTape("flip", c), "Flip the board over, tape side down, ready to go on.")}
            ${fig(figTape("ca", c), "Thin CA (super glue) in small dots spread evenly over the whole spoilboard tape, a few mm in from its edges, so every part of the board is held.")}
            ${fig(figTape("press", c), "Push the board into the corner stop and press 30 s. A puff of activator sets it at once.")}
            ${fig(figTape("lift", c), "When the files are done, slide a putty knife under the board, lift, and peel both tapes off.")}
            ${fig(figTape("carpet", c), "Or use thin double-sided tape instead: strips under the whole board, press hard. Quicker, a little less rigid.")}
          </ol>
          <p><b>Thin plug boards</b> are taped into the low corner stop too. The pass that clears around the plug runs to the board's edges; along the stop's two edges it stays above the stop and leaves a thin strip, which still has to clear the base when the plug is glued. That is why the stop must be at most ${low} mm here: board thickness, less the plug's start depth (${fmt(P.settings.pocketDepth - P.settings.glueGap)} mm), less 0.4 mm. Plug boards from thicker stock are taped down anywhere, away from stops and clamps.</p>
          <p><b>The low corner stop</b>: ${low} mm sheet or less, for thin plug boards and thin base boards alike. Its bolt heads stand proud, so keep the bit away from them.${hasLow ? " The set already has one." : ` <button class="btn small" data-fxthin="${low}">+ Add a ${low} mm corner stop to the set</button>`}</p></div>`;
      })()}`;
}

function downloadFixtureSvg(id: PartId) {
  const f = fxSettings(), def = partDefs(f, f.tool / 2)[id], loops = outlines(f)[id];
  const w = def.x1 - def.x0, h = def.y1 - def.y0;
  const d = loops.map((l) => { let s = ""; for (let i = 0; i < l.length; i += 2) s += `${i ? "L" : "M"}${fmt(l[i] - def.x0, 3)} ${fmt(def.y1 - l[i + 1], 3)}`; return s + "Z"; }).join("");
  download(new Blob([`<?xml version="1.0" encoding="UTF-8"?>
<!-- Kundekar workholding kit: ${def.name}. Units mm. Cut through ${fmt(f.thick)} mm sheet; bolt holes ${fmt(BOLTS[f.bolt].clear)} mm${cbDepth(f) ? `, flat pockets ${fmt(pocket(f).dia)} mm x ${fmt(cbDepth(f))} mm deep for the ${f.washer ? "head and washer" : "head"}` : ""}. -->
<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w, 3)}mm" height="${fmt(h, 3)}mm" viewBox="0 0 ${fmt(w, 3)} ${fmt(h, 3)}">
  <path fill="#000" fill-rule="evenodd" d="${d}"/>
</svg>
`], { type: "image/svg+xml" }), `kundekar-kit-${id === "cam" || id === "lever" ? id + "-clamp" : id}.svg`);
}

async function downloadFixture(id: PartId | "set", btn: HTMLButtonElement, onFiles?: (files: GcodeFile[]) => void) {
  const f = fxSettings(), s = P.settings;
  const items = id === "set" ? kitItems(f) : [{ id, count: 1, s: f }];
  const count = items.reduce((a, it) => a + it.count, 0);
  if (!count) return;
  // only a cutter too big for the bolt holes stops the download; other warnings are advice
  const fb = BOLTS[f.bolt];
  if (f.tool > fb.clear - 0.3) { toast(`A ${fmt(f.tool)} mm cutter can't cut the ${fmt(fb.clear)} mm bolt holes. Use a smaller end mill (Cutter for the kit).`); return; }
  const [maxW, maxH] = kitArea();
  const missK = onFiles ? null : missingTool(["kit"]);
  if (missK) { toast(missK); return; }
  const fileBase = id === "set" ? "set" : `${id === "cam" || id === "lever" ? id + "-clamp" : id}-x${count}`;
  const key = JSON.stringify(["fx", id, items, f, maxW, maxH, s.fxRpm, kitSafeZ(), s.flavor, id === "set" ? kitSheets(f).sheets : 0, onFiles ? 0 : toolChange()]);
  let files = gcodeCache.get(key);
  if (!files) {
    const name = id === "set" ? "the whole set" : partDefs(f, f.tool / 2)[id].name;
    const res = await generateWith(btn, {
      id: ++gcodeSeq, op: "fixture", fixture: { items, s: f, maxW, maxH, name: fileBase, sheets: id === "set" ? kitSheets(f).sheets : undefined },
      loops: [], stockW: 0, stockH: 0, v: { angle: s.vAngle, step: s.vStep }, vFeed: s.vFeed, vPlunge: s.vPlunge, mill: null,
      surf: { dia: s.surfDia, stepover: 0.4, stepdown: 1, feed: s.surfFeed, plunge: s.millPlunge },
      rpm: s.fxRpm, rpms: rpms(), safeZ: kitSafeZ(), flavor: s.flavor, depth: 0, zTop: 0, startDepth: 0, plugDepth: 0, zStart: 0, zEnd: 0,
      prefix: "kundekar-kit-", wood: "", title: `workholding kit - ${name}${count > 1 ? ` x ${count}` : ""}`, zeroNote: "", tools: onFiles ? undefined : toolChange(),
    });
    if (!res) return;
    if (res.error || !res.files?.length) { toast("G-code failed: " + (res.error ?? "no output")); return; }
    files = res.files;
    gcodeCache.set(key, files);
  }
  if (onFiles) { onFiles(files); return; }
  for (const file of files) download(new Blob([file.text], { type: "text/plain" }), file.name);
  const mins = Math.max(1, Math.round(files.reduce((a, x) => a + x.seconds, 0) / 60));
  toast(`${files.length > 1 ? `${files.length} files` : files[0].name}: about ${mins} min. Simulate before running.`);
}

function openFigure(btn: HTMLElement) {
  const dlg = document.createElement("dialog");
  dlg.className = "figdlg";
  const cap = btn.parentElement?.querySelector("span")?.innerHTML ?? "";
  dlg.innerHTML = `<div class="dlg-head"><h2>Drawing</h2><button class="btn ghost small" data-close>Close</button></div>
    <div class="dlg-body"><div class="figbig">${btn.innerHTML}</div>${cap ? `<p>${cap}</p>` : ""}</div>`;
  document.body.append(dlg);
  dlg.showModal();
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => { const t = e.target as HTMLElement; if (t === dlg || t.closest("[data-close]")) dlg.close(); });
}

// ---- G-code downloads (generated in their own worker, cached per result and settings)

let gcodeWorker: Worker | null = null;
let gcodeSeq = 0;
const gcodeWaiting = new Map<number, (r: GcodeResponse) => void>();
const gcodeCache = new Map<string, GcodeFile[]>();

/** Answer every waiting request with an error and start a fresh worker next time (it crashed, or was stopped). */
function failGcode(error: string) {
  gcodeWorker?.terminate();
  gcodeWorker = null;
  for (const [id, resolve] of gcodeWaiting) resolve({ id, error });
  gcodeWaiting.clear();
}

function runGcode(req: GcodeRequest): Promise<GcodeResponse> {
  if (!gcodeWorker) {
    gcodeWorker = new GcodeWorker();
    gcodeWorker.onmessage = (e: MessageEvent<GcodeResponse>) => { gcodeWaiting.get(e.data.id)?.(e.data); gcodeWaiting.delete(e.data.id); };
    // a crash (often out of memory) would otherwise leave the button on "Generating…" for good
    gcodeWorker.onerror = (e) => { e.preventDefault(); failGcode(e.message ? `the generator stopped: ${e.message}` : "the generator stopped, likely out of memory"); };
    gcodeWorker.onmessageerror = () => failGcode("the generator's answer could not be read");
  }
  return new Promise((resolve) => { gcodeWaiting.set(req.id, resolve); gcodeWorker!.postMessage(req); });
}

/**
 * Run a request with the button showing the time so far; clicking the button again stops it.
 * Returns null when stopped.
 */
async function generateWith(btn: HTMLButtonElement, req: GcodeRequest): Promise<GcodeResponse | null> {
  const label = btn.textContent ?? "", t0 = Date.now(), queued = gcodeWaiting.size > 0;
  btn.dataset.busy = "1";
  const show = () => {
    const sec = Math.round((Date.now() - t0) / 1000);
    btn.textContent = `${queued && sec < 2 ? "Waiting for the previous file…" : "Generating…"} ${sec} s · click to stop`;
  };
  show();
  const tick = window.setInterval(show, 500);
  const res = await runGcode(req);
  window.clearInterval(tick);
  delete btn.dataset.busy;
  btn.textContent = label;
  if (res.error === "stopped") { toast("Stopped."); return null; }
  return res;
}
/** A second click on a busy button stops the generator. */
function stopIfBusy(btn: HTMLElement | null): boolean {
  if (!btn?.dataset.busy) return false;
  failGcode("stopped");
  return true;
}

async function downloadGcode(spec: string, btn: HTMLButtonElement, onFile?: (file: GcodeFile) => void, forSim = false) {
  const plan = roundPlan();
  if (!plan || !work) return;
  const [op, ri, part, wj] = spec.split(":") as ["pocket" | "plug" | "surface", string, "clear" | "v" | "surface", string?];
  const i = Number(ri), r = plan.shapes[i];
  const s = P.settings, woods = allWoods();
  const D = s.pocketDepth, gap = s.glueGap, S = D - gap, sr = s.surfacePerRound, zTop = -i * sr;
  const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const prefix = `${fileName(P).replace(".kundekar.json", "")}-R${i + 1}-`;
  const xyNote = s.zeroMode
    ? `X0 Y0 = the corner stop's inner corner, set by this file from machine coordinates (G54 X${fmt(machineZero().x, 2)} Y${fmt(machineZero().y, 2)}): home the machine first.`
    : "Zero X0 Y0 on the corner stop's inner corner, the board's bottom-left corner.";
  const baseZero = `Stock: the base board. ${xyNote} Z0 = its ORIGINAL top surface: after surfacing, touch the current top and set the Z the app shows.`;
  const plug = op === "plug" ? r.plugs.find((q) => q.wood === Number(wj)) : undefined;
  const toneT = Math.max(...r.plugs.map((q) => woods[q.wood].thickness));
  const req: GcodeRequest = {
    id: ++gcodeSeq, op,
    loops: op === "pocket" ? r.pocket : plug ? plug.loops : [],
    stockW: plug ? plug.w : work.wMm, stockH: plug ? plug.h : work.hMm,
    v: { angle: s.vAngle, step: s.vStep }, vFeed: s.vFeed, vPlunge: s.vPlunge,
    mill: s.millOn ? { dia: s.millDia, stepover: s.millStepover / 100, stepdown: s.millStepdown, feed: s.millFeed, plunge: s.millPlunge } : null,
    surf: { dia: s.surfDia, stepover: s.surfStepover / 100, stepdown: s.surfStepdown, feed: s.surfFeed, plunge: s.millPlunge },
    rpm: s.millRpm, rpms: rpms(), safeZ: s.safeZ, flavor: s.flavor,
    // make up for surfacing: this round's inlay gets (rounds left, its own included) x surfacing per round
    extra: s.surfComp ? (plan.shapes.length - i) * sr : 0,
    depth: D, zTop, startDepth: S - (s.surfComp ? (plan.shapes.length - i) * sr : 0), plugDepth: D + gap,
    zStart: op === "surface" ? plugTopZ(i) : zTop + Math.max(0, toneT - S), zEnd: -(i + 1) * sr,
    prefix, wood: plug ? slug(woods[plug.wood].name) : "",
    title: op === "pocket" ? `${P.name} - round ${i + 1} - pocket in the ${P.base.name}`
      : op === "plug" ? `${P.name} - round ${i + 1} - ${woods[plug!.wood].name} plug, mirrored`
      : `${P.name} - round ${i + 1} - surfacing`,
    zeroNote: plug
      ? `Stock: a ${woods[plug.wood].name} board at least ${fmt(plug.w, 0)} x ${fmt(plug.h, 0)} mm and ${fmt(woods[plug.wood].thickness)} mm thick, ${woods[plug.wood].thickness < THIN_MM ? `taped into the ${fmt(plugStop(woods[plug.wood].thickness).thick)} mm corner stop` : "taped down anywhere, no stops or clamps at its edges (the clearing runs to them)"}. Zero X0 Y0 on its bottom-left corner, Z0 on its top. The shapes are already mirrored.`
      : baseZero,
    // the top of whatever holds this board, in this file's Z (Z0 = the plug board's top, or the base's original top)
    fixtureTop: plug ? (woods[plug.wood].thickness < THIN_MM ? plugStop(woods[plug.wood].thickness).thick - woods[plug.wood].thickness : undefined) : holdFor(P.base.thickness).h - P.base.thickness,
    stopEdges: !!plug && woods[plug.wood].thickness < THIN_MM, // keep the cutter above the corner stop along its two edges
    cutout: plug && cutsOut() ? { band: s.plugBand, thick: woods[plug.wood].thickness } : undefined,
    trim: plug && !cutsOut() && plugKeep(plug, work.wMm, work.hMm).trim ? {
      ...plugKeep(plug, work.wMm, work.hMm).keep, thick: woods[plug.wood].thickness,
      mill: { dia: s.millDia, stepover: s.millStepover / 100, stepdown: s.millStepdown, feed: s.millFeed, plunge: s.millPlunge },
    } : undefined,
    workOffset: s.zeroMode && !plug ? machineZero() : undefined,
    tools: forSim ? undefined : toolChange(), // the 3D run plays the tools one by one
  };
  const st = stock();
  if (st.big && !plug) {
    req.shift = { x: st.offX, y: st.offY };
    req.fixtureTop = undefined; // the stops and clamps hold the board's edges, well away from the piece
    if (op === "surface") { // flatten the piece and 2 mm round it, not the whole board
      const m = 2;
      req.stockW = work.wMm + 2 * m; req.stockH = work.hMm + 2 * m; req.shift = { x: st.offX - m, y: st.offY - m };
    }
  }
  if (!forSim) {
    const need: (keyof ToolChange["t"])[] = op === "surface" ? ["surf"] : s.millOn ? ["mill", "v"] : ["v"];
    const miss = missingTool(need);
    if (miss) { toast(miss); return; }
  }
  if (op === "surface" && surfFromPlug(i)) {
    // Z0 on the plug board's top: everything shifts down by its height, and goes SURF_SEAT deeper in case it sits high
    const top = plugTopZ(i);
    req.zStart = 0;
    req.zEnd = -(i + 1) * sr - top - SURF_SEAT;
    if (req.fixtureTop !== undefined) req.fixtureTop -= top;
    req.zeroNote = `Stock: the base with the plug board glued in, back in the corner stop. ${xyNote} Z0 = the TOP OF THE PLUG BOARD (the thickest, if several): it stands about ${fmt(top + i * sr, 2)} mm above the base; the file goes ${fmt(-req.zEnd, 2)} mm down, ${fmt(SURF_SEAT, 1)} mm more than planned in case the plug sits high.`;
  }
  const key = JSON.stringify([roundCache?.of === result ? jobId : -1, op, i, wj ?? "", s, woods.map((w) => [w.uid, w.thickness]), P.name, req.fixtureTop, op === "surface" ? [plugTopZ(i), surfFromPlug(i)] : 0, req.tools ?? 0]);
  let files = gcodeCache.get(key);
  if (!files) {
    const res = await generateWith(btn, req);
    if (!res) return;
    if (res.error || !res.files) { toast("G-code failed: " + (res.error ?? "no output")); return; }
    files = res.files;
    gcodeCache.set(key, files);
  }
  const want = req.tools ? files[0]
    : part === "clear" ? files.find((f) => f.name.includes("-clear-"))
    : part === "v" ? files.find((f) => /-V\d+\./.test(f.name))
    : (part as string) === "trim" ? files.find((f) => f.name.includes("-trim-"))
    : (part as string) === "cutout" ? files.find((f) => f.name.includes("-cutout-"))
    : files[0];
  if (!want) {
    toast(part === "clear" ? "No floor here is wide enough for the end mill: only the V-carve file is needed." : "Nothing to cut in this file.");
    return;
  }
  if (onFile) { onFile(want); return; }
  download(new Blob([want.text], { type: "text/plain" }), want.name);
  if (want.strip !== undefined && want.strip < S + 0.2) {
    toast(`⚠ ${want.name}: along the corner stop the cutter can only go ${fmt(want.strip, 1)} mm down, but that strip must clear the base by more than ${fmt(S, 1)} mm when the plug is glued. Use a lower corner stop (${fmt(lowStop(woods[plug!.wood].thickness))} mm), or tape the board anywhere without one.`);
  } else if (want.hit) {
    const hold = plug ? holdFor(woods[plug.wood].thickness) : holdFor(P.base.thickness);
    toast(`⚠ ${want.name}: the cutter goes ${fmt(want.hit, 1)} mm past the board's edge lower than the top of the ${hold.taped ? "corner stop" : "corner stop and clamps"} (${fmt(hold.h)} mm high): it would cut into them. Use lower parts (step 6) or keep them clear of that edge.`);
  } else {
    toast(`${want.name}: about ${Math.max(1, Math.round(want.seconds / 60))} min of cutting. Simulate it before running.`);
  }
}

/** Surfacing from a Z0 on the plug board: this much deeper than planned, in case the plug sits a little high. */
const SURF_SEAT = 0.2;

/**
 * The base board as it sits on the machine: the piece alone, or a bigger board with the piece
 * offX/offY in from its corner (the corner stop's). Board coords of the piece move by (offX, dy).
 */
function stock() {
  const s = P.settings, w = work?.wMm ?? s.widthMm, h = work?.hMm ?? s.heightMm;
  if (!s.bigStock) return { big: false, W: w, H: h, offX: 0, offY: 0, dy: 0 };
  const W = Math.max(s.stockW, w), H = Math.max(s.stockH, h);
  return { big: true, W, H, offX: s.pieceX, offY: s.pieceY, dy: H - h - s.pieceY }; // dy: y down, piece top-left in board coords
}
/** Piece loops (y down) -> the bigger board's coords. */
function onStock(loops: Float32Array[]): Float32Array[] {
  const st = stock();
  if (!st.big) return loops;
  return loops.map((l) => { const o = new Float32Array(l.length); for (let k = 0; k < l.length; k += 2) { o[k] = l[k] + st.offX; o[k + 1] = l[k + 1] + st.dy; } return o; });
}

/** Tool changes for the files, or undefined for one file per tool. Manual changes fall back to T1, T2, T3, T4. */
function toolChange(): ToolChange | undefined {
  const s = P.settings;
  if (!s.toolChange) return undefined;
  const or = (t: number, d: number) => (t > 0 ? t : s.toolChange === 2 ? 0 : d);
  return { mode: s.toolChange === 2 ? 2 : 1, len: (s.toolLen === 1 ? 1 : s.toolLen === 2 ? 2 : 0), t: { mill: or(s.tMill, 1), v: or(s.tV, 2), surf: or(s.tSurf, 3), kit: or(s.tKit || s.tMill, 4) } };
}
/** With an automatic changer every tool a file uses needs its number; says which one is missing. */
function missingTool(kinds: (keyof ToolChange["t"])[]): string | null {
  const tc = toolChange();
  if (!tc || tc.mode !== 2) return null;
  const names = { mill: "end mill", v: "V-bit", surf: "surfacing bit", kit: "kit end mill" };
  const miss = kinds.filter((k) => !tc.t[k]).map((k) => names[k]);
  return miss.length ? `Automatic tool changer: enter the tool number of the ${miss.join(" and ")} in step 3, Machine & bits, Tool changes.` : null;
}
/** A step's files come as one file (tool changes between them). */
const oneFile = () => !!P.settings.toolChange;
/** Plugs are cut out of their boards (a band round them lowered, then cut through), which needs the end mill. */
const cutsOut = () => !!P.settings.plugCut && !!P.settings.millOn;
/**
 * How high the glued plug board's top stands above the base's ORIGINAL top in round i: its thickness
 * less how far its face goes into the pocket (the start depth, less what surfacing make-up widened).
 */
function plugTopZ(i: number): number {
  const plan = roundPlan(), s = P.settings, woods = allWoods();
  const r = plan?.shapes[i];
  if (!plan || !r) return 0;
  const S = s.pocketDepth - s.glueGap, extra = s.surfComp ? (plan.shapes.length - i) * s.surfacePerRound : 0;
  const toneT = Math.max(0, ...r.plugs.map((q) => woods[q.wood].thickness));
  return -i * s.surfacePerRound + Math.max(0, toneT - (S - extra));
}
/** Does a glued plug board cover the whole base, so no bare base is left to touch off on? */
function plugCovers(i: number): boolean {
  const r = roundPlan()?.shapes[i];
  if (!r || !work) return false;
  const W = work.wMm, H = work.hMm;
  return r.plugs.some((p) => { const k = plugKeep(p, W, H).keep; return k.x1 - k.x0 >= W - 0.5 && k.y1 - k.y0 >= H - 0.5; });
}
const surfFromPlug = (i: number) => P.settings.surfZero === 1 || plugCovers(i);

/**
 * The part of a plug board that lands on the base when flipped (plug board coords, y down), and
 * whether anything sticks out past the base's edges and should be trimmed off.
 */
function plugKeep(p: { w: number; h: number; at: [number, number] }, W: number, H: number) {
  const keep = { x0: Math.max(0, p.at[0] + p.w - W), x1: Math.min(p.w, p.at[0] + p.w), y0: Math.max(0, -p.at[1]), y1: Math.min(p.h, H - p.at[1]) };
  return { keep, trim: keep.x0 > 0.5 || keep.y0 > 0.5 || keep.x1 < p.w - 0.5 || keep.y1 < p.h - 0.5 };
}

function svgFile(wMm: number, hMm: number, comment: string, loops: Float32Array[]): Blob {
  const W = fmt(wMm, 3), H = fmt(hMm, 3);
  const d = loops.map((l) => loopToSvg(l)).join("");
  return new Blob([`<?xml version="1.0" encoding="UTF-8"?>
<!-- ${comment.replace(/--/g, "-")} -->
<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">
  <path fill="#000" fill-rule="evenodd" d="${d}"/>
</svg>
`], { type: "image/svg+xml" });
}

function downloadRoundFile(spec: string) {
  const plan = roundPlan();
  if (!plan || !work) return;
  const [kind, ri, wj] = spec.split(":");
  const i = Number(ri), r = plan.shapes[i];
  const s = P.settings, woods = allWoods(), base = fileName(P).replace(".kundekar.json", "");
  const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (kind === "pocket") {
    download(svgFile(work.wMm, work.hMm,
      `Kundekar: ${P.name}. Round ${i + 1} POCKET, cut into the base board (${P.base.name}). V-bit ${s.vAngle} deg, pocket depth ${fmt(s.pocketDepth)} mm from the current top. Units mm; the page is the whole base board (${fmt(work.wMm)} x ${fmt(work.hMm)} mm), origin at its top-left corner.`,
      r.pocket), `${base}-R${i + 1}-pocket.svg`);
  } else {
    const p = r.plugs.find((q) => q.wood === Number(wj));
    if (!p) return;
    const w = woods[p.wood];
    download(svgFile(p.w, p.h,
      `Kundekar: ${P.name}. Round ${i + 1} PLUG from ${w.name}, already MIRRORED. V-bit ${s.vAngle} deg, plug depth ${fmt(s.pocketDepth + s.glueGap)} mm. Units mm; page = minimum plug board size with a margin.`,
      p.loops), `${base}-R${i + 1}-plug-${slug(w.name)}.svg`);
  }
}

// ---------------------------------------------------------------- 3D workshop view

let viewer: Viewer | null = null;
let scene3d: typeof import("./scene3d") | null = null;
let storyKey = "";
let s3Steps: StepInfo[] = [];
let fix3d: "base" | "thin" | "kit" = "base"; // what the Fixing step shows in 3D
let s3sheet = 0; // which kit sheet, when the set takes several

/** The thinnest board under THIN_MM, if any. */
const thinWood = () => [P.base, ...P.tones].filter((w) => w.thickness < THIN_MM).sort((a, b) => a.thickness - b.thickness)[0];
/** Corner stop height for a thin board when the set has none low enough. */
/**
 * Corner stop height for a thin board: 1 mm under its top, and for plug boards low enough that the
 * strip the cutter leaves above it along the stop's two edges clears the base when the plug is glued
 * in (that strip must come down by more than the plug's start depth).
 */
const lowStop = (T: number) => {
  const S = P.settings.pocketDepth - P.settings.glueGap;
  return Math.max(1, Math.min(Math.floor(T - 1), Math.floor((T - S - 0.4) * 2) / 2));
};
/** Plug boards (thin ones) sit in a low corner stop, taped: the set's if one is low enough, else the recommended height. */
function plugStop(T: number): { thick: number; inSet: boolean } {
  const f = fxSettings(), lim = lowStop(T);
  const fit = kitItems(f).filter((x) => x.id === "corner" && x.s.thick <= lim + 1e-6).map((x) => x.s.thick);
  return fit.length ? { thick: Math.max(...fit), inSet: true } : { thick: lim, inSet: false };
}

/** The kit around a W x H x T board, as the set-up drawing places it (thin boards: the low corner stop, no clamps). */
function parts3d(W: number, H: number, T: number): Part3D[] {
  const f = fxSettings();
  return setupLayout(W, H, f, holdItems(T), spoilTable()).parts.map((pl) => ({
    id: pl.id, loops: outlines(pl.s)[pl.id], thick: pl.s.thick, boltZ: pl.s.thick - cbDepth(pl.s), x: pl.x, y: pl.y, rot: pl.rot, bolts: pl.bolts,
    cb: cbOutlines(pl.s)[pl.id], cbd: cbDepth(pl.s),
    pivot: pl.id === "cam" ? pl.bolts[0] : undefined,
  }));
}

function buildStory(): { story: Story; key: string } {
  const s = P.settings, f = fxSettings();
  // the table at the machine's size; the corner stop's corner hole is its front-left hole
  const table = { x0: -ARM / 2 - s.fxHoleOff, y0: -ARM / 2 - s.fxHoleOff, w: s.machineX, h: s.machineY, holeOff: s.fxHoleOff };
  const kitKey = JSON.stringify([f, P.kit, table]);
  const plan = P.step === "rounds" ? roundPlan() : null;
  if (plan && work && plan.shapes[selRound]) {
    const i = selRound, r = plan.shapes[i], woods = allWoods(), p = r.plugs[0];
    const T = P.base.thickness;
    const story: Story = {
      kind: "round", pitch: f.pitch, table, mill: !!s.millOn, vAngle: s.vAngle,
      base: { w: stock().W, h: stock().H, t: T, color: P.base.color },
      baseParts: parts3d(stock().W, stock().H, T), baseThin: holdFor(T).taped,
      pocket: onStock(r.pocket), depth: s.pocketDepth, zTop: i * s.surfacePerRound, surface: s.surfacePerRound,
      done: plan.shapes.slice(0, i).flatMap((rj) => rj.plugs.map((q) => ({
        color: woods[q.wood].color,
        // un-mirror the plug back onto the base: x = at.x + w - x', y = at.y + y'
        loops: onStock(q.loops.map((l) => { const o = new Float32Array(l.length); for (let k = 0; k < l.length; k += 2) { o[k] = q.at[0] + q.w - l[k]; o[k + 1] = q.at[1] + l[k + 1]; } return o; })),
      }))),
      plug: p ? {
        board: { w: p.w, h: p.h, t: woods[p.wood].thickness, color: woods[p.wood].color }, loops: p.loops,
        keep: plugKeep(p, work.wMm, work.hMm).keep,
        parts: woods[p.wood].thickness < THIN_MM ? (() => { const t = woods[p.wood].thickness, ps = plugStop(t); return setupLayout(p.w, p.h, f, [{ id: "corner", count: 1, s: { ...f, thick: ps.thick } }], spoilTable()).parts.map((pl) => ({ id: pl.id, loops: outlines(pl.s)[pl.id], thick: pl.s.thick, boltZ: pl.s.thick - cbDepth(pl.s), x: pl.x, y: pl.y, rot: pl.rot, bolts: pl.bolts, cb: cbOutlines(pl.s)[pl.id], cbd: cbDepth(pl.s) })); })() : [],
        thin: true, at: [p.at[0] + stock().offX, p.at[1] + stock().dy], depth: s.pocketDepth + s.glueGap,
      } : null,      cutout: stock().big && i === plan.shapes.length - 1 ? cutoutPath() : undefined,
    };
    return { story, key: `r:${i}:${jobId}:${kitKey}:${JSON.stringify(s)}` };
  }
  if (fix3d === "kit" && kitItems(f).length) {
    const items = kitItems(f), { sheets } = kitSheets(f), k = Math.min(s3sheet, sheets.length - 1), sh = sheets[k];
    // the sheet's corner 5 mm in from the front-left hole, so washers on that row and column overlap it; pulled in if the table is short
    const hole = -ARM / 2;
    const sx = Math.max(table.x0 + 5, Math.min(hole + 5, table.x0 + table.w - 5 - sh.w));
    const sy = Math.max(table.y0 + 5, Math.min(hole + 5, table.y0 + table.h - 5 - sh.h));
    const parts = sh.parts.map((pl) => {
      const is = items[pl.item].s, at = placer(partDefs(is, is.tool / 2)[pl.id], pl);
      const map = (l: number[]) => { const o: number[] = []; for (let i = 0; i < l.length; i += 2) { const [x, y] = at(l[i], l[i + 1]); o.push(sx + x, sy + y); } return o; };
      return { loops: outlines(is)[pl.id].map(map), cb: cbOutlines(is)[pl.id].map(map), cbd: cbDepth(is) };
    });
    return {
      story: { kind: "kit", pitch: f.pitch, table, sheet: { x: sx, y: sy, w: sh.w, h: sh.h, t: sh.thick }, parts, washers: !!s.fxHold, border: f.border,
        label: `${Math.ceil(sh.w)} × ${Math.ceil(sh.h)} × ${sh.thick} mm sheet` },
      key: `k:${k}:${JSON.stringify(sh)}:${kitKey}:${s.fxHold}`,
    };
  }
  const { W, H } = stock();
  const tw = fix3d === "thin" ? thinWood() ?? { thickness: 4, color: P.tones[0]?.color ?? P.base.color } : P.base;
  const T = tw.thickness;
  return {
    story: { kind: "fixing", pitch: f.pitch, table, board: { w: W, h: H, t: T, color: tw.color }, parts: parts3d(W, H, T), thin: holdFor(T).taped },
    key: `f:${fix3d}:${W}:${H}:${T}:${tw.color}:${kitKey}`,
  };
}

async function render3d() {
  const scroll = $(".stage-scroll");
  if (!scroll) return;
  if (!scroll.querySelector(".s3")) {
    viewer?.dispose(); viewer = null; storyKey = "";
    scroll.innerHTML = `<div class="s3"><div class="s3-view"><p class="s3-load busy">Loading the 3D view</p></div>
      <div class="s3-bar"><button class="btn small primary" data-s3="play">▶ Play</button><ol class="s3-steps"></ol><span class="s3-mode"></span></div>
      <p class="s3-cap"></p><div class="s3-sim"></div></div>`;
  }
  scene3d ??= await import("./scene3d");
  if (view !== "3d" || !$(".s3-view")) return;
  if (!viewer) {
    $(".s3-load")?.remove();
    viewer = scene3d.createViewer($(".s3-view")!);
    viewer.onChange(updateS3Bar);
    viewer.onSim(updateSimBar);
  }
  const { story, key } = buildStory();
  if (key !== storyKey) { storyKey = key; s3Steps = viewer.show(story); }
  updateS3Bar();
  const foot = $(".stage-foot");
  if (foot) foot.innerHTML = `<span>3D: drag to turn, right-drag to move, wheel to zoom</span><span>${P.step === "rounds" ? `Round ${selRound + 1}` : story.kind === "kit" ? "Cutting the kit" : "Setting up the base board"}</span>`;
}

// ---- running a G-code file in the 3D view

let simSel = "";
let simSpeedSel = 10;
const SIM_SPEEDS = [1, 5, 20, 100, 500];
const clock = (sec: number) => { const t = Math.round(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s).padStart(2, "0")}`; };

/** The files the current 3D scene can run. */
function simOptions(): { value: string; label: string }[] {
  if (P.step === "fixing") {
    const f = fxSettings();
    if (fix3d !== "kit" || !kitItems(f).length) return [];
    const n = kitSheets(f).sheets.length, k = Math.min(s3sheet, n - 1);
    return [{ value: `kit:${k}`, label: n > 1 ? `Kit, sheet ${k + 1}` : "Kit sheet" }];
  }
  const plan = roundPlan();
  if (P.step !== "rounds" || !plan || !work || !plan.shapes[selRound]) return [];
  const i = selRound, r = plan.shapes[i], s = P.settings, woods = allWoods(), p = r.plugs[0];
  const o: { value: string; label: string }[] = [];
  if (s.millOn) o.push({ value: `pocket:${i}:clear`, label: "Pocket · clear (end mill)" });
  o.push({ value: `pocket:${i}:v`, label: `Pocket · V-carve (${s.vAngle}°)` });
  if (p) {
    const w = woods[p.wood].name;
    if (s.millOn) o.push({ value: `plug:${i}:clear:${p.wood}`, label: `${w} plug · clear` });
    o.push({ value: `plug:${i}:v:${p.wood}`, label: `${w} plug · V-carve` });
    if (cutsOut()) o.push({ value: `plug:${i}:cutout:${p.wood}`, label: `${w} plug · cut out` });
    else if (plugKeep(p, work.wMm, work.hMm).trim) o.push({ value: `plug:${i}:trim:${p.wood}`, label: `${w} plug · trim` });
  }
  o.push({ value: `surface:${i}:surface`, label: "Surfacing" });
  return o;
}

function renderSimBar() {
  const el = $(".s3-sim");
  if (!el || !viewer) return;
  const opts = simOptions();
  if (!opts.length) { el.innerHTML = ""; return; }
  if (!opts.some((o) => o.value === simSel)) simSel = opts[0].value;
  const info = viewer.simInfo();
  el.innerHTML = `<span class="s3-simlabel">G-code</span>
    <select data-simsel aria-label="File to run">${opts.map((o) => `<option value="${o.value}" ${o.value === simSel ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>
    <button class="btn small primary" data-sim="run">${info ? (info.playing ? "❚❚ Pause" : "▶ Play") : "▶ Run the whole file"}</button>
    <button class="btn small" data-sim="stop" ${info ? "" : "disabled"}>■ Stop</button>
    <span class="seg" role="group" aria-label="Speed">${SIM_SPEEDS.map((k) => `<button data-simspeed="${k}" aria-pressed="${simSpeedSel === k}">${k}×</button>`).join("")}</span>
    <input type="range" min="0" max="1000" step="1" value="0" data-simseek aria-label="Position in the file" ${info ? "" : "disabled"}>
    <span class="s3-simtime"></span>`;
  updateSimBar();
}
/** Light update while a file runs: position, time, play label. */
function updateSimBar() {
  const info = viewer?.simInfo();
  const seek = $<HTMLInputElement>("[data-simseek]"), time = $(".s3-simtime"), run = $<HTMLButtonElement>('[data-sim="run"]');
  if (!seek || !time || !run) return;
  if (run.dataset.busy) return;
  if (!info) { if (!seek.disabled) renderSimBar(); return; }
  if (seek.disabled) { renderSimBar(); return; }
  if (document.activeElement !== seek) seek.value = String(info.total ? Math.round((info.t / info.total) * 1000) : 0);
  time.textContent = `${clock(info.t)} / ${clock(info.total)} at ${info.speed}× · ${info.moves.toLocaleString()} moves`;
  run.textContent = info.playing ? "❚❚ Pause" : "▶ Play";
}

/** Make (or reuse) the chosen file and run it over the scene, from the state its step starts in. */
async function loadSim(btn: HTMLButtonElement) {
  if (!viewer) return;
  const v = simSel, s = P.settings, tan = Math.tan(((s.vAngle / 2) * Math.PI) / 180);
  const stepIx = (title: string) => Math.max(0, s3Steps.findIndex((st) => st.title === title));
  const run = (text: string, spec: Omit<SimSpec, "text">) => { viewer?.sim({ ...spec, text }); viewer?.simSpeed(simSpeedSel); viewer?.simPlay(); };
  if (v.startsWith("kit:")) {
    const k = Number(v.split(":")[1]);
    await downloadFixture("set", btn, (files) => {
      const { story } = buildStory();
      if (story.kind !== "kit") return;
      const sh = story.sheet, file = files[Math.min(k, files.length - 1)];
      const lift = story.washers ? 0 : 0.6; // a taped sheet sits on the tape, as the scene lays it
      run(file.text, { step: stepIx("Cut"), p0: 0, origin: [sh.x, sh.y, sh.t + lift], bit: "end", dia: fxSettings().tool, vAngle: s.vAngle, zTop: 0,
        paint: { x0: sh.x, y0: sh.y, w: sh.w, h: sh.h, y: sh.t + lift + 0.1, thick: sh.t } });
    });
    return;
  }
  const [op, ri, part] = v.split(":"), i = Number(ri), T = P.base.thickness, sr = s.surfacePerRound, D = s.pocketDepth;
  await downloadGcode(v, btn, (file) => {
    const { story } = buildStory();
    if (story.kind !== "round" || !work) return;
    if (op === "pocket") {
      run(file.text, { step: stepIx(part === "clear" ? "Clear" : "V-carve"), p0: 0, origin: [0, 0, T], bit: part === "clear" ? "end" : "v",
        dia: part === "clear" ? s.millDia : 2 * D * tan, vAngle: s.vAngle, zTop: -i * sr,
        paint: { x0: stock().offX, y0: stock().offY, w: work.wMm, h: work.hMm, y: T - i * sr + 0.1, thick: D } });
    } else if (op === "plug" && story.plug) {
      const pl = story.plug;
      run(file.text, { step: stepIx("Plug"), p0: 0.26, origin: [0, 0, pl.board.t], bit: part === "v" ? "v" : "end",
        dia: part === "v" ? 2 * pl.depth * tan : s.millDia, vAngle: s.vAngle, zTop: 0,
        paint: { x0: 0, y0: 0, w: pl.board.w, h: pl.board.h, y: pl.board.t + 0.1, thick: part === "trim" || part === "cutout" ? pl.board.t : pl.depth } });
    } else {
      run(file.text, { step: stepIx("Surface"), p0: 0, origin: [0, 0, T + (surfFromPlug(i) ? plugTopZ(i) : 0)], bit: "surf", dia: s.surfDia, vAngle: s.vAngle, zTop: 1e6 });
    }
  }, true);
}

function updateS3Bar() {
  if (!viewer) return;
  if (P.step === "rounds") {
    const title = s3Steps[viewer.step()]?.title ?? "";
    $$("li.task").forEach((li) => li.classList.toggle("s3cur", !!title && li.dataset.s3title === title));
    if (title !== s3Hi) {
      s3Hi = title;
      $$<HTMLElement>("li.task.s3cur")[0]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
  renderSimBar();
  const k = viewer.step();
  const ol = $(".s3-steps");
  if (ol) ol.innerHTML = s3Steps.map((st, j) => `<li><button data-s3="${j}" aria-current="${j === k}">${j + 1} · ${esc(st.title)}</button></li>`).join("");
  const pb = $('[data-s3="play"]');
  if (pb) pb.textContent = viewer.playing() ? "❚❚ Pause" : "▶ Play";
  const mode = $(".s3-mode");
  if (mode) mode.innerHTML = P.step === "fixing"
    ? `<span class="seg" role="group" aria-label="Board"><button data-s3mode="base" aria-pressed="${fix3d === "base"}">Base board</button><button data-s3mode="thin" aria-pressed="${fix3d === "thin"}">Thin board</button><button data-s3mode="kit" aria-pressed="${fix3d === "kit"}" ${kitItems(fxSettings()).length ? "" : "disabled"}>Kit sheet</button></span>${(() => {
      const n = fix3d === "kit" ? kitSheets(fxSettings()).sheets.length : 1;
      return n > 1 ? ` <span class="seg" role="group" aria-label="Sheet">${Array.from({ length: n }, (_, j) => `<button data-s3sheet="${j}" aria-pressed="${Math.min(s3sheet, n - 1) === j}">Sheet ${j + 1}</button>`).join("")}</span>` : "";
    })()}` : "";
  const cap = $(".s3-cap");
  if (cap) cap.textContent = s3Steps[k] ? `${k + 1}. ${s3Steps[k].caption}` : "";
}

// ---------------------------------------------------------------- live readouts

function refreshLive() {
  const d = derive(P.settings, P.base, P.tones);
  const set = (k: string, html: string) => $$(`[data-live="${k}"]`).forEach((el) => (el.innerHTML = html));

  set("warns", d.warnings.length
    ? `<ul class="warns">${d.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`
    : `<div class="ok">Boards, bits and depths are compatible.</div>`);

  set("chips", chipReadout());
  set("derived", `
    <dt>Surfacing over ${Math.max(1, P.tones.length)} rounds (worst case)</dt><dd>${fmt(d.surfTotal)} mm</dd>
    <dt>Depth an edge must reach</dt><dd>${fmt(d.needDepth)} mm</dd>
    <dt>Plug depth</dt><dd>${fmt(d.plugDepth)} mm</dd>
    <dt>Narrowest region the bit can hold</dt><dd class="big">${fmt(d.minFeatureFine, 1)} mm</dd>`);

  set("section", sectionSvg(d));
  if (view === "3d") render3d();
  if (P.step === "fixing") {
    const fl = fixingLive();
    set("fxkit", fl.kit); set("fxinfo", fl.info);
    if (!$("[data-fxset][data-busy]")) set("fxsheet", fl.sheet); // never swap out a button that is generating
    set("fxsteps", fl.steps); set("fxwarns", fl.warns);
  }

  if (work) {
    set("hOut", `${fmt(work.hMm, 1)} mm`);
    set("size", `<dt>Board</dt><dd>${fmt(work.wMm, 1)} × ${fmt(work.hMm, 1)} mm</dd>
      <dt>Image detail</dt><dd>${fmt(work.imgPerMm, 1)} px/mm</dd>
      ${work.imgPerMm < 1.5 ? `<dt class="muted" style="grid-column:1/-1;font-size:12px">Low resolution for this size: edges will be smoothed. A larger image gives finer detail.</dt>` : ""}
      <dt>Working resolution</dt><dd>${work.w} × ${work.h} px</dd>
      <dt>Pixel size</dt><dd>${fmt(1 / work.ppm, 2)} mm</dd>
      <dt>Thinnest line kept</dt><dd>${fmt(d.minFeature, 1)} mm</dd>`);
  } else {
    set("hOut", "after an image is added");
    set("size", `<dt class="muted">Add an image to see the board layout.</dt><dd></dd>`);
  }

  syncPlacementFields();
  set("lineOut", P.settings.minLineMm <= d.minFeatureFine
    ? `${fmt(d.minFeatureFine, 1)} mm (bit limit)`
    : `${fmt(P.settings.minLineMm, 1)} mm`);
  set("areaOut", P.settings.minAreaMm2 <= 0 ? "off" : `${fmt(P.settings.minAreaMm2, 1)} mm² (⌀ ${fmt(2 * Math.sqrt(P.settings.minAreaMm2 / Math.PI), 1)} mm)`);
  set("smoothOut", P.settings.smoothing === 0 ? "off" : `${Math.round(P.settings.smoothing * 100)}%`);

  const woods = allWoods();
  if (!work) {
    set("stats", `<p class="muted">Add an image in step 1 to see how much of each wood you need.</p>`);
    set("rounds", "");
  } else if (!result) {
    set("stats", `<p class="muted busy">Reducing the image to your woods</p>`);
    set("rounds", "");
  } else {
    const { stats, adjacency, releasedPct } = result.res;
    const total = stats.reduce((a, s) => a + s.pixels, 0) || 1;
    const rows = stats.map((s, i) => `<tr><td><span class="dot" style="background:${woods[i].color}"></span>${esc(woods[i].name)}${i === 0 ? ' <span class="muted">(base)</span>' : ""}</td>
      <td class="n">${fmt(s.areaMm2 / 100, 1)}</td><td class="n">${fmt((100 * s.pixels) / total, 1)}%</td><td class="n">${s.islands}</td></tr>`).join("");
    set("stats", `<table class="stats"><thead><tr><th>Wood</th><th class="n">cm²</th><th class="n">Share</th><th class="n">Islands</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="muted" style="margin:8px 0 0;font-size:12px">Cleanup moved ${fmt(releasedPct, 1)}% of the area into neighbouring woods.</p>`);
    const rounds = planRounds(adjacency, stats);
    const unused = stats.map((s, i) => (i > 0 && s.pixels === 0 ? woods[i].name : null)).filter(Boolean);
    set("rounds", rounds.length
      ? `<ol class="rounds">${rounds.map((r) => `<li>${r.map((i) => `<span><span class="dot" style="background:${woods[i].color}"></span>${esc(woods[i].name)}</span>`).join(" ")}</li>`).join("")}</ol>
         <p class="muted" style="margin:8px 0 0;font-size:12px">Woods that never touch share a round. Largest areas go first. ${unused.length ? `Not used: ${esc(unused.join(", "))}.` : ""}</p>`
      : `<p class="muted">Only the base wood is left. Try lower simplification.</p>`);
  }
  updateStatus();
}

/** To-scale V-carve cross-section of the top of the base board. */
function sectionSvg(d: Derived): string {
  const s = P.settings;
  const tan = Math.tan(((s.vAngle / 2) * Math.PI) / 180);
  const W = 22, H = 4.5;
  const D = Math.min(s.pocketDepth, H - 0.5);
  const wideL = 1.6, wideR = 11;
  const vx = 15.5, half = Math.min(d.minFeatureFine / 2, 3), vd = Math.min(d.needDepth, H - 0.5);
  const mid = (wideL + wideR) / 2;
  const floorL = Math.min(wideL + D * tan, mid), floorR = Math.max(wideR - D * tan, mid);
  const wideD = floorL === floorR ? (floorL - wideL) / tan : D;
  const base = P.base.color, tone = P.tones[0]?.color ?? "#5b3e2a";
  const brk = `L${W} ${H - 0.25} L${W - 1.5} ${H} L${W - 3} ${H - 0.3} L${W - 4.5} ${H}`;
  const outline = `M0 0 L${wideL} 0 L${floorL} ${wideD} L${floorR} ${wideD} L${wideR} 0 L${vx - half} 0 L${vx} ${vd} L${vx + half} 0 L${W} 0 ${brk} L0 ${H} Z`;
  const plugs = `M${wideL} 0 L${floorL} ${wideD} L${floorR} ${wideD} L${wideR} 0 Z M${vx - half} 0 L${vx} ${vd} L${vx + half} 0 Z`;
  const st = d.surfTotal, keepBot = Math.min(st + s.minRetained, vd);
  const mono = `font-family="IBM Plex Mono, monospace"`;
  const ly = H + 1.3;
  return `<svg class="section-svg" viewBox="-1.4 -2.4 ${W + 2.4} ${H + 5.2}" role="img" aria-label="Cross-section of a pocket and the narrowest V cut">
    <defs><pattern id="hatch" width=".5" height=".5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2=".5" stroke="#a8402a" stroke-width=".09" opacity=".6"/></pattern></defs>
    <path d="${outline}" fill="${base}" stroke="#231c15" stroke-width=".06"/>
    <path d="${plugs}" fill="${tone}" opacity=".92"/>
    <rect x="0" y="0" width="${W}" height="${st}" fill="url(#hatch)"/>
    <line x1="-.4" x2="${W + .4}" y1="${st}" y2="${st}" stroke="#a8402a" stroke-width=".06" stroke-dasharray=".35 .2"/>
    <line x1="${wideL - .6}" x2="${wideL - .6}" y1="0" y2="${wideD}" stroke="#231c15" stroke-width=".05"/>
    <text x="${wideL - .85}" y="${wideD / 2}" text-anchor="middle" font-size=".7" ${mono} transform="rotate(-90 ${wideL - .85} ${wideD / 2})">${fmt(wideD, 1)} mm</text>
    <text x="${mid}" y="${Math.min(wideD + 0.95, H - .25)}" text-anchor="middle" font-size=".75" ${mono}>pocket · ${s.vAngle}°</text>
    <line x1="${vx - half}" x2="${vx + half}" y1="-.8" y2="-.8" stroke="#1c6b66" stroke-width=".07"/>
    <line x1="${vx - half}" x2="${vx - half}" y1="-1.15" y2="-.2" stroke="#1c6b66" stroke-width=".05"/>
    <line x1="${vx + half}" x2="${vx + half}" y1="-1.15" y2="-.2" stroke="#1c6b66" stroke-width=".05"/>
    <text x="${vx}" y="-1.35" text-anchor="middle" font-size=".8" fill="#1c6b66" ${mono}>${fmt(d.minFeatureFine, 1)} mm narrowest</text>
    <line x1="${vx + half + .35}" x2="${vx + half + .35}" y1="${st}" y2="${keepBot}" stroke="#231c15" stroke-width=".05"/>
    <text x="${vx + half + .6}" y="${(st + keepBot) / 2 + .25}" font-size=".7" ${mono}>${fmt(s.minRetained, 1)} kept</text>
    <rect x="0" y="${ly - .55}" width="1.4" height=".7" fill="url(#hatch)" stroke="#a8402a" stroke-width=".04"/>
    <text x="1.9" y="${ly}" font-size=".72" fill="#4a3f33" ${mono}>surfaced away over ${Math.max(1, P.tones.length)} rounds: ${fmt(st)} mm</text>
    <rect x="0" y="${ly + .55}" width="1.4" height=".7" fill="${tone}" stroke="#231c15" stroke-width=".04"/>
    <text x="1.9" y="${ly + 1.1}" font-size=".72" fill="#4a3f33" ${mono}>plug (tone wood)</text>
  </svg>`;
}

// ---------------------------------------------------------------- stage

function renderStageShell() {
  const views: [View, string][] = [["original", "Original"], ["woods", "Woods"], ["inlay", "Inlay"]];
  if (P.step === "fixing" || P.step === "rounds") views.push(["3d", "3D"]);
  else if (view === "3d") view = result ? "inlay" : "original";
  $(".stage")!.innerHTML = `
    <div class="stage-bar">
      <span class="seg" role="group" aria-label="Preview">${views.map(([v, l]) => `<button data-view="${v}" aria-pressed="${v === view}">${l}</button>`).join("")}</span>
      <span class="seg" role="group" aria-label="Zoom"><button data-zoom="fit" aria-pressed="${zoom === "fit"}">Fit</button><button data-zoom="real" aria-pressed="${zoom === "real"}" title="Shown at real physical size">1 : 1 real size</button></span>
      <span class="spacer"></span>
      <button class="btn small" data-act="calibrate" title="Make 1:1 match your screen">Calibrate screen</button>
      <button class="btn small" data-act="png" ${work ? "" : "disabled"} title="Raster image at working resolution">Save PNG</button>
      <button class="btn small" data-act="svg" ${result ? "" : "disabled"} title="Vector outlines of every wood, in millimetres">Save SVG</button>
    </div>
    <div class="stage-scroll"></div>
    <div class="stage-foot"></div>`;
  bindStageScroll();
  renderStage();
}

function renderStage() {
  const scroll = $(".stage-scroll");
  if (!scroll) return;
  $$<HTMLButtonElement>("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
  const png = $<HTMLButtonElement>('[data-act="png"]');
  if (png) png.disabled = !work || view === "3d";
  const svg = $<HTMLButtonElement>('[data-act="svg"]');
  if (svg) svg.disabled = !result || view === "3d";
  if (view === "3d") { render3d(); return; }
  if (viewer) { viewer.dispose(); viewer = null; storyKey = ""; }
  if (!work) {
    scroll.innerHTML = `<div class="stage-empty"><div>${STAR.replace("<svg", '<svg style="color:#e9dfcd"')}
      <h3>No image yet</h3><p>Add artwork in step 1 (Image & size), or drop an image anywhere on this page.</p></div></div>`;
    updateStatus();
    return;
  }
  if (!$("canvas.view", scroll)) {
    scroll.innerHTML = `<div class="stage-grid"><div class="corner">mm</div><canvas class="rx"></canvas><canvas class="ry"></canvas>
      <div class="viewbox"><canvas class="view"></canvas><canvas class="vec" aria-hidden="true"></canvas>
        <svg class="ink" preserveAspectRatio="none" aria-hidden="true"><path class="stroke"/><circle class="cursor" r="0"/></svg>
        <div class="artbox"></div>
        <div class="placer" title="Drag to move · drag a corner to resize"><i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i><span class="pl-dim"></span></div>
      </div></div>`;
    bindPlacer();
  }
  const cv = $<HTMLCanvasElement>("canvas.view", scroll)!;
  cv.width = work.w; cv.height = work.h;
  const ctx = cv.getContext("2d")!;
  if (view === "original" || !result) {
    // Show the board in its base wood, with the image on top.
    const tmp = new OffscreenCanvas(work.w, work.h);
    tmp.getContext("2d")!.putImageData(work.rgba, 0, 0);
    ctx.fillStyle = P.base.color;
    ctx.fillRect(0, 0, work.w, work.h);
    ctx.drawImage(tmp, 0, 0);
  } else {
    ctx.putImageData(view === "woods" ? result.flat : result.inlay, 0, 0);
  }
  layoutStage();
  updateToolCursor();
  updateStatus();
}

function layoutStage() {
  const scroll = $(".stage-scroll");
  const grid = $(".stage-grid");
  if (!scroll || !grid || !work) return;
  const R = 24;
  const scale = currentScale();
  const W = Math.round(work.wMm * scale), H = Math.round(work.hMm * scale);
  grid.style.gridTemplateColumns = `${R}px ${W}px`;
  grid.style.gridTemplateRows = `${R}px ${H}px`;
  grid.style.marginTop = `${Math.max(0, (scroll.clientHeight - H - R - 24) / 2)}px`;
  const vb = $<HTMLElement>(".viewbox", grid)!;
  vb.style.width = W + "px"; vb.style.height = H + "px";
  $(".ink", vb)?.setAttribute("viewBox", `0 0 ${work.wMm} ${work.hMm}`);
  drawRuler($<HTMLCanvasElement>("canvas.rx", grid)!, W, R, scale, true);
  drawRuler($<HTMLCanvasElement>("canvas.ry", grid)!, H, R, scale, false);
  drawVector();
  positionPlacer();
}

// ---- Image placement on a board of fixed size

function placement() {
  return bitmap ? boardLayout(P.settings, ...rotatedSize(bitmap.width, bitmap.height, P.settings.imgRot)) : null;
}

/** Switch to free placement, starting from wherever the image is now. */
function toCustom() {
  const g = placement();
  if (!g || (P.settings.fit === "custom" && P.settings.imgWidthMm > 0)) return;
  Object.assign(P.settings, { fit: "custom", imgX: g.draw.x, imgY: g.draw.y, imgWidthMm: g.draw.w });
  $$<HTMLButtonElement>("[data-fit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.fit === "custom")));
}

function positionPlacer() {
  const placer = $(".placer"), artbox = $(".artbox");
  const g = placement();
  const show = !!(g && work && P.step === "image" && view === "original" && !maskTool);
  if (artbox) artbox.style.display = show && P.settings.marginMm > 0 ? "block" : "none";
  if (placer) placer.style.display = show && P.settings.sizeMode === "board" ? "block" : "none";
  if (!show || !g) return;
  const s = currentScale();
  const box = (el: HTMLElement | null, r: { x: number; y: number; w: number; h: number }) => {
    if (el) Object.assign(el.style, { left: `${r.x * s}px`, top: `${r.y * s}px`, width: `${r.w * s}px`, height: `${r.h * s}px` });
  };
  box(artbox, g.art);
  box(placer, g.draw);
  const dim = $(".pl-dim");
  if (dim) dim.textContent = `${fmt(g.draw.w, 0)} × ${fmt(g.draw.h, 0)} mm`;
}

function syncPlacementFields() {
  const g = placement();
  if (!g) return;
  const vals: Record<string, number> = { imgWidthMm: g.draw.w, imgX: g.draw.x, imgY: g.draw.y };
  $$<HTMLInputElement>("[data-place]").forEach((el) => {
    if (document.activeElement !== el) el.value = fmt(vals[el.dataset.place!], 1);
  });
  $$("[data-live=\"imgHOut\"]").forEach((el) => (el.textContent = `Height ${fmt(g.draw.h, 1)} mm (keeps the image's proportions)`));
}

let liveFrame = 0;
/** Re-draw the original view right away; processing follows after a pause. */
function placementChanged() {
  if (!liveFrame) liveFrame = requestAnimationFrame(() => { liveFrame = 0; prepareWork(); renderStage(); syncPlacementFields(); });
  touch(false);
  reprepare();
}

function bindPlacer() {
  const placer = $(".placer");
  if (!placer) return;
  let d: { h: string; x0: number; y0: number; x: number; y: number; w: number; ar: number; id: number } | null = null;
  placer.addEventListener("pointerdown", (e) => {
    if (!bitmap) return;
    e.stopPropagation();
    e.preventDefault();
    toCustom();
    const s = P.settings;
    d = { h: (e.target as HTMLElement).dataset.h ?? "move", x0: e.clientX, y0: e.clientY, x: s.imgX, y: s.imgY, w: s.imgWidthMm, ar: bitmap.height / bitmap.width, id: e.pointerId };
    placer.setPointerCapture(e.pointerId);
  });
  placer.addEventListener("pointermove", (e) => {
    if (!d || e.pointerId !== d.id) return;
    const sc = currentScale(), dx = (e.clientX - d.x0) / sc, dy = (e.clientY - d.y0) / sc;
    const s = P.settings, h0 = d.w * d.ar;
    if (d.h === "move") { s.imgX = d.x + dx; s.imgY = d.y + dy; }
    else {
      const sx = d.h.includes("e") ? 1 : -1, sy = d.h.includes("s") ? 1 : -1;
      const w = Math.max(5, d.w + (sx * dx + (sy * dy) / d.ar) / 2); // proportional
      const h = w * d.ar;
      s.imgWidthMm = w;
      s.imgX = sx > 0 ? d.x : d.x + d.w - w; // the opposite corner stays put
      s.imgY = sy > 0 ? d.y : d.y + h0 - h;
    }
    positionPlacer();
    placementChanged();
  });
  const end = () => { if (d) { d = null; renderPanel(); } };
  placer.addEventListener("pointerup", end);
  placer.addEventListener("pointercancel", end);
}

// ---- Vector preview: only the visible part is drawn, at screen resolution,
// so borders stay sharp at any zoom.

const tileCache = new Map<string, HTMLCanvasElement>();
const TILE_MM_PER_PX = 0.2;
function grainTile(w: Wood): HTMLCanvasElement {
  const key = `${w.color}|${w.figure}|${w.uid}`;
  let c = tileCache.get(key);
  if (!c) {
    c = document.createElement("canvas");
    c.width = c.height = 640; // 128 mm repeat
    paintSeamlessTile(c, w.color, w.figure, seedFor(w.uid), TILE_MM_PER_PX);
    tileCache.set(key, c);
  }
  return c;
}

let vecFrame = 0;
function requestVector() {
  if (!vecFrame) vecFrame = requestAnimationFrame(() => { vecFrame = 0; drawVector(); });
}

function drawVector() {
  const scroll = $(".stage-scroll"), vb = $(".viewbox"), vec = $<HTMLCanvasElement>("canvas.vec");
  if (!scroll || !vb || !vec || !work) return;
  if (!result || view === "original") { vec.style.display = "none"; return; }
  const sr = scroll.getBoundingClientRect(), br = vb.getBoundingClientRect();
  const x0 = Math.max(sr.left, br.left), y0 = Math.max(sr.top, br.top);
  const x1 = Math.min(sr.right, br.right), y1 = Math.min(sr.bottom, br.bottom);
  if (x1 <= x0 || y1 <= y0) { vec.style.display = "none"; return; }
  const dpr = window.devicePixelRatio || 1, s = currentScale();
  const cw = x1 - x0, ch = y1 - y0;
  Object.assign(vec.style, { display: "block", left: `${x0 - br.left}px`, top: `${y0 - br.top}px`, width: `${cw}px`, height: `${ch}px` });
  vec.width = Math.round(cw * dpr); vec.height = Math.round(ch * dpr);
  const ctx = vec.getContext("2d")!;
  ctx.setTransform(dpr * s, 0, 0, dpr * s, -(x0 - br.left) * dpr, -(y0 - br.top) * dpr); // mm -> device px
  const woods = allWoods();
  const textured = view === "inlay";
  const fill = (i: number) => {
    if (!textured) return woods[i].color;
    const pat = ctx.createPattern(grainTile(woods[i]), "repeat")!;
    pat.setTransform(new DOMMatrix().scale(TILE_MM_PER_PX));
    return pat;
  };
  ctx.fillStyle = fill(0);
  ctx.fillRect(0, 0, work.wMm, work.hMm);
  const px = 1 / s; // one screen pixel, in mm
  // Rounds step: show the board as it is after the selected round.
  const rounds = P.step === "rounds" ? roundPlan() : null;
  const hidden = new Set<number>();
  if (rounds) rounds.shapes.forEach((r, i) => { if (i > selRound) r.woods.forEach((j) => hidden.add(j)); });
  result.outlines.forEach((o, n) => {
    if (hidden.has(o.wood)) return;
    const path = result!.paths[n], f = fill(o.wood);
    // A thin stroke in the wood's own color closes anti-aliasing seams between neighbours.
    ctx.strokeStyle = f; ctx.lineWidth = 0.8 * px; ctx.stroke(path);
    ctx.fillStyle = f; ctx.fill(path, "evenodd");
  });
  if (textured) {
    ctx.strokeStyle = "rgba(30, 20, 12, 0.55)";
    ctx.lineWidth = Math.max(0.9 * px, 0.08); // glue line
    result.paths.forEach((p, n) => { if (!hidden.has(result!.outlines[n].wood)) ctx.stroke(p); });
  }
  if (rounds && rounds.pocketPaths[selRound]) {
    ctx.save();
    ctx.setLineDash([7 * px, 4 * px]);
    ctx.lineWidth = 2.5 * px;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke(rounds.pocketPaths[selRound]);
    ctx.lineDashOffset = 7 * px;
    ctx.strokeStyle = "#1c6b66";
    ctx.stroke(rounds.pocketPaths[selRound]);
    ctx.restore();
  }
}

function exportSvg() {
  if (!result || !work) return;
  const woods = allWoods();
  const W = fmt(work.wMm, 3), H = fmt(work.hMm, 3);
  const groups = result.outlines.map((o) => {
    const d = o.loops.map((l) => loopToSvg(l)).join("");
    return `  <path id="wood-${o.wood}" fill="${woods[o.wood].color}" fill-rule="evenodd" d="${d}"><title>${esc(woods[o.wood].name)}</title></path>`;
  }).join("\n");
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Kundekar: ${esc(P.name)}. Units are millimetres. Base wood: ${esc(woods[0].name)}. -->
<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">
  <rect id="wood-0" width="${W}" height="${H}" fill="${woods[0].color}"><title>${esc(woods[0].name)} (base)</title></rect>
${groups}
</svg>
`;
  download(new Blob([svg], { type: "image/svg+xml" }), fileName(P).replace(".kundekar.json", "-woods.svg"));
}

function fitScale(): number {
  const scroll = $(".stage-scroll");
  if (!scroll || !work) return 1;
  return Math.max(0.05, Math.min((scroll.clientWidth - 24 - 40) / work.wMm, (scroll.clientHeight - 24 - 40) / work.hMm));
}

/** Largest zoom: ~4 screen px per image pixel, and rulers within canvas size limits. */
function maxScale(): number {
  if (!work) return 10;
  const dpr = window.devicePixelRatio || 1;
  return Math.min(work.ppm * 4, 30000 / dpr / Math.max(work.wMm, work.hMm));
}

function currentScale(): number {
  if (zoom === "real") return cssPxPerMm;
  if (zoom === "custom") return customScale;
  return fitScale();
}

function setZoom(z: Zoom, scale?: number) {
  zoom = z;
  if (scale !== undefined) customScale = scale;
  $$<HTMLButtonElement>("[data-zoom]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.zoom === zoom)));
  layoutStage();
  updateStatus();
}

/** Zoom by `factor`, keeping the image point under (clientX, clientY) in place. */
function zoomAt(factor: number, clientX: number, clientY: number) {
  const scroll = $(".stage-scroll"), cv = $<HTMLCanvasElement>("canvas.view");
  if (!scroll || !cv || !work) return;
  const s0 = currentScale();
  const s1 = clamp(s0 * factor, Math.min(fitScale(), cssPxPerMm) * 0.5, maxScale());
  if (Math.abs(s1 - s0) < 1e-6) return;
  const r0 = cv.getBoundingClientRect();
  const mx = (clientX - r0.left) / s0, my = (clientY - r0.top) / s0; // mm under the cursor
  setZoom("custom", s1);
  const r1 = cv.getBoundingClientRect();
  scroll.scrollLeft += r1.left + mx * s1 - clientX;
  scroll.scrollTop += r1.top + my * s1 - clientY;
}

function bindStageScroll() {
  const scroll = $(".stage-scroll");
  if (!scroll) return;
  scroll.addEventListener("wheel", (e) => {
    if (!work || view === "3d") return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY; // lines -> px
    zoomAt(Math.exp(-dy * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  // Drag to pan.
  let drag: { x: number; y: number; sl: number; st: number; id: number } | null = null;
  scroll.addEventListener("pointerdown", (e) => {
    if (!work || (e.button !== 0 && e.button !== 1)) return;
    if (!(e.target as Element).closest(".stage-grid")) return; // leave the scrollbars alone
    if (toolActive() && e.button === 0 && !spaceHeld) return; // the drawing tools own the left button
    drag = { x: e.clientX, y: e.clientY, sl: scroll.scrollLeft, st: scroll.scrollTop, id: e.pointerId };
    scroll.setPointerCapture(e.pointerId);
    scroll.classList.add("panning");
  });
  scroll.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    scroll.scrollLeft = drag.sl - (e.clientX - drag.x);
    scroll.scrollTop = drag.st - (e.clientY - drag.y);
  });
  const end = () => { drag = null; scroll.classList.remove("panning"); };
  scroll.addEventListener("pointerup", end);
  scroll.addEventListener("pointercancel", end);
  scroll.addEventListener("dblclick", () => work && setZoom("fit"));
  scroll.addEventListener("scroll", requestVector, { passive: true });
  bindTools(scroll);
}

// ---- Refine tools on the stage

function clearInk() {
  $(".ink .stroke")?.setAttribute("d", "");
}

function updateToolCursor() {
  const scroll = $(".stage-scroll");
  scroll?.classList.toggle("toolmode", toolActive() && !spaceHeld);
  scroll?.classList.toggle("spacepan", toolActive() && spaceHeld);
  if (P.step !== "refine" || tool !== "brush") $(".ink .cursor")?.setAttribute("r", "0");
}

function bindTools(scroll: HTMLElement) {
  const toMm = (e: PointerEvent) => {
    const r = $(".viewbox")!.getBoundingClientRect(), s = currentScale();
    return [(e.clientX - r.left) / s, (e.clientY - r.top) / s];
  };
  const toUv = (x: number, y: number) => {
    const g = placement()!;
    return [(x - g.draw.x) / g.draw.w, (y - g.draw.y) / g.draw.h];
  };
  let stroke: { pts: number[]; id: number } | null = null; // mm
  const woodColor = () => allWoods().find((w) => w.uid === activeWood)?.color ?? "#000";
  const drawStroke = () => {
    const path = $(".ink .stroke");
    if (!path || !stroke) return;
    const p = stroke.pts;
    let d = `M${p[0]} ${p[1]}`;
    for (let i = 2; i < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`;
    if (P.step === "image") {
      d += "Z";
      const keep = maskTool === "keep";
      Object.assign(path.style, { stroke: keep ? "#1c6b66" : "#a8402a", strokeWidth: "", fill: keep ? "#8fd0c6" : "#f1d9cf", strokeDasharray: "4 3", opacity: "0.55" });
    } else if (tool === "brush") {
      if (p.length === 2) d += `L${p[0] + 0.01} ${p[1]}`;
      Object.assign(path.style, { stroke: woodColor(), strokeWidth: `${brushMm * 2}`, fill: "none", strokeDasharray: "", opacity: "0.85" });
    } else {
      d += "Z";
      Object.assign(path.style, { stroke: "#1c6b66", strokeWidth: "", fill: woodColor(), strokeDasharray: "4 3", opacity: "0.6" });
    }
    path.setAttribute("d", d);
  };
  scroll.addEventListener("pointerdown", (e) => {
    if (!toolActive() || e.button !== 0 || spaceHeld || !work || !bitmap) return;
    if (P.step === "refine" && !result) return;
    if (!(e.target as Element).closest(".viewbox")) return;
    e.preventDefault();
    const [x, y] = toMm(e);
    const [u, v] = toUv(x, y);
    if (P.step === "image") { stroke = { pts: [x, y], id: e.pointerId }; scroll.setPointerCapture(e.pointerId); drawStroke(); return; }
    if (tool === "fill") { pushEdit({ t: "fill", u, v, wood: activeWood }); return; }
    if (tool === "merge") { pushEdit({ t: "merge", u, v }); return; }
    stroke = { pts: [x, y], id: e.pointerId };
    scroll.setPointerCapture(e.pointerId);
    drawStroke();
  });
  scroll.addEventListener("pointermove", (e) => {
    if (!toolActive() || !work) return;
    const [x, y] = toMm(e);
    const cur = $(".ink .cursor");
    if (cur && P.step === "refine" && tool === "brush" && !spaceHeld) {
      cur.setAttribute("cx", String(x)); cur.setAttribute("cy", String(y)); cur.setAttribute("r", String(brushMm));
    }
    if (!stroke || e.pointerId !== stroke.id) return;
    const p = stroke.pts, lx = p[p.length - 2], ly = p[p.length - 1];
    if (Math.hypot(x - lx, y - ly) < 0.25) return;
    p.push(x, y);
    drawStroke();
  });
  const end = (e: PointerEvent) => {
    if (!stroke || e.pointerId !== stroke.id) return;
    const uv: number[] = [];
    for (let i = 0; i < stroke.pts.length; i += 2) uv.push(...toUv(stroke.pts[i], stroke.pts[i + 1]));
    const g = placement()!;
    stroke = null;
    if (P.step === "image") {
      if (uv.length >= 6 && maskTool) { P.maskFixes.push({ mode: maskTool, pts: uv }); sizeChanged(true); } else clearInk();
      return;
    }
    if (tool === "brush") pushEdit({ t: "brush", pts: uv, r: brushMm / g.draw.w, wood: activeWood });
    else if (uv.length >= 6) pushEdit({ t: "lasso", pts: uv, wood: activeWood });
    else clearInk();
    stroke = null;
  };
  scroll.addEventListener("pointerup", end);
  scroll.addEventListener("pointercancel", end);
  scroll.addEventListener("pointerleave", () => $(".ink .cursor")?.setAttribute("r", "0"));
}

function drawRuler(c: HTMLCanvasElement, len: number, thick: number, scale: number, horiz: boolean) {
  const dpr = window.devicePixelRatio || 1;
  const cw = horiz ? len : thick, ch = horiz ? thick : len;
  c.width = Math.round(cw * dpr); c.height = Math.round(ch * dpr);
  c.style.width = cw + "px"; c.style.height = ch + "px";
  const ctx = c.getContext("2d")!;
  ctx.scale(dpr, dpr);
  const minor = [1, 2, 5, 10, 20, 50, 100].find((s) => s * scale >= 5) ?? 100;
  const major = [10, 50, 100, 200, 500, 1000].find((s) => s * scale >= 55 && s % minor === 0) ?? 1000;
  const mm = len / scale;
  ctx.strokeStyle = "#8d7d66"; ctx.fillStyle = "#b5a68e"; ctx.lineWidth = 1;
  ctx.font = "9px 'IBM Plex Mono', monospace";
  ctx.beginPath();
  for (let v = 0; v <= mm + 1e-6; v += minor) {
    const p = Math.round(v * scale) + 0.5;
    const isMajor = Math.abs(v % major) < 1e-6;
    const isMid = !isMajor && Math.abs(v % (major / 2)) < 1e-6;
    const t = isMajor ? thick * 0.7 : isMid ? thick * 0.45 : thick * 0.25;
    if (horiz) { ctx.moveTo(p, thick); ctx.lineTo(p, thick - t); } else { ctx.moveTo(thick, p); ctx.lineTo(thick - t, p); }
    if (isMajor && v > 0) {
      if (horiz) ctx.fillText(String(Math.round(v)), p + 2, 9);
      else { ctx.save(); ctx.translate(9, p - 2); ctx.rotate(-Math.PI / 2); ctx.fillText(String(Math.round(v)), 0, 0); ctx.restore(); }
    }
  }
  ctx.stroke();
}

function updateStatus() {
  const f = $(".stage-foot");
  if (!f) return;
  if (!work) { f.innerHTML = `<span>No image</span>`; return; }
  f.innerHTML = `<span>${fmt(work.wMm, 0)} × ${fmt(work.hMm, 0)} mm</span>
    <span>${work.w} × ${work.h} px · ${fmt(work.ppm, 2)} px/mm</span>
    <span>${zoom === "real" ? `1:1 real size` : zoom === "fit" ? "fit to window" : `${Math.round((100 * customScale) / cssPxPerMm)}% of real size`} · wheel to zoom, drag to pan, double-click to fit</span>
    ${busy ? `<span class="busy">processing</span>` : result ? `<span>processed in ${fmt(result.ms / 1000, 1)} s</span>` : ""}`;
}

// ---------------------------------------------------------------- dialogs

async function openProjects() {
  const list = await store.list();
  const dlg = document.createElement("dialog");
  const rows = list.map((p) => `<li class="${p.id === P.id ? "current" : ""}">
      <span class="pn">${esc(p.name)}</span>
      <span class="pa">${p.id === P.id ? `<span class="muted mono" style="font-size:11px;align-self:center">open</span>` : `<button class="btn small" data-open="${p.id}">Open</button>`}
        <button class="btn small ghost danger" data-del="${p.id}" aria-label="Delete ${esc(p.name)}">Delete</button></span>
      <span class="pm">Step: ${esc(STEPS.find((s) => s.id === p.step)?.title ?? p.step)} · ${p.tones.length + 1} woods · edited ${new Date(p.updated).toLocaleString()}</span>
    </li>`).join("");
  dlg.innerHTML = `<div class="dlg-head"><h2>Projects</h2><button class="btn ghost small" data-close>Close</button></div>
    <div class="dlg-body"><p class="muted" style="margin-top:0">Projects are saved in this browser automatically. Use <b>Export</b> for a backup file or to move a project to another computer.</p>
      <ul class="plist">${rows}</ul></div>
    <div class="dlg-foot"><button class="btn primary" data-new>New project</button></div>`;
  document.body.append(dlg);
  dlg.showModal();
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    if (t === dlg || t.closest("[data-close]")) dlg.close();
    const open = t.closest<HTMLElement>("[data-open]")?.dataset.open;
    if (open) { const p = await store.get(open); if (p) { await save(); dlg.close(); await loadProject(p); } }
    const del = t.closest<HTMLElement>("[data-del]")?.dataset.del;
    if (del) {
      const btn = t.closest<HTMLButtonElement>("[data-del]")!;
      if (!btn.dataset.armed) {
        // Two-step delete: first click arms the button.
        btn.dataset.armed = "1";
        btn.textContent = "Click again to delete";
        btn.classList.remove("ghost");
        setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = "Delete"; btn.classList.add("ghost"); } }, 4000);
        return;
      }
      await store.remove(del);
      dlg.close();
      if (del === P.id) {
        const rest = await store.list();
        await loadProject(rest[0] ?? newProject());
        if (!rest.length) await save();
      }
      openProjects();
    }
    if (t.closest("[data-new]")) {
      await save();
      dlg.close();
      await loadProject(newProject());
      await save();
      toast("New project started");
    }
  });
}

function openCalibrate() {
  const dlg = document.createElement("dialog");
  const W = 85.6, H = 53.98;
  dlg.innerHTML = `<div class="dlg-head"><h2>Calibrate 1 : 1</h2><button class="btn ghost small" data-close>Close</button></div>
    <div class="dlg-body"><p style="margin-top:0">Hold a bank card (85.6 × 54 mm) against the screen and drag the slider until the outline matches its edges.
      Then <b>1 : 1 real size</b> shows the inlay at its true size on this screen.</p>
      <div class="card-cal"></div>
      <input type="range" min="2" max="8" step="0.01" value="${cssPxPerMm}" aria-label="Screen pixels per millimetre" />
      <p class="mono muted" data-out></p></div>
    <div class="dlg-foot"><button class="btn ghost" data-reset>Reset</button><button class="btn primary" data-save>Save</button></div>`;
  document.body.append(dlg);
  const card = $(".card-cal", dlg)!, range = $<HTMLInputElement>("input", dlg)!, out = $("[data-out]", dlg)!;
  const apply = (v: number) => {
    card.style.width = W * v + "px"; card.style.height = H * v + "px";
    out.textContent = `${v.toFixed(2)} screen px per mm`;
  };
  apply(cssPxPerMm);
  range.oninput = () => apply(Number(range.value));
  dlg.showModal();
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t === dlg || t.closest("[data-close]")) dlg.close();
    if (t.closest("[data-reset]")) { range.value = String(96 / 25.4); apply(96 / 25.4); }
    if (t.closest("[data-save]")) {
      cssPxPerMm = Number(range.value);
      localStorage.setItem(CAL_KEY, String(cssPxPerMm));
      dlg.close();
      layoutStage(); updateStatus();
      toast("Screen calibrated");
    }
  });
}

// ---------------------------------------------------------------- events

function bindShell() {
  $<HTMLInputElement>("#pname")!.addEventListener("input", (e) => {
    P.name = (e.target as HTMLInputElement).value.trim() || "Untitled inlay";
    touch(false);
  });
  $(".mast-actions")!.addEventListener("click", async (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "projects") openProjects();
    if (act === "export") { download(await exportProject(P), fileName(P)); toast("Project exported"); }
    if (act === "import") $<HTMLInputElement>("#importFile")!.click();
  });
  $<HTMLInputElement>("#importFile")!.addEventListener("change", async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    try {
      const p = await importProject(f);
      await save();
      await loadProject(p);
      await save();
      toast(`Imported "${p.name}"`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not import that file.");
    }
  });
  $(".rail")!.addEventListener("click", (e) => {
    const id = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-goto]")?.dataset.goto;
    if (id) goTo(id);
  });
  $(".foot")!.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "back") goTo(STEPS[Math.max(0, stepIndex() - 1)].id);
    if (act === "next") next();
  });
  $(".stage")!.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const v = t.closest<HTMLElement>("[data-view]")?.dataset.view as View | undefined;
    if (v) { view = v; renderStage(); }
    const s3m = t.closest<HTMLElement>("[data-s3mode]")?.dataset.s3mode as "base" | "thin" | "kit" | undefined;
    if (s3m) { fix3d = s3m; render3d(); return; }
    const simb = t.closest<HTMLButtonElement>("[data-sim]");
    if (simb && viewer) {
      if (stopIfBusy(simb)) return;
      const info = viewer.simInfo();
      if (simb.dataset.sim === "stop") viewer.sim(null);
      else if (!info) loadSim(simb);
      else if (info.playing) viewer.simPause();
      else viewer.simPlay();
      return;
    }
    const sps = t.closest<HTMLElement>("[data-simspeed]")?.dataset.simspeed;
    if (sps) { simSpeedSel = Number(sps); viewer?.simSpeed(simSpeedSel); $$("[data-simspeed]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.simspeed === sps))); return; }
    const s3s = t.closest<HTMLElement>("[data-s3sheet]")?.dataset.s3sheet;
    if (s3s !== undefined) { s3sheet = Number(s3s); render3d(); return; }
    const s3 = t.closest<HTMLElement>("[data-s3]")?.dataset.s3;
    if (s3 && viewer) {
      if (s3 === "play") { if (viewer.playing()) viewer.pause(); else viewer.play(); }
      else viewer.goto(Number(s3), true);
      updateS3Bar();
    }
    const z = t.closest<HTMLElement>("[data-zoom]")?.dataset.zoom as Zoom | undefined;
    if (z) setZoom(z);
    const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "calibrate") openCalibrate();
    if (act === "svg") exportSvg();
    if (act === "png") {
      $<HTMLCanvasElement>("canvas.view")?.toBlob((b) => b && download(b, fileName(P).replace(".kundekar.json", `-${view}.png`)));
    }
  });
}

function refreshAfterWoodChange(rerender: boolean) {
  // A result computed for a different number of woods can't be drawn any more.
  if (result && result.res.stats.length !== allWoods().length) { result = null; renderStage(); }
  touch(true);
  if (rerender) renderPanel(); else refreshLive();
}

function bindPanel() {
  const panel = $(".panel")!;
  $$<HTMLCanvasElement>("canvas[data-swatch]", panel).forEach((c) => {
    const w = allWoods().find((x) => x.uid === c.dataset.swatch);
    if (w) paintSwatch(c, w.color, w.figure, seedFor(w.uid), 0.5);
  });

  panel.onkeydown = (e) => {
    const h = (e.target as HTMLElement).closest?.<HTMLElement>(".sec > h3");
    if (h && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleSection(h); }
  };
  panel.onclick = (e) => {
    const t = e.target as HTMLElement;
    const sh = t.closest<HTMLElement>(".sec > h3");
    if (sh && !t.closest("button, input, a")) { toggleSection(sh); return; }
    const rd = t.closest<HTMLElement>("[data-round]")?.dataset.round;
    if (rd !== undefined) { selRound = Number(rd); renderPanel(); drawVector(); return; }
    const dl = t.closest<HTMLElement>("[data-dl]")?.dataset.dl;
    if (dl) { downloadRoundFile(dl); return; }
    const nc = t.closest<HTMLElement>("[data-nc]")?.dataset.nc;
    if (nc === "piece") { const b = t.closest<HTMLButtonElement>("[data-nc]")!; if (!stopIfBusy(b)) downloadPiece(b); return; }
    if (nc) { const b = t.closest<HTMLButtonElement>("[data-nc]")!; if (!stopIfBusy(b)) downloadGcode(nc, b); return; }
    const fxp = t.closest<HTMLElement>("[data-fx]")?.dataset.fx as PartId | undefined;
    if (fxp) { downloadFixture(fxp, t.closest<HTMLButtonElement>("[data-fx]")!); return; }
    if (t.closest("[data-fxone]")) {
      if (oneSheet) { oneSheet = null; nestWorker?.terminate(); nestWorker = null; if (nest) nest.running = false; }
      else { oneSheet = { until: Date.now() + 120000 }; startNest(6000); }
      $$('[data-live="fxsheet"]').forEach((el) => (el.innerHTML = fixingLive().sheet));
      return;
    }
    if (t.closest("[data-fxnest]")) { startNest(10000); $$('[data-live="fxsheet"]').forEach((el) => (el.innerHTML = fixingLive().sheet)); return; }
    const fxa = t.closest<HTMLElement>("[data-fxadd]")?.dataset.fxadd as PartId | undefined;
    if (fxa) {
      const size = sizeOf(fxa, fxSettings()), list = kitEntries();
      const same = list.find((e) => e.id === fxa && sameSize(sizeNow(e, fxSettings()), sizeNow({ uid: "", id: fxa, size, count: 1 }, fxSettings())));
      if (same) same.count++; else list.push({ uid: newUid(), id: fxa, size, count: 1 });
      touch(false); renderPanel();
      toast(`${PART_NAMES[fxa]} (${sizeLabel(fxa, size)}) added to the set`);
      return;
    }
    const kst = t.closest<HTMLElement>("[data-kitstep]")?.dataset.kitstep;
    if (kst) {
      const [uid, d] = kst.split(":"), e = kitEntries().find((x) => x.uid === uid);
      if (e) { e.count = clamp(e.count + Number(d), 1, 50); touch(false); renderPanel(); }
      return;
    }
    const kdel = t.closest<HTMLElement>("[data-kitdel]")?.dataset.kitdel;
    if (kdel) {
      const list = kitEntries(), i = list.findIndex((x) => x.uid === kdel);
      if (i >= 0) {
        const [gone] = list.splice(i, 1);
        touch(false); renderPanel();
        toast(`${PART_NAMES[gone.id]} removed from the set`, { label: "Undo", run: () => { kitEntries().splice(i, 0, gone); touch(false); renderPanel(); } });
      }
      return;
    }
    if (t.closest("[data-fxset]")) { const b = t.closest<HTMLButtonElement>("[data-fxset]")!; if (!stopIfBusy(b)) downloadFixture("set", b); return; }
    const fxs = t.closest<HTMLElement>("[data-fxsvg]")?.dataset.fxsvg as PartId | undefined;
    if (fxs) { downloadFixtureSvg(fxs); return; }
    const fxb = t.closest<HTMLElement>("[data-fxbolt]")?.dataset.fxbolt;
    if (fxb) { P.settings.fxBolt = Number(fxb); touch(false); renderPanel(); return; }
    const zm = t.closest<HTMLElement>("[data-zero]")?.dataset.zero;
    if (zm !== undefined) { P.settings.zeroMode = Number(zm); touch(false); renderPanel(); return; }
    const thinStop = t.closest<HTMLElement>("[data-fxthin]")?.dataset.fxthin;
    if (thinStop) {
      const size = { ...sizeOf("corner", fxSettings()), thick: Number(thinStop) }, list = kitEntries();
      const same = list.find((e) => e.id === "corner" && sameSize(sizeNow(e, fxSettings()), sizeNow({ uid: "", id: "corner", size, count: 1 }, fxSettings())));
      if (!same) list.push({ uid: newUid(), id: "corner", size, count: 1 });
      touch(false); renderPanel();
      toast(`A ${thinStop} mm corner stop is in the set`);
      return;
    }
    const fxh = t.closest<HTMLElement>("[data-fxhold]")?.dataset.fxhold;
    if (fxh !== undefined) { P.settings.fxHold = Number(fxh); touch(false); renderPanel(); return; }
    const fxst = t.closest<HTMLElement>("[data-fxstock]")?.dataset.fxstock;
    if (fxst !== undefined) { P.settings.fxStock = Number(fxst); touch(false); renderPanel(); return; }
    const fxw = t.closest<HTMLElement>("[data-fxwasher]")?.dataset.fxwasher;
    if (fxw !== undefined) { P.settings.fxWasher = Number(fxw); touch(false); renderPanel(); return; }
    const fxz = t.closest<HTMLElement>("[data-fxsize]")?.dataset.fxsize;
    if (fxz) {
      const [id, k] = fxz.split(":") as [PartId, "S" | "M" | "L"];
      for (const [key, v] of Object.entries(SIZES[id][k])) { const mk = FX_KEYS[key as keyof FixtureSettings]; if (mk) P.settings[mk] = v as number; }
      touch(false); renderPanel(); return;
    }
    if (t.closest("[data-s3kit]")) { fix3d = "kit"; s3sheet = 0; view = "3d"; renderStageShell(); setTimeout(() => viewer?.goto(0, true), 400); return; }
    if (t.closest("[data-s3thin]")) { fix3d = "thin"; view = "3d"; renderStageShell(); setTimeout(() => viewer?.goto(0, true), 400); return; }
    const figb = t.closest<HTMLElement>("[data-fig]");
    if (figb) { openFigure(figb); return; }
    const mt = t.closest<HTMLElement>("[data-masktool]")?.dataset.masktool as "keep" | "cut" | undefined;
    if (mt) { maskTool = maskTool === mt ? null : mt; view = "original"; renderPanel(); renderStage(); return; }
    const tl = t.closest<HTMLElement>("[data-tool]")?.dataset.tool as Tool | undefined;
    if (tl) { tool = tl; renderPanel(); updateToolCursor(); return; }
    const pick = t.closest<HTMLElement>("[data-pick-wood]")?.dataset.pickWood;
    if (pick) { activeWood = pick; renderPanel(); return; }
    const kit = t.closest<HTMLElement>("[data-kit]")?.dataset.kit;
    if (kit) {
      const k = WOOD_KITS.find((x) => x.id === kit)!;
      const before = { base: P.base, tones: P.tones };
      const { base, tones } = woodsFromKit(k);
      P.base = base; P.tones = tones;
      P.log.push({ t: Date.now(), text: `Kit: ${k.name}` });
      refreshAfterWoodChange(true);
      toast(`"${k.name}" applied`, {
        label: "Undo",
        run: () => { P.base = before.base; P.tones = before.tones; refreshAfterWoodChange(true); },
      });
      return;
    }
    const preset = t.closest<HTMLElement>("[data-preset]")?.dataset.preset;
    if (preset) {
      const p = SIZE_PRESETS[Number(preset)];
      P.settings.widthMm = p.widthMm;
      if (P.settings.sizeMode === "board") P.settings.heightMm = p.heightMm;
      sizeChanged(true);
      return;
    }
    const flavor = t.closest<HTMLElement>("[data-flavor]")?.dataset.flavor as "mach3" | "generic" | undefined;
    if (flavor) { P.settings.flavor = flavor; touch(false); renderPanel(); return; }
    const match = t.closest<HTMLElement>("[data-match]")?.dataset.match;
    if (match !== undefined) { P.settings.colorWeight = Number(match); touch(true); renderPanel(); return; }
    const mode = t.closest<HTMLElement>("[data-sizemode]")?.dataset.sizemode as SizeMode | undefined;
    if (mode) { P.settings.sizeMode = mode; sizeChanged(true); return; }
    const fit = t.closest<HTMLElement>("[data-fit]")?.dataset.fit as FitMode | undefined;
    if (fit) {
      if (fit === "custom") toCustom(); else P.settings.fit = fit;
      sizeChanged(true);
      return;
    }
    const angle = t.closest<HTMLElement>("[data-angle]")?.dataset.angle;
    const s3go = t.closest<HTMLElement>("[data-s3go]")?.dataset.s3go;
    if (s3go !== undefined) { if (s3go) showS3Step(s3go); return; }
    const pc = t.closest<HTMLElement>("[data-plugcut]")?.dataset.plugcut;
    if (pc !== undefined) { P.settings.plugCut = Number(pc); touch(false); renderPanel(); return; }
    const tcb = t.closest<HTMLElement>("[data-toolchange]")?.dataset.toolchange;
    if (tcb !== undefined) { P.settings.toolChange = Number(tcb); touch(false); renderPanel(); return; }
    const tlb = t.closest<HTMLElement>("[data-toollen]")?.dataset.toollen;
    if (tlb !== undefined) { P.settings.toolLen = Number(tlb); touch(false); renderPanel(); return; }
    const csb = t.closest<HTMLElement>("[data-cutshape]")?.dataset.cutshape;
    if (csb !== undefined) { P.settings.cutShape = Number(csb); touch(false); renderPanel(); return; }
    const sz = t.closest<HTMLElement>("[data-surfzero]")?.dataset.surfzero;
    if (sz !== undefined) { P.settings.surfZero = Number(sz); touch(false); renderPanel(); return; }
    const rot = t.closest<HTMLElement>("[data-rot]")?.dataset.rot;
    if (rot !== undefined) { turnImage(rot === "0" ? 0 : P.settings.imgRot + Number(rot)); return; }
    const orient = t.closest<HTMLElement>("[data-orient]")?.dataset.orient;
    if (orient) {
      const s = P.settings, want = orient === "portrait";
      if ((s.widthMm < s.heightMm) === want) return;
      if (s.sizeMode === "board") { [s.widthMm, s.heightMm] = [s.heightMm, s.widthMm]; sizeChanged(true); }
      else turnImage(s.imgRot + 90); // the board follows the image: turn both
      return;
    }
    const pf = t.closest<HTMLElement>("[data-preset-feed]")?.dataset.presetFeed;
    if (pf !== undefined) { applyFeedPreset(Number(pf)); return; }
    if (angle) { setSetting("vAngle", Number(angle)); renderPanel(); return; }

    const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (!act) return;
    if (act === "pick") { $<HTMLInputElement>("#imageFile")?.click(); return; }
    if (act === "undo") { undoEdit(); return; }
    if (act === "undoMaskFix") { undoMaskFix(); return; }
    if (act === "redo") { redoEdit(); return; }
    if (act === "clearEdits") {
      const btn = t.closest<HTMLButtonElement>("[data-act]")!;
      if (!btn.dataset.armed) {
        btn.dataset.armed = "1"; btn.textContent = "Click again to clear all";
        setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = "Clear all edits"; } }, 4000);
        return;
      }
      redo = [...P.edits].reverse();
      P.edits = [];
      touch(false); scheduleProcess(0); renderPanel();
      toast("All edits cleared", { label: "Undo", run: () => { P.edits = [...redo].reverse(); redo = []; touch(false); scheduleProcess(0); renderPanel(); } });
      return;
    }
    if (act === "removeBg") { runRemoveBackground(); return; }
    if (act === "toneReset") { P.toneChoices = []; touch(true); renderPanel(); return; }
    if (act === "dropMask") {
      P.mask = null; P.maskOn = false;
      prepareImage().then(() => sizeChanged(true));
      return;
    }
    if (act === "centerImg") {
      toCustom();
      const g = placement();
      if (g) { P.settings.imgX = (g.wMm - g.draw.w) / 2; P.settings.imgY = (g.hMm - g.draw.h) / 2; }
      placementChanged();
      renderPanel();
      return;
    }
    if (act === "clearImage") {
      P.image = null; P.imageName = null; result = null;
      forgetImageWork();
      prepareImage().then(() => { touch(true); renderAll(); });
      return;
    }
    if (act === "addTone") {
      const used = new Set(allWoods().map((w) => w.presetId));
      const pick = WOOD_PRESETS.find((p) => !used.has(p.id)) ?? WOOD_PRESETS[0];
      P.tones.push(woodFromPreset(pick.id, TONE_THICKNESS));
      refreshAfterWoodChange(true);
      return;
    }
    const uid = t.closest<HTMLElement>("[data-uid]")?.dataset.uid;
    const i = P.tones.findIndex((w) => w.uid === uid);
    if (act === "remove" && i >= 0) {
      if (P.tones.length <= 1) { toast("Keep at least one tone wood."); return; }
      P.tones.splice(i, 1);
      refreshAfterWoodChange(true);
    }
    if (act === "mkbase" && i >= 0) {
      const old = P.base;
      P.base = { ...P.tones[i], thickness: old.thickness };
      P.tones[i] = { ...old, thickness: P.tones[i].thickness };
      refreshAfterWoodChange(true);
    }
  };

  panel.onchange = (e) => {
    const t = e.target as HTMLInputElement;
    // kit numbers: redraw the panel once the value is committed (size buttons)
    if (t.dataset.set?.startsWith("fx") && P.step === "fixing") { clearTimeout(liveTimer); renderPanel(); return; }
    if (t.dataset.tone !== undefined) {
      const tone = imgTones[Number(t.dataset.tone)];
      if (tone) {
        const near = (c: { lab: number[] }) => (c.lab[0] - tone.lab[0]) ** 2 + 2 * ((c.lab[1] - tone.lab[1]) ** 2 + (c.lab[2] - tone.lab[2]) ** 2) < 144;
        P.toneChoices = [...(P.toneChoices ?? []).filter((c) => !near(c)), { lab: [...tone.lab] as [number, number, number], uid: t.value }];
        touch(true);
      }
      return;
    }
    if (t.dataset.kitcount) {
      const e = kitEntries().find((x) => x.uid === t.dataset.kitcount);
      if (e) { e.count = clamp(Math.round(Number(t.value) || 1), 1, 50); touch(false); renderPanel(); }
      return;
    }
    if (t.dataset.task) {
      const key = t.dataset.task;
      if (t.checked) { P.done[key] = Date.now(); P.log.push({ t: Date.now(), text: `Done: ${key}` }); }
      else delete P.done[key];
      touch(false);
      const plan = roundPlan();
      if (plan && t.checked) {
        const i = Number(key.slice(1, key.indexOf(":")));
        if (roundTasks(i, plan.shapes[i]).every((k) => P.done[k])) {
          toast(i + 1 < plan.shapes.length ? `Round ${i + 1} complete. On to round ${i + 2}.` : "Last round complete: the inlay is finished!");
          selRound = firstOpenRound(plan.shapes);
          drawVector();
        }
      }
      renderPanel();
      return;
    }
    if (t.dataset.act === "millOn") { P.settings.millOn = t.checked ? 1 : 0; touch(false); renderPanel(); return; }
    if (t.dataset.act === "bigStock") { P.settings.bigStock = t.checked ? 1 : 0; touch(false); renderPanel(); refreshLive(); return; }
    if (t.dataset.act === "surfComp") { P.settings.surfComp = t.checked ? 1 : 0; touch(true); renderPanel(); return; }
    if (t.dataset.act === "maskOn") {
      P.maskOn = t.checked;
      sizeChanged(false);
      return;
    }
    if (t.id === "imageFile") {
      const f = t.files?.[0];
      if (f) setImage(f, f.name);
      return;
    }
    const wood = woodFor(t);
    if (!wood) return;
    if (t.dataset.act === "preset") {
      const p = presetById(t.value);
      if (p) Object.assign(wood, { presetId: p.id, name: p.name, color: p.color, figure: p.figure });
      else Object.assign(wood, { presetId: null, name: wood.name.startsWith("Custom") ? wood.name : `Custom (${wood.name})` });
      refreshAfterWoodChange(true);
    }
    if (t.dataset.act === "color") refreshAfterWoodChange(true);
  };

  panel.oninput = (e) => {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute("data-brush")) {
      brushMm = Number(t.value);
      const o = t.closest(".field")?.querySelector("output");
      if (o) o.textContent = `${fmt(brushMm * 2, 1)} mm`;
      return;
    }
    const place = t.dataset.place as "imgWidthMm" | "imgX" | "imgY" | undefined;
    if (place) {
      const v = Number(t.value);
      if (t.value === "" || !Number.isFinite(v)) return;
      toCustom();
      const s = P.settings;
      if (place === "imgWidthMm") {
        const g = placement()!;
        const cx = g.draw.x + g.draw.w / 2, cy = g.draw.y + g.draw.h / 2, ar = g.draw.h / g.draw.w;
        s.imgWidthMm = clamp(v, 5, 5000);
        s.imgX = cx - s.imgWidthMm / 2; s.imgY = cy - (s.imgWidthMm * ar) / 2; // resize around the centre
      } else s[place] = clamp(v, -5000, 5000);
      placementChanged();
      return;
    }
    const key = t.dataset.set as NumericSetting | undefined;
    if (key) {
      const v = Number(t.value);
      if (t.value === "" || !Number.isFinite(v)) return;
      setSetting(key, v);
      if (key === "vAngle") $$<HTMLButtonElement>("[data-angle]", panel).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.angle) === v)));
      return;
    }
    const wood = woodFor(t);
    if (!wood) return;
    if (t.dataset.act === "thick") {
      const v = Number(t.value);
      if (!Number.isFinite(v) || v <= 0) return;
      wood.thickness = clamp(v, 0.5, 60);
      const bar = t.closest(".row")?.querySelector<HTMLElement>(".profile i");
      if (bar) bar.style.height = clamp(wood.thickness * 1.6, 2, 22) + "px";
      touch(false);
      refreshLive();
    }
    if (t.dataset.act === "name") { wood.name = t.value.trim() || "Custom wood"; touch(false); }
    if (t.dataset.act === "color") {
      wood.color = t.value;
      if (wood.presetId) { wood.name = `Custom (${wood.name})`; wood.presetId = null; }
      const c = $<HTMLCanvasElement>(`canvas[data-swatch="${wood.uid}"]`, panel);
      if (c) paintSwatch(c, wood.color, wood.figure, seedFor(wood.uid), 0.5);
      touch(true);
    }
  };
}

function woodFor(el: HTMLElement): Wood | undefined {
  const uid = el.closest<HTMLElement>("[data-uid]")?.dataset.uid;
  return uid ? allWoods().find((w) => w.uid === uid) : undefined;
}

const reprepare = debounce(() => {
  jobId++; // a job still running was for the old size: ignore its result
  prepareWork();
  result = null;
  renderStage();
  clearInk();
  refreshLive();
  scheduleProcess(0);
}, 250);

async function runRemoveBackground() {
  if (!P.image || aiStatus) return;
  const status = (text: string) => { aiStatus = text; $$('[data-live="aiStatus"]').forEach((el) => (el.textContent = text)); };
  status("Starting…");
  if (P.step === "image") renderPanel();
  try {
    P.mask = await removeBackground(P.image, status);
    P.maskOn = true;
    P.log.push({ t: Date.now(), text: "Background removed (AI)" });
    aiStatus = "";
    await prepareImage();
    sizeChanged(P.step === "image");
    toast("Background removed. Untick the box to bring it back.");
  } catch (err) {
    aiStatus = "";
    if (P.step === "image") renderPanel();
    toast("Background removal failed: " + (err instanceof Error ? err.message : String(err)));
  }
}

/** The angle controls follow the angle. */
function syncRot() {
  const a = P.settings.imgRot;
  $$('[data-live="rotOut"]').forEach((o) => (o.textContent = `${fmt(a, 1)}°`));
  $$<HTMLInputElement>('[data-set="imgRot"]').forEach((el) => { if (document.activeElement !== el) el.value = String(a); });
}
function turnImage(to: number) {
  P.settings.imgRot = normAngle(to);
  syncRot();
  sizeChanged(true);
}

function sizeChanged(rerender: boolean) {
  touch(false);
  if (rerender) renderPanel();
  reprepare();
}

/** Settings that only go into the G-code files: changing them doesn't redo the image work. */
const NO_REPROCESS = new Set<string>([...FEED_KEYS, "vDia", "vTip", "vFlutes", "vShank", "millFlutes", "millLen", "millShank", "surfFlutes", "surfShank", "feedPreset", "rpm", "vRpm", "millRpm", "surfRpm", "fxRpm", "vStep", "surfDia", "toolChange", "toolLen", "tMill", "tV", "tSurf", "tKit", "plugBand", "bigStock", "stockW", "stockH", "pieceX", "pieceY", "cutShape", "cutRadius", "cutBand"]);

/** Set the feeds and depths per pass from the bits, at a preset; the fields on the page follow. */
function applyFeedPreset(k: number, save = true) {
  const f = presetFeeds(P.settings, k);
  P.settings.feedPreset = k;
  for (const key of FEED_KEYS) {
    P.settings[key] = f[key];
    const el = $<HTMLInputElement>(`#f-${key}`);
    if (el && document.activeElement !== el) el.value = String(f[key]);
  }
  $$("[data-preset-feed]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.presetFeed) === k)));
  const r = $('[data-live="chips"]');
  if (r) r.innerHTML = chipReadout();
  if (save) { touch(false); refreshLive(); }
}
/** Bolt head plus washer standing on the kit's sheet when it is held at its edges, and 3 mm to spare. */
const washerClear = () => { const b = BOLTS[P.settings.fxBolt]; return Math.ceil(b.headH + Math.max(2, b.washerT) + 3); };
/** Safe height for the kit's files: over the washers that hold the sheet, whatever the projects use. */
const kitSafeZ = () => (P.settings.fxHold ? Math.max(P.settings.safeZ, washerClear()) : P.settings.safeZ);

/** Each tool's spindle speed, for the G-code. */
const rpms = () => ({ v: P.settings.vRpm, mill: P.settings.millRpm, surf: P.settings.surfRpm, kit: P.settings.fxRpm });

/** What each bit takes per tooth at the current feeds. */
function chipReadout(): string {
  const s = P.settings, per = (feed: number, fl: number, rpm: number) => feed / (rpm * Math.max(1, fl));
  const row = (name: string, feed: number, fl: number, rpm: number) => `<dt>${name}</dt><dd>${fmt(feed, 0)} mm/min at ${fmt(rpm, 0)} rpm · ${fmt(per(feed, fl, rpm), 3)} mm per tooth</dd>`;
  return row("V-bit", s.vFeed, s.vFlutes, s.vRpm) + (s.millOn ? row("End mill", s.millFeed, s.millFlutes, s.millRpm) : "") + row("Surfacing bit", s.surfFeed, s.surfFlutes, s.surfRpm);
}

let liveTimer = 0;
function setSetting(key: NumericSetting, v: number) {
  const limits: Record<NumericSetting, [number, number]> = {
    widthMm: [20, 2000], heightMm: [20, 2000], marginMm: [0, 200], imgX: [-5000, 5000], imgY: [-5000, 5000], imgWidthMm: [5, 5000], vAngle: [10, 150], pocketDepth: [0.2, 10], glueGap: [0, 3],
    surfacePerRound: [0, 2], minRetained: [0.05, 5], minLineMm: [0, 10], minAreaMm2: [0, 100], colorWeight: [0, 1], smoothing: [0, 1], cureHours: [0.5, 168],
    vFeed: [50, 10000], vPlunge: [20, 5000], vStep: [0.05, 1], rpm: [1000, 60000], vRpm: [1000, 60000], millRpm: [1000, 60000], surfRpm: [1000, 60000], fxRpm: [1000, 60000], millOn: [0, 1], millDia: [0.5, 25],
    millFeed: [50, 10000], millPlunge: [20, 5000], millStepdown: [0.1, 10], millStepover: [10, 90], surfDia: [3, 80],
    surfFeed: [50, 10000], surfStepdown: [0.05, 5], surfStepover: [10, 90], safeZ: [1, 100],
    imgRot: [-180, 180], surfZero: [0, 1], bigStock: [0, 1], stockW: [20, 5000], stockH: [20, 5000], pieceX: [0, 2000], pieceY: [0, 2000], cutShape: [0, 2], cutRadius: [0, 500], cutBand: [1, 50], toolChange: [0, 2], toolLen: [0, 2], tMill: [0, 999], tV: [0, 999], tSurf: [0, 999], tKit: [0, 999], plugCut: [0, 1], plugBand: [1, 10], vDia: [1, 50], vTip: [0, 5], vFlutes: [1, 6], vShank: [1, 20], millFlutes: [1, 6], millLen: [1, 80], millShank: [1, 20], surfFlutes: [1, 8], surfShank: [1, 20], feedPreset: [-1, 2],
    fxThick: [3, 40], fxPitch: [20, 200], fxBolt: [5, 8], fxTool: [1, 12], fxFeed: [50, 10000], fxPlunge: [20, 5000], fxStepdown: [0.2, 10], fxStepover: [10, 90],
    fxSide: [0, 6], toneCount: [2, 14], surfComp: [0, 1], fxHold: [0, 1], fxStock: [0, 1], fxStockW: [50, 5000], fxStockH: [50, 5000], fxHoleOff: [5, 500], fxWasher: [0, 1], zeroMode: [0, 1], zeroX: [-5000, 5000], zeroY: [-5000, 5000], fxCorners: [0, 4], fxCornerLen: [40, 400], machineX: [50, 5000], machineY: [50, 5000], fxSideLen: [50, 600], fxCams: [0, 8], fxCamDia: [40, 160], fxCamHandle: [30, 200], fxLevers: [0, 8], fxLeverLen: [80, 400],
  };
  const [lo, hi] = limits[key];
  P.settings[key] = clamp(v, lo, hi);
  if ((FEED_KEYS as readonly string[]).includes(key)) { P.settings.feedPreset = -1; $$("[data-preset-feed]").forEach((b) => b.setAttribute("aria-pressed", "false")); }
  else if ((BIT_KEYS as readonly string[]).includes(key) && P.settings.feedPreset >= 0) applyFeedPreset(P.settings.feedPreset, false);
  if (key === "widthMm" || key === "heightMm" || key === "marginMm") { sizeChanged(false); return; }
  if (key === "imgRot") { syncRot(); sizeChanged(false); return; }
  else touch(!key.startsWith("fx") && !key.startsWith("machine") && !key.startsWith("zero") && key !== "cureHours" && key !== "safeZ" && !NO_REPROCESS.has(key));
  // the kit's drawings and layout are slow to redo: wait until typing pauses
  clearTimeout(liveTimer);
  if (key.startsWith("fx") && P.step === "fixing") liveTimer = window.setTimeout(refreshLive, 400);
  else refreshLive();
}

// Image anywhere: drop or paste.
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); $(".drop")?.classList.add("over"); }
});
window.addEventListener("dragleave", () => $(".drop")?.classList.remove("over"));
window.addEventListener("drop", (e) => {
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault();
  if (f.name.endsWith(".json")) { importFromDrop(f); return; }
  setImage(f, f.name);
});
window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"));
  const f = item?.getAsFile();
  if (f) setImage(f, f.name || "Pasted image");
});
window.addEventListener("resize", debounce(layoutStage, 100));
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
window.addEventListener("keydown", (e) => {
  if (typing(e.target)) return;
  if (e.code === "Space" && P && toolActive() && !spaceHeld) { spaceHeld = true; updateToolCursor(); e.preventDefault(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undoEdit(); }
  if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) { e.preventDefault(); redoEdit(); }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "Space" && spaceHeld) { spaceHeld = false; updateToolCursor(); }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.target as HTMLElement).closest?.(".drop")) $<HTMLInputElement>("#imageFile")?.click();
});

async function importFromDrop(f: File) {
  try {
    const p = await importProject(f);
    await save();
    await loadProject(p);
    await save();
    toast(`Imported "${p.name}"`);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Could not import that file.");
  }
}

// ---------------------------------------------------------------- boot

// leaving or reloading the page: save what is still waiting for the autosave
const flushSave = () => { if (saveTimer !== undefined && $(".saved.dirty")) { shopProfile.set(P.settings, P.kit); save().catch(() => {}); } };
window.addEventListener("pagehide", flushSave);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushSave(); });

const app = document.getElementById("app")!;

(async () => {
  let p: Project | undefined;
  try {
    const last = lastProjectId.get();
    p = (last && (await store.get(last))) || (await store.list())[0];
  } catch {
    toast("Browser storage is unavailable; this project will not be saved.");
  }
  await loadProject(p ?? newProject());
  if (!p) await save().catch(() => {});
})();

// the G-code run bar in the 3D view: file choice and position
document.addEventListener("change", (e) => {
  const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-simsel]");
  if (sel) { simSel = sel.value; if (viewer?.simInfo()) viewer.sim(null); else renderSimBar(); }
});
document.addEventListener("input", (e) => {
  const r = (e.target as HTMLElement).closest<HTMLInputElement>("[data-simseek]");
  if (r && viewer) { viewer.simSeek(Number(r.value) / 1000); updateSimBar(); }
});
