// 3D workshop view: the spoilboard, the kit, the boards and the spindle, with one
// short animation per workshop step. Loaded only on the Fixing and Rounds steps.
//
// World frame: X = plan x (right), Y = up (mm above the spoilboard), Z = -plan y,
// with plan X0 Y0 = the board's corner in the corner stop.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

// ---- what the page hands over

export interface Part3D {
  id: "corner" | "side" | "cam" | "lever";
  loops: number[][]; // outline in the part's own frame, y up (outer first, then holes)
  thick: number;
  boltZ: number; // where the bolt head sits: the pocket floor, or the top when the sheet is too thin for a pocket
  x: number; y: number; rot: number; // placement on the spoilboard (plan, degrees)
  bolts: [number, number][]; // plan
  pivot?: [number, number]; // cams turn about this (plan)
  cb?: number[][]; // the bolt-head pockets (part frame), cbd deep from the top
  cbd?: number;
}
export interface Board3D { w: number; h: number; t: number; color: string }

/** The machine's table (spoilboard) in plan coordinates: its bottom-left corner and size. */
export interface Table { x0: number; y0: number; w: number; h: number; holeOff: number }

export interface FixingStory {
  kind: "fixing";
  pitch: number;
  table: Table;
  board: Board3D;
  parts: Part3D[];
  thin: boolean; // tape instead of clamps
}

export interface RoundStory {
  kind: "round";
  pitch: number;
  table: Table;
  base: Board3D;
  baseParts: Part3D[];
  baseThin: boolean;
  pocket: Float32Array[]; // base board coords, y down
  depth: number; // pocket depth
  zTop: number; // the base's current top below its original top (surfacing so far), mm
  surface: number; // removed by this round's surfacing
  done: { loops: Float32Array[]; color: string }[]; // inlays from earlier rounds (base coords, y down)
  plug: { board: Board3D; loops: Float32Array[]; parts: Part3D[]; thin: boolean; at: [number, number]; depth: number; keep: { x0: number; y0: number; x1: number; y1: number } } | null; // at: where the flipped plug board's corner lands on the base (base coords, y down)
  mill: boolean;
  vAngle: number;
  cutout?: Float32Array[]; // last round on a bigger board: the cut-out's tool path (base coords, y down)
}

/** Cutting the kit itself: one sheet on the bare spoilboard, its parts laid out as nested. */
export interface KitStory {
  kind: "kit";
  pitch: number;
  table: Table;
  sheet: { x: number; y: number; w: number; h: number; t: number }; // plan: bottom-left corner and size
  parts: { loops: number[][]; cb: number[][]; cbd: number }[]; // each part in plan: outline (outer first, then its holes), bolt-head pockets and their depth
  washers: boolean; // held by washers (or screws) at the edges, else tape + CA
  border: number;
  label: string;
}

export type Story = FixingStory | RoundStory | KitStory;

export interface StepInfo { title: string; caption: string }

// ---- helpers

const TAU = Math.PI * 2;
const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
const seg = (p: number, a: number, b: number) => Math.min(1, Math.max(0, (p - a) / (b - a)));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function loopArea(l: ArrayLike<number>) {
  let a = 0;
  for (let i = 0, n = l.length / 2, k = n - 1; i < n; k = i++) a += l[2 * k] * l[2 * i + 1] - l[2 * i] * l[2 * k + 1];
  return a / 2;
}
function inside(l: ArrayLike<number>, x: number, y: number) {
  let c = false;
  for (let i = 0, n = l.length / 2, j = n - 1; i < n; j = i++) {
    const xi = l[2 * i], yi = l[2 * i + 1], xj = l[2 * j], yj = l[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Even-odd loops (plan, y up) -> THREE shapes with holes, nesting found by containment. */
function shapesOf(loops: ArrayLike<number>[], step = 1): THREE.Shape[] {
  const L = loops.filter((l) => l.length >= 6);
  const depth = L.map((l, i) => L.reduce((d, m, j) => (j !== i && inside(m, l[0], l[1]) ? d + 1 : d), 0));
  const toPts = (l: ArrayLike<number>, wantCCW: boolean) => {
    const pts: THREE.Vector2[] = [];
    for (let i = 0; i < l.length; i += 2 * step) pts.push(new THREE.Vector2(l[i], l[i + 1]));
    if ((loopArea(l) > 0) !== wantCCW) pts.reverse();
    return pts;
  };
  const shapes: { s: THREE.Shape; i: number }[] = [];
  L.forEach((l, i) => { if (depth[i] % 2 === 0) shapes.push({ s: new THREE.Shape(toPts(l, true)), i }); });
  L.forEach((l, i) => {
    if (depth[i] % 2 === 0) return;
    // the smallest even-depth loop that contains it
    let best = -1, ba = Infinity;
    shapes.forEach((sh, k) => { const a = Math.abs(loopArea(L[sh.i])); if (a < ba && inside(L[sh.i], l[0], l[1])) { ba = a; best = k; } });
    if (best >= 0) shapes[best].s.holes.push(new THREE.Path(toPts(l, false)));
  });
  return shapes.map((x) => x.s);
}

/** Board coords (y down, origin top-left) -> plan (y up, origin bottom-left). */
const toPlan = (loops: ArrayLike<number>[], h: number, dx = 0, dy = 0) => loops.map((l) => {
  const o: number[] = [];
  for (let i = 0; i < l.length; i += 2) o.push(l[i] + dx, h - l[i + 1] + dy);
  return o;
});

function simplifyStride(loops: number[][], maxPts: number) {
  const total = loops.reduce((a, l) => a + l.length / 2, 0);
  return Math.max(1, Math.ceil(total / maxPts));
}

// ---- the viewer

export interface Viewer {
  show(story: Story): StepInfo[];
  goto(step: number, play: boolean): void;
  play(): void;
  pause(): void;
  playing(): boolean;
  step(): number;
  onChange(fn: () => void): void;
  dispose(): void;
  /** Run a G-code file over the scene (null leaves the run and goes back to the steps). */
  sim(spec: SimSpec | null): void;
  simPlay(): void;
  simPause(): void;
  simSeek(frac: number): void;
  simSpeed(k: number): void;
  simInfo(): SimInfo | null;
  onSim(fn: () => void): void;
}

/** A G-code file to run in the scene. G-code X Y are plan coordinates from origin, Z is height above origin[2]. */
export interface SimSpec {
  text: string;
  step: number; p0: number; // the scene as this step shows it at p0
  origin: [number, number, number]; // plan x, plan y and world height of X0 Y0 Z0
  bit: "end" | "v" | "surf"; dia: number; vAngle: number;
  zTop: number; // the stock's top in the file's Z
  paint?: { x0: number; y0: number; w: number; h: number; y: number; thick: number }; // where cuts show: a plan rectangle at height y; thick = depth drawn darkest
}
export interface SimInfo { t: number; total: number; playing: boolean; speed: number; moves: number }

/** G0/G1 moves: points (x, y, z), per point the feed it was reached at (0 = rapid), cumulative seconds. */
function parseGcode(text: string) {
  const pts: number[] = [], feed: number[] = [];
  let x = 0, y = 0, z = 0, f = 1000, mode = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\([^)]*\)/g, "").replace(/;.*/, "").toUpperCase();
    if (!line.trim() || /G(10|92|28|30)\b/.test(line)) continue;
    const g = line.match(/G0*([01])(?!\d)/);
    if (g) mode = Number(g[1]);
    let moved = false;
    for (const m of line.matchAll(/([XYZF])\s*(-?\d*\.?\d+)/g)) {
      const v = Number(m[2]);
      if (m[1] === "X") { x = v; moved = true; } else if (m[1] === "Y") { y = v; moved = true; } else if (m[1] === "Z") { z = v; moved = true; } else f = v;
    }
    if (moved) { pts.push(x, y, z); feed.push(mode === 0 ? 0 : f); }
  }
  const n = pts.length / 3, cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(pts[3 * i] - pts[3 * i - 3], pts[3 * i + 1] - pts[3 * i - 2], pts[3 * i + 2] - pts[3 * i - 1]);
    cum[i] = cum[i - 1] + (d / (feed[i] || 3000)) * 60;
  }
  return { pts: Float32Array.from(pts), feed: Float32Array.from(feed), cum, n };
}

interface Step { title: string; caption: string; dur: number; run: (p: number) => void }

export function createViewer(host: HTMLElement): Viewer {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.append(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#2a231c");
  const camera = new THREE.PerspectiveCamera(35, 1, 5, 20000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.zoomToCursor = true; // the wheel zooms toward what is under the pointer
  scene.add(new THREE.HemisphereLight("#fff6e8", "#3a2f25", 1.4));
  const sun = new THREE.DirectionalLight("#ffffff", 2.2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  scene.add(sun, sun.target);

  let world = new THREE.Group();
  scene.add(world);
  let steps: Step[] = [];
  let cur = 0, t = 0, running = false, last = 0, raf = 0, auto = false;
  let reset: () => void = () => {};
  const listeners: (() => void)[] = [];
  const changed = () => listeners.forEach((f) => f());

  const resize = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  // Only the step being played moves the camera; earlier steps replayed at their end leave it alone,
  // so the camera can still be turned while a later step plays.
  let camLive = false, swingBack = false;
  const apply = (k: number, p: number) => {
    reset();
    camLive = false;
    for (let j = 0; j < k; j++) steps[j].run(1);
    camLive = true;
    if (steps[k]) steps[k].run(p);
    camLive = false;
  };

  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (sim?.playing) {
      const end = sim.path.cum[sim.path.n - 1] ?? 0;
      simAt(sim.t + dt * sim.speed);
      if (sim.t >= end) { sim.playing = false; simChanged(); }
      else if (now - simNotified > 250) { simNotified = now; simChanged(); }
    }
    if (running && steps[cur]) {
      t += dt / steps[cur].dur;
      if (t >= 1) {
        t = 1;
        apply(cur, 1);
        if (auto && cur < steps.length - 1) { cur++; t = 0; swingBack = true; changed(); }
        else { running = false; changed(); }
      } else apply(cur, ease(t));
    }
    controls.update();
    renderer.render(scene, camera);
  };
  raf = requestAnimationFrame((n) => { last = n; frame(n); });

  // ---- materials and builders
  const mat = (color: string, o: Partial<THREE.MeshStandardMaterialParameters> = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0, ...o });
  const KIT = mat("#9fc7bf", { roughness: 0.7 });
  const STEEL = mat("#9aa0a6", { roughness: 0.35, metalness: 0.8 });
  const DARK = mat("#1b1612");
  const BLUE = mat("#4f86c6", { roughness: 0.9 });

  function boxAt(w: number, h: number, d: number, m: THREE.Material) {
    const g = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    g.castShadow = g.receiveShadow = true;
    return g;
  }

  /** The spoilboard at the machine's size, holes on the grid from holeOff in from its edges. */
  function spoilboard(t: Table, pitch: number) {
    const g = new THREE.Group();
    const x0 = t.x0, y0 = t.y0, x1 = t.x0 + t.w, y1 = t.y0 + t.h;
    const top = boxAt(x1 - x0, 18, y1 - y0, mat("#b89d76"));
    top.position.set((x0 + x1) / 2, -9, -(y0 + y1) / 2);
    g.add(top);
    const holes: THREE.Vector3[] = [];
    for (let x = x0 + t.holeOff; x <= x1 - t.holeOff + 0.01; x += pitch)
      for (let y = y0 + t.holeOff; y <= y1 - t.holeOff + 0.01; y += pitch) holes.push(new THREE.Vector3(x, 0.05, -y));
    const disc = new THREE.CircleGeometry(4, 20).rotateX(-Math.PI / 2);
    const inst = new THREE.InstancedMesh(disc, DARK, holes.length);
    holes.forEach((p, i) => inst.setMatrixAt(i, new THREE.Matrix4().makeTranslation(p.x, p.y, p.z)));
    g.add(inst);
    return g;
  }

  /** A cut part: the through holes all the way, and the flat pockets for the bolt heads cbd deep from the top. */
  function partBody(loops: number[][], thick: number, cb: number[][], cbd: number, m: THREE.Material) {
    const g = new THREE.Group();
    const layer = (ls: number[][], y0: number, h: number) => {
      const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shapesOf(ls), { depth: h, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2), m);
      mesh.position.y = y0;
      mesh.castShadow = mesh.receiveShadow = true;
      g.add(mesh);
    };
    const d = cb.length ? Math.min(cbd, thick - 0.5) : 0;
    layer(loops, 0, thick - d);
    if (d > 0) layer([loops[0], ...cb], thick - d, d); // the outline with the pockets as holes
    return g;
  }

  function partMesh(p: Part3D) {
    const g = new THREE.Group();
    g.add(partBody(p.loops, p.thick, p.cb ?? [], p.cbd ?? 0, KIT));
    g.position.set(p.x, 0, -p.y);
    g.rotation.y = (p.rot * Math.PI) / 180;
    return g;
  }

  function bolt(x: number, y: number, h: number) {
    const g = new THREE.Group();
    const head = new THREE.Mesh(new THREE.CylinderGeometry(5, 5, 6, 16), STEEL);
    head.castShadow = true;
    head.position.y = 3;
    const hex = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 0.6, 6), DARK);
    hex.position.y = 6.05;
    g.add(head, hex);
    g.position.set(x, h, -y);
    return g;
  }

  /** CA dots spread evenly over a plan rectangle, a little in from its edges. */
  function caDots(x0: number, y0: number, w: number, h: number) {
    const g = new THREE.Group();
    const dotM = mat("#e8d27a", { roughness: 0.2 }), geo = new THREE.SphereGeometry(2, 10, 6);
    const nx = Math.max(2, Math.round(w / 45)), ny = Math.max(2, Math.round(h / 45)), m = 8;
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
      const d = new THREE.Mesh(geo, dotM);
      const jx = (((i * 7 + j * 3) % 5) - 2) * 2.5, jy = (((i * 3 + j * 5) % 5) - 2) * 2.5;
      d.scale.y = 0.35;
      d.position.set(x0 + m + ((w - 2 * m) * (i + 0.5)) / nx + jx, 0.5, -(y0 + m + ((h - 2 * m) * (j + 0.5)) / ny + jy));
      g.add(d);
    }
    return g;
  }
  /** Turn a group about the plan-x axis through (height cy, plan y py): flipping a board over. */
  function flipX(g: THREE.Object3D, th: number, cy: number, py: number, lift: number) {
    const cz = -py, c = Math.cos(th), s = Math.sin(th);
    g.rotation.set(th, 0, 0);
    g.position.y = cy - (cy * c - cz * s) + lift;
    g.position.z = cz - (cy * s + cz * c);
  }

  function boardMesh(b: Board3D) {
    const m = boxAt(b.w, b.t, b.h, mat(b.color));
    m.position.set(b.w / 2, b.t / 2, -b.h / 2);
    const g = new THREE.Group();
    g.add(m);
    return g;
  }

  /** Spindle with its tip at the group's origin. */
  function spindle(bit: "end" | "v" | "surf") {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(26, 26, 110, 32), mat("#d9dcdf", { metalness: 0.5, roughness: 0.4 }));
    const nut = new THREE.Mesh(new THREE.CylinderGeometry(13, 15, 12, 6), STEEL);
    const rot = new THREE.Group();
    let cutter: THREE.Mesh, len = 22;
    if (bit === "v") { cutter = new THREE.Mesh(new THREE.ConeGeometry(3.2, 6.4, 24), STEEL); cutter.rotation.x = Math.PI; cutter.position.y = 3.2; len = 22; }
    else if (bit === "surf") { cutter = new THREE.Mesh(new THREE.CylinderGeometry(11, 11, 6, 32), STEEL); cutter.position.y = 3; len = 16; }
    else { cutter = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, 18, 16), STEEL); cutter.position.y = 9; }
    const shank = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, len, 12), STEEL);
    shank.position.y = len / 2 + (bit === "end" ? 6 : 6);
    rot.add(cutter, shank);
    nut.position.y = len + 12;
    body.position.y = len + 18 + 55;
    g.add(rot, nut, body);
    g.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = true; });
    g.userData.rot = rot;
    g.userData.anim = true;
    return g;
  }

  function flatShape(loops: number[][], color: string, y: number, step = 1) {
    const geo = new THREE.ShapeGeometry(shapesOf(loops, step));
    geo.rotateX(-Math.PI / 2);
    const m = new THREE.Mesh(geo, mat(color, { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    m.position.y = y;
    m.receiveShadow = true;
    return m;
  }

  /** A tool path (plan loops) as a line that can be drawn progressively, and the point at a fraction of it. */
  function pathTrack(loops: number[][], y: number, color: string) {
    const stride = simplifyStride(loops, 3000);
    const pts: THREE.Vector3[] = [], cum: number[] = [];
    let len = 0;
    for (const l of loops) {
      const n = l.length / 2;
      for (let k = 0; k <= n; k += stride) {
        const i = (k % n) * 2;
        const v = new THREE.Vector3(l[i], y, -l[i + 1]);
        if (pts.length) len += v.distanceTo(pts[pts.length - 1]);
        pts.push(v); cum.push(len);
      }
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color }));
    line.userData.anim = true;
    const at = (p: number) => {
      const target = p * len;
      let i = cum.findIndex((c) => c >= target);
      if (i < 0) i = pts.length - 1;
      line.geometry.setDrawRange(0, Math.max(0, i + 1));
      return pts[Math.max(0, i)] ?? new THREE.Vector3();
    };
    return { line, at, empty: !pts.length };
  }

  // the overview pose, so a close-up can return to it
  const ovPos = new THREE.Vector3(), ovTarget = new THREE.Vector3();
  function frameCamera(cx: number, cz: number, span: number) {
    camera.position.set(cx + span * 0.55, span * 0.95, cz + span * 1.05);
    controls.target.set(cx, 0, cz);
    ovPos.copy(camera.position); ovTarget.copy(controls.target);
    sun.position.set(cx + span * 0.6, span * 1.6, cz + span * 0.9);
    sun.target.position.set(cx, 0, cz);
    const sc = sun.shadow.camera as THREE.OrthographicCamera;
    sc.left = sc.bottom = -span; sc.right = sc.top = span; sc.near = 1; sc.far = span * 5;
    sc.updateProjectionMatrix();
    controls.update();
  }

  /** Close-up of the board's corner from low at the front right: the stop's height against the board's. */
  function cornerPose(T: number) {
    return { pos: new THREE.Vector3(92, T * 1.4 + 40, 93), target: new THREE.Vector3(12, T * 1.2, -12) }; // looking straight at the corner: board, stop and their heights
  }
  /** Move the camera between the overview (k = 0) and the corner close-up (k = 1). */
  function camBlend(T: number, k: number) {
    if (!camLive) return;
    const c = cornerPose(T), e = ease(Math.min(1, Math.max(0, k)));
    camera.position.lerpVectors(ovPos, c.pos, e);
    controls.target.lerpVectors(ovTarget, c.target, e);
  }
  /** After a close-up step, the next step swings back to the overview in its first moments. */
  function backFromCloseUp(steps: Step[], i: number, T: number) {
    const nx = steps[i + 1];
    if (!nx) return;
    const run = nx.run;
    nx.run = (p) => { if (swingBack) camBlend(T, 1 - seg(p, 0, 0.15)); run(p); };
  }

  const frameTable = (t: Table) => frameCamera(t.x0 + t.w / 2, -(t.y0 + t.h / 2), Math.max(t.w, t.h) * 1.0 + 80);

  // ---- running a G-code file
  let sim: null | {
    spec: SimSpec; g: THREE.Group; tool: THREE.Group; line: THREE.Line;
    path: ReturnType<typeof parseGcode>; t: number; speed: number; playing: boolean; idx: number; painted: number;
    ctx: CanvasRenderingContext2D | null; tex: THREE.CanvasTexture | null; ppm: number;
  } = null;
  const simListeners: (() => void)[] = [];
  let simNotified = 0, simK = 10;
  const simChanged = () => simListeners.forEach((f) => f());

  function simWorld(i: number, out: THREE.Vector3) {
    const s = sim!, p = s.path.pts, o = s.spec.origin;
    return out.set(o[0] + p[3 * i], o[2] + p[3 * i + 2], -(o[1] + p[3 * i + 1]));
  }
  function simClear() {
    if (!sim) return;
    world.remove(sim.g);
    sim.g.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose?.(); });
    sim.tex?.dispose();
    sim = null;
  }
  /** Paint the moves after the last painted one up to idx: the cutter's swept width, darker the deeper. */
  function simPaint(upto: number) {
    const s = sim!;
    if (!s.ctx || !s.spec.paint) { s.painted = upto; return; }
    const c = s.ctx, pa = s.spec.paint, p = s.path.pts, k = s.ppm, sp = s.spec;
    const tan = Math.tan(((sp.vAngle / 2) * Math.PI) / 180);
    const light = [150, 110, 68], dark = [62, 44, 29], hole = [26, 20, 16];
    let style = "", width = -1, open = false;
    const flush = () => { if (open) { c.stroke(); open = false; } };
    for (let i = Math.max(1, s.painted + 1); i <= upto; i++) {
      if (s.path.feed[i] === 0) continue;
      const z = Math.min(p[3 * i + 2], p[3 * i - 1]), d = sp.zTop - z;
      if (d <= 0.02) continue;
      const r = sp.bit === "v" ? Math.min(sp.dia / 2, d * tan) : sp.dia / 2;
      const q = Math.min(1, d / pa.thick);
      const col = q >= 0.98 ? hole : light.map((v, j) => Math.round(v + (dark[j] - v) * Math.round(q * 20) / 20));
      const st = `rgb(${col.join(",")})`, w = Math.max(1, Math.round(2 * r * k * 2) / 2);
      if (st !== style || w !== width) { flush(); c.strokeStyle = style = st; c.lineWidth = width = w; }
      if (!open) { c.beginPath(); open = true; }
      c.moveTo((p[3 * i - 3] - pa.x0 + sp.origin[0]) * k, (pa.y0 + pa.h - p[3 * i - 2] - sp.origin[1]) * k);
      c.lineTo((p[3 * i] - pa.x0 + sp.origin[0]) * k, (pa.y0 + pa.h - p[3 * i + 1] - sp.origin[1]) * k);
    }
    flush();
    s.painted = upto;
    if (s.tex) s.tex.needsUpdate = true;
  }
  function simAt(t: number) {
    const s = sim!, cum = s.path.cum, n = s.path.n;
    s.t = Math.max(0, Math.min(cum[n - 1] ?? 0, t));
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s.t) lo = m; else hi = m - 1; }
    if (lo < s.painted) { // backwards: start the picture over
      if (s.ctx) s.ctx.clearRect(0, 0, s.ctx.canvas.width, s.ctx.canvas.height);
      s.painted = 0;
    }
    simPaint(lo);
    s.idx = lo;
    s.line.geometry.setDrawRange(0, lo + 1);
    const a = simWorld(lo, new THREE.Vector3()), b = lo + 1 < n ? simWorld(lo + 1, new THREE.Vector3()) : a.clone();
    const span = lo + 1 < n ? cum[lo + 1] - cum[lo] : 1;
    s.tool.position.lerpVectors(a, b, span > 0 ? (s.t - cum[lo]) / span : 0);
    (s.tool.userData.rot as THREE.Group).rotation.y = s.t * 40;
  }
  function simLoad(spec: SimSpec) {
    simClear();
    running = false; auto = false;
    cur = Math.max(0, Math.min(steps.length - 1, spec.step)); t = spec.p0;
    apply(cur, spec.p0);
    world.traverse((o) => { if (o.userData.anim) o.visible = false; });
    const path = parseGcode(spec.text);
    const g = new THREE.Group();
    // the moves: feeds bright, rapids faint
    const pos = new Float32Array(path.n * 3), col = new Float32Array(path.n * 3);
    const cut = new THREE.Color("#e8d27a"), rap = new THREE.Color("#6f8fb0"), v = new THREE.Vector3();
    const tmp = { spec, path } as unknown as typeof sim;
    sim = tmp;
    for (let i = 0; i < path.n; i++) {
      simWorld(i, v); pos.set([v.x, v.y + 0.2, v.z], 3 * i);
      const c = path.feed[i] ? cut : rap; col.set([c.r, c.g, c.b], 3 * i);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.75 }));
    line.frustumCulled = false;
    g.add(line);
    const tool = spindle(spec.bit);
    tool.userData.anim = false;
    const rot = tool.userData.rot as THREE.Group, r0 = spec.bit === "surf" ? 11 : spec.bit === "v" ? 3.2 : 1.6;
    if (spec.bit !== "v") rot.scale.set(spec.dia / 2 / r0, 1, spec.dia / 2 / r0);
    g.add(tool);
    let ctx: CanvasRenderingContext2D | null = null, tex: THREE.CanvasTexture | null = null, ppm = 1;
    if (spec.paint) {
      const pa = spec.paint;
      ppm = Math.min(6, 2048 / Math.max(pa.w, pa.h, 1));
      const cv = document.createElement("canvas");
      cv.width = Math.max(2, Math.ceil(pa.w * ppm)); cv.height = Math.max(2, Math.ceil(pa.h * ppm));
      ctx = cv.getContext("2d");
      if (ctx) { ctx.globalCompositeOperation = "darken"; ctx.lineCap = ctx.lineJoin = "round"; }
      tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(pa.w, pa.h).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.9, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));
      plane.position.set(pa.x0 + pa.w / 2, pa.y, -(pa.y0 + pa.h / 2));
      plane.receiveShadow = true;
      g.add(plane);
    }
    world.add(g);
    sim = { spec, g, tool, line, path, t: 0, speed: simK, playing: false, idx: 0, painted: 0, ctx, tex, ppm };
    simAt(0);
    simChanged();
    changed(); // the step bar shows which step the run starts from
  }

  // ---- stories

  function holdParts(parts: Part3D[], showClamps: boolean) {
    const g = new THREE.Group();
    const items = parts.filter((p) => p.id === "corner" || showClamps).map((p) => {
      const m = partMesh(p);
      const bolts = p.bolts.map(([x, y]) => bolt(x, y, p.boltZ));
      g.add(m, ...bolts);
      return { p, m, bolts, rot0: m.rotation.y, x0: m.position.x, z0: m.position.z };
    });
    return { g, items };
  }

  function fixing(s: FixingStory): Step[] {
    const b = s.board;
    world.add(spoilboard(s.table, s.pitch));
    const hold = holdParts(s.parts, !s.thin);
    world.add(hold.g);
    const board = boardMesh(b);
    world.add(board);
    const tape = new THREE.Group();
    const flipBoard = new THREE.Group(); // flips the board over before it goes down
    world.remove(board); flipBoard.add(board); world.add(flipBoard);
    if (s.thin) {
      const t1 = boxAt(b.w - 4, 0.3, b.h - 4, BLUE); t1.position.set(b.w / 2, 0.15, -b.h / 2);
      tape.add(t1, caDots(2, 2, b.w - 4, b.h - 4));
      world.add(tape);
      const back = boxAt(b.w - 4, 0.3, b.h - 4, BLUE); back.position.set(b.w / 2, -0.15, -b.h / 2);
      board.add(back); // the board's own tape, on its back
    }
    const tool = spindle("end");
    world.add(tool);
    const corner = hold.items.find((i) => i.p.id === "corner")!;
    const others = hold.items.filter((i) => i !== corner);
    const tip0 = new THREE.Vector3(b.w * 0.6, b.t + 120, -b.h * 0.5);
    frameTable(s.table);

    reset = () => {
      corner.m.position.y = 140; corner.bolts.forEach((x) => { x.visible = false; });
      for (const o of others) { o.m.visible = false; o.bolts.forEach((x) => { x.visible = false; }); }
      board.visible = false; board.position.set(70, 0, -70);
      tape.visible = false; tape.children.forEach((c, i) => { c.visible = i === 0; });
      if (tape.children[1]) tape.children[1].children.forEach((d) => { d.visible = false; });
      flipBoard.rotation.set(0, 0, 0); flipBoard.position.set(0, 0, 0);
      tool.position.copy(tip0); tool.visible = false;
    };
    const steps: Step[] = [
      {
        title: "Corner stop", caption: "Bolt the corner stop into the hole grid. It stays there for the whole project: every file starts from its inner corner.", dur: 2.6,
        run: (p) => {
          corner.m.position.y = 140 * (1 - seg(p, 0, 0.45));
          corner.bolts.forEach((bo, k) => {
            const q = seg(p, 0.45 + k * 0.12, 0.7 + k * 0.12);
            bo.visible = q > 0;
            bo.position.y = corner.p.boltZ + 30 * (1 - q);
            bo.rotation.y = q * TAU * 3;
          });
        },
      },
    ];
    if (s.thin) {
      steps.push({
        title: "Tape and CA", caption: "Thin board: blue tape on the spoilboard, then CA dots spread evenly over all of it, a few mm in from the edges. No clamps: they would bow the board.", dur: 2.8,
        run: (p) => {
          tape.visible = true;
          tape.children[0].visible = p > 0; tape.children[1].visible = true;
          (tape.children[0] as THREE.Mesh).scale.x = Math.max(0.01, seg(p, 0, 0.35));
          const dots = tape.children[1].children;
          dots.forEach((d, i) => { d.visible = seg(p, 0.4 + (0.55 * i) / dots.length, 0.42 + (0.55 * i) / dots.length) > 0; });
        },
      });
    }
    steps.push({
      title: "Board in", caption: (s.thin ? "Tape the board's back too (face down on the bench), flip it over, push it into the corner stop and press it down for 30 s." : "Push the board into the corner until both edges touch the stop.") + " Close up: the stop stays below the board's top.", dur: s.thin ? 5 : 3.6,
      run: (p) => {
        board.visible = true;
        if (s.thin) {
          // face down with its tape up, flipped over, then down into the corner
          const f = seg(p, 0, 0.3), a = seg(p, 0.3, 0.45), c = seg(p, 0.45, 0.62), up = Math.max(60, b.h / 2 + 20); // high enough to turn over
          board.position.set(70 * (1 - c), 0.6 + up * (1 - a), -70 * (1 - c));
          flipX(flipBoard, Math.PI * (1 - ease(f)), b.t / 2 + 0.6 + up, 70 + b.h / 2, 0);
          if (f >= 1) { flipBoard.rotation.set(0, 0, 0); flipBoard.position.set(0, 0, 0); }
          camBlend(b.t, seg(p, 0.68, 1));
          return;
        }
        const a = seg(p, 0, 0.28), c = seg(p, 0.28, 0.55);
        board.position.set(70 * (1 - c), 60 * (1 - a), -70 * (1 - c));
        camBlend(b.t, seg(p, 0.6, 1)); // then move in on the corner: the stop is lower than the board
      },
    });
    if (!s.thin && others.length) {
      steps.push({
        title: "Stops and clamps", caption: "Bolt the side stops in line with the corner stop. Turn each cam clamp until its lobe presses the board and hold it, or slide each lever clamp in and swing it; then tighten the bolts hard: they do the holding.", dur: 3.4,
        run: (p) => {
          others.forEach((o, k) => {
            const q = seg(p, (k / others.length) * 0.6, (k / others.length) * 0.6 + 0.4);
            o.m.visible = q > 0;
            o.m.position.y = 40 * (1 - seg(q, 0, 0.4));
            const turn = seg(q, 0.4, 1);
            if (o.p.id === "cam" && o.p.pivot) {
              // turn about the bolt from 40 degrees short of pressing
              const da = (-40 * (1 - turn) * Math.PI) / 180, [px, py] = o.p.pivot;
              const dx = o.x0 - px, dz = o.z0 + py;
              o.m.rotation.y = o.rot0 + da;
              o.m.position.x = px + dx * Math.cos(da) + dz * Math.sin(da);
              o.m.position.z = -py - dx * Math.sin(da) + dz * Math.cos(da);
            } else if (o.p.id === "lever") {
              const back = 18 * (1 - turn);
              o.m.position.x = o.x0 - Math.cos(o.rot0) * back;
              o.m.position.z = o.z0 + Math.sin(o.rot0) * back;
            }
            o.bolts.forEach((bo) => { bo.visible = turn > 0.5; bo.position.y = o.p.boltZ + 20 * (1 - seg(turn, 0.5, 1)); bo.rotation.y = turn * TAU * 2; });
          });
        },
      });
    }
    steps.push({
      title: "Zero", caption: "Jog to the stop's inner corner and zero X and Y there (or let the file set them from machine coordinates). Touch the board's top for Z.", dur: 3,
      run: (p) => {
        tool.visible = true;
        const a = seg(p, 0, 0.55), c = seg(p, 0.55, 1);
        tool.position.set(lerp(tip0.x, 0, a), lerp(tip0.y, b.t + 30, a) - 30 * c, lerp(tip0.z, 0, a));
        (tool.userData.rot as THREE.Group).rotation.y = p * 40;
      },
    });
    backFromCloseUp(steps, steps.findIndex((x) => x.title === "Board in"), b.t);
    return steps;
  }

  function round(s: RoundStory): Step[] {
    const b = s.base, pl = s.plug;
    const topNow = b.t - s.zTop; // the base's top today
    world.add(spoilboard(s.table, s.pitch));
    const hold = holdParts(s.baseParts, !s.baseThin);
    world.add(hold.g);
    // base board, cut down to today's top, with the pocket drawn on it
    const base = boardMesh({ ...b, t: topNow });
    world.add(base);
    const pocketPlan = toPlan(s.pocket, b.h);
    const stride = simplifyStride(pocketPlan, 4000);
    const pocketFill = flatShape(pocketPlan, "#2a211a", topNow + 0.12, stride);
    const inlay = pl ? flatShape(pocketPlan, pl.board.color, topNow - s.surface + 0.15, stride) : null;
    base.add(pocketFill);
    if (inlay) base.add(inlay);
    // earlier rounds' inlays, already flush with today's top
    const doneM: THREE.Mesh[] = [];
    for (const d of s.done) {
      const dp = toPlan(d.loops, b.h);
      const m = flatShape(dp, d.color, topNow + 0.15, simplifyStride(dp, 3000));
      doneM.push(m); base.add(m);
    }
    const baseBox = base.children[0] as THREE.Mesh;
    /** Plane the base down by k of this round's surfacing: its top, and the inlays drawn on it, come down. */
    const planeBase = (k: number) => {
      const top = topNow - s.surface * k;
      baseBox.scale.y = top / topNow; baseBox.position.y = top / 2;
      doneM.forEach((m) => { m.position.y = top + 0.15; });
    };
    const clearTrack = pathTrack(pocketPlan, topNow + 0.1, "#f1e9da");
    (pocketFill.material as THREE.MeshStandardMaterial).transparent = true;
    const vTrack = pathTrack(pocketPlan, topNow + 0.12, "#e8d27a");
    // glue: a brush follows the pocket's walls; the pocket takes a wet sheen as it goes
    const glueTrack = pathTrack(pocketPlan, topNow + 0.6, "#e8c34f");
    glueTrack.line.visible = false;
    const glueFill = flatShape(pocketPlan, "#f0d27a", topNow + 0.16, stride);
    const glueMat = glueFill.material as THREE.MeshStandardMaterial;
    glueMat.transparent = true; glueMat.roughness = 0.25;
    base.add(glueFill);
    const brush = new THREE.Group();
    {
      const bristles = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 1.6, 9, 16), mat("#c9a46b"));
      bristles.position.y = 4.5;
      const ferrule = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.4, 6, 16), STEEL);
      ferrule.position.y = 12;
      const handle = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3, 70, 12), mat("#8b5a33", { roughness: 0.5 }));
      handle.position.y = 50;
      const tilt = new THREE.Group();
      tilt.add(bristles, ferrule, handle);
      tilt.rotation.z = -0.6; // leaning, like a hand holds it
      tilt.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = true; });
      brush.add(tilt);
      brush.scale.setScalar(Math.max(1.5, Math.min(3, Math.max(b.w, b.h) / 150))); // big enough to see on the board
      brush.userData.anim = true;
    }
    base.add(brush);
    base.add(clearTrack.line, vTrack.line);
    const mill = spindle("end"), vbit = spindle("v"), surf = spindle("surf");
    world.add(mill, vbit, surf);
    const away = new THREE.Vector3(b.w * 0.5, topNow + 140, -b.h * 0.4);

    // plug board: whole, then cut (backing + raised shapes)
    const plugG = new THREE.Group();
    let plugWhole: THREE.Group | null = null, plugCut: THREE.Group | null = null, plugTrack: ReturnType<typeof pathTrack> | null = null, backing: THREE.Mesh | null = null;
    const plugHold = pl ? holdParts(pl.parts, !pl.thin) : null;
    if (pl) {
      plugWhole = boardMesh(pl.board);
      plugCut = new THREE.Group();
      // after the plug files (and the trim, when the board would stick out past the base) only the kept part is left
      const k = pl.keep;
      backing = boxAt(k.x1 - k.x0, pl.board.t - pl.depth, k.y1 - k.y0, mat(pl.board.color));
      backing.position.set((k.x0 + k.x1) / 2, (pl.board.t - pl.depth) / 2, -(pl.board.h - (k.y0 + k.y1) / 2));
      const plugPlan = toPlan(pl.loops, pl.board.h);
      const raised = new THREE.Mesh(new THREE.ExtrudeGeometry(shapesOf(plugPlan, simplifyStride(plugPlan, 4000)), { depth: pl.depth, bevelEnabled: false }).rotateX(-Math.PI / 2), mat(pl.board.color));
      raised.position.y = pl.board.t - pl.depth;
      raised.castShadow = true;
      plugCut.add(backing, raised);
      plugTrack = pathTrack(plugPlan, pl.board.t + 0.1, "#e8d27a");
      plugWhole.add(plugTrack.line);
      plugG.add(plugWhole, plugCut);
      world.add(plugG);
      world.add(plugHold!.g);
    }
    frameTable(s.table);
    const room = s.table.x0 + s.table.w - (pl ? pl.board.w : 0) - 20; // right edge of the table, less the plug board
    const baseAside = new THREE.Vector3(Math.max(b.w + 120, room > b.w + 60 ? room - b.w + 60 : b.w + 120), 0, 0);
    const park = (g: THREE.Object3D) => { g.visible = false; g.position.copy(away); };

    reset = () => {
      base.visible = true; base.position.set(70, 60, -70); planeBase(0);
      pocketFill.visible = false; (pocketFill.material as THREE.MeshStandardMaterial).opacity = 1; if (inlay) inlay.visible = false;
      glueFill.visible = false; glueMat.opacity = 0; brush.visible = false;
      clearTrack.at(0); vTrack.at(0); clearTrack.line.visible = vTrack.line.visible = false;
      park(mill); park(vbit); park(surf);
      hold.g.visible = true;
      if (pl) {
        plugG.visible = false; plugG.position.set(0, 0, 0); plugG.rotation.set(0, 0, 0);
        plugWhole!.visible = true; plugCut!.visible = false; plugTrack!.at(0); plugTrack!.line.visible = false;
        plugHold!.g.visible = false;
        backing!.scale.y = 1; backing!.position.y = (pl.board.t - pl.depth) / 2;
      }
    };
    const cutWith = (tool: THREE.Group, track: ReturnType<typeof pathTrack>, top: number, depth: number, p: number, offset = new THREE.Vector3()) => {
      tool.visible = true;
      const a = seg(p, 0, 0.12), c = seg(p, 0.12, 0.92), d = seg(p, 0.92, 1);
      track.line.visible = c > 0;
      const at = track.at(c).clone().add(offset);
      const start = track.at(0.0001).clone().add(offset);
      if (c <= 0) track.line.geometry.setDrawRange(0, 0);
      const pos = c > 0 ? at : start;
      tool.position.set(pos.x, (c > 0 ? top - depth : lerp(away.y, top + 2, a)) + 140 * d, pos.z);
      (tool.userData.rot as THREE.Group).rotation.y = p * 300;
    };
    const steps: Step[] = [
      {
        title: "Base in", caption: (s.baseThin ? "Tape the base down and push it into the corner stop." : "Clamp the base in the corner stop, the same way round as always.") + " Close up: the stop stays below the board's top, out of the cutter's way.", dur: 3.6,
        run: (p) => {
          const a = seg(p, 0, 0.28), c = seg(p, 0.28, 0.55);
          base.position.set(70 * (1 - c), 60 * (1 - a), -70 * (1 - c));
          camBlend(topNow, seg(p, 0.6, 1)); // then move in on the corner
        },
      },
    ];
    if (s.mill && !clearTrack.empty) steps.push({
      title: "Clear", caption: "End mill: clears the wide floors of the pocket.", dur: 4,
      run: (p) => {
        cutWith(mill, clearTrack, topNow, s.depth, p);
        // the pocket darkens as the floor is cleared, so the work builds up instead of appearing at the end
        pocketFill.visible = p > 0.05; (pocketFill.material as THREE.MeshStandardMaterial).opacity = 0.25 + 0.6 * seg(p, 0.1, 0.92);
      },
    });
    steps.push({
      title: "V-carve", caption: `${s.vAngle}° V-bit: cuts the pocket walls. Re-touch Z after changing the bit.`, dur: 4.5,
      run: (p) => {
        mill.visible = false; cutWith(vbit, vTrack, topNow, s.depth * 0.4, p);
        pocketFill.visible = true; (pocketFill.material as THREE.MeshStandardMaterial).opacity = (s.mill ? 0.85 : 0.25) + (s.mill ? 0.15 : 0.75) * seg(p, 0.1, 0.92);
      },
    });
    if (pl) {
      const o = new THREE.Vector3(0, 0, 0);
      steps.push({
        title: "Plug", caption: pl.parts.length ? "Tape the thin plug board into the low corner stop, zero on its corner; the plug files cut the plug, mirrored. Along the stop the cutter stays above it." : "Tape the plug board down anywhere, zero on its own corner; the plug files cut the plug, mirrored. The clearing runs to its edges, so no stops or clamps there.", dur: 5,
        run: (p) => {
          vbit.visible = false;
          const a = seg(p, 0, 0.2);
          base.position.set(baseAside.x * a, 0, 0); hold.g.visible = a < 0.5; plugHold!.g.visible = a >= 0.5;
          plugG.visible = a > 0.2; plugG.position.set(0, 40 * (1 - seg(p, 0.15, 0.25)), 0);
          const c = seg(p, 0.25, 0.95);
          cutWith(vbit, plugTrack!, pl.board.t, pl.depth * 0.5, c, o);
          if (p >= 0.95) { plugWhole!.visible = false; plugCut!.visible = true; vbit.visible = false; }
        },
      });
      steps.push({
        title: "Glue", caption: "Brush glue thinly over the pocket walls and into every corner and crevice, then flip the plug board face down and press it in. Clamp and let it cure.", dur: 7,
        run: (p) => {
          vbit.visible = false; plugWhole!.visible = false; plugCut!.visible = true; plugHold!.g.visible = false;
          // the plug board makes room first: it moves to where the base was, then the base comes back
          const side = seg(p, 0, 0.12), back = seg(p, 0.1, 0.22), ret = seg(p, 0.6, 0.7);
          base.position.set(baseAside.x * (1 - back), 0, 0); hold.g.visible = back > 0.5;
          // the brush goes round the pocket; the glue builds up behind it
          const g = seg(p, 0.22, 0.58);
          brush.visible = g > 0 && g < 1;
          if (brush.visible) {
            const at = glueTrack.at(g);
            brush.position.set(at.x, topNow - s.depth * 0.5, at.z);
            brush.rotation.y = g * 40;
          }
          glueFill.visible = g > 0; glueMat.opacity = 0.65 * g;
          // lift, flip about the plan-y axis (world Z) around the board's centre, land on the pocket
          const flip = seg(p, 0.7, 0.86), land = seg(p, 0.86, 1);
          const off = baseAside.x * side * (1 - ret), up = 20 * side * (1 - ret) + 90 * ret; // aside and low, then back over the base and up
          if (land >= 1) glueFill.visible = false; // under the plug now
          const W = pl.board.w, T = pl.board.t, th = Math.PI * flip, cx = W / 2, cy = T / 2;
          let px = off + cx - (cx * Math.cos(th) - cy * Math.sin(th));
          let py = up + cy - (cx * Math.sin(th) + cy * Math.cos(th));
          let pz = 0;
          if (land > 0) {
            // the mirrored plug lands where its shapes meet the pocket: corner at pl.at (base coords, y down)
            const tx = pl.at[0] + W, ty = topNow + T - pl.depth, tz = -(b.h - pl.at[1] - pl.board.h);
            px = lerp(px, tx, land); py = lerp(py, ty, land); pz = lerp(0, tz, land);
          }
          plugG.rotation.z = th;
          plugG.position.set(px, py, pz);
        },
      });
    }
    steps.push({
      title: "Surface", caption: `Surfacing bit: takes the plug board's excess and ${s.surface} mm of the base. The inlay comes out flush.`, dur: 5,
      run: (p) => {
        vbit.visible = false; mill.visible = false; hold.g.visible = true;
        if (pl) {
          // the backing is planed away from the top down; its face on the base (local y = T - depth) stays
          const k = Math.max(0.001, 1 - seg(p, 0.1, 0.9)), hb = pl.board.t - pl.depth;
          backing!.scale.y = k; backing!.position.y = hb - (hb * k) / 2;
        }
        planeBase(seg(p, 0.1, 0.9));
        if (pl && p >= 0.9) { plugG.visible = false; pocketFill.visible = false; inlay!.visible = true; }
        surf.visible = p < 0.97;
        const rows = 6, q = seg(p, 0.05, 0.95), r = Math.min(rows - 1, Math.floor(q * rows)), f = q * rows - r;
        // the cutter (radius 11) runs with its edge 0.5 mm past the board's edges, as the G-code does
        const e = 11 - 0.5, x = r % 2 ? lerp(b.w - e, e, f) : lerp(e, b.w - e, f);
        surf.position.set(x, topNow - s.surface + (p < 0.05 ? 60 * (1 - p / 0.05) : 0), -lerp(e, b.h - e, r / (rows - 1)));
        (surf.userData.rot as THREE.Group).rotation.y = p * 300;
      },
    });
    if (s.cutout?.length) {
      // the end mill goes round the piece through the board, then the piece lifts out
      const cutPlan = toPlan(s.cutout, b.h), top = topNow - s.surface;
      const cutTrack = pathTrack(cutPlan, top + 0.2, "#2a211a");
      base.add(cutTrack.line);
      const piece = new THREE.Mesh(new THREE.ExtrudeGeometry(shapesOf(cutPlan, simplifyStride(cutPlan, 3000)), { depth: top, bevelEnabled: false }).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: b.color, transparent: true, opacity: 0.0, roughness: 0.8 }));
      piece.castShadow = true;
      base.add(piece);
      const resetBefore = reset;
      reset = () => { resetBefore(); cutTrack.at(0); cutTrack.line.visible = false; piece.visible = false; piece.position.y = 0; };
      steps.push({
        title: "Cut out", caption: "End mill: cuts the piece out of the board, through, with small tabs. Cut the tabs and sand them flush.", dur: 5,
        run: (p) => {
          surf.visible = false;
          if (inlay) inlay.visible = !!pl;
          cutWith(mill, cutTrack, top, 0, seg(p, 0, 0.75));
          if (p >= 0.75) mill.visible = false;
          const lift = seg(p, 0.78, 1);
          piece.visible = lift > 0;
          (piece.material as THREE.MeshStandardMaterial).opacity = 0.55 * lift;
          piece.position.y = 25 * lift;
        },
      });
    }
    backFromCloseUp(steps, 0, topNow);
    return steps;
  }

  function kit(s: KitStory): Step[] {
    const sh = s.sheet;
    world.add(spoilboard(s.table, s.pitch));
    const PLY = new THREE.Color("#d9c398"), KITC = new THREE.Color("#9fc7bf");
    const sheetM = mat("#d9c398"), partM = mat("#d9c398");
    const sheetG = new THREE.Group();
    // the skeleton: the sheet with every part's outline as a hole, so the parts can lift out of it
    const rect = [sh.x, sh.y, sh.x + sh.w, sh.y, sh.x + sh.w, sh.y + sh.h, sh.x, sh.y + sh.h];
    const skel = new THREE.Mesh(new THREE.ExtrudeGeometry(shapesOf([rect, ...s.parts.map((p) => p.loops[0]).filter(Boolean)]), { depth: sh.t, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2), sheetM);
    skel.castShadow = skel.receiveShadow = true;
    sheetG.add(skel);
    const parts = s.parts.map((p) => {
      const m = partBody(p.loops, sh.t, p.cb, p.cbd, partM);
      sheetG.add(m);
      return { m };
    });
    // Until it is cut, each pocket (or hole, without pockets) is filled with a plug of sheet, so the sheet goes down whole.
    const plugs: { m: THREE.Object3D; loop: number[] }[] = [];
    const plug = (l: number[], y0: number, h: number) => {
      const m = new THREE.Mesh(new THREE.ExtrudeGeometry(shapesOf([l]), { depth: h, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2), sheetM);
      m.position.y = y0;
      m.castShadow = m.receiveShadow = true;
      sheetG.add(m);
      plugs.push({ m, loop: l });
      return plugs.length - 1;
    };
    const pocketPlug = new Map<number[], number>(), holePlug = new Map<number[], number>();
    for (const p of s.parts) {
      const d = p.cb.length ? Math.min(p.cbd, sh.t - 0.5) : 0;
      for (const l of p.cb) pocketPlug.set(l, plug(l, sh.t - d - 0.01, d));
      for (const l of p.loops.slice(1)) holePlug.set(l, plug(l, 0.01, sh.t - d - 0.03));
    }
    // one cut per loop, as the file does: pockets, then holes, then outlines; no lines jumping between them
    const loopLen = (l: number[]) => { let len = 0; for (let i = 0, n = l.length / 2, k = n - 1; i < n; k = i++) len += Math.hypot(l[2 * i] - l[2 * k], l[2 * i + 1] - l[2 * k + 1]); return len; };
    const track = (l: number[], y: number, color: string, opens: number[]) => { const tr = pathTrack([l], y, color); sheetG.add(tr.line); return { tr, len: loopLen(l), opens, hole: opens.length > 0 }; };
    const cuts = [
      ...s.parts.flatMap((p) => p.cb.map((l) => track(l, sh.t + 0.15, "#2a211a", [pocketPlug.get(l)!]))),
      ...s.parts.flatMap((p) => p.loops.slice(1).map((l) => track(l, sh.t + 0.15, "#2a211a", [holePlug.get(l)!]))),
      ...s.parts.filter((p) => p.loops[0]).map((p) => track(p.loops[0], sh.t + 0.15, "#2a211a", [])),
    ];
    const flipSheet = new THREE.Group(); // flips a taped sheet over before it goes down
    flipSheet.add(sheetG);
    world.add(flipSheet);
    // what holds it: tape and CA under it, or washers bolted into the grid holes just outside its edges
    const tape = new THREE.Group();
    const t1 = boxAt(sh.w - 4, 0.3, sh.h - 4, BLUE); t1.position.set(sh.x + sh.w / 2, 0.15, -(sh.y + sh.h / 2));
    tape.add(t1, caDots(sh.x + 2, sh.y + 2, sh.w - 4, sh.h - 4));
    if (!s.washers) {
      const back = boxAt(sh.w - 4, 0.3, sh.h - 4, BLUE); back.position.set(sh.x + sh.w / 2, -0.15, -(sh.y + sh.h / 2));
      sheetG.add(back);
    }
    const holds: THREE.Group[] = [];
    if (s.washers) {
      const t = s.table, xs: number[] = [], ys: number[] = [];
      for (let x = t.x0 + t.holeOff; x <= t.x0 + t.w - t.holeOff + 0.01; x += s.pitch) xs.push(x);
      for (let y = t.y0 + t.holeOff; y <= t.y0 + t.h - t.holeOff + 0.01; y += s.pitch) ys.push(y);
      const R = 15; // 30 mm washer
      const along = (v: number[], a: number, b: number) => { const ok = v.filter((q) => q > a + R && q < b - R); return ok.length <= 3 ? ok : [ok[0], ok[Math.floor(ok.length / 2)], ok[ok.length - 1]]; };
      const edge = (pts: [number, number][]) => pts.forEach(([x, y]) => {
        const g = new THREE.Group();
        const w = new THREE.Mesh(new THREE.CylinderGeometry(R, R, 1.6, 28), STEEL); w.castShadow = true; w.position.y = 0.8;
        g.add(w, bolt(0, 0, 1.6));
        g.position.set(x, sh.t, -y);
        holds.push(g);
      });
      const screw = (pts: [number, number][]) => pts.forEach(([x, y]) => {
        const g = new THREE.Group();
        const hd = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, 1.4, 16), STEEL); hd.position.y = 0.7; hd.castShadow = true;
        g.add(hd); g.position.set(x, sh.t, -y); holds.push(g);
      });
      // a hole 2..14 mm outside an edge takes a washer there; an edge without one is screwed through its border
      const out = (v: number[], e: number, dir: number) => v.find((q) => (q - e) * dir >= 2 && (q - e) * dir <= 14);
      const inset = Math.max(8, s.border / 2);
      const L = out(xs, sh.x, -1), Rt = out(xs, sh.x + sh.w, 1), B = out(ys, sh.y, -1), Tp = out(ys, sh.y + sh.h, 1);
      const ay = along(ys, sh.y, sh.y + sh.h), ax = along(xs, sh.x, sh.x + sh.w);
      const third = (a: number, b: number) => [a + (b - a) * 0.15, (a + b) / 2, a + (b - a) * 0.85];
      if (L !== undefined && ay.length) edge(ay.map((y) => [L, y])); else screw(third(sh.y, sh.y + sh.h).map((y) => [sh.x + inset, y]));
      if (Rt !== undefined && ay.length) edge(ay.map((y) => [Rt, y])); else screw(third(sh.y, sh.y + sh.h).map((y) => [sh.x + sh.w - inset, y]));
      if (B !== undefined && ax.length) edge(ax.map((x) => [x, B])); else screw(third(sh.x, sh.x + sh.w).map((x) => [x, sh.y + inset]));
      if (Tp !== undefined && ax.length) edge(ax.map((x) => [x, Tp])); else screw(third(sh.x, sh.x + sh.w).map((x) => [x, sh.y + sh.h - inset]));
      world.add(...holds);
    } else world.add(tape);
    const tool = spindle("end");
    world.add(tool);
    const away = new THREE.Vector3(sh.x + sh.w * 0.6, sh.t + 140, -(sh.y + sh.h * 0.5));
    frameTable(s.table);

    reset = () => {
      sheetG.visible = false; sheetG.position.set(0, 60, 0);
      parts.forEach((p) => p.m.position.set(0, 0, 0));
      plugs.forEach((q) => { q.m.visible = true; });
      cuts.forEach((c) => { c.tr.at(0); c.tr.line.visible = false; });
      partM.color.copy(PLY);
      tape.visible = false; tape.children[0].visible = true; tape.children[1].visible = true;
      tape.children[1].children.forEach((d) => { d.visible = false; });
      flipSheet.rotation.set(0, 0, 0); flipSheet.position.set(0, 0, 0);
      holds.forEach((h) => { h.visible = false; });
      tool.visible = false; tool.position.copy(away);
    };
    const drop: Step = {
      title: "Sheet down", caption: s.washers ? `Lay the ${s.label} on the bare spoilboard, its edges just inside a row and a column of holes.` : `Tape the back of the ${s.label} too (face down on the bench), flip it over, set it down on the tape and press for 30 s.`, dur: s.washers ? 2.4 : 4,
      run: (p) => {
        sheetG.visible = true;
        if (s.washers) { sheetG.position.y = 60 * (1 - seg(p, 0, 0.7)); return; }
        const f = seg(p, 0, 0.45), a = seg(p, 0.45, 0.85), up = Math.max(60, sh.h / 2 + 20);
        sheetG.position.y = 0.6 + up * (1 - a);
        flipX(flipSheet, Math.PI * (1 - ease(f)), sh.t / 2 + 0.6 + up, sh.y + sh.h / 2, 0);
        if (f >= 1) { flipSheet.rotation.set(0, 0, 0); flipSheet.position.set(0, 0, 0); }
      },
    };
    const steps: Step[] = [];
    if (s.washers) {
      steps.push(drop, {
        title: "Washers", caption: "Bolt big washers (M6 × 30 mm) into the holes just outside the sheet, overlapping its edge. Where no hole is close, screw through the edge. The parts keep clear of them.", dur: 3,
        run: (p) => holds.forEach((h, k) => {
          const q = seg(p, (k / holds.length) * 0.7, (k / holds.length) * 0.7 + 0.3);
          h.visible = q > 0; h.position.y = sh.t + 25 * (1 - q); h.rotation.y = q * TAU;
        }),
      });
    } else {
      steps.push({
        title: "Tape and CA", caption: "Blue tape on the spoilboard, then CA dots spread evenly over all of it, a few mm in from the edges. Nothing holds the edges, so the parts can sit close to them.", dur: 2.8,
        run: (p) => {
          tape.visible = true;
          tape.children[0].visible = p > 0;
          (tape.children[0] as THREE.Mesh).scale.x = Math.max(0.01, seg(p, 0, 0.35));
          const dots = tape.children[1].children;
          dots.forEach((d, i) => { d.visible = seg(p, 0.4 + (0.55 * i) / dots.length, 0.42 + (0.55 * i) / dots.length) > 0; });
        },
      }, drop);
    }
    steps.push({
      title: "Zero", caption: "Zero X0 Y0 on the sheet's bottom-left corner and Z0 on its top.", dur: 2.6,
      run: (p) => {
        tool.visible = true;
        const a = seg(p, 0, 0.6), c = seg(p, 0.6, 1);
        tool.position.set(lerp(away.x, sh.x, a), lerp(away.y, sh.t + 30, a) - 30 * c, lerp(away.z, -sh.y, a));
        (tool.userData.rot as THREE.Group).rotation.y = p * 40;
      },
    });
    const total = cuts.reduce((a, q) => a + q.len, 0) || 1;
    steps.push({
      title: "Cut", caption: "The file drills the bolt holes and their flat pockets, then ramps round each outline. Small tabs hold the parts in the sheet to the end.", dur: Math.min(10, 4 + parts.length * 0.5),
      run: (p) => {
        tool.visible = true;
        const a = seg(p, 0, 0.06), c = seg(p, 0.06, 0.95), d = seg(p, 0.95, 1);
        let acc = 0, pos: THREE.Vector3 | null = null;
        plugs.forEach((q) => { q.m.visible = true; });
        for (const q of cuts) {
          const f = Math.min(1, Math.max(0, (c * total - acc) / q.len));
          acc += q.len;
          q.tr.line.visible = f > 0;
          if (f >= 1) { q.opens.forEach((i) => { if (plugs[i]) plugs[i].m.visible = false; }); if (q.hole) q.tr.line.visible = false; } // cut: the pocket or hole opens, its line goes with it
          if (f <= 0) { q.tr.line.geometry.setDrawRange(0, 0); continue; }
          const at = q.tr.at(f);
          if (f < 1 || !pos) pos = at;
          if (f < 1) break;
        }
        if (!pos) {
          const st = cuts[0]?.tr.at(0.0001) ?? new THREE.Vector3(sh.x, 0, -sh.y);
          cuts[0]?.tr.line.geometry.setDrawRange(0, 0);
          tool.position.set(lerp(sh.x, st.x, a), sh.t + 30 * (1 - a), lerp(-sh.y, st.z, a));
        } else tool.position.set(pos.x, 1 + 140 * d, pos.z);
        (tool.userData.rot as THREE.Group).rotation.y = p * 300;
      },
    });
    steps.push({
      title: "Lift out", caption: "Lift the sheet off (a putty knife under taped sheets), cut the tabs and sand them flush. Keep the kit with your machine.", dur: 3,
      run: (p) => {
        tool.visible = false;
        cuts.forEach((q) => { q.tr.line.visible = false; });
        plugs.forEach((q) => { q.m.visible = false; });
        parts.forEach((q, k) => { q.m.position.y = 28 * ease(seg(p, (k / parts.length) * 0.5, (k / parts.length) * 0.5 + 0.5)); });
        partM.color.lerpColors(PLY, KITC, seg(p, 0.2, 0.8));
      },
    });
    return steps;
  }

  return {
    show(story) {
      simClear();
      running = false; auto = false;
      scene.remove(world);
      world.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose?.(); });
      world = new THREE.Group();
      scene.add(world);
      steps = story.kind === "fixing" ? fixing(story) : story.kind === "kit" ? kit(story) : round(story);
      cur = 0; t = 0;
      apply(0, 0);
      resize();
      return steps.map((s) => ({ title: s.title, caption: s.caption }));
    },
    goto(k, play) {
      if (sim) { simClear(); simChanged(); }
      cur = Math.max(0, Math.min(steps.length - 1, k)); t = 0; swingBack = false;
      camera.position.copy(ovPos); controls.target.copy(ovTarget); // each chosen step starts from the overview
      apply(cur, 0); running = play; auto = false; changed();
    },
    play() { if (sim) { simClear(); simChanged(); } if (t >= 1) { t = 0; } if (!running && cur >= steps.length - 1 && t >= 1) cur = 0; running = true; auto = true; changed(); },
    pause() { running = false; changed(); },
    playing: () => running,
    step: () => cur,
    onChange(fn) { listeners.push(fn); },
    sim(spec) { if (spec) simLoad(spec); else if (sim) { simClear(); apply(cur, t); simChanged(); } },
    simPlay() { if (!sim) return; if (sim.t >= (sim.path.cum[sim.path.n - 1] ?? 0)) simAt(0); sim.playing = true; simChanged(); },
    simPause() { if (sim) { sim.playing = false; simChanged(); } },
    simSeek(frac) { if (sim) { simAt(frac * (sim.path.cum[sim.path.n - 1] ?? 0)); simChanged(); } },
    simSpeed(k) { simK = k; if (sim) { sim.speed = k; simChanged(); } },
    simInfo: () => (sim ? { t: sim.t, total: sim.path.cum[sim.path.n - 1] ?? 0, playing: sim.playing, speed: sim.speed, moves: sim.path.n } : null),
    onSim(fn) { simListeners.push(fn); },
    dispose() { simClear(); cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); renderer.dispose(); renderer.domElement.remove(); },
  };
}
