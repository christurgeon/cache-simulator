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
      "The cache absorbs about 90% of reads, so the DB sees roughly **250/s against 400/s** of capacity (ρ ≈ 0.6). Every request beats its deadline.",
  },
  {
    id: "flush",
    name: "Flush the cache",
    params: {},
    flushAtMs: 3000,
    caption:
      "Everything falls through and ρ jumps to about 5. Hit rate holds near 50% only because the hottest keys refilled in the first ~200 ms. Everything else completes after its caller left, so it **never refills**. Watch for the cliff one TTL after the flush.",
  },
  {
    id: "retries",
    name: "Add retries",
    params: { retries: 2 },
    flushAtMs: 3000,
    caption:
      "Two retries push offered DB load to about **3,000/s on a 400/s database**. The queue grows by tens of thousands a minute. Same trigger, deeper hole.",
  },
  {
    id: "shed",
    name: "Shed load",
    params: { shed: true, retries: 2 },
    flushAtMs: 3000,
    caption:
      "The queue is capped at μ·T/2, so wait stays under T/2. Rejected calls fail fast, and **every accepted query refills a key**. Hit rate is back within about 10 s, even with retries on.",
  },
  {
    id: "coalesce",
    name: "Coalescing alone",
    params: { coalesce: true },
    flushAtMs: 3000,
    caption:
      "One fetch per key cuts DB load to **distinct missing keys**. Hot keys recover, but the long tail keeps the queue seconds deep. It stalls around 65%, then dips one TTL later when the early-filled keys expire together.",
  },
  {
    id: "async",
    name: "Async fill",
    params: { asyncFill: true },
    flushAtMs: 3000,
    caption:
      "Late answers still write the cache, so h climbs as the DB chews through a **backlog of duplicate queries**. Then keys refilled together expire together one TTL later, and the backlog swallows the wave. Fragile.",
  },
  {
    id: "brownout",
    name: "Brownout",
    params: {},
    brownoutAtMs: 3000,
    caption:
      "No flush: the DB just slows to μ/4 for 5 s. The queue passes μ·T, expiring keys can't refill, and h decays to zero over one TTL. **A 5-second slowdown becomes a permanent outage.** Turn on Shed load and replay it.",
  },
];

export function start(s: Scenario, seed?: number, overrides: Partial<Params> = {}): Simulation {
  const sim = new Simulation({ ...s.params, ...overrides }, seed);
  if (s.flushAtMs !== undefined) sim.scheduleFlush(s.flushAtMs);
  if (s.brownoutAtMs !== undefined) sim.brownout(5000, s.brownoutAtMs);
  return sim;
}
