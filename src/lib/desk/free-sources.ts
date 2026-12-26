/**
 * Free data sources added in the 2026-11-20 free-source hunt.
 * Pure parsers and merge helpers only: no network, no secrets, no imports from server code,
 * so every function here is covered by fixture tests.
 *
 * Every reading carries the source's own timestamp (record date, holdings date,
 * ledger report date, last_updated, regularMarketTime). `stale` is computed from that
 * timestamp, never from the time we fetched it.
 *
 * Display only, with one exception: the ETF flow that the signal stance and the melt-up check read.
 * It is checked by usableEtfFlow (a real number, a sane size, a strict date inside its age limit) on
 * every path that merges, restores or reads a capital tape, so an old flow can never vote.
 * Nothing here feeds marks, fills or the stale-price halt.
 */
import type { BtcHolder, CapitalTape, FreeDataTape, FreeSourceStamp, Headline, Quote } from "./types";

export const FISCAL_DEBT_URL =
  "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page%5Bsize%5D=1&fields=record_date,tot_pub_debt_out_amt,debt_held_public_amt,intragov_hold_amt";
export const FISCAL_DEBT_PAGE = "https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/";
export const STRATEGY_LEDGER_URL = "https://www.strategy.com/ledger";
export const OPTECH_FEED_URL = "https://bitcoinops.org/feed.xml";
export const OPTECH_PAGE = "https://bitcoinops.org/en/newsletters/";
export const CMC_QUOTES_URL = "https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest";
export const CMC_PAGE = "https://coinmarketcap.com/";
/** Server-side env var holding the CoinMarketCap Basic API key. Never sent to a browser. */
export const CMC_KEY_ENV = "CMC_API_KEY";
export const CMC_HEADER = "X-CMC_PRO_API_KEY";
export const CMC_SYMBOLS = ["BTC", "ETH", "SOL", "HYPE", "ZEC"] as const;
/** Basic plan budget: 15k credits a month. One batched call per 5 minutes stays far under it. */
export const CMC_CACHE_MS = 5 * 60_000;

export const ATTRIBUTION = {
  fiscal: "Source: U.S. Treasury Fiscal Data, Debt to the Penny",
  strategy: "Source: Strategy Bitcoin Ledger",
  optech: "Source: Bitcoin Optech",
  cmc: "Data provided by CoinMarketCap",
} as const;

const DAY = 86_400_000;
/** Max age of each source's own timestamp before it is shown as stale. */
export const MAX_AGE_MS = {
  fiscal: 6 * DAY,
  strategy: 21 * DAY,
  cmc: 15 * 60_000,
  quote: 4 * DAY,
  optech: 10 * DAY,
  /** A US ETF session flow, dated by its own etfFlowAsOf. Covers a long weekend, no more. */
  etfFlow: 4 * DAY,
} as const;

/** No real one-session ETF flow comes near this size ($50B); anything bigger is a bad reading. */
export const ETF_FLOW_MAX_ABS = 5e10;

export type TreasuryDebt = {
  totalUsd: number;
  publicUsd: number | null;
  intragovUsd: number | null;
  /** ISO day of the Treasury record. */
  asOf: string;
};

export type StrategyLedger = {
  btc: number;
  /** Whole-stack average cost and total cost, from the ledger totals row. */
  avgCostUsd: number | null;
  totalCostUsdM: number | null;
  lastBuyBtc: number | null;
  lastBuyPriceUsd: number | null;
  /** ISO day of the latest reported row. */
  asOf: string;
};

export type CmcQuote = {
  symbol: string;
  price: number;
  changePct24h: number | null;
  /** ISO time CoinMarketCap last updated this quote. */
  lastUpdated: string;
};

function numStr(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.replace(/[$,"\s]/g, "");
  if (!s || s === "-") return null;
  const neg = /^\(.*\)$/.test(s);
  const n = Number(s.replace(/[()]/g, ""));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "Nov 19, 2026" | "11/16/2026" | "11 / 16 / 2026" | "2026-11-18" -> ISO day. */
export function isoDayOf(raw: string): string | null {
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\s*\/\s*(\d{1,2})\s*\/\s*(\d{4})$/);
  if (m) return `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/);
  if (m) {
    const mm = MONTHS[m[1]!.toLowerCase()];
    if (mm) return `${m[3]}-${mm}-${m[2]!.padStart(2, "0")}`;
  }
  return null;
}

/**
 * Strict source dates: "YYYY-MM-DD" (read as UTC midnight), or a full time that names its zone
 * ("Z" or "+hh:mm"). An impossible day (02-31), an out-of-range time or a time with no zone is NaN,
 * so it reads as stale instead of being rolled forward or read in the server's own zone.
 */
function dayMs(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-](\d{2}):(\d{2})))?$/.exec(iso);
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return NaN;
  if (m[4] !== undefined) {
    if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return NaN;
    if (m[8] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return NaN;
  }
  const t = Date.parse(m[4] === undefined ? iso + "T00:00:00Z" : iso);
  return Number.isFinite(t) ? t : NaN;
}

/** True when the source timestamp is missing, unparseable, in the future (>1 day) or older than maxAgeMs. */
export function isStale(asOf: string | null, now: number, maxAgeMs: number): boolean {
  if (!asOf) return true;
  const t = dayMs(asOf);
  if (!Number.isFinite(t)) return true;
  if (t > now + DAY) return true;
  return now - t > maxAgeMs;
}

export function stampOf(
  id: FreeSourceStamp["id"],
  source: string,
  sourceUrl: string,
  asOf: string | null,
  now: number,
  maxAgeMs: number,
  ok: boolean,
  note = "",
): FreeSourceStamp {
  return { id, source, sourceUrl, asOf, ok, stale: !ok || isStale(asOf, now, maxAgeMs), note };
}

/** U.S. Treasury Fiscal Data, Debt to the Penny (newest row first). */
export function parseTreasuryDebt(raw: unknown): TreasuryDebt | null {
  const row = (raw as { data?: Record<string, unknown>[] } | null)?.data?.[0];
  if (!row) return null;
  const totalUsd = numStr(row.tot_pub_debt_out_amt);
  const asOf = typeof row.record_date === "string" ? isoDayOf(row.record_date) : null;
  if (totalUsd == null || totalUsd <= 0 || !asOf) return null;
  return {
    totalUsd,
    publicUsd: numStr(row.debt_held_public_amt),
    intragovUsd: numStr(row.intragov_hold_amt),
    asOf,
  };
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strategy Bitcoin Ledger table. Columns: Count | Reported | BTC Acq | Avg BTC Price |
 * Acq Cost ($M) | BTC | ... The row with the highest Count is the latest report. The totals
 * row (blank Count and Reported) carries the whole-stack average and total cost.
 */
export function parseStrategyLedger(html: string): StrategyLedger | null {
  let best: { count: number; cells: string[] } | null = null;
  let totals: string[] | null = null;
  for (const m of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...(m[1] ?? "").matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => stripTags(c[1] ?? ""));
    if (cells.length < 6) continue;
    if (!totals && !cells[0] && (!cells[1] || /^total$/i.test(cells[1])) && numStr(cells[5]) != null) {
      totals = cells;
      continue;
    }
    const count = Number(cells[0]);
    if (!Number.isInteger(count) || count <= 0) continue;
    if (!isoDayOf(cells[1] ?? "")) continue;
    if (!best || count > best.count) best = { count, cells };
  }
  if (!best) return null;
  const c = best.cells;
  const btc = numStr(c[5]);
  const asOf = isoDayOf(c[1] ?? "");
  if (btc == null || btc <= 0 || !asOf) return null;
  return {
    btc,
    lastBuyBtc: numStr(c[2]),
    lastBuyPriceUsd: numStr(c[3]),
    avgCostUsd: totals ? numStr(totals[3]) : null,
    totalCostUsdM: totals ? numStr(totals[4]) : null,
    asOf,
  };
}

/** Parse a CoinMarketCap v2 quote payload. Each symbol maps to an array of quote objects. */
export function parseCmcQuotes(raw: unknown): CmcQuote[] {
  const data = (raw as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== "object") return [];
  const out: CmcQuote[] = [];
  for (const [sym, v] of Object.entries(data)) {
    const first = (Array.isArray(v) ? v[0] : v) as
      | { symbol?: string; last_updated?: string; quote?: { USD?: { price?: number; percent_change_24h?: number; last_updated?: string } } }
      | undefined;
    const usd = first?.quote?.USD;
    const price = typeof usd?.price === "number" ? usd.price : NaN;
    const lastUpdated = usd?.last_updated ?? first?.last_updated ?? "";
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(Date.parse(lastUpdated))) continue;
    const pct = typeof usd?.percent_change_24h === "number" ? usd.percent_change_24h : NaN;
    out.push({
      symbol: (first?.symbol ?? sym).toUpperCase(),
      price,
      changePct24h: Number.isFinite(pct) ? pct : null,
      lastUpdated,
    });
  }
  return out;
}

/** Percent gap between two prices, or null. Display only; never used for marks or halts. */
export function gapPct(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return ((a - b) / b) * 100;
}

function atomTag(block: string, name: "title" | "published" | "updated"): string {
  const pats = {
    title: /<title[^>]*>([\s\S]*?)<\/title>/i,
    published: /<published[^>]*>([\s\S]*?)<\/published>/i,
    updated: /<updated[^>]*>([\s\S]*?)<\/updated>/i,
  } as const;
  return (block.match(pats[name])?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
}

/** Atom feed (Bitcoin Optech). Links are self-closing <link href=... rel="alternate"/>. */
export function parseAtom(xml: string, source: string, decode: (s: string) => string, limit = 4): Headline[] {
  const out: Headline[] = [];
  for (const m of xml.matchAll(/<entry[^>]*>([\s\S]*?)<\/entry>/gi)) {
    if (out.length >= limit) break;
    const block = m[1] ?? "";
    const link =
      block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i)?.[1] ??
      block.match(/<link[^>]*href="([^"]+)"/i)?.[1] ??
      "";
    const title = decode(atomTag(block, "title"));
    const published = atomTag(block, "published") || atomTag(block, "updated");
    if (!title || !/^https:\/\//.test(link)) continue;
    out.push({ source, title, url: link, published });
  }
  return out;
}

/** Yahoo v8 chart (query2) as a quote row. Replaces the v7 quote call, which now answers 401. */
export function parseYahooChartQuote(raw: unknown, symbol: string): Quote | null {
  const res = (raw as {
    chart?: {
      result?: {
        meta?: {
          symbol?: string;
          shortName?: string;
          longName?: string;
          regularMarketPrice?: number;
          regularMarketChangePercent?: number;
          regularMarketTime?: number;
        };
        indicators?: { quote?: { close?: (number | null)[] }[] };
      }[];
    };
  } | null)?.chart?.result?.[0];
  const meta = res?.meta;
  const last = typeof meta?.regularMarketPrice === "number" ? meta.regularMarketPrice : NaN;
  if (!Number.isFinite(last) || last <= 0) return null;
  const rawPct = meta?.regularMarketChangePercent;
  let changePct: number | null = typeof rawPct === "number" && Number.isFinite(rawPct) ? rawPct : null;
  if (changePct == null) {
    // Candle positions matter: the last candle is the current session (its close may still be null),
    // so the previous close is the candle right before it, and only when that one has a real close.
    const closes = res?.indicators?.quote?.[0]?.close ?? [];
    const prev = closes.length >= 2 ? closes[closes.length - 2] : undefined;
    if (typeof prev === "number" && Number.isFinite(prev) && prev > 0) changePct = ((last - prev) / prev) * 100;
  }
  const t = Number(meta?.regularMarketTime);
  return {
    symbol,
    name: meta?.shortName ?? meta?.longName ?? symbol,
    last,
    changePct,
    at: Number.isFinite(t) && t > 0 ? new Date(t * 1000).toISOString() : null,
    source: "Yahoo chart",
  };
}

const STRATEGY_NAME_RE = /\b(micro)?strategy\b|\bmstr\b/i;

/** True for a row this module inserted from the Strategy ledger (not a Bitbo row). */
export function isLedgerBackupRow(h: BtcHolder): boolean {
  return h.url === STRATEGY_LEDGER_URL;
}

function reRank(rows: BtcHolder[]): BtcHolder[] {
  return [...rows]
    .sort((a, b) => b.btc - a.btc)
    .slice(0, 20)
    .map((h, i) => ({ ...h, rank: i + 1 }));
}

/**
 * Strategy ledger backs up the Bitbo row: only added when Bitbo has no Strategy row.
 * The list passed in can be last cycle's output, so any earlier ledger row is removed first:
 * it never counts as a primary Strategy row, it is refreshed from the current ledger,
 * and it is dropped when the ledger is missing or stale.
 */
export function withStrategyBackup(holders: BtcHolder[], ledger: StrategyLedger | null, now: number): BtcHolder[] {
  const primary = holders.filter((h) => !isLedgerBackupRow(h));
  const hadBackup = primary.length !== holders.length;
  const usable = ledger && !isStale(ledger.asOf, now, MAX_AGE_MS.strategy) ? ledger : null;
  if (!usable || primary.some((h) => STRATEGY_NAME_RE.test(h.name))) {
    return hadBackup ? reRank(primary) : holders;
  }
  const row: BtcHolder = {
    rank: 0,
    name: "Strategy",
    btc: usable.btc,
    usd: null,
    sharePct: null,
    country: "US",
    held: "Public company treasury",
    url: STRATEGY_LEDGER_URL,
  };
  return reRank([...primary, row]);
}

/**
 * The ledger note, only when the Strategy row on show is the ledger backup row. A primary Bitbo
 * Strategy row keeps its own source, so it is never given the ledger's date. The date shown is the
 * ledger's own; with no ledger date, no note is shown.
 */
export function strategyLedgerBackupNote(
  rows: readonly BtcHolder[],
  ledger: { asOf?: string | null } | null | undefined,
): string {
  if (!ledger || !ledger.asOf || !rows.some((h) => isLedgerBackupRow(h))) return "";
  return ` Strategy Bitcoin Ledger backs up the Strategy row (as of ${ledger.asOf}).`;
}

/** Most Yahoo chart calls made to fill quotes a partial CNBC reply left out. */
export const YAHOO_FALLBACK_MAX = 8;

/** Symbols to ask Yahoo for: always a bounded slice, however many CNBC left out. */
export function yahooFallbackSymbols(missing: readonly string[]): string[] {
  return missing.slice(0, YAHOO_FALLBACK_MAX);
}

/**
 * The date a capital tape's ETF flow belongs to: its own etfFlowAsOf and nothing else. A tape saved
 * before that date existed has none, so its flow is undated and gets no vote; the tape's general date
 * can say nothing about how old the flow is.
 */
function etfFlowDate(c: CapitalTape): string | null {
  return c.etfFlowAsOf ?? null;
}

/**
 * The ETF flow a stance or brake may read: a finite number no bigger than ETF_FLOW_MAX_ABS, with its
 * own strict date inside MAX_AGE_MS.etfFlow. Anything else is null, which every reader treats as no vote.
 * A real zero is a reading and stays zero.
 */
export function usableEtfFlow(c: CapitalTape | null | undefined, now = Date.now()): number | null {
  const f = c?.etfFlow;
  if (!c || typeof f !== "number" || !Number.isFinite(f) || Math.abs(f) > ETF_FLOW_MAX_ABS) return null;
  return isStale(etfFlowDate(c), now, MAX_AGE_MS.etfFlow) ? null : f;
}

const ETF_FLOW_NOTE_RE = /\b(?:US\s+)?last\s+session\s+net\b[^·]*/gi;

function stripEtfFlowNote(note: string): string {
  if (!ETF_FLOW_NOTE_RE.test(note)) return note;
  ETF_FLOW_NOTE_RE.lastIndex = 0;
  return note
    .split("·")
    .map((p) => p.replace(ETF_FLOW_NOTE_RE, "").trim())
    .filter(Boolean)
    .join(" · ");
}

/**
 * The same tape with an unusable ETF flow (and its date) set to null, and any stale session-flow
 * annotation stripped from the ETF bar note while preserving holdings text. Returns the same object
 * when nothing changes.
 */
export function vetCapital(c: CapitalTape, now = Date.now()): CapitalTape {
  const flow = usableEtfFlow(c, now);
  const date = flow == null ? null : etfFlowDate(c);
  let bars = c.bars;
  if (flow == null && c.bars.some((b) => b.id === "etf" && stripEtfFlowNote(b.note) !== b.note)) {
    bars = c.bars.map((b) => (b.id === "etf" ? { ...b, note: stripEtfFlowNote(b.note) } : b));
  }
  return c.etfFlow === flow && c.etfFlowAsOf === date && bars === c.bars
    ? c
    : { ...c, bars, etfFlow: flow, etfFlowAsOf: date };
}

/**
 * Merge a capital pull over the last good one, one section at a time. A section the new pull
 * has no data for (no DAT rows, no ETF rows, a bar without a value) keeps its saved value, and a
 * section the pull does have replaces the saved one. So one exchange bar can never wipe saved holdings.
 * The ETF flow comes from whichever side has one, with that side's own date, and the result always goes
 * through vetCapital, so an old, undated, huge or non-numeric flow is null even when both sides carry it.
 */
export function mergeCapital(prev: CapitalTape | undefined | null, next: CapitalTape, now = Date.now()): CapitalTape {
  if (!prev) return vetCapital(next, now);
  const saved = new Map(prev.bars.map((b) => [b.id, b]));
  const inNext = new Set(next.bars.map((b) => b.id));
  const bars = [
    ...next.bars.map((b) => {
      const old = saved.get(b.id);
      return b.usd == null && old?.usd != null ? old : b;
    }),
    ...prev.bars.filter((b) => !inNext.has(b.id)),
  ];
  const fromNext = next.etfFlow != null;
  return vetCapital(
    {
      asOf: next.asOf ?? prev.asOf,
      source: next.source,
      bars,
      dats: next.dats.length ? next.dats : prev.dats,
      etfs: next.etfs.length ? next.etfs : prev.etfs,
      etfFlow: fromNext ? next.etfFlow : prev.etfFlow,
      etfFlowAsOf: fromNext ? etfFlowDate(next) : etfFlowDate(prev),
    },
    now,
  );
}

/** Change key for the free-source readings, so the client passes on updates that touch only these. */
export function freeDataKey(fd: FreeDataTape | undefined | null): string {
  if (!fd) return "";
  return JSON.stringify([
    fd.debt ? [fd.debt.totalUsd, fd.debt.publicUsd, fd.debt.intragovUsd, fd.debt.asOf] : null,
    fd.strategyLedger
      ? [fd.strategyLedger.btc, fd.strategyLedger.avgCostUsd, fd.strategyLedger.lastBuyBtc, fd.strategyLedger.asOf]
      : null,
    fd.cmc.map((q) => [q.symbol, q.price, q.changePct24h, q.lastUpdated]),
    fd.cmcBtcGapPct,
    fd.stamps.map((x) => [x.id, x.asOf, x.ok, x.stale, x.note]),
  ]);
}

/** What the debt tile shows: label, value, hint and text color class. Stale reads muted, fresh reads yellow. */
export function debtTile(fd: FreeDataTape | undefined | null): { label: string; value: string; hint: string; tone: string; stale: boolean } | null {
  const status = debtStatus(fd);
  if (!fd?.debt || !status) return null;
  return {
    label: status.stale ? "U.S. debt (total public) · stale" : "U.S. debt (total public)",
    value: `$${(fd.debt.totalUsd / 1e12).toFixed(2)}T`,
    hint: status.hint,
    tone: status.stale ? "text-muted" : "text-y30",
    stale: status.stale,
  };
}

/**
 * The free-source stamps with their stale marks worked out again from each stamp's own timestamp and
 * the current time. A saved or cached snapshot keeps the marks from when it was built, so a reading
 * that was fresh then can be old by the time it is restored or served. A stamp whose refresh failed
 * stays stale. Returns the same tape when no mark changes.
 */
export function restampFreeData(fd: FreeDataTape, now: number, btcPrice?: number | null): FreeDataTape {
  let changed = false;
  const stamps = fd.stamps.map((s) => {
    const stale = !s.ok || isStale(s.asOf, now, MAX_AGE_MS[s.id]);
    if (stale === s.stale) return s;
    changed = true;
    return { ...s, stale };
  });
  let cmcBtcGapPct = fd.cmcBtcGapPct;
  if (btcPrice !== undefined) {
    const cmcBtc = fd.cmc.find((q) => q.symbol === "BTC");
    const nextGap = gapPct(cmcBtc?.price, btcPrice);
    if (nextGap !== fd.cmcBtcGapPct) {
      cmcBtcGapPct = nextGap;
      changed = true;
    }
  }
  return changed ? { ...fd, stamps, cmcBtcGapPct } : fd;
}

/** Debt panel reading: marked stale when the fiscal stamp is missing or stale. */
export function debtStatus(fd: FreeDataTape | undefined | null): { stale: boolean; hint: string } | null {
  const debt = fd?.debt;
  if (!fd || !debt) return null;
  const st = fd.stamps.find((x) => x.id === "fiscal");
  const stale = !st || st.stale;
  return { stale, hint: `${debt.asOf}${stale ? " · Stale: not refreshed" : ""} · ${ATTRIBUTION.fiscal}` };
}
