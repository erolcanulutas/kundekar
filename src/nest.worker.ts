/// <reference lib="webworker" />
// Searches for a tight kit layout off the main thread, reporting each improvement.
import { nestKit } from "./core/nest";
import type { FixtureSettings, KitItem, Sheet } from "./core/fixtures";

export interface NestRequest { id: number; items: KitItem[]; s: FixtureSettings; maxW: number; maxH: number; budgetMs: number; seed: number }
export interface NestResponse { id: number; sheets: Sheet[]; tries: number; area: number; score: number; done: boolean }

self.onmessage = (e: MessageEvent<NestRequest>) => {
  const q = e.data;
  const post = (r: NestResponse) => (self as unknown as Worker).postMessage(r);
  let last = 0;
  const res = nestKit(q.items, q.s, q.maxW, q.maxH, q.budgetMs, (r) => {
    const now = performance.now();
    if (now - last > 150) { last = now; post({ id: q.id, ...r, done: false }); } // not more than a few updates a second
  }, q.seed);
  post({ id: q.id, ...res, done: true });
};
