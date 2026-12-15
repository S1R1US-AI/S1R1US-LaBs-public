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
const { deskInternals, loadSnapshot } = await import("./sources.ts");
const { sameTape } = await import("./tape-compare.ts");
const { YAHOO_FALLBACK_MAX, CMC_CACHE_MS, CMC_KEY_ENV, CMC_HEADER, STRATEGY_LEDGER_URL } = await import("./free-sources.ts");
const { heliosCall, runBots } = await import("./signal.ts");
const { knobsFromSnap, overlayLive, readStructure } = await import("./lab.ts");
const { writeLastGood, setTapeFrozen } = await import("./tape-persist.ts");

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
let answer: (url: string) => Response | Promise<Response> = () => new Response("", { status: 404 });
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
  etfFlowAsOf: null,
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
  etfFlowAsOf: null,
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


// A minimal Bitcoin Optech Atom feed, newest entry first.
const OPTECH_FEED = String.raw`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Bitcoin Optech</title>
<entry><title>Bitcoin Optech Newsletter #432</title><link href="https://bitcoinops.org/en/newsletters/2026/11/20/" rel="alternate"/><published>2026-11-20T00:00:00+00:00</published></entry></feed>`;
const OPTECH_HOST = "bitcoinops.org";

test("a failed Optech refresh is reported as a failure, even after the headlines list served its saved entry", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    delete process.env[CMC_KEY_ENV];
    clockAt("2026-11-20T21:15:00.000Z");
    let up = true;
    answer = (url) => {
      if (new URL(url).hostname !== OPTECH_HOST) return new Response("", { status: 503 });
      return up ? new Response(OPTECH_FEED, { status: 200 }) : new Response("", { status: 503 });
    };
    const opt = (fd: FreeDataTape) => fd.stamps.find((s) => s.id === "optech")!;
    const first = await deskInternals.freeDataTape(85000, undefined);
    assert.deepEqual([opt(first).ok, opt(first).stale, opt(first).asOf], [true, false, "2026-11-20T00:00:00+00:00"]);

    // Past the 30 minute cache the feed starts failing. The headlines list asks first and keeps its saved entry.
    up = false;
    mock.timers.tick(31 * 60_000);
    const heads = await deskInternals.headlines();
    assert.ok(heads.some((h) => h.source === "Bitcoin Optech"), "the list keeps showing the last good Optech entry");
    const down = await deskInternals.freeDataTape(85000, first);
    assert.deepEqual([opt(down).ok, opt(down).stale], [false, true], "the failed refresh is not shown as healthy");
    assert.match(opt(down).note, /503/);
    assert.equal(opt(down).asOf, first.stamps.find((s) => s.id === "optech")!.asOf, "the last known date is kept");

    // The failed refresh kept the saved entry, so the list can still show it.
    const headsAfter = await deskInternals.headlines();
    assert.ok(headsAfter.some((h) => h.source === "Bitcoin Optech"), "a failed health check does not wipe the saved entry");

    // The same through the whole fill pass: the saved Optech headline on the core tape does not count as healthy.
    const core: DeskSnapshot = { ...deskInternals.skeletonSnapshot(), headlines: heads, freeData: down };
    deskInternals.setSnapshot(core);
    await deskInternals.assembleFill(Date.now(), core);
    const built = deskInternals.liveSnapshot()!;
    assert.ok(built.headlines.some((h) => h.source === "Bitcoin Optech"));
    assert.equal(opt(built.freeData!).ok, false, "the built tape reports the Optech failure");

    up = true;
    const back = await deskInternals.freeDataTape(85000, down);
    assert.deepEqual([opt(back).ok, opt(back).stale, opt(back).note], [true, false, ""], "healthy again once the feed answers");
  } finally {
    mock.timers.reset();
    if (keep !== undefined) process.env[CMC_KEY_ENV] = keep;
  }
});

test("a host marked down never answers a fresh reading with its saved text", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    delete process.env[CMC_KEY_ENV];
    clockAt("2026-11-20T21:15:00.000Z");
    let status = 200;
    answer = (url) => {
      if (new URL(url).hostname !== "api.fiscaldata.treasury.gov") return new Response("", { status: 503 });
      return status === 200 ? json(DEBT_REPLY) : new Response("", { status });
    };
    const fiscal = (fd: FreeDataTape) => fd.stamps.find((s) => s.id === "fiscal")!;
    const first = await deskInternals.freeDataTape(85000, undefined);
    assert.equal(fiscal(first).ok, true);
    mock.timers.tick(31 * 60_000);
    status = 429; // a rate limit marks the host down for a while
    const down = await deskInternals.freeDataTape(85000, first);
    assert.deepEqual([fiscal(down).ok, fiscal(down).stale], [false, true]);
    assert.match(fiscal(down).note, /429/);
    const asked = callsTo("api.fiscaldata.treasury.gov").length;
    const again = await deskInternals.freeDataTape(85000, down);
    assert.deepEqual([fiscal(again).ok, fiscal(again).stale], [false, true], "the saved text is not passed off as a fresh reading");
    assert.match(fiscal(again).note, /dead host/);
    assert.equal(callsTo("api.fiscaldata.treasury.gov").length, asked, "no request goes out while the host is marked down");
    assert.deepEqual(again.debt, first.debt, "the last good debt is still kept for display");
  } finally {
    mock.timers.reset();
    if (keep !== undefined) process.env[CMC_KEY_ENV] = keep;
  }
});

test("while a fresh refresh runs, a second fresh caller waits for it instead of getting the old reply", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    clockAt("2026-11-20T21:00:00.000Z");
    process.env[CMC_KEY_ENV] = "test-key-123";
    let price = 100;
    let gate: Promise<void> | null = null;
    answer = async (url) => {
      if (new URL(url).hostname !== CMC_URL_HOST) return new Response("", { status: 404 });
      if (gate) await gate;
      return json(cmcBody(price, "2026-11-20T21:00:00.000Z"));
    };
    assert.equal((await deskInternals.cmcQuotes()).rows[0]!.price, 100);
    mock.timers.tick(CMC_CACHE_MS + 1000);
    price = 200;
    let open: () => void = () => undefined;
    gate = new Promise<void>((r) => {
      open = r;
    });
    const a = deskInternals.cmcQuotes();
    const b = deskInternals.cmcQuotes();
    let early: number | null = null;
    void b.then((r) => {
      early = r.rows[0]!.price;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(early, null, "the second caller did not get the old reply while the refresh was running");
    open();
    assert.deepEqual([(await a).rows[0]!.price, (await b).rows[0]!.price], [200, 200]);
    assert.equal(callsTo(CMC_URL_HOST).length, 2, "both callers shared one request");
  } finally {
    mock.timers.reset();
    if (keep === undefined) delete process.env[CMC_KEY_ENV];
    else process.env[CMC_KEY_ENV] = keep;
  }
});

test("the desk build adds the Strategy ledger row when the holders list has no Strategy row", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    delete process.env[CMC_KEY_ENV];
    clockAt("2026-11-20T21:15:00.000Z");
    answer = (url) => {
      const host = new URL(url).hostname;
      if (host === "www.strategy.com" || host === "strategy.com") return new Response(LEDGER_PAGE, { status: 200 });
      return new Response("", { status: 503 });
    };
    const base = deskInternals.skeletonSnapshot();
    const fund = { rank: 1, name: "Big Fund", btc: 900_000, usd: null, sharePct: null, country: "US", held: "ETF", url: "https://example.com/fund" };
    const core: DeskSnapshot = { ...base, holders: { ...base.holders, holders: [fund] } };
    deskInternals.setSnapshot(core);
    await deskInternals.assembleFill(Date.now(), core);
    const built = deskInternals.liveSnapshot()!;
    assert.equal(built.freeData?.strategyLedger?.btc, 850849);
    const row = built.holders.holders.find((h) => h.url === STRATEGY_LEDGER_URL);
    assert.ok(row, "the built holders list carries the ledger row");
    assert.deepEqual([row.name, row.btc], ["Strategy", 850849]);
    assert.deepEqual(
      built.holders.holders.map((h) => [h.rank, h.name]),
      built.holders.holders.map((h, i) => [i + 1, h.name]),
      "the list is ranked again after the row is added",
    );
  } finally {
    mock.timers.reset();
    if (keep !== undefined) process.env[CMC_KEY_ENV] = keep;
  }
});

test("a Yahoo chart reply with an endless previous close gives no change, not a broken number", async () => {
  fresh();
  const cnbcSyms: string[] = PROXY_QUOTES.slice(0, 3);
  answer = (url) => {
    const u = new URL(url);
    if (u.hostname === "quote.cnbc.com") {
      return json({ FormattedQuoteResult: { FormattedQuote: cnbcSyms.map((s) => ({ symbol: s, name: s, last: "10", change_pct: "1" })) } });
    }
    // 1e999 is valid JSON text that reads as Infinity.
    if (u.hostname === "query2.finance.yahoo.com") {
      return new Response('{"chart":{"result":[{"meta":{"regularMarketPrice":50},"indicators":{"quote":[{"close":[1e999,50]}]}}]}}', { status: 200 });
    }
    return new Response("", { status: 404 });
  };
  const fill = (await deskInternals.quotes()).filter((q) => q.source === "Yahoo chart");
  assert.equal(fill.length, YAHOO_FALLBACK_MAX);
  for (const q of fill) {
    assert.equal(q.last, 50);
    assert.equal(q.changePct, null, q.symbol + " has no change rather than NaN");
  }
});

test("an old ETF flow never reaches the stance, the melt-up check or the lab, on any path", async () => {
  try {
    fresh();
    clockAt("2026-11-20T21:15:00.000Z");
    const rej = { status: "rejected", reason: new Error("deferred") } as const;
    const pull = { status: "fulfilled", value: PARTIAL_CAPITAL } as const;
    // A tape whose flow is dated flowDate (and whose general date is something else), as a saved or cached one would be.
    const tapeWith = (flowDate: string | null, flow = 5e8): CapitalTape => ({ ...SAVED_CAPITAL, asOf: "2026-11-20", etfFlow: flow, etfFlowAsOf: flowDate });
    const snapWith = (flowDate: string | null, flow = 5e8): DeskSnapshot => ({ ...deskInternals.skeletonSnapshot(), capital: tapeWith(flowDate, flow) });
    const stitched = (s: DeskSnapshot, lane: typeof pull | typeof rej) => deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, lane, rej, s);
    const meltCheck = (s: DeskSnapshot) => heliosCall(s, runBots(s), 100_000).checks.find((c) => c.label === "ETF session not a melt-up")!.pass;
    const earnings = (s: DeskSnapshot) => runBots(s).find((b) => b.id === "earnings")!;
    const readsNoFlow = (s: DeskSnapshot, why: string) => {
      assert.equal(s.capital.etfFlow, null, why + ": no flow kept");
      assert.equal(s.capital.etfFlowAsOf, null, why + ": no flow date kept");
      assert.equal(meltCheck(s), true, why + ": no melt-up read");
      assert.equal(earnings(s).stance, "HOLD", why + ": no vote");
      assert.match(earnings(s).summary, /ETF flow missing/);
    };
    const OLD_DATES = ["2026-11-10", null, "not a date", "2026-12-25", "2026-02-31", "2026-11-19T12:00:00"];

    // A recent flow is a real reading: kept with its own date, and a big inflow trips the melt-up check.
    const recent = stitched(snapWith("2026-11-19"), pull);
    assert.deepEqual([recent.capital.etfFlow, recent.capital.etfFlowAsOf], [5e8, "2026-11-19"]);
    assert.equal(meltCheck(recent), false);
    assert.equal(earnings(recent).stance, "WAIT");

    for (const d of OLD_DATES) {
      // The core build with a capital pull that has no flow.
      readsNoFlow(stitched(snapWith(d), pull), "pull without a flow, dated " + d);
      // The core build when the capital lane is rejected: the saved tape comes back as both sides of the merge.
      readsNoFlow(stitched(snapWith(d), rej), "capital lane rejected, dated " + d);
      // The early build and the empty-start build over a cached snapshot.
      deskInternals.setSnapshot(snapWith(d));
      readsNoFlow(deskInternals.skeletonSnapshot(), "build over a cached snapshot, dated " + d);
    }
    assert.equal(stitched(snapWith("2026-11-19"), rej).capital.etfFlow, 5e8, "a recent flow survives a rejected lane");
    deskInternals.setSnapshot(snapWith("2026-11-19"));
    assert.equal(deskInternals.skeletonSnapshot().capital.etfFlow, 5e8, "and a build over a cached snapshot");

    // Bad numbers never survive, with a good date.
    for (const bad of [Number.NaN, Infinity, 1e18, -1e18]) {
      readsNoFlow(stitched(snapWith("2026-11-19", bad), rej), "flow " + bad);
    }

    // The restored last-good snapshot skips the merge, so it is checked on the way in.
    // flowDate undefined means a tape saved before the flow had its own date: it carries only the general date.
    const saved = (flowDate: string | null | undefined, generalDate = "2026-11-20"): DeskSnapshot => {
      const s = snapWith(flowDate ?? null);
      const base = { ...s, btc: { ...s.btc, price: 90_000 }, capital: { ...s.capital, asOf: generalDate } };
      if (flowDate === undefined) delete (base.capital as Partial<CapitalTape>).etfFlowAsOf;
      return base;
    };
    writeLastGood(saved(undefined, "2026-11-01"));
    deskInternals.reset();
    deskInternals.hydrateLastGood();
    readsNoFlow(deskInternals.liveSnapshot()!, "restored older-format tape dated 2026-11-01");
    for (const d of OLD_DATES) {
      writeLastGood(saved(d));
      deskInternals.reset();
      deskInternals.hydrateLastGood();
      const back = deskInternals.liveSnapshot();
      assert.ok(back, "the saved snapshot came back");
      readsNoFlow(back, "restored last-good, dated " + d);
    }
    // A saved tape from before the flow had its own date reads the general date, which here is 2026-11-20: fresh.
    writeLastGood(saved(undefined));
    deskInternals.reset();
    deskInternals.hydrateLastGood();
    assert.equal(deskInternals.liveSnapshot()!.capital.etfFlow, 5e8, "an older saved tape with a recent date keeps its flow");
    writeLastGood(saved("2026-11-19"));
    deskInternals.reset();
    deskInternals.hydrateLastGood();
    assert.equal(deskInternals.liveSnapshot()!.capital.etfFlow, 5e8, "a recent saved flow comes back");

    // Even a snapshot handed straight to the stance and the lab, with no merge at all, reads no old flow.
    deskInternals.reset();
    const raw = snapWith("2026-11-01", 9e8);
    assert.equal(meltCheck(raw), true);
    assert.equal(earnings(raw).stance, "HOLD");
    assert.equal(knobsFromSnap(raw).etfFlowM, 0, "the lab starts from no flow");
    assert.equal(knobsFromSnap(snapWith("2026-11-19")).etfFlowM, 500);
    assert.equal(readStructure(raw).rows.find((r) => r.id === "etf")!.value, "—");
    assert.ok(!readStructure(raw).tags.some((t) => t.id === "etf"));
    // The lab's own what-if flow is a choice, not a reading: it still works over an old tape.
    const what = overlayLive(raw, { ...knobsFromSnap(raw), etfFlowM: 800, rsi: 60 });
    assert.equal(what.capital.etfFlow, 8e8);
    assert.ok(readStructure(what).tags.some((t) => t.id === "etf"), "the what-if melt-up shows");

    // What-if with no usable knob value falls back to the live reading, which is checked too.
    const noKnob = { ...knobsFromSnap(raw), etfFlowM: Number.NaN };
    assert.equal(overlayLive(raw, noKnob).capital.etfFlow, null);
    assert.equal(overlayLive(snapWith("2026-11-19"), noKnob).capital.etfFlow, 5e8);

    // The feed check row reads the same checked flow.
    const capRow = (s: DeskSnapshot) => scoreFeeds({ ...s, errors: [] }).rows.find((r) => r.id === "capital")!;
    assert.equal(capRow(raw).detail, "ETF flow n/a");
    assert.equal(capRow(snapWith("2026-11-19")).detail, "ETF flow 500000000");

    // A paused desk serves the restored snapshot as it is, so that is checked too.
    try {
      setTapeFrozen(true);
      for (const [d, want] of [["2026-11-10", null], ["2026-11-19", 5e8]] as const) {
        writeLastGood(saved(d));
        deskInternals.reset();
        assert.equal((await loadSnapshot(false)).capital.etfFlow, want, "paused desk, flow dated " + d);
      }
    } finally {
      setTapeFrozen(false);
    }

    // The fill pass merges the same way.
    answer = () => new Response("", { status: 503 });
    const old = snapWith("2026-11-10");
    deskInternals.setSnapshot(old);
    await deskInternals.assembleFill(Date.now(), old);
    assert.equal(deskInternals.liveSnapshot()!.capital.etfFlow, null, "the fill pass drops it too");
    const kept = snapWith("2026-11-19");
    deskInternals.setSnapshot(kept);
    await deskInternals.assembleFill(Date.now(), kept);
    assert.equal(deskInternals.liveSnapshot()!.capital.etfFlow, 5e8, "and keeps a recent one");
  } finally {
    mock.timers.reset();
  }
});
