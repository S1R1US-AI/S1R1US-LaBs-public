import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CapitalTape, DeskSnapshot, FreeDataTape, FreeSourceStamp } from "./types.ts";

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
const { PROXY_QUOTES } = await import("./proxy-book.ts");
const { deskInternals } = await import("./sources.ts");
const { sameTape } = await import("./tape-compare.ts");
const { YAHOO_FALLBACK_MAX, CMC_CACHE_MS, CMC_KEY_ENV, CMC_HEADER } = await import("./free-sources.ts");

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

// The server code in sources.ts runs here against a stubbed network: every request is answered by
// the handler below, and the clock is set by the test. Nothing reaches the internet.
type Call = { url: string; headers: Record<string, string> };
const calls: Call[] = [];
let answer: (url: string) => Response = () => new Response("", { status: 404 });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
  return answer(url);
}) as typeof fetch;
process.on("exit", () => {
  globalThis.fetch = realFetch;
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const callsTo = (host: string) => calls.filter((c) => new URL(c.url).hostname === host);
function fresh() {
  calls.length = 0;
  answer = () => new Response("", { status: 404 });
  deskInternals.reset();
}
function clockAt(iso: string) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
}

const chartReply = (price: number) => ({
  chart: { result: [{ meta: { regularMarketPrice: price, shortName: "Fill" }, indicators: { quote: [{ close: [price - 1, price] }] } }] },
});

test("quote fill asks the Yahoo chart call for at most 8 of the symbols CNBC left out, however many are missing", async () => {
  fresh();
  const cnbcSyms: string[] = PROXY_QUOTES.slice(0, 3);
  answer = (url) => {
    const u = new URL(url);
    if (u.hostname === "quote.cnbc.com") {
      return json({ FormattedQuoteResult: { FormattedQuote: cnbcSyms.map((s) => ({ symbol: s, name: s, last: "10", change_pct: "1" })) } });
    }
    if (u.hostname === "query2.finance.yahoo.com") return json(chartReply(50));
    return new Response("", { status: 404 });
  };
  const out = await deskInternals.quotes();
  const chart = callsTo("query2.finance.yahoo.com");
  assert.equal(chart.length, YAHOO_FALLBACK_MAX, "a long missing list is cut to a bounded slice, not skipped");
  assert.ok(chart.every((c) => /\/v8\/finance\/chart\//.test(c.url) && /range=5d&interval=1d/.test(c.url)));
  const asked = chart.map((c) => decodeURIComponent(new URL(c.url).pathname.split("/").pop()!));
  assert.equal(new Set(asked).size, YAHOO_FALLBACK_MAX, "each call is for a different symbol");
  assert.ok(asked.every((s) => !cnbcSyms.includes(s)), "only symbols CNBC left out");
  assert.equal(out.length, cnbcSyms.length + YAHOO_FALLBACK_MAX);
  assert.deepEqual(asked.sort(), out.filter((q) => q.source === "Yahoo chart").map((q) => q.symbol).sort());
  assert.equal(calls.filter((c) => /v7\/finance|query1\.finance|stooq/.test(c.url)).length, 0, "the dead quote call and stooq are never used");
});

const CMC_URL_HOST = "pro-api.coinmarketcap.com";
const cmcBody = (price: number, stamp: string) => ({
  data: { BTC: [{ symbol: "BTC", quote: { USD: { price, percent_change_24h: 1, last_updated: stamp } } }] },
});

test("CoinMarketCap call: keyed, cached for 5 minutes, then the next call waits for and returns the new reply", async () => {
  const T0 = "2026-11-20T21:00:00.000Z";
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    clockAt(T0);
    process.env[CMC_KEY_ENV] = "test-key-123";
    let price = 100;
    answer = (url) => (new URL(url).hostname === CMC_URL_HOST ? json(cmcBody(price, "2026-11-20T21:00:00.000Z")) : new Response("", { status: 404 }));
    const first = await deskInternals.cmcQuotes();
    assert.equal(first.rows[0]!.price, 100);
    assert.equal(first.note, "");
    assert.equal(callsTo(CMC_URL_HOST).length, 1);
    const sent = callsTo(CMC_URL_HOST)[0]!;
    assert.equal(sent.headers[CMC_HEADER.toLowerCase()], "test-key-123", "the key goes in the header");
    assert.ok(!sent.url.includes("test-key-123"), "never in the address");
    assert.match(sent.url, /symbol=BTC,ETH,SOL,HYPE,ZEC$/);

    price = 200;
    mock.timers.tick(CMC_CACHE_MS - 1000);
    assert.equal((await deskInternals.cmcQuotes()).rows[0]!.price, 100, "inside 5 minutes: the cached reply, no new call");
    assert.equal(callsTo(CMC_URL_HOST).length, 1);

    mock.timers.tick(2000);
    const expired = await deskInternals.cmcQuotes();
    assert.equal(expired.rows[0]!.price, 200, "after expiry the same call returns the new reply, not the old one");
    assert.equal(callsTo(CMC_URL_HOST).length, 2);

    price = 300;
    mock.timers.tick(60_000);
    assert.equal((await deskInternals.cmcQuotes()).rows[0]!.price, 200, "the new reply is cached for its own 5 minutes");
    assert.equal(callsTo(CMC_URL_HOST).length, 2, "the old reply was not re-saved as new");
    mock.timers.tick(CMC_CACHE_MS);
    assert.equal((await deskInternals.cmcQuotes()).rows[0]!.price, 300);
    assert.equal(callsTo(CMC_URL_HOST).length, 3);

    // A failed refresh rejects, and does not make the old reply look new for another 5 minutes.
    answer = () => new Response("", { status: 500 });
    mock.timers.tick(CMC_CACHE_MS + 1000);
    await assert.rejects(deskInternals.cmcQuotes(), /500/);
    await assert.rejects(deskInternals.cmcQuotes(), /500/);
    assert.equal(callsTo(CMC_URL_HOST).length, 5, "each call after a failure tries again");

    // No key: no call at all.
    delete process.env[CMC_KEY_ENV];
    const before = calls.length;
    assert.deepEqual(await deskInternals.cmcQuotes(), { rows: [], note: "key not set" });
    assert.equal(calls.length, before);
  } finally {
    mock.timers.reset();
    if (keep === undefined) delete process.env[CMC_KEY_ENV];
    else process.env[CMC_KEY_ENV] = keep;
  }
});

const DEBT_REPLY = {
  data: [{ record_date: "2026-11-18", tot_pub_debt_out_amt: "40690769638849.95", debt_held_public_amt: "32886805439264.87", intragov_hold_amt: "7803964199585.08" }],
};
const LEDGER_PAGE = String.raw`<table><tbody>
<tr><td></td><td></td><td>850,849</td><td>$75,452</td><td>$64,198</td><td>850,849</td><td>$75,452</td></tr>
<tr><td>127</td><td>11 / 16 / 2026</td><td>485</td><td>$ 68,887</td><td>$33</td><td>850,849</td><td>457,244</td></tr></tbody></table>`;

test("a failed Treasury or Strategy refresh is reported as a failure and keeps the last readings", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    delete process.env[CMC_KEY_ENV];
    clockAt("2026-11-20T21:15:00.000Z");
    let up = true;
    answer = (url) => {
      const host = new URL(url).hostname;
      if (!up) return new Response("", { status: 503 });
      if (host === "api.fiscaldata.treasury.gov") return json(DEBT_REPLY);
      if (host === "www.strategy.com" || host === "strategy.com") return new Response(LEDGER_PAGE, { status: 200 });
      return new Response("", { status: 404 });
    };
    const stampOf = (fd: FreeDataTape, id: string) => fd.stamps.find((s) => s.id === id)!;
    const first = await deskInternals.freeDataTape(85000, undefined);
    assert.equal(first.debt?.totalUsd, 40690769638849.95);
    assert.equal(first.strategyLedger?.btc, 850849);
    for (const id of ["fiscal", "strategy"]) assert.deepEqual([stampOf(first, id).ok, stampOf(first, id).stale], [true, false], id + " healthy");

    // Past the 30 minute cache, both sources start failing.
    up = false;
    mock.timers.tick(31 * 60_000);
    const down = await deskInternals.freeDataTape(85000, first);
    assert.deepEqual(down.debt, first.debt, "the last good debt is kept");
    assert.deepEqual(down.strategyLedger, first.strategyLedger, "the last good ledger is kept");
    for (const id of ["fiscal", "strategy"]) {
      const st = stampOf(down, id);
      assert.deepEqual([st.ok, st.stale], [false, true], id + " counts as a failed, stale refresh");
      assert.match(st.note, /503/);
    }
    // The failure does not make the old text look refreshed: the very next call still fails and still says so.
    const again = await deskInternals.freeDataTape(85000, down);
    for (const id of ["fiscal", "strategy"]) assert.deepEqual([stampOf(again, id).ok, stampOf(again, id).stale], [false, true], id + " still failed");

    // Back up: healthy again.
    up = true;
    const back = await deskInternals.freeDataTape(85000, again);
    for (const id of ["fiscal", "strategy"]) assert.deepEqual([stampOf(back, id).ok, stampOf(back, id).note], [true, ""], id + " recovered");
  } finally {
    mock.timers.reset();
    if (keep !== undefined) process.env[CMC_KEY_ENV] = keep;
  }
});

const SAVED_CAPITAL: CapitalTape = {
  asOf: null,
  source: "saved",
  bars: [
    { id: "etf", name: "ETF", usd: 5e10, note: "saved etf" },
    { id: "dat", name: "DAT", usd: 3e10, note: "saved dat" },
    { id: "coinbase", name: "Coinbase", usd: 1e9, note: "saved coinbase" },
  ],
  dats: [{ name: "Saved DAT", ticker: "SDAT", btc: 100, usd: 9e9 }],
  etfs: [{ name: "Saved ETF", ticker: "SETF", btc: 200, usd: 1.8e10 }],
  etfFlow: null,
};
const PARTIAL_CAPITAL: CapitalTape = {
  asOf: null,
  source: "new",
  bars: [
    { id: "etf", name: "ETF", usd: null, note: "ETF holdings unavailable" },
    { id: "dat", name: "DAT", usd: null, note: "Public-company treasuries unavailable" },
    { id: "coinbase", name: "Coinbase", usd: 2e9, note: "new coinbase" },
  ],
  dats: [],
  etfs: [],
  etfFlow: null,
};
function expectHoldingsKept(cap: CapitalTape) {
  assert.deepEqual(cap.dats, SAVED_CAPITAL.dats, "saved DAT holdings stay");
  assert.deepEqual(cap.etfs, SAVED_CAPITAL.etfs, "saved ETF holdings stay");
  const by = Object.fromEntries(cap.bars.map((b) => [b.id, b.usd]));
  assert.equal(by.etf, 5e10, "saved ETF bar stays");
  assert.equal(by.dat, 3e10, "saved DAT bar stays");
  assert.equal(by.coinbase, 2e9, "the new exchange bar is used");
}

test("core pull: one exchange bar cannot wipe the saved company and ETF holdings", () => {
  const prev: DeskSnapshot = { ...deskInternals.skeletonSnapshot(), capital: SAVED_CAPITAL };
  const rej = { status: "rejected", reason: new Error("deferred") } as const;
  const snap = deskInternals.stitchCore(
    Date.now(), [], rej, rej, rej, rej, rej, rej, { status: "fulfilled", value: PARTIAL_CAPITAL }, rej, prev,
  );
  expectHoldingsKept(snap.capital);
  // No capital pull at all: everything saved stays.
  const none = deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, prev);
  assert.deepEqual(none.capital, SAVED_CAPITAL);
});

test("fill pass: a Coinbase-only capital pull after a restart keeps the saved holdings", async () => {
  fresh();
  answer = (url) => {
    const u = new URL(url);
    if (u.hostname === "api.exchange.coinbase.com" && u.pathname === "/products/BTC-USD/stats") return json({ last: "90000", volume: "1000" });
    return new Response("", { status: 503 });
  };
  const core: DeskSnapshot = { ...deskInternals.skeletonSnapshot(), capital: SAVED_CAPITAL };
  deskInternals.setSnapshot(core);
  await deskInternals.assembleFill(Date.now(), core);
  const cap = deskInternals.liveSnapshot()!.capital;
  assert.equal(cap.bars.find((b) => b.id === "coinbase")!.usd, 9e7, "the Coinbase pull itself came through");
  assert.deepEqual(cap.dats, SAVED_CAPITAL.dats);
  assert.deepEqual(cap.etfs, SAVED_CAPITAL.etfs);
  assert.equal(cap.bars.find((b) => b.id === "etf")!.usd, 5e10);
  assert.equal(cap.bars.find((b) => b.id === "dat")!.usd, 3e10);
});

test("a poll that changes only the free-source readings is passed on to the page", () => {
  fresh();
  const base = deskInternals.skeletonSnapshot();
  const stamp = (over: Partial<FreeSourceStamp> = {}): FreeSourceStamp => ({
    id: "fiscal", source: "s", sourceUrl: "u", asOf: "2026-11-18", ok: true, stale: false, note: "", ...over,
  });
  const free = (over: Partial<FreeDataTape> = {}): FreeDataTape => ({
    debt: DEBT, strategyLedger: null, cmc: [QUOTE], cmcBtcGapPct: 0.1, stamps: [stamp()], ...over,
  });
  const withFree = (fd: FreeDataTape | undefined): DeskSnapshot => ({ ...structuredClone(base), freeData: fd });
  const a = withFree(free());
  assert.equal(sameTape(a, withFree(free())), true, "same readings: nothing to pass on");
  assert.equal(sameTape(withFree(undefined), withFree(undefined)), true);
  assert.equal(sameTape(withFree(undefined), a), false, "free data appearing");
  assert.equal(sameTape(a, withFree(free({ debt: { ...DEBT, totalUsd: DEBT.totalUsd + 1e9 } }))), false, "debt only");
  assert.equal(sameTape(a, withFree(free({ cmc: [{ ...QUOTE, price: QUOTE.price + 1 }] }))), false, "CoinMarketCap quote only");
  assert.equal(sameTape(a, withFree(free({ cmcBtcGapPct: 0.4 }))), false, "gap only");
  assert.equal(sameTape(a, withFree(free({ stamps: [stamp({ stale: true })] }))), false, "source health only");
});
