import { describe, expect, it } from "vitest";
import { MinHeap, KEYS, Simulation, derive, recent, rng, zipfKey } from "../src/engine";
import { SCENARIOS, start } from "../src/scenarios";

const SEEDS = [1, 2, 3, 4, 5];
const byId = (id: string) => SCENARIOS.find((s) => s.id === id)!;

/** Run a scenario and return mean metrics over [from, to) seconds. */
function window(sim: Simulation, from: number, to: number) {
  const seen: Simulation["history"] = [];
  sim.onSample = (s) => {
    if (s.t > from * 1000 && s.t <= to * 1000) seen.push(s);
  };
  sim.runUntil(to * 1000);
  const n = seen.length;
  return {
    hitRate: recent(seen, "hitRate", n),
    goodputShare: recent(seen, "goodput", n) / recent(seen, "logical", n),
    queue: recent(seen, "queue", n),
    wait: recent(seen, "queueWaitMs", n),
    wastedShare: recent(seen, "wasted", n) / Math.max(1, recent(seen, "dbDone", n)),
    enqueued: recent(seen, "enqueued", n),
    rho: recent(seen, "enqueued", n) / recent(seen, "mu", n),
    timeouts: seen.reduce((a, e) => a + e.timeouts, 0),
    maxWait: Math.max(0, ...seen.map((e) => e.maxQueueWaitMs)),
    queueGrowth: n > 1 ? ((seen[n - 1]!.queue - seen[0]!.queue) * 1000) / (seen[n - 1]!.t - seen[0]!.t) : 0,
  };
}

describe("primitives", () => {
  it("rng is deterministic per seed", () => {
    const a = rng(7);
    const b = rng(7);
    for (let i = 0; i < 100; i++) expect(a()).toBe(b());
  });

  it("heap pops in order", () => {
    const h = new MinHeap<number>();
    const r = rng(3);
    const xs = Array.from({ length: 500 }, () => r());
    xs.forEach((x) => h.push(x, x));
    const out: number[] = [];
    while (h.size) out.push(h.pop());
    expect(out).toEqual([...xs].sort((a, b) => a - b));
  });

  it("zipf puts about half the mass on the top 100 keys", () => {
    const r = rng(11);
    let top = 0;
    const n = 200_000;
    for (let i = 0; i < n; i++) {
      const k = zipfKey(r());
      expect(k).toBeGreaterThanOrEqual(0);
      expect(k).toBeLessThan(KEYS);
      if (k < 100) top++;
    }
    // H(100)/H(10000) ≈ 5.187/9.788 ≈ 0.53
    expect(top / n).toBeCloseTo(0.53, 1);
  });

  it("same seed reproduces the same run", () => {
    const a = start(byId("flush"), 9);
    const b = start(byId("flush"), 9);
    a.runUntil(8000);
    b.runUntil(8000);
    expect(a.history).toEqual(b.history);
  });
});

// Each test below backs a sentence in the walkthrough captions.
describe.each(SEEDS)("claims (seed %i)", (seed) => {
  it("steady state: ρ ≈ 0.65 and timeouts are vanishingly rare", () => {
    const w = window(start(byId("steady"), seed), 10, 30);
    expect(w.hitRate).toBeGreaterThan(0.82);
    expect(w.rho).toBeGreaterThan(0.5);
    expect(w.rho).toBeLessThan(0.8);
    // timeouts is a per-second rate sampled every 250 ms; under 0.01% of ~40k requests.
    expect(w.timeouts / 4).toBeLessThan(4);
  });

  it("flush: stuck, then falls off a cliff one TTL later", () => {
    const sim = start(byId("flush"), seed);
    const during = window(sim, 6, 20);
    expect(during.hitRate).toBeGreaterThan(0.3); // hot keys refilled early
    expect(during.hitRate).toBeLessThan(0.65);
    expect(during.wastedShare).toBeGreaterThan(0.95);
    expect(during.wait).toBeGreaterThan(500);
    expect(during.rho).toBeGreaterThan(2.1);
    expect(during.rho).toBeLessThan(3);
    const after = window(sim, 26, 35);
    expect(after.hitRate).toBeLessThan(0.05);
    expect(after.goodputShare).toBeLessThan(0.05);
    expect(after.rho).toBeGreaterThan(4.5);
  });

  it("retries: amplify DB load and deepen the queue", () => {
    const base = window(start(byId("flush"), seed), 8, 15);
    const sim = start(byId("retries"), seed);
    const w = window(sim, 8, 15);
    expect(w.rho).toBeGreaterThan(6.5);
    expect(w.rho).toBeLessThan(8.5);
    expect(w.queueGrowth).toBeGreaterThan(2200);
    expect(w.queueGrowth).toBeGreaterThan(base.queueGrowth * 3);
    expect(derive(sim).amplification).toBeGreaterThan(1.5);
    expect(window(sim, 27, 35).rho).toBeGreaterThan(13);
  });

  it("shed load: recovers ~8s after the flush, queue wait stays well under T", () => {
    const sim = start(byId("shed"), seed);
    const early = window(sim, 4, 10);
    expect(early.maxWait).toBeLessThan(0.8 * 500);
    const w = window(sim, 12, 20);
    expect(w.hitRate).toBeGreaterThan(0.82);
    expect(w.goodputShare).toBeGreaterThan(0.97);
    expect(w.queue).toBeLessThan(20);
  });

  it("coalescing alone: helps but does not recover", () => {
    const flush = window(start(byId("flush"), seed), 12, 20);
    const w = window(start(byId("coalesce"), seed), 12, 20);
    expect(w.hitRate).toBeGreaterThan(flush.hitRate + 0.1);
    expect(w.hitRate).toBeLessThan(0.8);
    expect(w.wait).toBeGreaterThan(1000);
    const sim = start(byId("coalesce"), seed);
    window(sim, 0, 23);
    expect(window(sim, 23.5, 27).hitRate).toBeLessThan(0.3);
  });

  it("async fill: climbs back, then the aftershock knocks it down", () => {
    const sim = start(byId("async"), seed);
    const peak = window(sim, 18, 22.5);
    expect(peak.hitRate).toBeGreaterThan(0.83);
    const after = window(sim, 23.5, 27);
    expect(after.hitRate).toBeLessThan(0.6);
    expect(window(sim, 30, 36).hitRate).toBeLessThan(0.8);
  });

  it("brownout: a 5s slowdown becomes a permanent outage", () => {
    const sim = start(byId("brownout"), seed);
    window(sim, 0, 24);
    expect(window(sim, 24, 26).hitRate).toBeLessThan(0.1);
    const w = window(sim, 30, 40);
    expect(w.hitRate).toBeLessThan(0.1);
    expect(w.goodputShare).toBeLessThan(0.1);
  });

  it("brownout with shedding heals", () => {
    const sim = start(byId("brownout"), seed, { shed: true });
    expect(window(sim, 3, 10).maxWait).toBeLessThan(500);
    const w = window(sim, 30, 40);
    expect(w.hitRate).toBeGreaterThan(0.8);
    expect(w.goodputShare).toBeGreaterThan(0.97);
  });

  it("lowering T mid-run times requests out promptly", () => {
    const sim = start(byId("flush"), seed, { timeoutMs: 2000 });
    window(sim, 0, 3.5);
    sim.params.timeoutMs = 100;
    const w = window(sim, 3.75, 4.5);
    expect(w.timeouts).toBeGreaterThan(0);
  });

  it("deadline propagation pins queue wait near T", () => {
    const w = window(start(byId("flush"), seed, { deadlinePropagation: true }), 8, 16);
    expect(w.wait).toBeGreaterThan(400);
    expect(w.wait).toBeLessThan(600);
  });
});
