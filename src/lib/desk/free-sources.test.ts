import { test } from "node:test";
import assert from "node:assert/strict";
import {
  gapPct,
  isStale,
  isoDayOf,
  MAX_AGE_MS,
  parseAtom,
  parseCmcQuotes,
  parseStrategyLedger,
  parseTreasuryDebt,
  parseYahooChartQuote,
  stampOf,
  withStrategyBackup,
  isLedgerBackupRow,
  strategyLedgerBackupNote,
  yahooFallbackSymbols,
  YAHOO_FALLBACK_MAX,
  mergeCapital,
  usableEtfFlow,
  vetCapital,
  ETF_FLOW_MAX_ABS,
  freeDataKey,
  debtStatus,
  debtTile,
} from "./free-sources.ts";
import type { CapitalTape } from "./types.ts";

// Fixtures are trimmed copies of live responses captured 2026-11-20. No network in tests.
const DEBT = {
  data: [
    {
      record_date: "2026-11-18",
      tot_pub_debt_out_amt: "40690769638849.95",
      debt_held_public_amt: "32886805439264.87",
      intragov_hold_amt: "7803964199585.08",
    },
  ],
};

const LEDGER_HTML = `<table><thead><tr><th>Count</th><th>Reported</th><th>BTC Acq</th><th>Avg BTC Price</th><th>Acq Cost ($M)</th><th>BTC</th><th>Avg Cost</th></tr></thead>
<tbody><tr><td></td><td></td><td>850,849</td><td>$75,452</td><td>$64,198</td><td>850,849</td><td>$75,452</td></tr>
<tr class="MuiTableRow-root"><td class="MuiTableCell-root">127</td><td class="MuiTableCell-root"><span>11 / 16 / 2026</span></td><td>485</td><td>$ 68,887</td><td>$33</td><td><div><span><svg><path d="M2 8"></path></svg></span>850,849</div></td><td>457,244</td></tr>
<tr><td>126</td><td>11 / 9 / 2026</td><td>1,036</td><td>$ 79,012</td><td>$82</td><td>850,364</td><td>455,163</td></tr></tbody></table>`;

const OPTECH_ATOM = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">
<title>Bitcoin Optech</title><link href="https://bitcoinops.org/feed.xml" rel="self"/>
<entry><title type="html">Bitcoin Optech Newsletter #432</title><link href="https://bitcoinops.org/en/newsletters/2026/11/20/" rel="alternate" type="text/html"/><published>2026-11-20T00:00:00+00:00</published><content>x</content></entry>
<entry><title>Bitcoin Optech Newsletter #431 &amp; recap</title><link href="https://bitcoinops.org/en/newsletters/2026/11/13/"/><updated>2026-11-13T00:00:00+00:00</updated></entry>
<entry><title>Bad link</title><link href="http://example.com/"/><published>2026-11-06T00:00:00+00:00</published></entry>
</feed>`;

const CMC = {
  status: { error_code: 0 },
  data: {
    BTC: [{ symbol: "BTC", last_updated: "2026-11-20T21:10:00.000Z", quote: { USD: { price: 85123.4, percent_change_24h: -1.25, last_updated: "2026-11-20T21:10:00.000Z" } } }],
    ETH: [{ symbol: "ETH", quote: { USD: { price: 3000.5, percent_change_24h: null, last_updated: "2026-11-20T21:09:00.000Z" } } }],
    BAD: [{ symbol: "BAD", quote: { USD: { price: null } } }],
  },
};

const YF = {
  chart: {
    result: [
      {
        meta: { symbol: "MSTR", shortName: "Strategy Inc", regularMarketPrice: 77.8, regularMarketChangePercent: -9.671, regularMarketTime: 1795208400 },
        indicators: { quote: [{ close: [90, 88, 86.13, 77.8] }] },
      },
    ],
  },
};

const NOW = Date.parse("2026-11-20T21:15:00Z");

test("isoDayOf handles the three source date styles", () => {
  assert.equal(isoDayOf("Nov 19, 2026"), "2026-11-19");
  assert.equal(isoDayOf("11/16/2026"), "2026-11-16");
  assert.equal(isoDayOf("11 / 9 / 2026"), "2026-11-09");
  assert.equal(isoDayOf("2026-11-18"), "2026-11-18");
  assert.equal(isoDayOf("soon"), null);
});

test("isStale uses the source timestamp", () => {
  assert.equal(isStale("2026-11-18", NOW, MAX_AGE_MS.fiscal), false);
  assert.equal(isStale("2026-11-01", NOW, MAX_AGE_MS.fiscal), true);
  assert.equal(isStale(null, NOW, MAX_AGE_MS.fiscal), true);
  assert.equal(isStale("2026-12-30", NOW, MAX_AGE_MS.fiscal), true, "future dates are not trusted");
  assert.equal(isStale("2026-11-20T21:10:00.000Z", NOW, MAX_AGE_MS.cmc), false);
  assert.equal(isStale("2026-11-20T20:00:00.000Z", NOW, MAX_AGE_MS.cmc), true);
  assert.equal(stampOf("fiscal", "s", "u", "2026-11-18", NOW, MAX_AGE_MS.fiscal, false).stale, true, "a failed read is stale");
});

test("Treasury Debt to the Penny parses newest row", () => {
  const d = parseTreasuryDebt(DEBT);
  assert.ok(d);
  assert.equal(d.asOf, "2026-11-18");
  assert.equal(d.totalUsd, 40690769638849.95);
  assert.equal(d.publicUsd, 32886805439264.87);
  assert.equal(parseTreasuryDebt({ data: [] }), null);
  assert.equal(parseTreasuryDebt(null), null);
});

test("Strategy ledger picks the latest numbered row", () => {
  const l = parseStrategyLedger(LEDGER_HTML);
  assert.ok(l);
  assert.equal(l.asOf, "2026-11-16");
  assert.equal(l.btc, 850849);
  assert.equal(l.lastBuyBtc, 485);
  assert.equal(l.lastBuyPriceUsd, 68887);
  assert.equal(l.avgCostUsd, 75452);
  assert.equal(l.totalCostUsdM, 64198);
  assert.equal(parseStrategyLedger("<html><body>Access Denied</body></html>"), null);
});

test("Optech Atom feed: href links, published or updated, https only", () => {
  const h = parseAtom(OPTECH_ATOM, "Bitcoin Optech", (s) => s.replace(/&amp;/g, "&"), 4);
  assert.equal(h.length, 2);
  assert.equal(h[0]!.title, "Bitcoin Optech Newsletter #432");
  assert.equal(h[0]!.url, "https://bitcoinops.org/en/newsletters/2026/11/20/");
  assert.equal(h[0]!.published, "2026-11-20T00:00:00+00:00");
  assert.equal(h[1]!.title, "Bitcoin Optech Newsletter #431 & recap");
  assert.equal(h[1]!.published, "2026-11-13T00:00:00+00:00");
  assert.equal(parseAtom(OPTECH_ATOM, "Bitcoin Optech", (s) => s, 1).length, 1);
});

test("CoinMarketCap quotes keep last_updated and drop bad rows", () => {
  const q = parseCmcQuotes(CMC);
  assert.deepEqual(q.map((x) => x.symbol), ["BTC", "ETH"]);
  assert.equal(q[0]!.lastUpdated, "2026-11-20T21:10:00.000Z");
  assert.equal(q[0]!.changePct24h, -1.25);
  assert.equal(q[1]!.changePct24h, null);
  assert.deepEqual(parseCmcQuotes({ status: { error_code: 1002, error_message: "API key missing." } }), []);
  assert.ok(Math.abs(gapPct(85123.4, 85000)! - 0.14517647) < 1e-6);
  assert.equal(gapPct(null, 85000), null);
});

test("Yahoo v8 chart quote carries market time", () => {
  const q = parseYahooChartQuote(YF, "MSTR");
  assert.ok(q);
  assert.equal(q.last, 77.8);
  assert.equal(q.changePct, -9.671);
  assert.equal(q.at, new Date(1795208400 * 1000).toISOString());
  const noPct = structuredClone(YF);
  delete (noPct.chart.result[0]!.meta as { regularMarketChangePercent?: number }).regularMarketChangePercent;
  const q2 = parseYahooChartQuote(noPct, "MSTR");
  assert.ok(Math.abs(q2!.changePct! - ((77.8 - 86.13) / 86.13) * 100) < 1e-9, "falls back to prior daily close");
  assert.equal(parseYahooChartQuote({ chart: { result: [] } }, "MSTR"), null);
});

test("Yahoo v8 chart day change uses the candle right before the current one", () => {
  const chart = (close: (number | null)[], price: number) => ({
    chart: { result: [{ meta: { regularMarketPrice: price }, indicators: { quote: [{ close }] } }] },
  });
  const pct = (close: (number | null)[], price: number) => parseYahooChartQuote(chart(close, price), "X")!.changePct;
  // The current session's close is still null: the previous close is 100, not the one before it (95).
  assert.ok(Math.abs(pct([95, 100, null], 105)! - 5) < 1e-9, "105 against 100 is 5%, not 10.53%");
  // The current session's close is filled in: same previous close.
  assert.ok(Math.abs(pct([95, 100, 105], 105)! - 5) < 1e-9);
  // The candle right before the current one has no close: no change is shown rather than a guess from older days.
  assert.equal(pct([95, null, 105], 105), null);
  assert.equal(pct([95, null, null], 105), null);
  assert.equal(pct([105], 105), null, "one candle has no previous close");
  assert.equal(pct([0, 105], 105), null, "a zero previous close is refused");
});

test("Strategy ledger only backs up a missing Bitbo row", () => {
  const ledger = parseStrategyLedger(LEDGER_HTML)!;
  const base = { usd: null, sharePct: null, country: "US", held: "x", url: "https://bitbo.io/" };
  const withRow = [{ ...base, rank: 1, name: "Strategy", btc: 849000 }];
  assert.deepEqual(withStrategyBackup(withRow, ledger, NOW), withRow, "Bitbo row wins");
  const without = [
    { ...base, rank: 1, name: "MARA Holdings", btc: 60000 },
    { ...base, rank: 2, name: "Tesla", btc: 11000 },
  ];
  const out = withStrategyBackup(without, ledger, NOW);
  assert.equal(out[0]!.name, "Strategy");
  assert.equal(out[0]!.rank, 1);
  assert.equal(out[1]!.rank, 2);
  assert.equal(out.length, 3);
  assert.deepEqual(withStrategyBackup(without, { ...ledger, asOf: "2026-09-01" }, NOW), without, "stale ledger ignored");
});

test("Ledger backup row is replaced, refreshed and expired across cycles", () => {
  const ledger = parseStrategyLedger(LEDGER_HTML)!;
  const base = { usd: null, sharePct: null, country: "US", held: "x", url: "https://bitbo.io/" };
  const without = [
    { ...base, rank: 1, name: "MARA Holdings", btc: 60000 },
    { ...base, rank: 2, name: "Tesla", btc: 11000 },
  ];
  const first = withStrategyBackup(without, ledger, NOW);
  assert.equal(first.filter(isLedgerBackupRow).length, 1);
  // Bitbo failed: last cycle's list (with the backup) comes back in with a newer ledger.
  const newer = { ...ledger, btc: ledger.btc + 5000 };
  const second = withStrategyBackup(first, newer, NOW);
  const backups = second.filter(isLedgerBackupRow);
  assert.equal(backups.length, 1, "never duplicated");
  assert.equal(backups[0]!.btc, newer.btc, "newer ledger balance replaces the old backup");
  assert.deepEqual(second.map((h) => h.rank), [1, 2, 3]);
  // Ledger now stale or missing: the old backup is dropped and ranks close up.
  const stale = withStrategyBackup(second, { ...ledger, asOf: "2026-09-01" }, NOW);
  assert.equal(stale.filter(isLedgerBackupRow).length, 0, "stale ledger expires the backup");
  assert.deepEqual(stale.map((h) => [h.name, h.rank]), [["MARA Holdings", 1], ["Tesla", 2]]);
  const gone = withStrategyBackup(second, null, NOW);
  assert.equal(gone.filter(isLedgerBackupRow).length, 0, "missing ledger expires the backup");
  // A real Bitbo Strategy row returns: the backup is removed and Bitbo wins.
  const bitbo = [...second, { ...base, rank: 9, name: "Strategy", btc: 849000 }];
  const back = withStrategyBackup(bitbo, newer, NOW);
  assert.equal(back.filter(isLedgerBackupRow).length, 0);
  assert.equal(back.filter((h) => h.name === "Strategy").length, 1);
  assert.equal(back[0]!.url, "https://bitbo.io/");
});

test("Yahoo fallback still runs, bounded, when CNBC leaves out many symbols", () => {
  const many = Array.from({ length: 23 }, (_, i) => "S" + i);
  assert.equal(yahooFallbackSymbols(many).length, YAHOO_FALLBACK_MAX);
  assert.deepEqual(yahooFallbackSymbols(many), many.slice(0, 8));
  assert.deepEqual(yahooFallbackSymbols(["A", "B"]), ["A", "B"]);
  assert.deepEqual(yahooFallbackSymbols([]), []);
});

test("Capital merge fills each section on its own and never lets partial data erase saved holdings", () => {
  const holding = (name: string) => ({ name, ticker: name, btc: 10, usd: 1e6 });
  const NOW = Date.parse("2026-11-20T12:00:00Z");
  const saved: CapitalTape = {
    asOf: "2026-11-19",
    source: "saved",
    bars: [
      { id: "etf", name: "ETF", usd: 5e10, note: "saved etf" },
      { id: "dat", name: "DAT", usd: 3e10, note: "saved dat" },
      { id: "coinbase", name: "Coinbase", usd: 1e9, note: "saved cb" },
    ],
    dats: [holding("D1")],
    etfs: [holding("E1")],
    etfFlow: 7,
    etfFlowAsOf: "2026-11-19",
  };
  const empty: CapitalTape = { asOf: null, source: "new", bars: [], dats: [], etfs: [], etfFlow: null, etfFlowAsOf: null };
  assert.deepEqual(mergeCapital(undefined, empty, NOW), empty, "nothing saved: the pull is used as is");
  // Only one exchange bar came back (the holdings page failed): holdings and their bars stay.
  const oneBar = mergeCapital(saved, {
    ...empty,
    bars: [
      { id: "etf", name: "ETF", usd: null, note: "ETF holdings unavailable" },
      { id: "dat", name: "DAT", usd: null, note: "Public-company treasuries unavailable" },
      { id: "coinbase", name: "Coinbase", usd: 2e9, note: "new cb" },
    ],
  }, NOW);
  assert.deepEqual(oneBar.dats, saved.dats);
  assert.deepEqual(oneBar.etfs, saved.etfs);
  assert.deepEqual(oneBar.bars.map((b) => [b.id, b.usd, b.note]), [
    ["etf", 5e10, "saved etf"],
    ["dat", 3e10, "saved dat"],
    ["coinbase", 2e9, "new cb"],
  ]);
  assert.deepEqual([oneBar.etfFlow, oneBar.etfFlowAsOf], [7, "2026-11-19"], "a saved flow inside its age limit is kept with its own date");
  assert.equal(oneBar.asOf, "2026-11-19");
  assert.equal(oneBar.source, "new");
  // Only the ETF rows came back: ETF section is new, DAT rows and bars stay.
  const etfOnly = mergeCapital(saved, { ...empty, etfs: [holding("E2")], bars: [{ id: "etf", name: "ETF", usd: 6e10, note: "new etf" }] }, NOW);
  assert.deepEqual(etfOnly.etfs, [holding("E2")]);
  assert.deepEqual(etfOnly.dats, saved.dats);
  assert.deepEqual(etfOnly.bars.map((b) => [b.id, b.usd]), [["etf", 6e10], ["dat", 3e10], ["coinbase", 1e9]]);
  // A full new pull replaces everything it carries, a real zero flow included.
  const full = mergeCapital(saved, { ...empty, dats: [holding("D2")], etfs: [holding("E2")], etfFlow: 0, etfFlowAsOf: "2026-11-20", bars: [{ id: "dat", name: "DAT", usd: 4e10, note: "n" }] }, NOW);
  assert.deepEqual([full.dats, full.etfs, full.etfFlow, full.etfFlowAsOf], [[holding("D2")], [holding("E2")], 0, "2026-11-20"]);
  // Saved bars the new pull does not list at all stay too.
  assert.deepEqual(mergeCapital(saved, empty, NOW).bars, saved.bars);
});

test("ETF flow check: a flow is read only when it is a sane number with a strict date inside four days", () => {
  const DAY = 86_400_000;
  const tape = (over: Partial<CapitalTape>): CapitalTape => ({
    asOf: null, source: "s", bars: [], dats: [], etfs: [], etfFlow: 5e8, etfFlowAsOf: "2026-11-19", ...over,
  });
  const day19 = Date.parse("2026-11-19T00:00:00Z");
  // Age: four days is the last fresh moment, one millisecond later is stale. The limit is written out
  // here, not read from MAX_AGE_MS, so raising it to five days fails this test.
  assert.equal(MAX_AGE_MS.etfFlow, 4 * DAY, "the flow age limit is four days");
  assert.equal(usableEtfFlow(tape({}), day19 + 4 * DAY), 5e8, "exactly four days old is still read");
  assert.equal(usableEtfFlow(tape({}), day19 + 4 * DAY + 1), null, "one millisecond past four days is not");
  assert.equal(usableEtfFlow(tape({}), day19 + 4 * DAY + DAY / 2), null, "four and a half days old is not read");
  assert.equal(usableEtfFlow(tape({}), day19 + 5 * DAY), null, "five days old is not read");
  assert.equal(usableEtfFlow(tape({}), day19 - DAY), 5e8, "a date up to one day ahead is allowed");
  assert.equal(usableEtfFlow(tape({}), day19 - DAY - 1), null, "a date more than a day ahead is not trusted");
  // The flow's own date decides, never the tape's general date.
  const NOW = day19 + 10 * DAY;
  assert.equal(usableEtfFlow(tape({ asOf: "2026-11-29" }), NOW), null, "a fresh tape date does not keep an old flow alive");
  assert.equal(usableEtfFlow(tape({ etfFlowAsOf: "2026-11-29", asOf: null }), NOW), 5e8, "the flow date alone is enough");
  // A tape saved before the flow had its own date has no date for the flow, so the flow gets no vote,
  // whatever the tape's general date says and however recent it is.
  const legacy = { ...tape({ asOf: "2026-11-19" }) } as Partial<CapitalTape>;
  delete legacy.etfFlowAsOf;
  assert.equal(usableEtfFlow(legacy as CapitalTape, day19 + DAY), null, "an undated legacy flow has no vote, even on a fresh tape date");
  assert.equal(usableEtfFlow(legacy as CapitalTape, day19), null, "not even on the tape's own day");
  assert.equal(usableEtfFlow(legacy as CapitalTape, NOW), null);
  // An old flow saved by the old merge, under a tape date that was kept fresh, is not read as new.
  const oldFlowFreshTape = { ...tape({ asOf: "2026-12-14", etfFlow: 7e8 }) } as Partial<CapitalTape>;
  delete oldFlowFreshTape.etfFlowAsOf;
  const dec14 = Date.parse("2026-12-14T12:00:00Z");
  assert.equal(usableEtfFlow(oldFlowFreshTape as CapitalTape, dec14), null, "an undated flow is not re-dated by the tape date");
  assert.equal(vetCapital(oldFlowFreshTape as CapitalTape, dec14).etfFlowAsOf, null, "and it is not given a date");
  // Numbers: zero is a reading, bad numbers and huge sizes are not.
  assert.equal(usableEtfFlow(tape({ etfFlow: 0 }), day19 + DAY), 0, "a real zero stays zero");
  assert.equal(usableEtfFlow(tape({ etfFlow: -9e8 }), day19 + DAY), -9e8);
  assert.equal(usableEtfFlow(tape({ etfFlow: ETF_FLOW_MAX_ABS }), day19 + DAY), ETF_FLOW_MAX_ABS, "the size limit itself is allowed");
  assert.equal(ETF_FLOW_MAX_ABS, 5e10, "the size limit is fifty billion");
  assert.equal(usableEtfFlow(tape({ etfFlow: 5e10 }), day19 + DAY), 5e10, "exactly 5e10 is read");
  assert.equal(usableEtfFlow(tape({ etfFlow: -5e10 }), day19 + DAY), -5e10, "exactly -5e10 is read");
  assert.equal(usableEtfFlow(tape({ etfFlow: 5e10 + 1 }), day19 + DAY), null, "5e10 plus one is not");
  assert.equal(usableEtfFlow(tape({ etfFlow: -(5e10 + 1) }), day19 + DAY), null, "minus 5e10 minus one is not");
  for (const bad of [Number.NaN, Infinity, -Infinity, 1e18, -1e18, ETF_FLOW_MAX_ABS + 1]) {
    assert.equal(usableEtfFlow(tape({ etfFlow: bad }), day19 + DAY), null, "flow " + bad);
  }
  assert.equal(usableEtfFlow(tape({ etfFlow: "5e8" as unknown as number }), day19 + DAY), null, "a text value is not a number");
  assert.equal(usableEtfFlow(null), null);
  // Dates: strict day or a time with a zone. Impossible days and zone-less times are refused.
  const dated = (d: string | null) => usableEtfFlow(tape({ etfFlowAsOf: d }), day19 + DAY);
  assert.equal(dated("2026-11-19"), 5e8);
  assert.equal(dated("2026-11-19T12:00:00Z"), 5e8);
  assert.equal(dated("2026-11-19T12:00:00.500+00:00"), 5e8);
  // Zones west of UTC (a minus sign) are read too, and the offset is applied in the right direction.
  assert.equal(dated("2026-11-19T12:00:00-05:00"), 5e8, "a time west of UTC is read");
  assert.equal(dated("2026-11-19T12:00:00.250-08:00"), 5e8, "with fractions too");
  assert.equal(dated("2026-11-19T12:00:00-00:00"), 5e8, "a minus zero offset is UTC");
  const west = (d: string, at: number) => usableEtfFlow(tape({ etfFlowAsOf: d }), at);
  const westStart = Date.parse("2026-11-16T01:00:00Z"); // 2026-11-15 20:00 at -05:00
  assert.equal(west("2026-11-15T20:00:00-05:00", westStart + 4 * DAY), 5e8, "20:00 at -05:00 is 01:00 UTC the next day: four days later is fresh");
  assert.equal(west("2026-11-15T20:00:00-05:00", westStart + 4 * DAY + 1), null, "and one millisecond later is stale");
  assert.equal(west("2026-11-15T20:00:00+05:00", westStart + 4 * DAY), null, "the same clock time east of UTC is a different, older moment");
  for (const bad of [null, "", "soon", "2026-02-31", "2026-13-01", "2026-11-31", "2026-00-10", "2026-11-19T12:00:00", "2026-11-19T12:00", "2026-11-19 12:00:00Z", "2026-11-19T25:00:00Z", "2026-11-19T24:00:00Z", "2026-11-19T12:61:00Z", "2026-11-19T12:00:00+25:00", "2026-11-19T12:00:00-25:00", "2026-11-19T12:00:00-05:60", "11/19/2026", "20261119"]) {
    assert.equal(dated(bad), null, "date " + bad);
  }
  // Rolled forward, 02-31 would be March 3rd and look fresh on March 3rd.
  assert.equal(isStale("2026-02-31", Date.parse("2026-03-03T12:00:00Z"), DAY), true, "a day that does not exist is not rolled into March");
  assert.equal(usableEtfFlow(tape({ etfFlowAsOf: "2026-02-31" }), Date.parse("2026-03-03T12:00:00Z")), null);
  assert.equal(usableEtfFlow(tape({ etfFlowAsOf: "2026-03-03" }), Date.parse("2026-03-03T12:00:00Z")), 5e8, "the real day is fresh");
  assert.equal(isStale("2026-11-20T12:00:00", Date.parse("2026-11-20T12:30:00Z"), DAY), true, "a time with no zone is not read in the server zone");
});

test("ETF flow check: the merge nulls an old flow whichever side carries it, and the date follows the flow", () => {
  const NOW = Date.parse("2026-11-20T12:00:00Z");
  const old: CapitalTape = { asOf: "2026-11-01", source: "s", bars: [], dats: [], etfs: [], etfFlow: 9e8, etfFlowAsOf: "2026-11-01" };
  const none: CapitalTape = { asOf: null, source: "n", bars: [], dats: [], etfs: [], etfFlow: null, etfFlowAsOf: null };
  const a = mergeCapital(old, old, NOW);
  assert.deepEqual([a.etfFlow, a.etfFlowAsOf], [null, null], "the same old tape on both sides gives no flow");
  const b = mergeCapital(old, none, NOW);
  assert.deepEqual([b.etfFlow, b.etfFlowAsOf], [null, null]);
  assert.deepEqual(vetCapital(old, NOW).etfFlow, null);
  const first = mergeCapital(undefined, old, NOW);
  assert.deepEqual([first.etfFlow, first.etfFlowAsOf], [null, null], "the first pull, with nothing saved, is checked too");
  // A fresh flow supplied by the new pull keeps its own date, not the saved one.
  const fresh = mergeCapital(old, { ...none, etfFlow: -3e8, etfFlowAsOf: "2026-11-19" }, NOW);
  assert.deepEqual([fresh.etfFlow, fresh.etfFlowAsOf], [-3e8, "2026-11-19"]);
  // A new pull with a fresh flow but no date of its own is not trusted.
  const undated = mergeCapital(old, { ...none, etfFlow: -3e8 }, NOW);
  assert.deepEqual([undated.etfFlow, undated.etfFlowAsOf], [null, null]);
  // A saved tape from before the flow had its own date keeps an old flow under a fresh tape date. It has no vote.
  const legacySaved = { ...old, asOf: "2026-11-20" } as Partial<CapitalTape>;
  delete legacySaved.etfFlowAsOf;
  for (const side of [mergeCapital(legacySaved as CapitalTape, none, NOW), mergeCapital(none, legacySaved as CapitalTape, NOW), mergeCapital(legacySaved as CapitalTape, { ...none, asOf: "2026-11-20" }, NOW), vetCapital(legacySaved as CapitalTape, NOW)]) {
    assert.deepEqual([side.etfFlow, side.etfFlowAsOf], [null, null], "a legacy undated flow is dropped");
  }
  // A refresh that updates only the tape date cannot keep an old flow alive.
  const dateOnly = mergeCapital(old, { ...none, asOf: "2026-11-20" }, NOW);
  assert.deepEqual([dateOnly.asOf, dateOnly.etfFlow, dateOnly.etfFlowAsOf], ["2026-11-20", null, null]);
  // A bad number from the new pull does not fall back to a saved flow.
  const fresh2: CapitalTape = { ...old, etfFlow: 3e8, etfFlowAsOf: "2026-11-19" };
  for (const bad of [Number.NaN, Infinity, 1e18]) {
    const m = mergeCapital(fresh2, { ...none, etfFlow: bad, etfFlowAsOf: "2026-11-20" }, NOW);
    assert.deepEqual([m.etfFlow, m.etfFlowAsOf], [null, null], "pulled flow " + bad);
  }
  // Nothing to change: the same tape comes back as is.
  const ok: CapitalTape = { ...none, etfFlow: 1, etfFlowAsOf: "2026-11-20" };
  assert.equal(vetCapital(ok, NOW), ok);
});

const FD = {
  debt: { totalUsd: 4e13, publicUsd: 3e13, intragovUsd: 1e13, asOf: "2026-11-18" },
  strategyLedger: null,
  cmc: [{ symbol: "BTC", price: 85000, changePct24h: 1, lastUpdated: "2026-11-20T21:10:00.000Z" }],
  cmcBtcGapPct: 0.1,
  stamps: [
    { id: "fiscal" as const, source: "s", sourceUrl: "u", asOf: "2026-11-18", ok: true, stale: false, note: "" },
  ],
};

test("Free-data change key moves when only free readings change", () => {
  const k = freeDataKey(FD);
  assert.equal(freeDataKey(structuredClone(FD)), k, "same readings, same key");
  assert.notEqual(freeDataKey({ ...FD, debt: { ...FD.debt, totalUsd: 4.1e13 } }), k, "debt");
  assert.notEqual(freeDataKey({ ...FD, cmc: [{ ...FD.cmc[0]!, price: 86000 }] }), k, "CMC quote");
  assert.notEqual(freeDataKey({ ...FD, stamps: [{ ...FD.stamps[0]!, stale: true }] }), k, "source health stamp");
  assert.notEqual(freeDataKey({ ...FD, cmcBtcGapPct: 0.2 }), k, "gap");
  assert.equal(freeDataKey(undefined), "");
});

test("Debt reading shows a stale marker from the fiscal stamp", () => {
  const fresh = debtStatus(FD)!;
  assert.equal(fresh.stale, false);
  assert.ok(!/stale/i.test(fresh.hint));
  const stale = debtStatus({ ...FD, stamps: [{ ...FD.stamps[0]!, ok: false, stale: true }] })!;
  assert.equal(stale.stale, true);
  assert.match(stale.hint, /Stale/);
  assert.equal(debtStatus({ ...FD, stamps: [] })!.stale, true, "no stamp counts as stale");
  assert.equal(debtStatus({ ...FD, debt: null }), null);
  assert.equal(debtStatus(undefined), null);
});

test("Debt tile: fresh reads yellow with a plain label, stale reads muted with a stale label", () => {
  const fresh = debtTile(FD)!;
  assert.deepEqual([fresh.label, fresh.tone, fresh.stale], ["U.S. debt (total public)", "text-y30", false]);
  assert.equal(fresh.value, "$40.00T");
  assert.ok(!/stale/i.test(fresh.hint));
  const staleFd = { ...FD, stamps: [{ ...FD.stamps[0]!, stale: true }] };
  const stale = debtTile(staleFd)!;
  assert.deepEqual([stale.label, stale.tone, stale.stale], ["U.S. debt (total public) · stale", "text-muted", true]);
  assert.match(stale.hint, /Stale: not refreshed/);
  const noStamp = debtTile({ ...FD, stamps: [] })!;
  assert.deepEqual([noStamp.label, noStamp.tone], ["U.S. debt (total public) · stale", "text-muted"], "no stamp counts as stale");
  assert.equal(debtTile({ ...FD, debt: null }), null);
  assert.equal(debtTile(undefined), null);
});

test("isStale edge: exactly the max age is fresh, one millisecond older is stale", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.equal(isStale(iso(NOW - MAX_AGE_MS.cmc), NOW, MAX_AGE_MS.cmc), false, "exactly at the limit");
  assert.equal(isStale(iso(NOW - MAX_AGE_MS.cmc - 1), NOW, MAX_AGE_MS.cmc), true, "1 ms past the limit");
  const day = Date.parse("2026-11-18T00:00:00Z");
  assert.equal(isStale("2026-11-18", day + MAX_AGE_MS.fiscal, MAX_AGE_MS.fiscal), false, "fiscal day at the limit");
  assert.equal(isStale("2026-11-18", day + MAX_AGE_MS.fiscal + 1, MAX_AGE_MS.fiscal), true, "fiscal day 1 ms past");
  assert.equal(isStale(iso(NOW + 86_400_000), NOW, MAX_AGE_MS.fiscal), false, "exactly one day ahead is allowed");
  assert.equal(isStale(iso(NOW + 86_400_000 + 1), NOW, MAX_AGE_MS.fiscal), true, "more than one day ahead is not trusted");
  assert.equal(isStale("not a date", NOW, MAX_AGE_MS.fiscal), true, "unparseable timestamp");
});

test("Treasury debt refuses a zero, negative or bracketed-negative total", () => {
  const row = (extra: Record<string, unknown>) => ({ data: [{ record_date: "2026-11-18", tot_pub_debt_out_amt: "1000", ...extra }] });
  assert.equal(parseTreasuryDebt(row({ tot_pub_debt_out_amt: "0" })), null, "zero total");
  assert.equal(parseTreasuryDebt(row({ tot_pub_debt_out_amt: 0 })), null, "numeric zero total");
  assert.equal(parseTreasuryDebt(row({ tot_pub_debt_out_amt: "-5" })), null, "negative total");
  assert.equal(parseTreasuryDebt(row({ tot_pub_debt_out_amt: "(1,000)" })), null, "bracketed negative total");
  assert.equal(parseTreasuryDebt(row({ record_date: "soon" })), null, "no usable record date");
  assert.equal(parseTreasuryDebt(row({}))!.totalUsd, 1000);
});

test("Bracketed negatives read as negative, dashes and blanks as missing", () => {
  const d = parseTreasuryDebt({
    data: [{ record_date: "2026-11-18", tot_pub_debt_out_amt: "$ 1,000", debt_held_public_amt: "($1,234.50)", intragov_hold_amt: "-" }],
  })!;
  assert.equal(d.totalUsd, 1000);
  assert.equal(d.publicUsd, -1234.5, "brackets mean negative");
  assert.equal(d.intragovUsd, null, "a lone dash is missing");
  const html = LEDGER_HTML.replace("<td>485</td>", "<td>(485)</td>").replace("<td>$ 68,887</td>", "<td>($ 68,887)</td>");
  const l = parseStrategyLedger(html)!;
  assert.equal(l.lastBuyBtc, -485, "ledger brackets mean negative");
  assert.equal(l.lastBuyPriceUsd, -68887);
});

test("CoinMarketCap rows with no source time are refused", () => {
  const usd = (extra: Record<string, unknown>) => ({ price: 100, percent_change_24h: 1, ...extra });
  const q = parseCmcQuotes({
    data: {
      NOTIME: [{ symbol: "NOTIME", quote: { USD: usd({}) } }],
      EMPTYTIME: [{ symbol: "EMPTYTIME", quote: { USD: usd({ last_updated: "" }) } }],
      BADTIME: [{ symbol: "BADTIME", quote: { USD: usd({ last_updated: "soon" }) } }],
      OUTER: [{ symbol: "OUTER", last_updated: "2026-11-20T21:00:00.000Z", quote: { USD: usd({}) } }],
      ZERO: [{ symbol: "ZERO", quote: { USD: { price: 0, last_updated: "2026-11-20T21:00:00.000Z" } } }],
    },
  });
  assert.deepEqual(q.map((x) => x.symbol), ["OUTER"], "only the row with a parseable source time survives");
  assert.equal(q[0]!.lastUpdated, "2026-11-20T21:00:00.000Z", "falls back to the outer last_updated");
});

test("P4: vetCapital strips stale session-flow annotation from ETF bar note while preserving holdings text", () => {
  const NOW = Date.parse("2026-11-20T12:00:00Z");
  const makeTape = (etfFlow: number | null, etfFlowAsOf: string | null): CapitalTape => ({
    asOf: "2026-11-20",
    source: "s",
    bars: [
      { id: "etf", name: "ETF", usd: 1e11, note: "12 ETF/ETP, 1,100,000 BTC · IBIT 500k · US last session net +$500M" },
      { id: "dat", name: "DAT", usd: 3e10, note: "5 public treasuries · Strategy" },
    ],
    dats: [],
    etfs: [],
    etfFlow,
    etfFlowAsOf,
  });

  const stale = vetCapital(makeTape(5e8, "2026-11-01"), NOW);
  assert.equal(stale.etfFlow, null);
  assert.equal(stale.etfFlowAsOf, null);
  assert.equal(stale.bars[0]!.note, "12 ETF/ETP, 1,100,000 BTC · IBIT 500k");
  assert.ok(!stale.bars[0]!.note.includes("last session net"));
  assert.equal(stale.bars[1]!.note, "5 public treasuries · Strategy");

  const undated = vetCapital(makeTape(5e8, null), NOW);
  assert.equal(undated.etfFlow, null);
  assert.equal(undated.bars[0]!.note, "12 ETF/ETP, 1,100,000 BTC · IBIT 500k");

  const freshInput = makeTape(5e8, "2026-11-19");
  const fresh = vetCapital(freshInput, NOW);
  assert.equal(fresh, freshInput, "fresh flow keeps the exact tape object and note");
});

test("the ledger note and its date show only when the Strategy row on show came from the ledger", () => {
  const ledger = parseStrategyLedger(LEDGER_HTML)!;
  const base = { usd: null, sharePct: null, country: "US", held: "x", url: "https://bitbo.io/" };
  const without = [
    { ...base, rank: 1, name: "MARA Holdings", btc: 60000 },
    { ...base, rank: 2, name: "Tesla", btc: 11000 },
  ];
  // Case 1: Bitbo has no Strategy row, so the ledger backup row is shown: the note carries the ledger's own date.
  const backed = withStrategyBackup(without, ledger, NOW);
  assert.equal(
    strategyLedgerBackupNote(backed, ledger),
    ` Strategy Bitcoin Ledger backs up the Strategy row (as of ${ledger.asOf}).`,
  );
  // Case 2: Bitbo has its own Strategy row, so no ledger-backed row is shown: no ledger date is given.
  const bitbo = withStrategyBackup([{ ...base, rank: 1, name: "Strategy", btc: 849000 }, ...without], ledger, NOW);
  assert.equal(strategyLedgerBackupNote(bitbo, ledger), "", "a Bitbo Strategy row is not given the ledger's date");
  // A stale ledger adds no backup row, so no note either.
  const stale = withStrategyBackup(without, { ...ledger, asOf: "2026-09-01" }, NOW);
  assert.equal(strategyLedgerBackupNote(stale, { ...ledger, asOf: "2026-09-01" }), "");
  // No ledger, or a ledger with no date: no note and no borrowed date.
  assert.equal(strategyLedgerBackupNote(backed, null), "");
  assert.equal(strategyLedgerBackupNote(backed, { asOf: "" }), "");
  assert.equal(strategyLedgerBackupNote(without, ledger), "");
});
