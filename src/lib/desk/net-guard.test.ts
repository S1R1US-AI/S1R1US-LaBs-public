import { test } from "node:test";
import assert from "node:assert/strict";
import { assertOutbound, guardedFetch, hostAllowed } from "./net-guard.ts";
import { CMC_HEADER } from "./free-sources.ts";

type Call = { url: string; headerNames: string[] };

function headerNames(init?: RequestInit): string[] {
  if (!init?.headers) return [];
  return [...new Headers(init.headers).keys()];
}

async function withMockedFetch<T>(
  handler: (input: string, init?: RequestInit) => Response,
  fn: () => Promise<T>,
): Promise<{ calls: Call[]; value: T }> {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, headerNames: headerNames(init) });
    return handler(url, init);
  }) as typeof fetch;
  try {
    const value = await fn();
    return { calls, value };
  } finally {
    globalThis.fetch = orig;
  }
}

test("guardedFetch does not forward the CoinMarketCap key header to a different host", async () => {
  const { calls, value } = await withMockedFetch(
    (url) => {
      if (url.startsWith("https://pro-api.coinmarketcap.com/")) {
        return new Response(null, { status: 302, headers: { location: "https://bitcoinops.org/elsewhere" } });
      }
      return new Response("ok", { status: 200 });
    },
    () =>
      guardedFetch("https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest?symbol=BTC", {
        headers: { [CMC_HEADER]: "dummy-value", Accept: "application/json" },
      }),
  );
  assert.equal(value.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url.startsWith("https://pro-api.coinmarketcap.com/"), true);
  assert.equal(calls[0]!.headerNames.includes(CMC_HEADER.toLowerCase()), true);
  assert.equal(calls[1]!.url, "https://bitcoinops.org/elsewhere");
  assert.equal(calls[1]!.headerNames.includes(CMC_HEADER.toLowerCase()), false);
  assert.equal(calls[1]!.headerNames.length, 0);
});

test("guardedFetch keeps the CoinMarketCap key header on a same-host redirect", async () => {
  const { calls, value } = await withMockedFetch(
    (url) => {
      if (url.endsWith("/from")) {
        return new Response(null, { status: 302, headers: { location: "https://pro-api.coinmarketcap.com/to" } });
      }
      return new Response("ok", { status: 200 });
    },
    () =>
      guardedFetch("https://pro-api.coinmarketcap.com/from", {
        headers: { [CMC_HEADER]: "dummy-value" },
      }),
  );
  assert.equal(value.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url, "https://pro-api.coinmarketcap.com/to");
  assert.equal(calls[1]!.headerNames.includes(CMC_HEADER.toLowerCase()), true);
});

test("the three removed hosts are refused by the outbound allow list", async () => {
  for (const url of [
    "https://api.sosovalue.xyz/openapi/v2/etf/historicalInflowChart",
    "https://sosovalue.xyz/",
    "https://api.mercadobitcoin.net/api/v4/tickers?symbols=BTC-BRL",
    "https://mercadobitcoin.net/",
    "https://stooq.com/q/l/?s=aapl.us&f=sd2t2ohlcv&h&e=csv",
    "https://www.stooq.com/",
  ]) {
    assert.equal(hostAllowed(new URL(url).hostname), false, url);
    assert.throws(() => assertOutbound(url), /blocked host/, url);
    const { calls } = await withMockedFetch(
      () => new Response("ok", { status: 200 }),
      () => guardedFetch(url).catch(() => null),
    );
    assert.equal(calls.length, 0, "no request leaves for " + url);
  }
  for (const host of ["api.fiscaldata.treasury.gov", "pro-api.coinmarketcap.com", "bitcoinops.org", "strategy.com", "bitbo.io"]) {
    assert.equal(hostAllowed(host), true, host + " stays allowed");
  }
});

type Seen = { url: string; headers: Record<string, string>; body: unknown };

async function redirectHop(location: string): Promise<Seen[]> {
  const seen: Seen[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body });
    if (url.endsWith("/from")) return new Response(null, { status: 302, headers: { location } });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  try {
    await guardedFetch("https://pro-api.coinmarketcap.com/from", {
      method: "POST",
      body: "payload",
      headers: { [CMC_HEADER]: "dummy-value", Authorization: "Bearer dummy-token" },
    });
  } finally {
    globalThis.fetch = orig;
  }
  return seen;
}

for (const location of ["https://pro-api.coinmarketcap.com:8443/to", "//pro-api.coinmarketcap.com:8443/to"]) {
  test("guardedFetch drops the CoinMarketCap key, Authorization and body on a same-host port 8443 redirect: " + location, async () => {
    const seen = await redirectHop(location);
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.headers[CMC_HEADER.toLowerCase()], "dummy-value");
    assert.equal(seen[1]!.url, "https://pro-api.coinmarketcap.com:8443/to");
    assert.equal(seen[1]!.headers[CMC_HEADER.toLowerCase()], undefined, "another port is another origin");
    assert.equal(seen[1]!.headers.authorization, undefined, "another port is another origin");
    assert.equal(Object.keys(seen[1]!.headers).length, 0);
    assert.equal(seen[1]!.body, undefined, "the body does not follow to another origin");
  });
}

test("guardedFetch keeps the CoinMarketCap key, Authorization and body on a same-host redirect that spells out port 443", async () => {
  const seen = await redirectHop("https://pro-api.coinmarketcap.com:443/to");
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.headers[CMC_HEADER.toLowerCase()], "dummy-value", "port 443 is the default https port, so the origin is the same");
  assert.equal(seen[1]!.headers.authorization, "Bearer dummy-token");
  assert.equal(seen[1]!.body, "payload");
});

test("plain http and http on port 80 are refused as https only", async () => {
  for (const url of ["http://pro-api.coinmarketcap.com/to", "http://pro-api.coinmarketcap.com:80/to"]) {
    assert.throws(() => assertOutbound(url), /https only/, url);
    const { calls } = await withMockedFetch(
      () => new Response("ok", { status: 200 }),
      () => guardedFetch(url).catch(() => null),
    );
    assert.equal(calls.length, 0, "no request leaves for " + url);
  }
  // A redirect that downgrades to http is refused the same way.
  for (const location of ["http://pro-api.coinmarketcap.com/to", "http://pro-api.coinmarketcap.com:80/to"]) {
    await assert.rejects(() => redirectHop(location), /https only/, location);
  }
});
