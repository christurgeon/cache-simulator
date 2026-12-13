import { DEFAULTS, STEP_MS, WORKERS, Simulation, derive, type Params, type Sample, type SpawnKind } from "../engine";
import { SCENARIOS, start, type Scenario } from "../scenarios";

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as T;
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const ms = (v: number) => (v >= 1000 ? (v / 1000).toFixed(1) + " s" : fmt(v) + " ms");
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const C = { ink: "#fafafa", mu: "#8f8f8f", dim: "#5c5c5c", ln: "#232323", ln2: "#333", red: "#ff453a", bg: "#000", pn: "#0c0c0c" };

type NumKey = "lambda" | "mu" | "timeoutMs" | "retries" | "ttlSec";
type BoolKey = "shed" | "coalesce" | "asyncFill" | "deadlinePropagation" | "ttlJitter";

const SLIDERS: { k: NumKey; l: string; min: number; max: number; st: number; u: string; h: string }[] = [
  { k: "lambda", l: "Traffic λ", min: 500, max: 4000, st: 100, u: "/s", h: "Read requests per second from clients" },
  { k: "mu", l: "DB capacity μ", min: 100, max: 1000, st: 50, u: "/s", h: "Queries per second the DB can finish" },
  { k: "timeoutMs", l: "Client timeout T", min: 100, max: 2000, st: 50, u: " ms", h: "Callers give up after this" },
  { k: "retries", l: "Retries", min: 0, max: 3, st: 1, u: "", h: "Extra attempts after a timeout or rejection" },
  { k: "ttlSec", l: "Cache TTL", min: 5, max: 60, st: 1, u: " s", h: "How long a filled key stays fresh" },
];
const TOGGLES: { k: BoolKey; l: string; h: (s: Simulation) => string }[] = [
  { k: "shed", l: "Shed load", h: (s) => `Reject when queue > μ·T/2 (${fmt(s.shedThreshold)} queries)` },
  { k: "coalesce", l: "Coalesce misses", h: () => "One DB fetch per key, shared by every waiter" },
  { k: "asyncFill", l: "Async fill", h: () => "Late answers still write the cache" },
  { k: "deadlinePropagation", l: "Deadline propagation", h: () => "Skip queued queries whose callers left" },
  { k: "ttlJitter", l: "TTL jitter ±20%", h: () => "Desynchronize expiry times" },
];

let sim: Simulation;
let paused = false;
let speed = 1;
let dirty = false;
let last: Sample | null = null;

$("#sliders").innerHTML = SLIDERS.map(
  (s) =>
    `<div class="sl"><label for="s_${s.k}">${s.l}<b id="v_${s.k}"></b></label><input type="range" id="s_${s.k}" min="${s.min}" max="${s.max}" step="${s.st}"><small>${s.h}</small></div>`,
).join("");
$("#toggles").innerHTML = TOGGLES.map(
  (t) => `<label class="tg"><input type="checkbox" id="t_${t.k}"><div><span>${t.l}</span><small id="h_${t.k}"></small></div></label>`,
).join("");

function sync(): void {
  const p = sim.params;
  for (const s of SLIDERS) {
    const el = $<HTMLInputElement>("#s_" + s.k);
    el.value = String(p[s.k]);
    el.style.setProperty("--p", ((p[s.k] - s.min) / (s.max - s.min)) * 100 + "%");
    $("#v_" + s.k).textContent = fmt(p[s.k]) + s.u;
  }
  for (const t of TOGGLES) {
    $<HTMLInputElement>("#t_" + t.k).checked = p[t.k];
    $("#h_" + t.k).textContent = t.h(sim);
  }
}
for (const s of SLIDERS)
  $("#s_" + s.k).addEventListener("input", (e) => {
    sim.params[s.k] = +(e.target as HTMLInputElement).value;
    sync();
  });
for (const t of TOGGLES)
  $("#t_" + t.k).addEventListener("change", (e) => {
    sim.params[t.k] = (e.target as HTMLInputElement).checked;
    sync();
  });

function boot(next: Simulation): void {
  sim = next;
  sim.onSpawn = spawn;
  sim.onSample = (s) => {
    last = s;
    dirty = true;
  };
  last = null;
  parts.length = 0;
  sync();
}

const capHtml = (s: Scenario) => esc(s.caption).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
$("#chips").innerHTML = SCENARIOS.map((c, i) => `<button class="btn" data-i="${i}">${c.name}</button>`).join("");
const FREE_CAPTION = "Free play. Pick a chapter to replay a scripted failure.";
function markChapter(i: number): void {
  document.querySelectorAll("#chips .btn").forEach((b, j) => {
    b.classList.toggle("on", j === i);
    b.setAttribute("aria-pressed", String(j === i));
  });
  if (i < 0) {
    $("#cap").textContent = FREE_CAPTION;
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  }
}
function chapter(i: number): void {
  const sc = SCENARIOS[i]!;
  boot(start(sc, (Math.random() * 2 ** 31) | 0));
  $("#cap").innerHTML = capHtml(sc);
  markChapter(i);
  paused = false;
  $("#bPause").textContent = "Pause";
  if (location.hash.slice(1) !== sc.id) history.replaceState(null, "", "#" + sc.id);
}
$("#chips").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (b) chapter(+b.dataset.i!);
});

$("#eFlush").onclick = () => sim.flush();
$("#eBrown").onclick = () => sim.brownout(5000);
$("#eSpike").onclick = () => sim.spike(5000);
$("#bPause").onclick = () => {
  paused = !paused;
  $("#bPause").textContent = paused ? "Play" : "Pause";
};
$("#bSpeed").onclick = () => {
  speed = speed === 1 ? 2 : speed === 2 ? 4 : 1;
  $("#bSpeed").textContent = speed + "×";
};
$("#bReset").onclick = () => {
  boot(new Simulation({ ...sim.params }, (Math.random() * 2 ** 31) | 0));
  markChapter(-1);
};

// ---- diagram ----
const dg = $<HTMLCanvasElement>("#dg");
const cx = dg.getContext("2d")!;
let W = 0;
let H = 0;
function sizeDg(): void {
  const d = devicePixelRatio || 1;
  W = dg.clientWidth;
  H = dg.clientHeight;
  dg.width = W * d;
  dg.height = H * d;
  cx.setTransform(d, 0, 0, d, 0, 0);
}
const roDg = new ResizeObserver(sizeDg);
roDg.observe(dg);

type Node = "c" | "a" | "k" | "d";
interface Particle {
  p: SpawnKind | "look";
  t: number;
  d: number;
  o: number;
}
const parts: Particle[] = [];
const PATH: Record<Particle["p"], [Node, Node, string]> = {
  hit: ["c", "a", C.ink],
  miss: ["c", "a", C.dim],
  enqueue: ["a", "d", C.mu],
  answer: ["d", "a", C.ink],
  wasted: ["d", "a", C.red],
  timeout: ["a", "c", C.red],
  shed: ["a", "c", C.dim],
  look: ["a", "k", C.ink],
};
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
function spawn(t: SpawnKind): void {
  if (reducedMotion.matches || Math.random() > Math.min(1, 90 / sim.params.lambda) || parts.length > 900) return;
  parts.push({ p: t, t: 0, d: 0.75 + Math.random() * 0.3, o: (Math.random() - 0.5) * 14 });
  if (t === "hit") parts.push({ p: "look", t: -0.5, d: 0.6, o: (Math.random() - 0.5) * 10 });
}
function geo() {
  // Narrow screens stack the diagram vertically: clients → app, then cache and DB side by side.
  if (W < 600) {
    const bw = Math.min(176, (W - 24) / 2);
    const bh = 84;
    const pts: Record<Node, { x: number; y: number }> = {
      c: { x: W / 2, y: bh / 2 + 6 },
      a: { x: W / 2, y: H * 0.36 },
      k: { x: bw / 2 + 6, y: H * 0.66 },
      d: { x: W - bw / 2 - 6, y: H * 0.62 },
    };
    return { bw, bh, ...pts };
  }
  const bw = Math.max(96, Math.min(176, W * 0.2));
  const bh = Math.max(80, Math.min(108, H * 0.25));
  const pts: Record<Node, { x: number; y: number }> = {
    c: { x: bw / 2 + 6, y: H * 0.5 },
    a: { x: W * 0.44, y: H * 0.5 },
    k: { x: W - bw / 2 - 6, y: H * 0.2 },
    d: { x: W - bw / 2 - 6, y: H * 0.6 },
  };
  return { bw, bh, ...pts };
}
type Geo = ReturnType<typeof geo>;
const ORDER: Record<Node, number> = { c: 0, a: 1, k: 2, d: 3 };
function bez(g: Geo, f: Node, t: Node, u: number, o: number): [number, number] {
  const A = g[f];
  const B = g[t];
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const L = Math.hypot(dx, dy) || 1;
  const bend = (ORDER[f] < ORDER[t] ? 1 : -1) * L * 0.08 + o;
  const qx = (A.x + B.x) / 2 - (dy / L) * bend;
  const qy = (A.y + B.y) / 2 + (dx / L) * bend;
  const v = 1 - u;
  return [v * v * A.x + 2 * v * u * qx + u * u * B.x, v * v * A.y + 2 * v * u * qy + u * u * B.y];
}
function rr(x: number, y: number, w: number, h: number, r: number): void {
  cx.beginPath();
  cx.roundRect(x, y, w, h, r);
}
function box(n: { x: number; y: number }, g: Geo, title: string, lines: [string, string?][], alarm = false) {
  const x = n.x - g.bw / 2;
  const y = n.y - g.bh / 2;
  rr(x, y, g.bw, g.bh, 14);
  cx.save();
  cx.shadowColor = alarm ? "#ff453a66" : "#000";
  cx.shadowBlur = alarm ? 28 : 24;
  cx.fillStyle = C.pn;
  cx.fill();
  cx.restore();
  cx.lineWidth = 1;
  cx.strokeStyle = alarm ? C.red : C.ln2;
  cx.stroke();
  cx.textAlign = "left";
  cx.textBaseline = "top";
  cx.fillStyle = C.ink;
  cx.font = '600 15px Geist,system-ui,sans-serif';
  cx.fillText(title, x + 14, y + 12);
  cx.font = '500 13px "Geist Mono",ui-monospace,monospace';
  lines.forEach((l, i) => {
    cx.fillStyle = l[1] ?? C.mu;
    cx.fillText(l[0], x + 14, y + 36 + i * 18);
  });
  return { x, y };
}
function drawDg(dt: number): void {
  if (!W) return;
  const g = geo();
  cx.clearRect(0, 0, W, H);
  cx.lineWidth = 1;
  cx.strokeStyle = C.ln2;
  cx.setLineDash([3, 5]);
  for (const [f, t] of [["c", "a"], ["a", "k"], ["a", "d"]] as [Node, Node][]) {
    cx.beginPath();
    for (let i = 0; i <= 24; i++) {
      const [x, y] = bez(g, f, t, i / 24, 0);
      if (i) cx.lineTo(x, y);
      else cx.moveTo(x, y);
    }
    cx.stroke();
  }
  cx.setLineDash([]);
  for (let i = parts.length - 1; i >= 0; i--) {
    const q = parts[i]!;
    q.t += dt / q.d;
    if (q.t >= 1) {
      parts.splice(i, 1);
      continue;
    }
    if (q.t < 0) continue;
    const [f, t, col] = PATH[q.p];
    cx.fillStyle = col;
    const al = Math.min(1, (1 - q.t) * 4);
    for (let j = 3; j >= 0; j--) {
      const u = q.t - j * 0.025;
      if (u < 0) continue;
      const [x, y] = bez(g, f, t, u, q.o);
      cx.globalAlpha = al * (j ? (0.16 * (4 - j)) / 3 : 1);
      cx.beginPath();
      cx.arc(x, y, j ? 2 : 3, 0, 7);
      cx.fill();
    }
  }
  cx.globalAlpha = 1;

  const m = derive(sim);
  const e = last;
  const p = sim.params;
  box(g.c, g, "Clients", [[`λ ${fmt(p.lambda * (sim.inSpike ? 2 : 1))}/s`], [`amp ×${m.amplification.toFixed(2)}`, m.amplification > 1.1 ? C.ink : undefined]]);
  const fail = e?.failRate ?? 0;
  box(g.a, g, "App", [
    [`p99  ${ms(e?.p99Ms ?? 0)}`, (e?.p99Ms ?? 0) > p.timeoutMs * 0.8 ? C.red : undefined],
    [`fail ${(fail * 100).toFixed(0)}%`, fail > 0.01 ? C.red : undefined],
  ]);
  const h = e?.hitRate ?? 1;
  const hs = m.neededHitRate;
  const kb = box(g.k, g, "Cache", [[`hit ${(h * 100).toFixed(0)}%`, h < hs ? C.red : C.ink]]);
  const mw = g.bw - 28;
  const my = kb.y + g.bh - 20;
  rr(kb.x + 14, my, mw, 4, 2);
  cx.fillStyle = "#262626";
  cx.fill();
  rr(kb.x + 14, my, Math.max(0, mw * h), 4, 2);
  cx.fillStyle = h < hs ? C.red : C.ink;
  cx.fill();
  cx.fillStyle = C.mu;
  cx.fillRect(kb.x + 14 + mw * hs - 0.5, my - 5, 1, 14);

  const db = box(g.d, g, "Database", [[`ρ ${m.rho.toFixed(2)}`, m.rho > 1 ? C.red : undefined]], sim.inBrownout);
  const per = 8;
  const ds = Math.min(7, (g.bw - 28) / per - 3);
  for (let i = 0; i < WORKERS; i++) {
    const r = Math.floor(i / per);
    const c = i % per;
    cx.fillStyle = i < sim.busy ? (sim.inBrownout ? C.red : C.ink) : "#262626";
    cx.beginPath();
    cx.arc(db.x + 14 + ds / 2 + c * (ds + 3), db.y + g.bh - 28 + r * (ds + 3), ds / 2, 0, 7);
    cx.fill();
  }

  const Q = sim.queueLength;
  const muT = (sim.effectiveMu * p.timeoutMs) / 1000;
  const qmax = muT * 3;
  const qx = db.x;
  const qy = db.y + g.bh + 14;
  const qw = g.bw;
  rr(qx, qy, qw, 6, 3);
  cx.fillStyle = "#1c1c1c";
  cx.fill();
  if (Q) {
    rr(qx, qy, Math.max(3, Math.min(1, Q / qmax) * qw), 6, 3);
    cx.fillStyle = Q > muT ? C.red : C.ink;
    cx.fill();
  }
  const tx = qx + qw / 3;
  cx.fillStyle = C.mu;
  cx.fillRect(tx - 0.5, qy - 5, 1, 16);
  cx.font = '500 12px "Geist Mono",ui-monospace,monospace';
  cx.textBaseline = "top";
  cx.textAlign = "left";
  cx.fillText(`queue ${fmt(Q)}${Q > qmax ? " ▸" : ""}`, qx, qy + 16);
  cx.fillText(`wait  ${ms(m.waitMs)}`, qx, qy + 34);
  cx.textAlign = "right";
  cx.fillText("│ = μ·T", qx + qw, qy + 34);
  cx.textAlign = "left";
}

// ---- charts ----
interface Series {
  v: number[];
  c: string;
  w?: number;
  dash?: number[];
  fill?: boolean;
}
function chart(id: string, series: Series[], o: { max?: number; f: (v: number) => string }): void {
  const c = $<HTMLCanvasElement>(id);
  const d = devicePixelRatio || 1;
  const w = c.clientWidth;
  const h = c.clientHeight;
  if (!w) return;
  if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) {
    c.width = Math.round(w * d);
    c.height = Math.round(h * d);
  }
  const x = c.getContext("2d")!;
  x.setTransform(d, 0, 0, d, 0, 0);
  x.clearRect(0, 0, w, h);
  const L = 54, R = 8, T = 8, B = 22, pw = w - L - R, ph = h - T - B, n = 240;
  const mx = o.max ?? Math.max(1, ...series.flatMap((s) => s.v)) * 1.1;
  x.font = '500 11px "Geist Mono",ui-monospace,monospace';
  x.fillStyle = C.dim;
  x.strokeStyle = "#1c1c1c";
  x.lineWidth = 1;
  x.textAlign = "right";
  x.textBaseline = "middle";
  for (let i = 0; i <= 2; i++) {
    const y = T + ph - (ph * i) / 2;
    x.beginPath();
    x.moveTo(L, y);
    x.lineTo(w - R, y);
    x.stroke();
    x.fillText(o.f((mx * i) / 2), L - 8, y);
  }
  x.textBaseline = "top";
  ["−60 s", "−30 s", "now"].forEach((s, i) => {
    x.textAlign = i === 0 ? "left" : i === 2 ? "right" : "center";
    x.fillText(s, L + (pw * i) / 2, T + ph + 7);
  });
  for (const s of series) {
    const off = n - s.v.length;
    const pts = s.v.map((v, i) => [L + (pw * (i + off)) / (n - 1), T + ph - ph * Math.min(1, Math.max(0, v / mx))] as const);
    if (!pts.length) continue;
    if (s.fill) {
      const gr = x.createLinearGradient(0, T, 0, T + ph);
      gr.addColorStop(0, s.c + "30");
      gr.addColorStop(1, s.c + "00");
      x.fillStyle = gr;
      x.beginPath();
      x.moveTo(pts[0]![0], T + ph);
      pts.forEach((p) => x.lineTo(p[0], p[1]));
      x.lineTo(pts[pts.length - 1]![0], T + ph);
      x.fill();
    }
    x.strokeStyle = s.c;
    x.lineWidth = s.w ?? 1.6;
    x.lineJoin = "round";
    x.setLineDash(s.dash ?? []);
    x.beginPath();
    pts.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])));
    x.stroke();
  }
  x.setLineDash([]);
}
const k = (v: number) => (v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + "k" : fmt(v));
function drawCharts(): void {
  const h = sim.history;
  const T = sim.params.timeoutMs;
  chart("#c1", [{ v: h.map((e) => e.offered), c: C.dim }, { v: h.map((e) => e.wasted), c: C.red }, { v: h.map((e) => e.goodput), c: C.ink, fill: true }], { f: k });
  chart(
    "#c2",
    [
      { v: h.map((e) => Math.max(0, 1 - e.mu / Math.max(1, e.offered)) * 100), c: C.mu, dash: [4, 4], w: 1 },
      { v: h.map((e) => e.hitRate * 100), c: C.ink, fill: true },
    ],
    { max: 100, f: (v) => fmt(v) + "%" },
  );
  const wm = Math.max(T * 2, Math.max(0, ...h.map((e) => e.queueWaitMs)) * 1.1);
  chart("#c3", [{ v: h.map(() => T), c: C.red, dash: [4, 4], w: 1 }, { v: h.map((e) => e.queueWaitMs), c: C.ink, fill: true }], { max: wm, f: ms });
}

// ---- cards + status ----
const card = (f: string, v: string, s: string, bad: boolean) =>
  `<div class="card${bad ? " bad" : ""}"><div class="f">${f}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
const STATUS = {
  healthy: "Healthy",
  stuck: "Stuck: DB answers arrive after callers leave",
  overloaded: "Overloaded",
  recovering: "Recovering",
} as const;
function ui(): void {
  const m = derive(sim);
  const p = sim.params;
  $("#cards").innerHTML = [
    card(
      "λ_db = λ·(1−h)·A",
      fmt(m.lambdaDb) + "/s",
      `${fmt(m.lambda)} × ${(1 - m.hitRate).toFixed(2)} × ${m.amplification.toFixed(2)} ≈ ${fmt(m.lambda * (1 - m.hitRate) * m.amplification)}/s${p.coalesce || p.shed ? " before coalescing and shedding" : ""}`,
      false,
    ),
    card("ρ = λ_db / μ", m.rho.toFixed(2), `${fmt(m.lambdaDb)} ÷ ${fmt(m.mu)}. Above 1, the queue grows without bound.`, m.rho > 1),
    card("W = Q / μ", ms(m.waitMs), `${fmt(sim.queueLength)} queued ÷ ${fmt(m.mu)}/s, against T = ${ms(p.timeoutMs)}`, m.waitMs > p.timeoutMs),
    card("h* = 1 − μ/(λ·A)", (m.neededHitRate * 100).toFixed(0) + "%", `The hit rate the DB needs to keep up. Now ${(m.hitRate * 100).toFixed(0)}%.`, m.hitRate < m.neededHitRate),
    card("Goodput", (m.goodputShare * 100).toFixed(0) + "%", `${fmt(m.goodput)}/s served on time. ${(m.wastedShare * 100).toFixed(0)}% of DB answers arrive too late to use.`, m.goodputShare < 0.95),
  ].join("");
  $("#st").textContent = STATUS[m.status];
  $("#pill").classList.toggle("bad", m.status === "stuck" || m.status === "overloaded");
}

let tp = 0;
let acc = 0;
function loop(t: number): void {
  const dt = Math.min(0.05, (t - (tp || t)) / 1000);
  tp = t;
  if (!paused) {
    acc += dt * 1000 * speed;
    while (acc >= STEP_MS) {
      sim.step();
      acc -= STEP_MS;
    }
    if (dirty && last) {
      dirty = false;
      ui();
      drawCharts();
    }
  }
  drawDg(paused ? 0 : dt * speed);
  requestAnimationFrame(loop);
}

const fromHash = () => SCENARIOS.findIndex((s) => s.id === location.hash.slice(1));
if (fromHash() >= 0) chapter(fromHash());
else boot(new Simulation({ ...DEFAULTS } satisfies Params));
addEventListener("hashchange", () => {
  const i = fromHash();
  if (i >= 0) chapter(i);
});
requestAnimationFrame(loop);
const roCh = new ResizeObserver(() => {
  if (last) drawCharts();
});
roCh.observe($(".charts"));
