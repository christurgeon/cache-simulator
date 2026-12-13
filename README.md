# cache-simulator

Two simulations of how caches behave: one for what to evict, one for what happens when the cache disappears.

| | What it asks | Language |
| --- | --- | --- |
| [`stampede/`](stampede) | If you flush the cache in front of a database, does it ever come back? | TypeScript, runs in the browser |
| [`eviction/`](eviction) | How close does LRU get to Bélády's optimal replacement policy? | C |

## stampede: the load-bearing cache

The database can serve a fifth of read traffic and the cache serves the rest. Flush the cache, or slow the database down for five seconds, and the system can get stuck in a *metastable failure*. The DB queue grows past `μ·T`, every answer arrives after its caller has timed out, late answers never refill the cache, and the overload outlives whatever triggered it.

The page is a discrete-event simulation: Poisson arrivals, Zipf(1.0) reads over 10,000 keys, 16 DB workers with exponential service times, client timeouts, and retries with jittered exponential backoff. You can toggle the standard fixes (load shedding, request coalescing, async cache fill, deadline propagation, TTL jitter) and watch the queueing math update live.

Each walkthrough caption is backed by a test that runs the scenario across five seeds. For example: a flush with no fixes stays stuck, a 5-second brownout becomes a permanent outage, shedding recovers about 8 s after a flush even with retries, and deadline propagation pins queue wait near T.

### Run it locally

You need Node 20 or newer.

```bash
cd stampede
npm ci
npm run dev       # open http://localhost:8000
```

`npm run dev` serves the page with esbuild and rebuilds `src/` on every reload, so edit and refresh. Restart it after editing `index.html`. Add `#flush`, `#brownout` or another chapter id to the URL to open straight into that scenario.

```bash
npm test          # vitest: engine primitives plus every walkthrough claim
npm run typecheck
npm run build     # writes a static dist/index.html and dist/app.js you can open or host anywhere
```

- `src/engine.ts`: the simulation. Pure, seeded and deterministic, with no DOM.
- `src/scenarios.ts`: walkthrough chapters and their captions.
- `src/web/main.ts`: canvas diagram, charts and controls.
- `test/engine.test.ts`: the claims.

## eviction: LRU vs. Bélády

A set-associative cache simulator I first wrote in 2019 for a computer architecture course, since rewritten. It replays a trace of addresses through an N-way cache and reports hits and misses under LRU or Bélády's clairvoyant policy, which evicts the line whose next use is furthest in the future and is the upper bound any real policy can reach.

```bash
cd eviction
make
./cachesim 2 LRU data/ex1.dat           # ASSOCIATIVITY POLICY INPUT_FILE [CACHE_SIZE]
./cachesim 4 Belady data/ex2.dat 512    # B is accepted for Belady
make test
```

Associativity can be any value that divides the cache size (default 256 lines). Bélády precomputes next-use indices in O(n log n). `make test` checks output byte-for-byte against golden files captured from the original implementation (the hit rate is still computed in single precision, as it was then), checks that bad input is rejected, and checks that Bélády never loses to LRU.

```
$ ./cachesim 2 LRU data/ex1.dat
Cache size: 256
Cache associativity: 2
Cache sets: 128
Cache algorithm: LRU
1 (miss)
33 (miss)
2 (miss)
34 (miss)
65 (miss)
1 (hit)
66 (miss)
2 (hit)
97 (miss)
65 (hit)
Cache accesses: 10
Cache hits: 3
Cache misses: 7
Overall hit rate: 0.300000
```

For an interactive LRU diagram and an overview of eviction policies, see [Software Engineering Interview Concepts](https://christurgeon.com/blog/software-engineering-interview-concepts#caching-strategies-and-eviction).

## License

MIT
