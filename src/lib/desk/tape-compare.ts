import { freeDataKey } from "./free-sources";
import type { DeskSnapshot } from "./types";

/** Change key for the tape: a poll that moves none of these is not passed on to subscribers. */
export function tapeKey(s: DeskSnapshot) {
  const last = s.candles[s.candles.length - 1];
  return [
    s.btc.price,
    s.rsi14,
    s.fearGreed?.value ?? "",
    s.candles.length,
    last?.t ?? "",
    last?.close ?? "",
    s.positioning.longShort ?? "",
    s.positioning.fundingRate ?? "",
    s.capital.etfFlow ?? "",
    s.asia.kimchiPct ?? "",
    freeDataKey(s.freeData),
  ].join("|");
}

/** How filled in a snapshot is: a fuller one is passed on even when the tape key is the same. */
export function richness(s: DeskSnapshot) {
  return [
    (s.capital.bars ?? []).filter((b) => b.usd != null).length,
    s.capital.dats.length,
    s.holders.holders.length,
    s.headlines.length,
    s.filings.length,
    s.macro.tbill.last ?? "",
    s.macro.m2.last ?? "",
    s.macro.cpiYoy.points.length,
    s.macro.stables.length,
    s.quotes.length,
    s.candles.length,
  ].join("|");
}

/** True when a new snapshot changes nothing a subscriber shows, so only the stored copy is swapped. */
export function sameTape(a: DeskSnapshot, b: DeskSnapshot): boolean {
  return tapeKey(a) === tapeKey(b) && richness(a) === richness(b);
}
