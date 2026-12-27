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
    // A saved tape from before the flow had its own date has no date for the flow, so the flow has no vote,
    // even when the tape's general date (here 2026-11-20) is today.
    writeLastGood(saved(undefined));
    deskInternals.reset();
    deskInternals.hydrateLastGood();
    readsNoFlow(deskInternals.liveSnapshot()!, "older saved tape with a recent tape date");
    // The same tape on the early build over a cached snapshot, and straight into the stance.
    const legacySnap = saved(undefined);
    deskInternals.setSnapshot(legacySnap);
    readsNoFlow(deskInternals.skeletonSnapshot(), "undated flow on a build over a cached snapshot");
    assert.equal(earnings(legacySnap).stance, "HOLD", "an undated flow does not vote");
    assert.equal(meltCheck(legacySnap), true, "an undated flow does not trip the melt-up check");
    assert.equal(knobsFromSnap(legacySnap).etfFlowM, 0, "the lab starts from no flow");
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
    // The row's health follows the flow's freshness. With no capital bar carrying a value, an old, undated
    // or oversize flow cannot make it healthy, and a fresh one does.
    const noBars = (s: DeskSnapshot): DeskSnapshot => ({ ...s, capital: { ...s.capital, bars: s.capital.bars.map((b) => ({ ...b, usd: null })) } });
    assert.equal(capRow(noBars(snapWith("2026-11-19"))).ok, true, "a fresh flow alone is healthy");
    assert.equal(capRow(noBars(snapWith("2026-11-01", 9e8))).ok, false, "an old flow alone is not healthy");
    assert.equal(capRow(noBars(snapWith(null))).ok, false, "an undated flow alone is not healthy");
    assert.equal(capRow(noBars(legacySnap)).ok, false, "a flow from a saved older-format tape alone is not healthy");
    assert.equal(capRow(noBars(snapWith("2026-11-19", 1e18))).ok, false, "an oversize flow alone is not healthy");
    assert.equal(capRow(noBars(snapWith("2026-11-01", 9e8))).detail, "ETF flow n/a");
    assert.equal(capRow(snapWith("2026-11-01", 9e8)).ok, true, "capital bars with values keep the row healthy on their own");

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

test("a caller waiting on a refresh that fails gets the saved text, never the failure", async () => {
  const keep = process.env[CMC_KEY_ENV];
  try {
    fresh();
    delete process.env[CMC_KEY_ENV];
    clockAt("2026-11-20T21:15:00.000Z");
    let up = true;
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    answer = async (url) => {
      if (new URL(url).hostname !== OPTECH_HOST) return new Response("", { status: 503 });
      if (gate) await gate;
      return up ? new Response(OPTECH_FEED, { status: 200 }) : new Response("", { status: 503 });
    };
    const hasOptech = (list: { source: string }[]) => list.some((h) => h.source === "Bitcoin Optech");
    assert.ok(hasOptech(await deskInternals.headlines()), "the first reading has the entry");
    // Past the cache time, the next two callers ask while one refresh is still open, and that refresh fails.
    mock.timers.tick(31 * 60_000);
    up = false;
    gate = new Promise<void>((r) => {
      open = r;
    });
    const starter = deskInternals.headlines();
    // The refresh is slow: a whole cache period passes before the next caller asks, so that caller
    // cannot be served from the cache and waits on the refresh that is still open.
    mock.timers.tick(31 * 60_000);
    const waiter = deskInternals.headlines();
    await new Promise((r) => setImmediate(r));
    open();
    const [a, b] = await Promise.all([starter, waiter]);
    assert.equal(callsTo(OPTECH_HOST).length, 2, "both callers shared the one failing request");
    assert.ok(hasOptech(a), "the caller that started the refresh gets the saved entry");
    assert.ok(hasOptech(b), "the caller that waited gets the saved entry too, not the failure");
  } finally {
    mock.timers.reset();
    if (keep !== undefined) process.env[CMC_KEY_ENV] = keep;
  }
});

test("a paused desk that reads the saved snapshot while a build runs still checks the ETF flow", async () => {
  try {
    fresh();
    mock.timers.reset();
    // The warm-up timer the first call starts is stubbed with the clock, so nothing is left running.
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-11-20T21:15:00.000Z") });
    const saved = (flowDate: string): DeskSnapshot => {
      const s = deskInternals.skeletonSnapshot();
      return { ...s, btc: { ...s.btc, price: 90_000 }, capital: { ...SAVED_CAPITAL, asOf: "2026-11-20", etfFlow: 5e8, etfFlowAsOf: flowDate } };
    };
    for (const [d, want] of [["2026-11-10", null], ["2026-11-19", 5e8]] as const) {
      writeLastGood(saved(d));
      deskInternals.reset();
      const run = loadSnapshot(true); // the build starts, then waits on its first import
      setTapeFrozen(true); // the desk is paused before that import comes back
      deskInternals.reset(); // and no snapshot is held in memory, so the saved one is read
      try {
        assert.equal((await run).capital.etfFlow, want, "flow dated " + d);
      } finally {
        setTapeFrozen(false);
      }
    }
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("a restored or served snapshot marks old debt and CoinMarketCap readings stale from their timestamps", async () => {
  const { debtTile } = await import("./free-sources.ts");
  const savedSnap = (): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const freeData: FreeDataTape = {
      debt: DEBT,
      strategyLedger: null,
      cmc: [QUOTE],
      cmcBtcGapPct: null,
      // Saved while both readings were fresh, so both marks say fresh.
      stamps: [stamp("fiscal", { asOf: DEBT.asOf }), stamp("cmc", { asOf: QUOTE.lastUpdated })],
    };
    const full = { ...s, btc: { ...s.btc, price: 90_000 }, freeData };
    return { ...full, feedAudit: scoreFeeds(full) };
  };
  const marks = (s: DeskSnapshot) => {
    const st = (id: string) => s.freeData!.stamps.find((x) => x.id === id)!;
    const rows = s.feedAudit.rows;
    return {
      fiscal: st("fiscal").stale,
      cmc: st("cmc").stale,
      debtTile: debtTile(s.freeData)!.stale,
      fiscalRow: rows.find((r) => r.id === "fiscal")!.ok,
      cmcRow: rows.find((r) => r.id === "cmc")!.ok,
    };
  };
  try {
    // Restored soon after saving: both readings are still fresh.
    fresh();
    clockAt("2026-11-20T21:15:00.000Z");
    writeLastGood(savedSnap());
    deskInternals.reset();
    deskInternals.hydrateLastGood();
    assert.deepEqual(marks(deskInternals.liveSnapshot()!), { fiscal: false, cmc: false, debtTile: false, fiscalRow: true, cmcRow: true }, "restored while fresh");

    // Restored an hour later: the CoinMarketCap quote (limit 15 minutes) is old, the debt is not.
    writeLastGood(savedSnap());
    deskInternals.reset();
    clockAt("2026-11-20T22:15:00.000Z");
    deskInternals.hydrateLastGood();
    assert.deepEqual(marks(deskInternals.liveSnapshot()!), { fiscal: false, cmc: true, debtTile: false, fiscalRow: true, cmcRow: false }, "restored an hour later");

    // Restored ten days later: the debt record (limit 6 days) is old too.
    writeLastGood(savedSnap());
    deskInternals.reset();
    clockAt("2026-11-30T21:15:00.000Z");
    deskInternals.hydrateLastGood();
    assert.deepEqual(marks(deskInternals.liveSnapshot()!), { fiscal: true, cmc: true, debtTile: true, fiscalRow: false, cmcRow: false }, "restored ten days later");

    // A paused desk serves the saved snapshot straight from disk.
    writeLastGood(savedSnap());
    deskInternals.reset();
    clockAt("2026-11-30T21:15:00.000Z");
    setTapeFrozen(true);
    try {
      assert.deepEqual(marks(await loadSnapshot(false)), { fiscal: true, cmc: true, debtTile: true, fiscalRow: false, cmcRow: false }, "paused desk, saved snapshot");
    } finally {
      setTapeFrozen(false);
    }

    // A snapshot held in memory is served again later, and its marks follow the clock.
    fresh();
    clockAt("2026-11-20T21:24:00.000Z");
    deskInternals.setSnapshot(savedSnap());
    assert.deepEqual(marks(await loadSnapshot(false)), { fiscal: false, cmc: false, debtTile: false, fiscalRow: true, cmcRow: true }, "served while fresh");
    // Eleven minutes on, the quote (dated 21:10) is past its 15-minute limit. The held snapshot was
    // stored at 21:24, so it is only two minutes old and is served straight from the cache.
    mock.timers.tick(2 * 60_000);
    assert.deepEqual(marks(await loadSnapshot(false)), { fiscal: false, cmc: true, debtTile: false, fiscalRow: true, cmcRow: false }, "served from the cache after the quote aged");
    mock.timers.tick(60 * 60_000);
    assert.equal(marks(await loadSnapshot(false)).cmc, true, "served an hour later: the CoinMarketCap quote is stale");
    deskInternals.setSnapshot(savedSnap());
    setTapeFrozen(true);
    try {
      mock.timers.tick(10 * 86_400_000);
      assert.deepEqual(marks(await loadSnapshot(false)), { fiscal: true, cmc: true, debtTile: true, fiscalRow: false, cmcRow: false }, "paused desk, snapshot in memory");
    } finally {
      setTapeFrozen(false);
    }

    // A reading whose refresh failed stays stale even when its timestamp is recent.
    fresh();
    clockAt("2026-11-20T21:15:00.000Z");
    const failed = savedSnap();
    failed.freeData = { ...failed.freeData!, stamps: [stamp("fiscal", { asOf: DEBT.asOf, ok: false, stale: true }), stamp("cmc")] };
    deskInternals.setSnapshot(failed);
    assert.equal(marks(await loadSnapshot(false)).fiscal, true, "a failed debt refresh stays stale");
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("when a snapshot's stale marks cannot be worked out, the call fails and never serves the old fresh marks", async () => {
  // A snapshot saved while the CoinMarketCap reading was fresh, whose stamp cannot be read.
  const unreadable = (): DeskSnapshot => {
    // Made with nothing held, because a new core build now works out the held snapshot's marks again,
    // and a held snapshot whose stamp cannot be read would make the skeleton itself fail.
    const held = deskInternals.liveSnapshot();
    deskInternals.reset();
    const s = deskInternals.skeletonSnapshot();
    if (held) deskInternals.setSnapshot(held);
    const bad = stamp("cmc", { asOf: QUOTE.lastUpdated });
    Object.defineProperty(bad, "ok", {
      get() {
        throw new Error("stamp read failed");
      },
    });
    const freeData: FreeDataTape = { debt: DEBT, strategyLedger: null, cmc: [QUOTE], cmcBtcGapPct: null, stamps: [bad] };
    return { ...s, btc: { ...s.btc, price: 90_000 }, freeData };
  };
  try {
    fresh();
    mock.timers.reset();
    // The warm-up timer the first call starts is stubbed with the clock, so nothing is left running.
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-11-20T21:24:00.000Z") });
    deskInternals.setSnapshot(unreadable());
    // Served straight from the cache while young: the marks cannot be worked out, so the call fails.
    await assert.rejects(loadSnapshot(false), /stamp read failed/, "young cache");

    // An hour later the cache is old enough to start a refresh, which does not finish within the wait,
    // so the old snapshot is served. Its marks still cannot be worked out. The fallback after the first
    // failure works them out again, fails the same way, and the call fails. It never returns the saved
    // snapshot with the marks it was stored with (the CoinMarketCap reading read fresh then).
    mock.timers.reset();
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-11-20T22:24:00.000Z") });
    let served: DeskSnapshot | undefined;
    await assert.rejects(
      loadSnapshot(false).then((s) => {
        served = s;
        return s;
      }),
      /stamp read failed/,
      "old cache served after the refresh wait",
    );
    assert.equal(served, undefined, "no snapshot was handed out");

    // Once the stamp can be read again, the same cache is served with its marks worked out for now.
    const readable = unreadable();
    readable.freeData = { ...readable.freeData!, stamps: [stamp("cmc", { asOf: QUOTE.lastUpdated })] };
    deskInternals.setSnapshot(readable);
    mock.timers.reset();
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-11-20T23:24:00.000Z") });
    const later = await loadSnapshot(false);
    assert.equal(later.freeData!.stamps.find((x) => x.id === "cmc")!.stale, true, "old cache, readable stamp: marked stale");
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("a restored or served snapshot whose ETF flow has gone stale scores its feed check again, with or without free data", async () => {
  // Saved on 2026-11-20 with a fresh flow dated 2026-11-19, and the feed check scored then.
  const savedSnap = (withFreeData: boolean): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      capital: { ...SAVED_CAPITAL, asOf: "2026-11-20", etfFlow: 5e8, etfFlowAsOf: "2026-11-19" },
    };
    if (withFreeData) {
      // Both readings were already stale when saved, so their marks do not change later.
      base.freeData = {
        debt: DEBT,
        strategyLedger: null,
        cmc: [QUOTE],
        cmcBtcGapPct: null,
        stamps: [stamp("fiscal", { asOf: "2026-11-01", stale: true }), stamp("cmc", { asOf: "2026-11-20T20:00:00.000Z", stale: true })],
      };
    } else {
      delete (base as Partial<DeskSnapshot>).freeData;
    }
    return { ...base, feedAudit: scoreFeeds(base) };
  };
  const capDetail = (s: DeskSnapshot) => s.feedAudit.rows.find((r) => r.id === "capital")!.detail;
  try {
    for (const withFreeData of [true, false]) {
      const label = withFreeData ? "with free data" : "without free data";

      // Restored while the flow is still fresh: the row keeps naming it.
      fresh();
      clockAt("2026-11-20T21:15:00.000Z");
      writeLastGood(savedSnap(withFreeData));
      deskInternals.reset();
      deskInternals.hydrateLastGood();
      assert.equal(capDetail(deskInternals.liveSnapshot()!), "ETF flow 500000000", "restored while fresh, " + label);

      // Restored five days later: the flow is dropped, and the row must say so.
      writeLastGood(savedSnap(withFreeData));
      deskInternals.reset();
      clockAt("2026-11-25T21:15:00.000Z");
      deskInternals.hydrateLastGood();
      const back = deskInternals.liveSnapshot()!;
      assert.equal(back.capital.etfFlow, null, "restored five days later: flow dropped, " + label);
      if (withFreeData) assert.equal(back.freeData!.stamps.every((x) => x.stale), true, "marks unchanged");
      assert.equal(capDetail(back), "ETF flow n/a", "restored five days later, " + label);
      assert.equal(capDetail(back), scoreFeeds(back).rows.find((r) => r.id === "capital")!.detail, "matches a fresh check, " + label);

      // A paused desk serves the saved snapshot straight from disk.
      writeLastGood(savedSnap(withFreeData));
      deskInternals.reset();
      setTapeFrozen(true);
      try {
        const paused = await loadSnapshot(false);
        assert.equal(paused.capital.etfFlow, null, "paused desk: flow dropped, " + label);
        assert.equal(capDetail(paused), "ETF flow n/a", "paused desk, saved snapshot, " + label);
      } finally {
        setTapeFrozen(false);
      }

      // A snapshot held in memory is served again after the flow has gone stale.
      fresh();
      clockAt("2026-11-20T21:15:00.000Z");
      deskInternals.setSnapshot(savedSnap(withFreeData));
      assert.equal(capDetail(await loadSnapshot(false)), "ETF flow 500000000", "served while fresh, " + label);
      clockAt("2026-11-25T21:15:00.000Z");
      deskInternals.setSnapshot(savedSnap(withFreeData));
      const later = await loadSnapshot(false);
      assert.equal(later.capital.etfFlow, null, "served five days later: flow dropped, " + label);
      assert.equal(capDetail(later), "ETF flow n/a", "served five days later, " + label);
      setTapeFrozen(true);
      try {
        deskInternals.setSnapshot(savedSnap(withFreeData));
        assert.equal(capDetail(await loadSnapshot(false)), "ETF flow n/a", "paused desk, snapshot in memory, " + label);
      } finally {
        setTapeFrozen(false);
      }
    }
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});
test("a served or restored snapshot always carries a feed check equal to a fresh check of itself, even when neither its ETF flow nor its stale marks change", async () => {
  const NOW = "2026-11-20T21:15:00.000Z";
  const BOGUS: DeskSnapshot["feedAudit"] = { at: "saved", pullMs: 9, ok: 99, fail: 0, rows: [{ id: "coinbase", ok: false, detail: "saved long ago" }] };
  const base = (): DeskSnapshot => ({ ...deskInternals.skeletonSnapshot(), btc: { ...deskInternals.skeletonSnapshot().btc, price: 90_000 } });
  // Each case is a saved snapshot whose own data and saved feed check disagree, and the row a fresh check gives.
  const cases: { label: string; make: () => DeskSnapshot; row: string; detail: string; ok: boolean }[] = [
    {
      // The saved check was scored before the flow arrived, so it says n/a. The flow is recent and stays as it is.
      label: "recent flow, saved check says n/a",
      make: () => ({ ...base(), capital: { ...SAVED_CAPITAL, asOf: "2026-11-20", etfFlow: 5e8, etfFlowAsOf: "2026-11-19" } }),
      row: "capital",
      detail: "ETF flow 500000000",
      ok: true,
    },
    {
      // The debt refresh failed, so its mark is already stale and does not change, but the saved check calls the row fine.
      label: "failed debt refresh, saved check says fine",
      make: () => {
        const s = base();
        const stamps = [stamp("fiscal", { asOf: DEBT.asOf, ok: false, stale: true }), stamp("cmc", { ok: false, stale: true, asOf: null, note: "key not set" })];
        const freeData: FreeDataTape = { debt: DEBT, strategyLedger: null, cmc: [], cmcBtcGapPct: null, stamps };
        const wasFine = { ...s, freeData: { ...freeData, stamps: [stamp("fiscal", { asOf: DEBT.asOf }), stamps[1]] } };
        return { ...s, freeData, feedAudit: scoreFeeds(wasFine) };
      },
      row: "fiscal",
      detail: "debt 40690769638850 as of 2026-11-18 (stale)",
      ok: false,
    },
    {
      // Nothing about the data changes at all: the saved check is simply not the check of this snapshot.
      label: "saved check unrelated to the data",
      make: () => ({ ...base(), feedAudit: BOGUS }),
      row: "coinbase",
      detail: "last 90000",
      ok: true,
    },
  ];
  const paths: { label: string; serve: (s: DeskSnapshot) => Promise<DeskSnapshot> }[] = [
    {
      label: "held in memory and young",
      serve: async (s) => {
        deskInternals.setSnapshot(s);
        return loadSnapshot(false);
      },
    },
    {
      label: "paused desk, held in memory",
      serve: async (s) => {
        deskInternals.setSnapshot(s);
        setTapeFrozen(true);
        try {
          return await loadSnapshot(false);
        } finally {
          setTapeFrozen(false);
        }
      },
    },
    {
      label: "paused desk, saved on disk",
      serve: async (s) => {
        writeLastGood(s);
        deskInternals.reset();
        setTapeFrozen(true);
        try {
          return await loadSnapshot(false);
        } finally {
          setTapeFrozen(false);
        }
      },
    },
    {
      label: "restored from disk",
      serve: async (s) => {
        writeLastGood(s);
        deskInternals.reset();
        deskInternals.hydrateLastGood();
        return deskInternals.liveSnapshot()!;
      },
    },
  ];
  try {
    for (const c of cases) {
      fresh();
      clockAt(NOW);
      const saved = c.make();
      const pick = (s: DeskSnapshot) => s.feedAudit.rows.find((r) => r.id === c.row)!;
      // The case is real: the saved check and a fresh check of the same snapshot differ.
      assert.notDeepEqual(saved.feedAudit, scoreFeeds(saved), "saved check differs from a fresh one: " + c.label);
      for (const p of paths) {
        fresh();
        clockAt(NOW);
        const served = await p.serve(c.make());
        const where = c.label + ", " + p.label;
        assert.deepEqual(served.feedAudit, scoreFeeds(served), "equals a fresh check: " + where);
        assert.deepEqual([pick(served).ok, pick(served).detail], [c.ok, c.detail], "row " + c.row + ": " + where);
      }
    }

    // A paused desk with nothing held in memory is a fresh check too.
    fresh();
    clockAt(NOW);
    setTapeFrozen(true);
    try {
      const empty = await loadSnapshot(false);
      assert.deepEqual(empty.feedAudit, scoreFeeds(empty), "paused desk, nothing held");
    } finally {
      setTapeFrozen(false);
    }

    // Serving does not change what is held: the next serve of the same snapshot gives the same check.
    fresh();
    clockAt(NOW);
    deskInternals.setSnapshot(cases[2]!.make());
    const first = await loadSnapshot(false);
    const second = await loadSnapshot(false);
    assert.deepEqual(second.feedAudit, first.feedAudit, "serving twice agrees");
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("serving or restoring a snapshot scores its feed check without writing the audit file, logging, or adding to the recent history", async () => {
  // Watch the file calls while this test reads the audit file: it must be checked through its open handle.
  const fsDefault = (await import("node:fs")).default as unknown as Record<string, (...a: unknown[]) => unknown>;
  const { syncBuiltinESMExports } = await import("node:module");
  const realFs = {
    openSync: fsDefault.openSync!,
    closeSync: fsDefault.closeSync!,
    fstatSync: fsDefault.fstatSync!,
    statSync: fsDefault.statSync!,
    lstatSync: fsDefault.lstatSync!,
    readFileSync: fsDefault.readFileSync!,
  };
  const auditFds = new Set<unknown>();
  const fstatFds: unknown[] = [];
  let pathChecksWhileReading = 0;
  let readsByPath = 0;
  fsDefault.openSync = (...a: unknown[]) => {
    const fd = realFs.openSync(...a);
    if (a[0] === auditFile) auditFds.add(fd);
    return fd;
  };
  fsDefault.closeSync = (...a: unknown[]) => {
    auditFds.delete(a[0]);
    return realFs.closeSync(...a);
  };
  fsDefault.fstatSync = (...a: unknown[]) => {
    if (auditFds.has(a[0])) fstatFds.push(a[0]);
    return realFs.fstatSync(...a);
  };
  fsDefault.readFileSync = (...a: unknown[]) => {
    if (a[0] === auditFile) readsByPath++;
    return realFs.readFileSync(...a);
  };
  fsDefault.statSync = (...a: unknown[]) => {
    if (auditFds.size > 0) pathChecksWhileReading++;
    return realFs.statSync(...a);
  };
  fsDefault.lstatSync = (...a: unknown[]) => {
    if (auditFds.size > 0) pathChecksWhileReading++;
    return realFs.lstatSync(...a);
  };
  syncBuiltinESMExports();
  const { readFileSync, openSync, fstatSync, closeSync, rmSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // This test reads the audit file itself, so it keeps that file in its own fresh private folder.
  const keepTestDir = process.env.DESK_TEST_DATA_DIR;
  const ownTestDir = mkdtempSync(join(tmpdir(), "desk-audit-serve-"));
  process.env.DESK_TEST_DATA_DIR = ownTestDir;
  const { dataPath, deskStateFile } = await import("./data-path.ts");
  const { scoreFeedsPure, recentFeedAudits } = await import("./feed-audit.ts");
  const auditFile = dataPath(deskStateFile("desk-feed-audit.json"));
  assert.equal(auditFile, join(ownTestDir, "desk-feed-audit.json"), "the audit file is in this test's own private folder");
  // Opened once and read through that handle, so the check, the size and the text are the same file.
  const fileState = () => {
    let fd: number;
    try {
      fd = openSync(auditFile, "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw e;
    }
    try {
      const st = fstatSync(fd);
      return st.mtimeMs + " " + st.size + " " + readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  };
  const NOW = "2026-11-20T21:15:00.000Z";
  const savedSnap = (): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      capital: { ...SAVED_CAPITAL, asOf: "2026-11-20", etfFlow: 5e8, etfFlowAsOf: "2026-11-19" },
    };
    return { ...base, feedAudit: scoreFeedsPure(base) };
  };
  const paths: { label: string; serve: (s: DeskSnapshot) => Promise<DeskSnapshot> }[] = [
    {
      label: "held in memory and young",
      serve: async (s) => {
        deskInternals.setSnapshot(s);
        return loadSnapshot(false);
      },
    },
    {
      label: "paused desk, held in memory",
      serve: async (s) => {
        deskInternals.setSnapshot(s);
        setTapeFrozen(true);
        try {
          return await loadSnapshot(false);
        } finally {
          setTapeFrozen(false);
        }
      },
    },
    {
      label: "paused desk, saved on disk",
      serve: async (s) => {
        writeLastGood(s);
        deskInternals.reset();
        setTapeFrozen(true);
        try {
          return await loadSnapshot(false);
        } finally {
          setTapeFrozen(false);
        }
      },
    },
    {
      label: "restored from disk",
      serve: async (s) => {
        writeLastGood(s);
        deskInternals.reset();
        deskInternals.hydrateLastGood();
        return deskInternals.liveSnapshot()!;
      },
    },
  ];
  const realInfo = console.info;
  const logged: string[] = [];
  try {
    fresh();
    clockAt(NOW);
    // One recorded check, as a build makes, so the file and the history hold something to compare.
    scoreFeeds(savedSnap());
    // Read the file once through its open handle, so the check and the text are the same file.
    const recorded = fileState();
    assert.notEqual(recorded, "missing", "the recorded check wrote the audit file and it can be read");
    const recordedText = recorded.split(" ").slice(2).join(" ");
    assert.ok(recordedText.length > 0, "the read gives the audit file text");
    assert.equal(typeof (JSON.parse(recordedText) as { latest?: unknown }).latest, "object", "the audit file holds the recorded check");
    for (const p of paths) {
      fresh();
      clockAt(NOW);
      // The snapshot is made before the comparison starts, because making one records a check of its own.
      const input = savedSnap();
      logged.length = 0;
      console.info = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      // The audit file is deleted before each serve, so a write of any text during the serve shows up as a file that exists.
      rmSync(auditFile, { force: true });
      const before = { file: fileState(), history: JSON.stringify(recentFeedAudits()), count: recentFeedAudits().length };
      assert.equal(before.file, "missing", "the audit file is gone before serving: " + p.label);
      let served: DeskSnapshot;
      try {
        served = await p.serve(input);
        // Serving again, as a later caller does.
        if (p.label === "held in memory and young") await loadSnapshot(false);
      } finally {
        console.info = realInfo;
        setTapeFrozen(false);
      }
      assert.deepEqual(served.feedAudit, scoreFeedsPure(served), "served check equals a fresh check: " + p.label);
      assert.equal(fileState(), "missing", "serving writes no audit file: " + p.label);
      assert.equal(JSON.stringify(recentFeedAudits()), before.history, "the recent history is unchanged: " + p.label);
      assert.equal(recentFeedAudits().length, before.count, "the recent history did not grow: " + p.label);
      assert.deepEqual(logged.filter((l) => l.startsWith("[desk-feeds]")), [], "no feed line is logged: " + p.label);
    }

    // The recording check still records: a fresh build's check writes the file, logs, and joins the history.
    fresh();
    clockAt(NOW);
    rmSync(auditFile, { force: true });
    const again = savedSnap();
    const count = recentFeedAudits().length;
    logged.length = 0;
    console.info = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      scoreFeeds(again);
    } finally {
      console.info = realInfo;
    }
    assert.ok(existsSync(auditFile), "a recorded check writes the audit file");
    assert.equal(recentFeedAudits().length, Math.min(count + 1, 12), "a recorded check joins the history");
    assert.equal(logged.filter((l) => l.startsWith("[desk-feeds]")).length, 1, "a recorded check logs one feed line");

    // A core build records its check the same way.
    const rej = { status: "rejected", reason: new Error("deferred") } as const;
    const built = (): DeskSnapshot => deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, again);
    built();
    rmSync(auditFile, { force: true });
    const beforeBuild = recentFeedAudits().length;
    logged.length = 0;
    console.info = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    let core: DeskSnapshot;
    try {
      core = built();
    } finally {
      console.info = realInfo;
    }
    assert.ok(existsSync(auditFile), "a core build writes the audit file");
    assert.equal(recentFeedAudits().length, Math.min(beforeBuild + 1, 12), "a core build joins the history");
    assert.equal(logged.filter((l) => l.startsWith("[desk-feeds]")).length, 1, "a core build logs one feed line");
    assert.deepEqual(core.feedAudit, scoreFeedsPure(core), "the core build carries its own fresh check");

    // So does the fill pass that finishes a build.
    answer = () => new Response("", { status: 503 });
    const filled = async () => {
      deskInternals.setSnapshot(again);
      await deskInternals.assembleFill(Date.now(), again);
    };
    await filled();
    rmSync(auditFile, { force: true });
    const beforeFill = recentFeedAudits().length;
    logged.length = 0;
    console.info = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      await filled();
    } finally {
      console.info = realInfo;
    }
    assert.ok(existsSync(auditFile), "a fill pass writes the audit file");
    assert.ok(recentFeedAudits().length > beforeFill || beforeFill === 12, "a fill pass joins the history");
    assert.ok(logged.filter((l) => l.startsWith("[desk-feeds]")).length >= 1, "a fill pass logs a feed line");
  } finally {
    console.info = realInfo;
    setTapeFrozen(false);
    mock.timers.reset();
    if (keepTestDir === undefined) delete process.env.DESK_TEST_DATA_DIR;
    else process.env.DESK_TEST_DATA_DIR = keepTestDir;
    rmSync(ownTestDir, { recursive: true, force: true });
    Object.assign(fsDefault, realFs);
    syncBuiltinESMExports();
  }
  assert.ok(fstatFds.length > 0, "the audit file is checked with fstat on its open handle");
  assert.equal(pathChecksWhileReading, 0, "the audit file is never checked again by its path while it is read");
  assert.equal(readsByPath, 0, "the audit file is never read by its path, only through its open handle");
});

test("the audit-file test gives the test data folder back to the one the run started with", () => {
  const dir = process.env.DESK_TEST_DATA_DIR ?? "";
  assert.ok(dir.startsWith("/"), "the test data folder is set");
  assert.equal(existsSync(dir), true, "the test data folder still exists");
  assert.equal(dir.includes("desk-audit-serve-"), false, "not the folder the audit-file test made and removed");
});

// The four ways a saved snapshot reaches a caller: held in memory, held while the desk is paused,
// read from disk while the desk is paused, and restored from disk at start.
const servePaths: { label: string; serve: (s: DeskSnapshot) => Promise<DeskSnapshot> }[] = [
  {
    label: "held in memory and young",
    serve: async (s) => {
      deskInternals.setSnapshot(s);
      return loadSnapshot(false);
    },
  },
  {
    label: "paused desk, held in memory",
    serve: async (s) => {
      deskInternals.setSnapshot(s);
      setTapeFrozen(true);
      try {
        return await loadSnapshot(false);
      } finally {
        setTapeFrozen(false);
      }
    },
  },
  {
    label: "paused desk, saved on disk",
    serve: async (s) => {
      writeLastGood(s);
      deskInternals.reset();
      setTapeFrozen(true);
      try {
        return await loadSnapshot(false);
      } finally {
        setTapeFrozen(false);
      }
    },
  },
  {
    label: "restored from disk",
    serve: async (s) => {
      writeLastGood(s);
      deskInternals.reset();
      deskInternals.hydrateLastGood();
      return deskInternals.liveSnapshot()!;
    },
  },
];

test("a served or restored snapshot keeps a reading fresh at exactly its age limit and marks it stale one millisecond past it", async () => {
  const { scoreFeedsPure } = await import("./feed-audit.ts");
  const ASOF = "2026-11-20T21:10:00.000Z";
  // Written out here, not read from the source, so a changed limit is caught.
  const MIN = 60_000;
  const DAY_MS = 86_400_000;
  const LIMIT_MS = { fiscal: 6 * DAY_MS, strategy: 21 * DAY_MS, optech: 10 * DAY_MS, cmc: 15 * MIN } as const;
  const ids = ["fiscal", "strategy", "optech", "cmc"] as const;
  // Saved while every reading was fresh, so every saved mark says fresh.
  const savedSnap = (): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      freeData: { debt: DEBT, strategyLedger: null, cmc: [QUOTE], cmcBtcGapPct: null, stamps: ids.map((id) => stamp(id, { asOf: ASOF })) },
    };
    return { ...base, feedAudit: scoreFeedsPure(base) };
  };
  try {
    for (const id of ids) {
      for (const [extraMs, want] of [[0, false], [1, true]] as const) {
        for (const p of servePaths) {
          fresh();
          clockAt(new Date(Date.parse(ASOF) + LIMIT_MS[id] + extraMs).toISOString());
          const served = await p.serve(savedSnap());
          const where = id + (extraMs === 0 ? " at its age limit" : " 1 ms past its age limit") + ": " + p.label;
          assert.equal(served.freeData!.stamps.find((x) => x.id === id)!.stale, want, where);
          assert.deepEqual(served.feedAudit, scoreFeedsPure(served), "served check equals a fresh check, " + where);
        }
      }
    }
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("a paused desk that reads the saved snapshot mid-build holds it with its stale marks worked out, and the next build records those marks", async () => {
  const { readFileSync, rmSync } = await import("node:fs");
  const { dataPath, deskStateFile } = await import("./data-path.ts");
  const { scoreFeedsPure, recentFeedAudits } = await import("./feed-audit.ts");
  const auditFile = dataPath(deskStateFile("desk-feed-audit.json"));
  const cmcStale = (s: DeskSnapshot) => s.freeData!.stamps.find((x) => x.id === "cmc")!.stale;
  const fiscalStale = (s: DeskSnapshot) => s.freeData!.stamps.find((x) => x.id === "fiscal")!.stale;
  const cmcRowOk = (a: DeskSnapshot["feedAudit"]) => a.rows.find((r) => r.id === "cmc")!.ok;
  const realInfo = console.info;
  try {
    fresh();
    mock.timers.reset();
    // The warm-up timer the first call starts is stubbed with the clock, so nothing is left running.
    // An hour after the quote's own time, the quote is past its 15-minute limit; the debt is not.
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-11-20T22:15:00.000Z") });
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      freeData: {
        debt: DEBT,
        strategyLedger: null,
        cmc: [QUOTE],
        cmcBtcGapPct: null,
        // Saved while both readings were fresh, so both marks and the saved check say fresh.
        stamps: [stamp("fiscal", { asOf: DEBT.asOf }), stamp("cmc", { asOf: QUOTE.lastUpdated })],
      },
    };
    const saved: DeskSnapshot = { ...base, feedAudit: scoreFeedsPure(base) };
    assert.equal(cmcRowOk(saved.feedAudit), true, "the saved check says the quote is fine");
    writeLastGood(saved);
    deskInternals.reset();
    const run = loadSnapshot(true); // the build starts, then waits on its first import
    setTapeFrozen(true); // the desk is paused before that import comes back
    deskInternals.reset(); // and no snapshot is held in memory, so the saved one is read
    let served: DeskSnapshot;
    try {
      served = await run;
    } finally {
      setTapeFrozen(false);
    }
    assert.equal(cmcStale(served), true, "the snapshot handed out has the quote marked stale");

    // What the desk now holds is the snapshot with its marks worked out, not the saved one.
    const held = deskInternals.liveSnapshot()!;
    assert.equal(cmcStale(held), true, "the held snapshot has the quote marked stale");
    assert.equal(fiscalStale(held), false, "the held snapshot keeps the debt fresh");
    assert.equal(cmcRowOk(held.feedAudit), false, "the held snapshot's check says the quote is stale");
    assert.deepEqual(held.feedAudit, scoreFeedsPure(held), "the held check equals a fresh check of the held snapshot");

    // The desk is unpaused and the next build starts from the held snapshot: the check it records
    // carries the stale mark, in the history, in the audit file and in the snapshot it returns.
    const rej = { status: "rejected", reason: new Error("deferred") } as const;
    rmSync(auditFile, { force: true });
    console.info = () => undefined;
    let core: DeskSnapshot;
    try {
      core = deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, held);
    } finally {
      console.info = realInfo;
    }
    assert.equal(cmcStale(core), true, "the next build carries the quote marked stale");
    assert.equal(cmcRowOk(core.feedAudit), false, "the next build's check says the quote is stale");
    assert.deepEqual(recentFeedAudits()[0], core.feedAudit, "the recorded history entry is that check");
    const file = JSON.parse(readFileSync(auditFile, "utf8")) as { latest: DeskSnapshot["feedAudit"] };
    assert.equal(cmcRowOk(file.latest), false, "the recorded audit file says the quote is stale");
  } finally {
    console.info = realInfo;
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

// The limits again, written out here and not read from the source, so a changed limit is caught.
const LIMIT_MS_BY_ID = { fiscal: 6 * 86_400_000, strategy: 21 * 86_400_000, optech: 10 * 86_400_000, cmc: 15 * 60_000 } as const;
// Loaded inside each test below, not here: a top-level await placed after earlier tests
// leaves a test that runs alone with a name filter pending when the run forces an exit.
let scoreFeedsPure: typeof import("./feed-audit.ts").scoreFeedsPure;
const LIMIT_IDS = ["fiscal", "strategy", "optech", "cmc"] as const;
const LIMIT_ASOF = "2026-11-20T21:10:00.000Z";
// Saved while every reading was fresh, so every saved mark and the saved check say fresh.
// The snapshot without its feed check and without each free-source stamp's stale mark: what serving
// a held snapshot may work out again. Everything else must be the held snapshot's own.
function apartFromStaleMarksAndCheck(s: DeskSnapshot) {
  const { feedAudit: _check, ...rest } = s;
  if (!rest.freeData) return rest;
  return { ...rest, freeData: { ...rest.freeData, stamps: rest.freeData.stamps.map(({ stale: _mark, ...st }) => st) } };
}
function snapshotSavedFresh(): DeskSnapshot {
  const s = deskInternals.skeletonSnapshot();
  const base: DeskSnapshot = {
    ...s,
    btc: { ...s.btc, price: 90_000 },
    freeData: { debt: DEBT, strategyLedger: null, cmc: [QUOTE], cmcBtcGapPct: null, stamps: LIMIT_IDS.map((id) => stamp(id, { asOf: LIMIT_ASOF })) },
  };
  return { ...base, feedAudit: scoreFeedsPure(base) };
}

test("a caller that waits on a build and gets the held snapshot back sees a reading fresh at exactly its age limit and stale one millisecond past it", async () => {
  ({ scoreFeedsPure } = await import("./feed-audit.ts"));
  const SNAP_FRESH = 5 * 60_000; // a held snapshot older than this makes the caller wait on a build
  const WAIT = 400; // how long a caller with a held snapshot waits on the build
  try {
    for (const id of LIMIT_IDS) {
      for (const [extraMs, want] of [[0, false], [1, true]] as const) {
        const where = id + (extraMs === 0 ? " at its age limit" : " 1 ms past its age limit");
        fresh();
        // The build never gets an answer, so the caller is handed the held snapshot when its wait ends.
        answer = () => new Promise<Response>(() => undefined);
        const target = Date.parse(LIMIT_ASOF) + LIMIT_MS_BY_ID[id] + extraMs;
        mock.timers.reset();
        mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: target - WAIT - SNAP_FRESH - 1 });
        const held = snapshotSavedFresh();
        deskInternals.setSnapshot(held);
        mock.timers.tick(SNAP_FRESH + 1); // the held snapshot is now older than a fresh one may be
        const call = loadSnapshot(false);
        await new Promise((r) => setImmediate(r)); // the build has started and is waiting
        mock.timers.tick(WAIT); // the caller's wait ends, and the clock reads exactly the target
        assert.equal(Date.now(), target, "the clock reads the target when the wait ends, " + where);
        const served = await call;
        assert.equal(deskInternals.liveSnapshot(), held, "the caller got the held snapshot, not a new build, " + where);
        assert.equal(served.fetchedAt, held.fetchedAt, "served at the held snapshot's own time, not a new skeleton, " + where);
        assert.deepEqual(apartFromStaleMarksAndCheck(served), apartFromStaleMarksAndCheck(held), "served is the held snapshot apart from its stale marks and feed check, " + where);
        assert.equal(served.freeData!.stamps.find((x) => x.id === id)!.stale, want, where);
        assert.deepEqual(served.feedAudit, scoreFeedsPure(served), "served check equals a fresh check, " + where);
      }
    }
  } finally {
    mock.timers.reset();
  }
});

test("a paused desk that reads the saved snapshot mid-build holds a reading fresh at exactly its age limit and stale one millisecond past it, and records that check", async () => {
  ({ scoreFeedsPure } = await import("./feed-audit.ts"));
  const { readFileSync, rmSync } = await import("node:fs");
  const { dataPath, deskStateFile } = await import("./data-path.ts");
  const { recentFeedAudits } = await import("./feed-audit.ts");
  const auditFile = dataPath(deskStateFile("desk-feed-audit.json"));
  const realInfo = console.info;
  const rowOk = (a: DeskSnapshot["feedAudit"], id: string) => a.rows.find((r) => r.id === id)!.ok;
  const staleOf = (s: DeskSnapshot, id: string) => s.freeData!.stamps.find((x) => x.id === id)!.stale;
  try {
    for (const id of LIMIT_IDS) {
      for (const [extraMs, want] of [[0, false], [1, true]] as const) {
        const where = id + (extraMs === 0 ? " at its age limit" : " 1 ms past its age limit");
        fresh();
        mock.timers.reset();
        // The warm-up timer the first call starts is stubbed with the clock, so nothing is left running.
        mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse(LIMIT_ASOF) + LIMIT_MS_BY_ID[id] + extraMs });
        writeLastGood(snapshotSavedFresh());
        deskInternals.reset();
        const run = loadSnapshot(true); // the build starts, then waits on its first import
        setTapeFrozen(true); // the desk is paused before that import comes back
        deskInternals.reset(); // and no snapshot is held in memory, so the saved one is read
        let served: DeskSnapshot;
        try {
          served = await run;
        } finally {
          setTapeFrozen(false);
        }
        assert.equal(staleOf(served, id), want, "the snapshot handed out, " + where);
        // What the desk now holds is the snapshot with its marks worked out, not the saved one.
        const held = deskInternals.liveSnapshot()!;
        assert.equal(staleOf(held, id), want, "the held snapshot, " + where);
        assert.deepEqual(held.feedAudit, scoreFeedsPure(held), "the held check equals a fresh check of the held snapshot, " + where);
        for (const row of ["fiscal", "cmc"] as const) assert.equal(rowOk(held.feedAudit, row), !staleOf(held, row), "the held check row " + row + ", " + where);

        // The next build starts from the held snapshot and records the same marks.
        const rej = { status: "rejected", reason: new Error("deferred") } as const;
        rmSync(auditFile, { force: true });
        console.info = () => undefined;
        let core: DeskSnapshot;
        try {
          core = deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, held);
        } finally {
          console.info = realInfo;
        }
        assert.equal(staleOf(core, id), want, "the next build, " + where);
        assert.deepEqual(recentFeedAudits()[0], core.feedAudit, "the recorded history entry is the next build's check, " + where);
        const file = JSON.parse(readFileSync(auditFile, "utf8")) as { latest: DeskSnapshot["feedAudit"] };
        for (const row of ["fiscal", "cmc"] as const) assert.equal(rowOk(file.latest, row), !staleOf(core, row), "the recorded audit file row " + row + ", " + where);
      }
    }
  } finally {
    console.info = realInfo;
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("when the first check of a held snapshot fails once and the fallback checks it again, a reading is fresh at exactly its age limit and stale one millisecond past it", async () => {
  ({ scoreFeedsPure } = await import("./feed-audit.ts"));
  const SNAP_FRESH = 5 * 60_000; // a held snapshot older than this makes the caller wait on a build
  const WAIT = 400; // how long a caller with a held snapshot waits on the build
  try {
    for (const id of LIMIT_IDS) {
      for (const [extraMs, want] of [[0, false], [1, true]] as const) {
        const where = id + (extraMs === 0 ? " at its age limit" : " 1 ms past its age limit");
        fresh();
        // The build never gets an answer, so the caller is handed the held snapshot when its wait ends.
        answer = () => new Promise<Response>(() => undefined);
        const target = Date.parse(LIMIT_ASOF) + LIMIT_MS_BY_ID[id] + extraMs;
        mock.timers.reset();
        mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: target - WAIT - SNAP_FRESH - 1 });
        const held = snapshotSavedFresh();
        // The stamp reads fine until armed, then its first read throws and every later read is fine again.
        const st = held.freeData!.stamps.find((x) => x.id === id)!;
        const okValue = st.ok;
        let armed = false;
        let threw = 0;
        Object.defineProperty(st, "ok", {
          configurable: true,
          enumerable: true,
          get() {
            if (armed) {
              armed = false;
              threw += 1;
              throw new Error("stamp read failed once");
            }
            return okValue;
          },
        });
        deskInternals.setSnapshot(held);
        mock.timers.tick(SNAP_FRESH + 1); // the held snapshot is now older than a fresh one may be
        armed = true;
        const call = loadSnapshot(false);
        await new Promise((r) => setImmediate(r)); // the build has started and is waiting
        mock.timers.tick(WAIT); // the caller's wait ends, and the clock reads exactly the target
        assert.equal(Date.now(), target, "the clock reads the target when the wait ends, " + where);
        const served = await call;
        assert.equal(threw, 1, "the first check threw once, so the fallback checked it again, " + where);
        assert.equal(deskInternals.liveSnapshot(), held, "the caller got the held snapshot, not a new build, " + where);
        assert.equal(served.fetchedAt, held.fetchedAt, "served at the held snapshot's own time, not a new skeleton, " + where);
        assert.deepEqual(apartFromStaleMarksAndCheck(served), apartFromStaleMarksAndCheck(held), "served is the held snapshot apart from its stale marks and feed check, " + where);
        assert.equal(served.freeData!.stamps.find((x) => x.id === id)!.stale, want, where);
        assert.deepEqual(served.feedAudit, scoreFeedsPure(served), "served check equals a fresh check, " + where);
      }
    }
  } finally {
    mock.timers.reset();
  }
});

test("a paused desk that serves or restores a snapshot drops the ledger backup holder row once the ledger is past its age limit, as a fill does", async () => {
  const LEDGER_ASOF = "2026-11-16";
  const STRATEGY_LIMIT = 21 * 86_400_000; // written out here, not read from the source
  const fund = { rank: 1, name: "Big Fund", btc: 900_000, usd: null, sharePct: null, country: "US", held: "ETF", url: "https://example.com/fund" };
  const backup = { rank: 2, name: "Strategy", btc: 850_849, usd: null, sharePct: null, country: "US", held: "Public company treasury", url: STRATEGY_LEDGER_URL };
  const savedSnap = (): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      holders: { ...s.holders, holders: [fund, backup] },
      freeData: {
        debt: DEBT,
        strategyLedger: { btc: 850_849, avgCostUsd: null, totalCostUsdM: null, lastBuyBtc: null, lastBuyPriceUsd: null, asOf: LEDGER_ASOF },
        cmc: [QUOTE],
        cmcBtcGapPct: null,
        stamps: LIMIT_IDS.map((id) => stamp(id, { asOf: id === "strategy" ? LEDGER_ASOF : LIMIT_ASOF })),
      },
    };
    return { ...base, feedAudit: scoreFeedsPure(base) };
  };
  try {
    ({ scoreFeedsPure } = await import("./feed-audit.ts"));
    for (const [extraMs, kept] of [[0, true], [1, false]] as const) {
      for (const p of servePaths) {
        const where = (extraMs === 0 ? "at its age limit" : "1 ms past its age limit") + ": " + p.label;
        fresh();
        clockAt(new Date(Date.parse(LEDGER_ASOF) + STRATEGY_LIMIT + extraMs).toISOString());
        const served = await p.serve(savedSnap());
        const rows = served.holders.holders;
        assert.equal(rows.some((h) => h.url === STRATEGY_LEDGER_URL), kept, "the backup row, " + where);
        assert.ok(rows.some((h) => h.url === fund.url), "the other holder stays, " + where);
        assert.deepEqual(rows.map((h) => h.rank), rows.map((_, i) => i + 1), "ranks run 1, 2, ... , " + where);
      }
    }
  } finally {
    setTapeFrozen(false);
    mock.timers.reset();
  }
});

test("a new core build works out the carried-over stale marks again before it records its feed check", async () => {
  const { readFileSync, rmSync } = await import("node:fs");
  const { dataPath, deskStateFile } = await import("./data-path.ts");
  const { recentFeedAudits } = await import("./feed-audit.ts");
  const auditFile = dataPath(deskStateFile("desk-feed-audit.json"));
  const rej = { status: "rejected", reason: new Error("deferred") } as const;
  const realInfo = console.info;
  try {
    ({ scoreFeedsPure } = await import("./feed-audit.ts"));
    for (const id of ["fiscal", "cmc"] as const) {
      for (const [extraMs, want] of [[0, false], [1, true]] as const) {
        const where = id + (extraMs === 0 ? " at its age limit" : " 1 ms past its age limit");
        fresh();
        clockAt(new Date(Date.parse(LIMIT_ASOF) + LIMIT_MS_BY_ID[id] + extraMs).toISOString());
        // The earlier snapshot was saved while every reading was fresh, so its marks say fresh.
        const prev = snapshotSavedFresh();
        rmSync(auditFile, { force: true });
        const logged: string[] = [];
        console.info = (...args: unknown[]) => {
          logged.push(args.map(String).join(" "));
        };
        let core: DeskSnapshot;
        try {
          core = deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, prev);
        } finally {
          console.info = realInfo;
        }
        assert.equal(core.freeData!.stamps.find((x) => x.id === id)!.stale, want, "the new build's mark, " + where);
        const rowOk = (a: DeskSnapshot["feedAudit"]) => a.rows.find((r) => r.id === id)!.ok;
        assert.equal(rowOk(core.feedAudit), !want, "the new build's check row, " + where);
        assert.deepEqual(core.feedAudit, scoreFeedsPure(core), "the new build's check equals a fresh check, " + where);
        assert.deepEqual(recentFeedAudits()[0], core.feedAudit, "the recorded history entry is that check, " + where);
        const file = JSON.parse(readFileSync(auditFile, "utf8")) as { latest: DeskSnapshot["feedAudit"] };
        assert.equal(rowOk(file.latest), !want, "the recorded audit file row, " + where);
        const line = logged.find((l) => l.startsWith("[desk-feeds]")) ?? "";
        assert.ok(line, "the new build logs one feed line, " + where);
        assert.equal(line.includes(id), want, "the logged line names the reading only when it is stale, " + where);
      }
    }
  } finally {
    console.info = realInfo;
    mock.timers.reset();
  }
});

test("a new core build drops the carried ledger backup holder row once the ledger is past its age limit before it records its feed check", async () => {
  const { readFileSync, rmSync } = await import("node:fs");
  const { dataPath, deskStateFile } = await import("./data-path.ts");
  const { recentFeedAudits } = await import("./feed-audit.ts");
  const auditFile = dataPath(deskStateFile("desk-feed-audit.json"));
  const rej = { status: "rejected", reason: new Error("deferred") } as const;
  const LEDGER_ASOF = "2026-11-16";
  const STRATEGY_LIMIT = 21 * 86_400_000; // written out here, not read from the source
  const backup = { rank: 1, name: "Strategy", btc: 850_849, usd: null, sharePct: null, country: "US", held: "Public company treasury", url: STRATEGY_LEDGER_URL };
  // An earlier snapshot whose holder list is only the ledger backup row, saved while the ledger was fresh.
  const prevBackupOnly = (): DeskSnapshot => {
    const s = deskInternals.skeletonSnapshot();
    const base: DeskSnapshot = {
      ...s,
      btc: { ...s.btc, price: 90_000 },
      holders: { ...s.holders, holders: [backup] },
      freeData: {
        debt: DEBT,
        strategyLedger: { btc: 850_849, avgCostUsd: null, totalCostUsdM: null, lastBuyBtc: null, lastBuyPriceUsd: null, asOf: LEDGER_ASOF },
        cmc: [QUOTE],
        cmcBtcGapPct: null,
        stamps: LIMIT_IDS.map((id) => stamp(id, { asOf: id === "strategy" ? LEDGER_ASOF : LIMIT_ASOF })),
      },
    };
    return { ...base, feedAudit: scoreFeedsPure(base) };
  };
  const realInfo = console.info;
  try {
    ({ scoreFeedsPure } = await import("./feed-audit.ts"));
    for (const [extraMs, count] of [[0, 1], [1, 0]] as const) {
      const where = extraMs === 0 ? "at its age limit" : "1 ms past its age limit";
      fresh();
      clockAt(new Date(Date.parse(LEDGER_ASOF) + STRATEGY_LIMIT + extraMs).toISOString());
      const prev = prevBackupOnly();
      rmSync(auditFile, { force: true });
      const logged: string[] = [];
      console.info = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      let core: DeskSnapshot;
      try {
        core = deskInternals.stitchCore(Date.now(), [], rej, rej, rej, rej, rej, rej, rej, rej, prev);
      } finally {
        console.info = realInfo;
      }
      // The copy a caller is served from the new build, held in memory.
      deskInternals.setSnapshot(core);
      const served = await loadSnapshot(false);
      const holdersRow = (a: DeskSnapshot["feedAudit"]) => a.rows.find((r) => r.id === "holders")!;
      const want = { ok: count > 0, detail: count + " holders" };
      const pick = (r: { ok: boolean; detail: string }) => ({ ok: r.ok, detail: r.detail });
      assert.equal(served.holders.holders.length, count, "the served copy's holder count, " + where);
      assert.deepEqual(pick(holdersRow(served.feedAudit)), want, "the served copy's holders check row, " + where);
      assert.equal(core.holders.holders.length, count, "the new build's holder count, " + where);
      assert.deepEqual(pick(holdersRow(core.feedAudit)), want, "the new build's saved holders check row, " + where);
      assert.deepEqual(pick(holdersRow(core.feedAudit)), pick(holdersRow(served.feedAudit)), "the saved holders check row matches the served copy's, " + where);
      assert.deepEqual(recentFeedAudits()[0], core.feedAudit, "the recorded history entry is the new build's check, " + where);
      const file = JSON.parse(readFileSync(auditFile, "utf8")) as { latest: DeskSnapshot["feedAudit"] };
      assert.deepEqual(pick(holdersRow(file.latest)), want, "the recorded audit file holders row, " + where);
      const line = logged.find((l) => l.startsWith("[desk-feeds]")) ?? "";
      assert.ok(line, "the new build logs one feed line, " + where);
      assert.equal(line.includes("holders"), count === 0, "the logged line names holders only when none are left, " + where);
    }
  } finally {
    console.info = realInfo;
    mock.timers.reset();
  }
});

test("D4: feed-audit marks fiscal and cmc unhealthy when stamps are missing", async () => {
  const { scoreFeedsPure } = await import("./feed-audit.ts");
  const base = deskInternals.skeletonSnapshot();
  const snap: DeskSnapshot = {
    ...base,
    freeData: {
      debt: DEBT,
      strategyLedger: null,
      cmc: [QUOTE],
      cmcBtcGapPct: null,
      stamps: [],
    },
  };
  const audit = scoreFeedsPure(snap);
  const fiscal = audit.rows.find((r) => r.id === "fiscal");
  const cmc = audit.rows.find((r) => r.id === "cmc");
  assert.equal(fiscal?.ok, false, "missing fiscal stamp must not report healthy");
  assert.equal(cmc?.ok, false, "missing cmc stamp must not report healthy");
});

test("D5: restampFreeData updates cmcBtcGapPct when core poll supplies a new BTC price", async () => {
  const { restampFreeData } = await import("./free-sources.ts");
  const fd: FreeDataTape = {
    debt: DEBT,
    strategyLedger: null,
    cmc: [{ ...QUOTE, symbol: "BTC", price: 100_000 }],
    cmcBtcGapPct: 0,
    stamps: [stamp("cmc", { asOf: "2026-12-20T00:00:00.000Z" })],
  };
  const updated = restampFreeData(fd, Date.parse("2026-12-20T00:01:00.000Z"), 95_000);
  assert.notEqual(updated.cmcBtcGapPct, 0);
  assert.ok(updated.cmcBtcGapPct != null && updated.cmcBtcGapPct > 5, "gap recalculated against new BTC price");
});
