import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DeskSnapshot, FreeDataTape, FreeSourceStamp } from "./types.ts";

// sources.ts and feed-audit.ts import siblings without extensions and use the "@/" alias.
// This test process resolves both the way the app build does, so the real modules load.
const SRC = fileURLToPath(new URL("../../", import.meta.url));
const registerHooks = (nodeModule as { registerHooks?: (h: unknown) => unknown }).registerHooks;
assert.equal(typeof registerHooks, "function", "needs a Node that has module.registerHooks (22.15+)");
function withExt(base: string): string | null {
  for (const e of ["", ".ts", ".tsx", "/index.ts"]) if (/\.tsx?$/.test(base + e) && existsSync(base + e)) return base + e;
  return null;
}
registerHooks!({
  resolve(spec: string, ctx: { parentURL?: string }, next: (s: string, c: unknown) => unknown) {
    let hit: string | null = null;
    if (spec.startsWith("@/")) hit = withExt(SRC + spec.slice(2));
    else if (/^\.\.?\//.test(spec) && ctx.parentURL?.startsWith("file:")) {
      hit = withExt(fileURLToPath(new URL(spec, ctx.parentURL)));
    }
    return next(hit ? pathToFileURL(hit).href : spec, ctx);
  },
});
const { scoreFeeds } = await import("./feed-audit.ts");
const { DATA_FEEDS } = await import("./policy.ts");

const stamp = (id: FreeSourceStamp["id"], over: Partial<FreeSourceStamp> = {}): FreeSourceStamp => ({
  id, source: "s", sourceUrl: "u", asOf: "2026-11-20T21:10:00.000Z", ok: true, stale: false, note: "", ...over,
});
const DEBT = { totalUsd: 40690769638849.95, publicUsd: null, intragovUsd: null, asOf: "2026-11-18" };
const QUOTE = { symbol: "BTC", price: 85000, changePct24h: null, lastUpdated: "2026-11-20T21:10:00.000Z" };

/** Every other feed reports its own error, so only the fiscal and cmc rows are computed. */
function audit(freeData: Partial<FreeDataTape> | undefined) {
  const errors = DATA_FEEDS.filter((f) => f.id !== "fiscal" && f.id !== "cmc").map((f) => f.id + " down");
  const snap = {
    errors,
    fetchedAt: "2026-11-20T21:15:00.000Z",
    pullMs: 1,
    goldBtc: { ozPerBtc: null },
    freeData: freeData && { debt: null, strategyLedger: null, cmc: [], cmcBtcGapPct: null, stamps: [], ...freeData },
  } as unknown as DeskSnapshot;
  const rows = scoreFeeds(snap).rows;
  const get = (id: string) => rows.find((r) => r.id === id)!;
  return { fiscal: get("fiscal"), cmc: get("cmc") };
}

test("feed check row for U.S. debt: fresh is ok, stale is not, missing says why", () => {
  const fresh = audit({ debt: DEBT, stamps: [stamp("fiscal")] }).fiscal;
  assert.equal(fresh.ok, true);
  assert.equal(fresh.detail, "debt 40690769638850 as of 2026-11-18");
  const stale = audit({ debt: DEBT, stamps: [stamp("fiscal", { stale: true })] }).fiscal;
  assert.equal(stale.ok, false, "a stale debt reading is not shown as fine");
  assert.equal(stale.detail, "debt 40690769638850 as of 2026-11-18 (stale)");
  const failed = audit({ debt: null, stamps: [stamp("fiscal", { ok: false, stale: true, note: "HTTP 503" })] }).fiscal;
  assert.deepEqual([failed.ok, failed.detail], [false, "HTTP 503"]);
  const bare = audit({ debt: null, stamps: [] }).fiscal;
  assert.deepEqual([bare.ok, bare.detail], [false, "missing"]);
  const none = audit(undefined).fiscal;
  assert.deepEqual([none.ok, none.detail], [false, "missing"], "an older snapshot with no free data");
});

test("feed check row for CoinMarketCap: no key is optional, a real outage or stale reading is not", () => {
  const noKey = audit({ cmc: [], stamps: [stamp("cmc", { ok: false, stale: true, asOf: null, note: "key not set" })] }).cmc;
  assert.deepEqual([noKey.ok, noKey.detail], [true, "key not set (optional)"], "no key is a known optional state");
  const fresh = audit({ cmc: [QUOTE], stamps: [stamp("cmc")] }).cmc;
  assert.deepEqual([fresh.ok, fresh.detail], [true, "1 quotes · 2026-11-20T21:10:00.000Z"]);
  const stale = audit({ cmc: [QUOTE], stamps: [stamp("cmc", { stale: true })] }).cmc;
  assert.deepEqual([stale.ok, stale.detail], [false, "1 quotes · 2026-11-20T21:10:00.000Z (stale)"]);
  const down = audit({ cmc: [], stamps: [stamp("cmc", { ok: false, stale: true, asOf: null, note: "HTTP 429" })] }).cmc;
  assert.deepEqual([down.ok, down.detail], [false, "0 quotes (stale)"], "a failed call is not shown as the no-key state");
  const noFree = audit(undefined).cmc;
  assert.deepEqual([noFree.ok, noFree.detail], [false, "0 quotes"]);
});

// The server code in sources.ts is not importable without a network, so its wiring is pinned by text,
// the way the other desk tests pin their wiring. Whitespace is dropped so formatting never matters.
const SOURCES = readFileSync(new URL("./sources.ts", import.meta.url), "utf8");
const squash = (s: string) => s.replace(/\s+/g, "");
function body(start: string, end: string): string {
  const i = SOURCES.indexOf(start);
  assert.ok(i >= 0, "found " + start);
  const j = SOURCES.indexOf(end, i);
  assert.ok(j > i, "found end " + end);
  return squash(SOURCES.slice(i, j));
}

test("quote fill uses the Yahoo chart call for the symbols CNBC left out, never the dead quote call", () => {
  const q = body("async function quotes()", "\n}\n");
  for (const pin of [
    "yahooFallbackSymbols(missing).map((sym) => getJson<unknown>(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`",
    ".then((j) => parseYahooChartQuote(j, sym))",
    'if (r.status === "fulfilled" && r.value) out.push(r.value);',
  ]) assert.ok(q.includes(squash(pin)), "missing: " + pin);
  assert.doesNotMatch(q, /v7\/finance|query1\.finance|stooq/);
});

test("CoinMarketCap call: no key, then the 5 minute cache, then one keyed call that fills the cache", () => {
  const c = body("async function cmcQuotes()", "\n}\n");
  const steps = [
    'if (!key) return { rows: cmcCache?.v ?? [], note: "key not set" };',
    'if (cmcCache && Date.now() - cmcCache.t < CMC_CACHE_MS) return { rows: cmcCache.v, note: "" };',
    "{ [CMC_HEADER]: key }",
    'if (!rows.length) throw new Error("empty cmc");',
    "cmcCache = { t: Date.now(), v: rows };",
  ];
  const at = steps.map((s) => c.indexOf(squash(s)));
  assert.ok(at.every((n) => n >= 0), "every step is present: " + at.join(","));
  assert.deepEqual([...at].sort((a, b) => a - b), at, "the steps run in this order");
  assert.ok(c.includes("process.env[CMC_KEY_ENV]"));
  assert.ok(c.includes(squash("`${CMC_QUOTES_URL}?symbol=${CMC_SYMBOLS.join(\",\")}`")));
});

test("the fill step backs up the Strategy row from the ledger before the feed check runs", () => {
  const b = body("if (freeV) {", "next.feedAudit = scoreFeeds(next)");
  assert.ok(b.includes(squash("next.holders = { ...next.holders, holders: withStrategyBackup(next.holders.holders, freeV.strategyLedger, now) };")));
  assert.ok(b.includes(squash('stamps: [...freeV.stamps.filter((x) => x.id !== "optech"), optechStamp(next.headlines, now)]')));
});
