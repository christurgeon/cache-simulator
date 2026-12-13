/**
 * Discrete-time simulation of a read-through cache in front of a database.
 *
 * Clients send Poisson-distributed reads over a Zipf-distributed keyspace. Hits are served
 * from the cache; misses queue for a fixed pool of DB workers with exponential service
 * times. Callers time out after `timeoutMs` and may retry with jittered exponential backoff.
 * A DB answer only fills the cache if a caller is still waiting for it (or async fill is on),
 * which is what lets an overloaded system get stuck.
 */

export interface Params {
  /** Logical client reads per second. */
  lambda: number;
  /** DB throughput in queries per second. */
  mu: number;
  /** Client timeout. */
  timeoutMs: number;
  /** Retries after a timeout or rejection. */
  retries: number;
  /** Cache entry lifetime. */
  ttlSec: number;
  /** Share one in-flight DB fetch among all callers missing on the same key. */
  coalesce: boolean;
  /** Write DB answers to the cache even when every caller has given up. */
  asyncFill: boolean;
  /** Reject misses when the DB queue exceeds μ·T/2. */
  shed: boolean;
  /** Skip queued queries whose callers have all given up. */
  deadlinePropagation: boolean;
  /** Randomise TTLs by ±20%. */
  ttlJitter: boolean;
}

export const DEFAULTS: Readonly<Params> = Object.freeze({
  lambda: 2000,
  mu: 400,
  timeoutMs: 500,
  retries: 0,
  ttlSec: 20,
  coalesce: false,
  asyncFill: false,
  shed: false,
  deadlinePropagation: false,
  ttlJitter: false,
});

export const KEYS = 10_000;
export const WORKERS = 16;
export const STEP_MS = 2;
export const BUCKET_MS = 250;
export const HISTORY = 240;
const HIT_LATENCY_MS = 1;
const BACKOFF_BASE_MS = 100;
const BROWNOUT_FACTOR = 4;

/** Per-bucket metrics, rates in events per second. */
export interface Sample {
  t: number;
  offered: number;
  logical: number;
  goodput: number;
  enqueued: number;
  dbDone: number;
  wasted: number;
  shed: number;
  timeouts: number;
  dropped: number;
  hitRate: number;
  queue: number;
  /** Mean time spent queued by queries that started this bucket. */
  maxQueueWaitMs: number;
  /** Share of logical-or-retry requests that failed (timed out or were shed). */
  failRate: number;
  queueWaitMs: number;
  /** Effective DB capacity (lower during a brownout). */
  mu: number;
  /** p99 latency over the last second; a timed-out request counts at its timeout. */
  p99Ms: number;
}

export type SpawnKind = "hit" | "miss" | "enqueue" | "answer" | "wasted" | "timeout" | "shed";

interface Req {
  key: number;
  t0: number;
  deadline: number;
  attempt: number;
  state: 0 | 1 | 2; // pending, done, abandoned
}

interface Job {
  key: number;
  waiters: Req[];
  enqueuedAt: number;
}

/** mulberry32: small, fast, seedable PRNG so tests are deterministic. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class MinHeap<T> {
  private a: [number, T][] = [];
  get size(): number {
    return this.a.length;
  }
  peek(): number {
    return this.a.length ? this.a[0]![0] : Infinity;
  }
  push(t: number, v: T): void {
    const a = this.a;
    a.push([t, v]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p]![0] <= a[i]![0]) break;
      [a[p], a[i]] = [a[i]!, a[p]!];
      i = p;
    }
  }
  pop(): T {
    const a = this.a;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l]![0] < a[m]![0]) m = l;
        if (r < a.length && a[r]![0] < a[m]![0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top[1];
  }
}

class Fifo<T> {
  private a: T[] = [];
  private h = 0;
  get length(): number {
    return this.a.length - this.h;
  }
  push(v: T): void {
    this.a.push(v);
  }
  peek(): T | undefined {
    return this.a[this.h];
  }
  shift(): T {
    const v = this.a[this.h++]!;
    if (this.h > 4096 && this.h * 2 > this.a.length) {
      this.a = this.a.slice(this.h);
      this.h = 0;
    }
    return v;
  }
}

const ZIPF_CDF = (() => {
  const cdf = new Float64Array(KEYS);
  let s = 0;
  for (let i = 0; i < KEYS; i++) cdf[i] = s += 1 / (i + 1);
  for (let i = 0; i < KEYS; i++) cdf[i]! /= s;
  return cdf;
})();

/** Sample a key from Zipf(1.0); key 0 is the hottest. */
export function zipfKey(u: number): number {
  let lo = 0;
  let hi = KEYS - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ZIPF_CDF[m]! < u) lo = m + 1;
    else hi = m;
  }
  return lo;
}

interface Counters {
  offered: number;
  logical: number;
  goodput: number;
  hits: number;
  lookups: number;
  enqueued: number;
  dbDone: number;
  wasted: number;
  shed: number;
  timeouts: number;
  dropped: number;
  waitSum: number;
  waitN: number;
  waitMax: number;
  latencies: number[];
}

const counters = (): Counters => ({
  offered: 0,
  logical: 0,
  goodput: 0,
  hits: 0,
  lookups: 0,
  enqueued: 0,
  dbDone: 0,
  wasted: 0,
  shed: 0,
  timeouts: 0,
  dropped: 0,
  waitSum: 0,
  waitN: 0,
  waitMax: 0,
  latencies: [],
});

export class Simulation {
  readonly params: Params;
  now = 0;
  busy = 0;
  readonly history: Sample[] = [];
  onSpawn: (kind: SpawnKind) => void = () => {};
  onSample: (s: Sample) => void = () => {};

  private readonly rand: () => number;
  private readonly expiry = new Float64Array(KEYS);
  private readonly inflight = new Map<number, Job>();
  private readonly dbQueue = new Fifo<Job>();
  private readonly deadlines = new MinHeap<Req>();
  private readonly completions = new MinHeap<Job>();
  private readonly retryQueue = new MinHeap<{ key: number; attempt: number }>();
  private brownoutFrom = -1;
  private brownoutUntil = -1;
  private spikeUntil = -1;
  private flushAt = -1;
  private nextBucket = BUCKET_MS;
  private c = counters();
  private recentLatencies: number[][] = [];

  constructor(params: Partial<Params> = {}, seed = 1) {
    this.params = { ...DEFAULTS, ...params };
    this.rand = rng(seed);
    // Start warm, with expiries spread uniformly over one TTL.
    for (let i = 0; i < KEYS; i++) this.expiry[i] = this.rand() * this.params.ttlSec * 1000;
  }

  get queueLength(): number {
    return this.dbQueue.length;
  }

  /** Queue length at which shedding starts: wait ≈ T/2. */
  get shedThreshold(): number {
    return Math.max(4, Math.floor((this.effectiveMu * this.params.timeoutMs) / 2000));
  }

  get effectiveMu(): number {
    return this.inBrownout ? this.params.mu / BROWNOUT_FACTOR : this.params.mu;
  }

  get inBrownout(): boolean {
    return this.now >= this.brownoutFrom && this.now < this.brownoutUntil;
  }

  get inSpike(): boolean {
    return this.now < this.spikeUntil;
  }

  flush(): void {
    this.expiry.fill(0);
  }

  scheduleFlush(atMs: number): void {
    this.flushAt = atMs;
  }

  /** Slow the DB to μ/4 for `durationMs`, starting at `startMs` (default: now). */
  brownout(durationMs = 5000, startMs = this.now): void {
    this.brownoutFrom = startMs;
    this.brownoutUntil = startMs + durationMs;
  }

  spike(durationMs = 5000): void {
    this.spikeUntil = this.now + durationMs;
  }

  runUntil(ms: number): void {
    while (this.now < ms) this.step();
  }

  step(): void {
    const now = this.now;
    const p = this.params;
    const c = this.c;

    if (this.flushAt >= 0 && now >= this.flushAt) {
      this.flush();
      this.flushAt = -1;
    }
    const lambda = p.lambda * (now < this.spikeUntil ? 2 : 1);
    const arrivals = this.poisson((lambda * STEP_MS) / 1000);
    for (let i = 0; i < arrivals; i++) this.arrive(zipfKey(this.rand()), 0);

    while (this.retryQueue.peek() <= now) {
      const r = this.retryQueue.pop();
      this.arrive(r.key, r.attempt);
    }

    while (this.completions.peek() <= now) {
      const job = this.completions.pop();
      this.busy--;
      c.dbDone++;
      let live = 0;
      for (const r of job.waiters) {
        if (r.state === 0) {
          r.state = 1;
          live++;
          c.goodput++;
          c.latencies.push(now - r.t0 + HIT_LATENCY_MS);
        }
      }
      if (live || p.asyncFill) {
        const jitter = p.ttlJitter ? 0.8 + 0.4 * this.rand() : 1;
        this.expiry[job.key] = now + p.ttlSec * 1000 * jitter;
      }
      if (!live) c.wasted++;
      this.onSpawn(live ? "answer" : "wasted");
      if (this.inflight.get(job.key) === job) this.inflight.delete(job.key);
    }

    while (this.deadlines.peek() <= now) {
      const r = this.deadlines.pop();
      if (r.state === 0) {
        r.state = 2;
        c.timeouts++;
        c.latencies.push(now - r.t0);
        this.onSpawn("timeout");
        this.retry(r);
      }
    }

    const meanServiceMs = (WORKERS / this.effectiveMu) * 1000;
    while (this.busy < WORKERS && this.dbQueue.length) {
      const job = this.dbQueue.shift();
      if (p.deadlinePropagation && !p.asyncFill && !job.waiters.some((r) => r.state === 0)) {
        c.dropped++;
        if (this.inflight.get(job.key) === job) this.inflight.delete(job.key);
        continue;
      }
      c.waitSum += now - job.enqueuedAt;
      c.waitMax = Math.max(c.waitMax, now - job.enqueuedAt);
      c.waitN++;
      this.busy++;
      this.completions.push(now - Math.log(1 - this.rand()) * meanServiceMs, job);
    }

    this.now += STEP_MS;
    if (this.now >= this.nextBucket) {
      this.nextBucket += BUCKET_MS;
      this.sample();
    }
  }

  private arrive(key: number, attempt: number): void {
    const c = this.c;
    const p = this.params;
    c.offered++;
    if (!attempt) c.logical++;
    c.lookups++;
    if (this.expiry[key]! > this.now) {
      c.hits++;
      c.goodput++;
      c.latencies.push(HIT_LATENCY_MS);
      this.onSpawn("hit");
      return;
    }
    this.onSpawn("miss");
    const req: Req = { key, t0: this.now, deadline: this.now + p.timeoutMs, attempt, state: 0 };
    if (p.coalesce) {
      const job = this.inflight.get(key);
      if (job) {
        job.waiters.push(req);
        this.deadlines.push(req.deadline, req);
        return;
      }
    }
    if (p.shed && this.dbQueue.length >= this.shedThreshold) {
      c.shed++;
      req.state = 2;
      this.onSpawn("shed");
      this.retry(req);
      return;
    }
    const job: Job = { key, waiters: [req], enqueuedAt: this.now };
    this.dbQueue.push(job);
    c.enqueued++;
    if (p.coalesce) this.inflight.set(key, job);
    this.deadlines.push(req.deadline, req);
    this.onSpawn("enqueue");
  }

  private retry(r: Req): void {
    if (r.attempt >= this.params.retries) return;
    const delay = BACKOFF_BASE_MS * 2 ** r.attempt * (0.5 + this.rand());
    this.retryQueue.push(this.now + delay, { key: r.key, attempt: r.attempt + 1 });
  }

  private poisson(mean: number): number {
    if (mean > 30) {
      const u = 1 - this.rand();
      const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.rand());
      return Math.max(0, Math.round(mean + Math.sqrt(mean) * z));
    }
    const limit = Math.exp(-mean);
    let k = 0;
    let prod = 1;
    do {
      k++;
      prod *= this.rand();
    } while (prod > limit);
    return k - 1;
  }

  private sample(): void {
    const c = this.c;
    const f = 1000 / BUCKET_MS;
    this.recentLatencies.push(c.latencies);
    if (this.recentLatencies.length > 4) this.recentLatencies.shift();
    const lat = this.recentLatencies.flat().sort((a, b) => a - b);
    const head = this.dbQueue.peek();
    const s: Sample = {
      t: this.now,
      offered: c.offered * f,
      logical: c.logical * f,
      goodput: c.goodput * f,
      enqueued: c.enqueued * f,
      dbDone: c.dbDone * f,
      wasted: c.wasted * f,
      shed: c.shed * f,
      timeouts: c.timeouts * f,
      dropped: c.dropped * f,
      hitRate: c.lookups ? c.hits / c.lookups : 1,
      queue: this.dbQueue.length,
      queueWaitMs: c.waitN ? c.waitSum / c.waitN : head ? this.now - head.enqueuedAt : 0,
      maxQueueWaitMs: c.waitMax,
      failRate: c.offered ? (c.timeouts + c.shed) / c.offered : 0,
      mu: this.effectiveMu,
      p99Ms: lat.length ? lat[Math.floor(lat.length * 0.99)]! : 0,
    };
    this.history.push(s);
    if (this.history.length > HISTORY) this.history.shift();
    this.c = counters();
    this.onSample(s);
  }
}

/** Average a field over the last `n` samples. */
export function recent(history: readonly Sample[], key: keyof Sample, n = 4): number {
  const h = history.slice(-n);
  return h.length ? h.reduce((s, e) => s + e[key], 0) / h.length : 0;
}

/** Derived quantities shown in "The math, live". */
export function derive(sim: Simulation) {
  const h = sim.history;
  const lambda = recent(h, "logical");
  const offered = recent(h, "offered");
  const amplification = lambda ? offered / lambda : 1;
  const hitRate = recent(h, "hitRate");
  const lambdaDb = recent(h, "enqueued");
  const mu = sim.effectiveMu;
  const rho = lambdaDb / mu;
  const waitMs = (sim.queueLength / mu) * 1000;
  const neededHitRate = Math.max(0, 1 - mu / Math.max(1, offered));
  const goodput = recent(h, "goodput");
  const dbDone = recent(h, "dbDone");
  const wastedShare = dbDone ? recent(h, "wasted") / dbDone : 0;
  const goodputShare = lambda ? Math.min(1, goodput / lambda) : 1;
  let status: "healthy" | "stuck" | "overloaded" | "recovering";
  if (rho < 0.95 && goodputShare > 0.97) status = "healthy";
  else if (waitMs > sim.params.timeoutMs && wastedShare > 0.5) status = "stuck";
  else if (rho >= 1 || goodputShare < 0.8) status = "overloaded";
  else status = "recovering";
  return { lambda, offered, amplification, hitRate, lambdaDb, mu, rho, waitMs, neededHitRate, goodput, goodputShare, wastedShare, status };
}
