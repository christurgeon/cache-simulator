import { Simulation, type Params } from "./engine";

export interface Scenario {
  id: string;
  name: string;
  params: Partial<Params>;
  flushAtMs?: number;
  brownoutAtMs?: number;
  /** Caption shown under the chapter buttons. `**text**` is emphasised. */
  caption: string;
}

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "steady",
    name: "Steady state",
    params: {},
    caption:
      "The cache absorbs about 87% of reads, so the DB sees roughly **260/s against 400/s** of capacity (ρ ≈ 0.65). Timeouts are vanishingly rare.",
  },
  {
    id: "flush",
    name: "Flush the cache",
    params: {},
    flushAtMs: 3000,
    caption:
      "The hottest keys refill in the first ~200 ms, before the queue passes μ·T, so h holds near 50% and the DB runs at **ρ ≈ 2.5**. Every other answer arrives after its caller has left, so it never refills. One TTL after the flush those hot keys expire together: h drops to zero and ρ to 5.",
  },
  {
    id: "retries",
    name: "Add retries",
    params: { retries: 2 },
    flushAtMs: 3000,
    caption:
      "Two retries push the DB to **ρ ≈ 7.5**, and the queue grows by about 2,600/s, four times faster than without retries. After the cliff, ρ passes 15. Same trigger, much deeper hole.",
  },
  {
    id: "shed",
    name: "Shed load",
    params: { shed: true, retries: 2 },
    flushAtMs: 3000,
    caption:
      "The queue is capped at μ·T/2, so no query waits anywhere near T. Rejected calls fail fast, and **every accepted query refills a key**. Hit rate is back about 8 s after the flush, even with retries on.",
  },
  {
    id: "coalesce",
    name: "Coalescing alone",
    params: { coalesce: true },
    flushAtMs: 3000,
    caption:
      "One fetch per key cuts DB load to **distinct missing keys**. Hot keys recover, but the long tail keeps the queue seconds deep, so h stalls around 65%. One TTL later the early-filled keys expire together and h dips below 20%.",
  },
  {
    id: "async",
    name: "Async fill",
    params: { asyncFill: true },
    flushAtMs: 3000,
    caption:
      "Late answers still write the cache, so h climbs to almost 90% as the DB works through a **backlog of duplicate queries**. Then keys refilled together expire together one TTL later, h falls to about 40%, and the recovery stalls. Fragile.",
  },
  {
    id: "brownout",
    name: "Brownout",
    params: {},
    brownoutAtMs: 3000,
    caption:
      "No flush: the DB just slows to μ/4 for 5 s. The queue passes μ·T, expiring keys can't refill, and h decays to zero within about 20 s. **A 5-second slowdown becomes a permanent outage.** Turn on Shed load and replay it.",
  },
];

export function start(s: Scenario, seed?: number, overrides: Partial<Params> = {}): Simulation {
  const sim = new Simulation({ ...s.params, ...overrides }, seed);
  if (s.flushAtMs !== undefined) sim.scheduleFlush(s.flushAtMs);
  if (s.brownoutAtMs !== undefined) sim.brownout(5000, s.brownoutAtMs);
  return sim;
}
