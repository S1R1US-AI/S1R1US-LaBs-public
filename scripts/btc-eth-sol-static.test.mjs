// /btc-eth-sol/: BTC vs ETH vs SOL page. SEO placement, dated market-data snapshot with sources, the owner's
// quotes kept word for word, official Robinhood and Solana links, risk and not-advice copy, and safe client fetches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { existsSync } from "node:fs";
import { after, before } from "node:test";
import { chromium } from "playwright";
import { startFrontDoor } from "./do-start.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const page = read("front-door-static/btc-eth-sol/index.html");
const js = read("front-door-static/btc-eth-sol/btc-eth-sol.js");
const nav = read("src/lib/desk/public-nav.ts");
const start = read("scripts/do-start.mjs");

function attr(tag, name) {
  const needle = name + '="';
  let from = 0;
  while (from < tag.length) {
    const start = tag.indexOf(needle, from);
    if (start < 0) return undefined;
    if (start === 0 || /\s/.test(tag[start - 1])) {
      const open = start + needle.length;
      const end = tag.indexOf('"', open);
      if (end < 0) return undefined;
      return tag.slice(open, end);
    }
    from = start + 1;
  }
  return undefined;
}
function tags(html, name) {
  const open = "<" + name;
  const out = [];
  let i = 0;
  while (i < html.length) {
    const start = html.indexOf(open, i);
    if (start < 0) break;
    const after = html[start + open.length] || "";
    if (after && after !== " " && after !== "\t" && after !== "\n" && after !== "/" && after !== ">") {
      i = start + open.length;
      continue;
    }
    const end = html.indexOf(">", start);
    if (end < 0) break;
    out.push(html.slice(start, end + 1));
    i = end + 1;
  }
  return out;
}

function num(v) {
  var n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function closes(rows, days) {
  if (!Array.isArray(rows) || days < 1) return [];
  var pts = rows
    .filter(function (r) { return Array.isArray(r) && num(r[0]) && num(r[4]); })
    .map(function (r) { return { t: Number(r[0]), c: Number(r[4]) }; })
    .sort(function (a, b) { return a.t - b.t; });
  if (pts.length < 2) return [];
  var newest = pts[pts.length - 1];
  var need = days * 86400;
  var slack = 86400;
  var target = newest.t - need;
  var start = null;
  var i;
  for (i = 0; i < pts.length - 1; i++) {
    var p = pts[i];
    var off = p.t - target;
    if (off < -slack || off > slack) continue;
    if (!start) {
      start = p;
      continue;
    }
    var startOff = start.t - target;
    var closer = Math.abs(off) < Math.abs(startOff);
    var sameAndLater = Math.abs(off) === Math.abs(startOff) && p.t > start.t;
    if (closer || sameAndLater) start = p;
  }
  if (!start) return [];
  var span = newest.t - start.t;
  if (span < need - slack || span > need + slack) return [];
  var out = [];
  var times = [];
  for (i = 0; i < pts.length; i++) {
    if (pts[i].t >= start.t && pts[i].t <= newest.t) {
      out.push(pts[i].c);
      times.push(pts[i].t);
    }
  }
  out.times = times;
  return out.length >= 2 ? out : [];
}
function squash(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ").replace(/\s+/g, " ").trim();
}
function extractFn(src, name) {
  const begin = "function " + name + "(";
  const start = src.indexOf(begin);
  assert.ok(start >= 0, name + " present");
  let i = src.indexOf("{", start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail("unterminated " + name);
}


test("one H1, title, description, canonical and schema carry BTC vs ETH vs SOL", () => {
  assert.equal((page.match(/<h1[\s>]/g) || []).length, 1);
  assert.match(page, /<h1 id="btc-eth-sol-h1">BTC vs ETH vs SOL:/);
  const title = page.match(/<title>([^<]*)<\/title>/)[1];
  assert.ok(title.startsWith("BTC vs ETH vs SOL") && title.endsWith("· S1R1US.ai") && title.length <= 60, title);
  const d = page.match(/<meta name="description" content="([^"]*)"/)[1];
  assert.ok(d.length >= 120 && d.length <= 160, `description ${d.length}`);
  assert.match(d, /Not financial advice/);
  assert.match(page, /<link rel="canonical" href="https:\/\/s1r1us\.ai\/btc-eth-sol\/" \/>/);
  assert.match(page, /<meta property="og:url" content="https:\/\/s1r1us\.ai\/btc-eth-sol\/" \/>/);
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(ld["@type"], "SatiricalArticle");
  assert.equal(ld.url, "https://s1r1us.ai/btc-eth-sol/");
  assert.equal(ld.publisher.name, "SAI Citizens United LTD");
});

test("market data cards: ETH price, ETH/BTC, ETH/SOL and dominance keep a dated snapshot; market values are live only", () => {
  for (const id of ["card-eth-usd", "card-eth-btc", "card-eth-sol", "card-cap-eth-sol", "card-cap-eth-btc", "card-dominance"]) {
    const card = page.split('<li id="').find((c) => c.startsWith(id + '"')).split("</li>")[0];
    assert.match(card, /<span class="src">(Share of total crypto market value · )?Source: (Coinbase|CoinGecko)/, id);
  }
  assert.match(page, /Dated snapshot<\/strong> · <span id="bes-status-time">about 8:09 AM ET, November 18, 2026<\/span>/);
  assert.match(page, /four cards keep the dated snapshot, and the two market-value cards say live data is unavailable\./);
  for (const id of ["card-cap-eth-sol", "card-cap-eth-btc"]) {
    const card = page.split('<li id="').find((c) => c.startsWith(id + '"')).split("</li>")[0];
    assert.match(card, /<span class="value" id="[^"]+">—<\/span>/, id);
    assert.doesNotMatch(card.replace(/id="[^"]*"/g, ""), /\d/, id);
  }
  assert.match(page, /These are market\s+data, not buy or sell signals\./);
});

test("the owner's quotes stay word for word", () => {
  assert.ok(page.includes("ETH is spaghetti code. ETH is poorly designed and haphazardly redesigned to the point of lowering the full potential of ETH. Also the layer 2 chains on ETH have taken ETH’s LUNCH Money - hard core. ETH devs do not prioritize VALUE accretion to MAIN = Layer 1 = ETH."));
  assert.ok(page.includes("In our opinion, Solana (SOL) is Ethereum's top competitor.  Many other ALTS demonstrate a significant challenge to Ethereum's dominance. At 6:28 PM ET on November 1, 2026, Ethereum held about 10.6% of the total crypto market value (CoinGecko data)."));
  assert.ok(page.includes("All users MUST DO their OWN research.  All users should consider ALT Coins as speculative and consider any ALT Coin as capable of losing all funds."));
  assert.ok(page.includes("There is only one BITCOIN."));
});

test("official sources only for Robinhood Chain and the Solana posts; every new tab is noopener noreferrer", () => {
  assert.ok(page.includes('href="https://robinhood.com/newsroom/robinhood-accelerates-global-expansion-robinhood-chain-mainnet-stock-tokens-agentic-trading/"'));
  const xAccounts = [...new Set([...page.matchAll(/x\.com\/([A-Za-z0-9_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(xAccounts, ["S1R1US_AI", "solana"]);
  for (const a of page.matchAll(/<a [^>]*target="_blank"[^>]*>/g)) assert.match(a[0], /rel="noopener noreferrer"/);
});

test("opinion and paper-only framing; no trading-signal, coming-soon or wallet wording", () => {
  assert.match(page, /We never sell and we never short\./);
  assert.match(page, /not financial, legal or tax advice/);
  assert.doesNotMatch(page, /coming soon|price target|buy signal|sell now|go short|\bshort ETH\b/i);
  assert.doesNotMatch(page, /\b(bc1|0x)[0-9a-z]{20,}/i);
  assert.doesNotMatch(page, /\/admin|\/api\/|desk-|github\.com\/S1R1US-AI\/(?!S1R1US-LaBs-public")/);
});

test("client script: read-only GETs to public market data, no cookies, text only, honest failure text", () => {
  const hosts = [...new Set([...js.matchAll(/https:\/\/([a-z0-9.-]+)\//g)].map((m) => m[1]))].sort();
  assert.deepEqual(hosts, ["api.coingecko.com", "api.exchange.coinbase.com"]);
  assert.match(js, /credentials: "omit"/);
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|method:\s*"(POST|PUT|DELETE)"/);
  assert.match(js, /dated snapshot/);
  assert.match(js, /live data unavailable/);
  assert.match(js, /AbortController/);
  assert.match(js, /signal: ac\.signal/);
  assert.match(js, /REQUEST_MS/);
  assert.match(js, /days \* 86400/);
  assert.match(js, /var slack = 86400/);
  assert.doesNotMatch(js, /newest - need - slack/);
  assert.match(js, /ethbtc-history/);
  assert.match(js, /soleth-history/);
});

test("closes() compares the last close to the close 30 days earlier, and slack never widens a complete history", () => {
  assert.equal(squash(extractFn(js, "num")), squash(num.toString()));
  assert.equal(squash(extractFn(js, "closes")), squash(closes.toString()));
  assert.match(js, /var slack = 86400/);
  assert.doesNotMatch(js, /newest - need - slack/);

  const newest = 1700000000;
  const step = 86400;
  const long = [];
  let d;
  for (d = 0; d <= 40; d++) long.push(100 + d);

  function rowsFrom(values, skipDaysAgo) {
    const out = [];
    let i;
    for (i = 0; i < values.length; i++) {
      const daysAgo = values.length - 1 - i;
      if (skipDaysAgo != null && daysAgo === skipDaysAgo) continue;
      const t = newest - daysAgo * step;
      const c = values[i];
      out.push([t, c, c, c, c, 1]);
    }
    return out;
  }

  const full = closes(rowsFrom(long), 30);
  assert.equal(full.length, 31);
  assert.equal(full[0], long[long.length - 1 - 30]);
  assert.equal(full[full.length - 1], long[long.length - 1]);

  const exact = long.slice(10);
  assert.deepEqual([...closes(rowsFrom(exact), 30)], exact);

  const missing30 = closes(rowsFrom(long, 30), 30);
  assert.equal(missing30[0], long[long.length - 1 - 29]);
  assert.equal(missing30[missing30.length - 1], long[long.length - 1]);

  const only31 = [];
  for (d = 40; d >= 0; d--) {
    if (d === 30 || d === 29) continue;
    const t = newest - d * step;
    const c = 200 + d;
    only31.push([t, c, c, c, c, 1]);
  }
  const got31 = closes(only31, 30);
  assert.equal(got31[0], 231);
  assert.equal(got31[got31.length - 1], 200);

  const only28 = [];
  for (d = 28; d >= 0; d--) {
    const t = newest - d * step;
    const c = 50 + d;
    only28.push([t, c, c, c, c, 1]);
  }
  assert.deepEqual(closes(only28, 30), []);
  assert.deepEqual(closes(rowsFrom(long.slice(-16)), 30), []);
  assert.deepEqual(closes([], 30), []);
  assert.deepEqual(closes([[newest, 1, 1, 1, 10, 1]], 30), []);
  assert.deepEqual(closes(rowsFrom(long), 0), []);

  // closes() also carries the candle time of each close, oldest to newest, for date-spaced sparklines.
  const timed = closes(rowsFrom(long), 30);
  assert.equal(timed.times.length, timed.length);
  assert.deepEqual(timed.times, Array.from({ length: 31 }, (_, i) => newest - (30 - i) * step));
  const timedGap = closes(rowsFrom(long, 20), 30);
  assert.equal(timedGap.length, 30);
  assert.deepEqual(timedGap.times, Array.from({ length: 31 }, (_, i) => 30 - i).filter((d) => d !== 20).map((d) => newest - d * step));
});


test("served by the front door with a slash redirect, listed in the sitemap with its own lastmod", () => {
  assert.ok(start.includes('"/btc-eth-sol"'));
  assert.ok(start.includes('"/btc-eth-sol/"'));
  assert.ok(start.includes('pathname === "/btc-eth-sol" || pathname.startsWith("/btc-eth-sol/")'));
  assert.match(nav, /path: "\/btc-eth-sol",\n {4}loc: `\$\{origin\}\/btc-eth-sol\/`,/);
  assert.ok(nav.includes('[`${origin}/btc-eth-sol/`]: "2026-11-19",'));
  assert.equal(page.match(/"dateModified": "([^"]*)"/)[1], "2026-11-19");
  assert.ok(read("front-door-static/sitemap/index.html").includes('<a href="/btc-eth-sol/"><strong>BTC vs ETH vs SOL</strong></a>'));
});

test("the page does not link to a Solana flip FAQ answer that is not on this site", () => {
  assert.doesNotMatch(page, /faq-sol-flip-eth/);
});

test("hero image (webp with jpg fallback) and the page's own share image, with the approved alt text", () => {
  const alt = "BTC vs ETH vs SOL: Bitcoin, Ethereum and Solana coins linked on a trading desk with price charts.";
  const og = "https://s1r1us.ai/images/btc-eth-sol/btc-vs-eth-vs-sol-og.jpg";
  const source = tags(page, "source").find((t) => (attr(t, "srcset") || "").includes("/images/btc-eth-sol/btc-vs-eth-vs-sol-hero.webp "));
  assert.ok(source, "hero webp source");
  assert.equal(attr(source, "type"), "image/webp");
  const img = tags(page, "img").find((t) => attr(t, "src") === "/images/btc-eth-sol/btc-vs-eth-vs-sol-hero.jpg");
  assert.ok(img, "hero jpg img");
  assert.equal(attr(img, "width"), "1600");
  assert.equal(attr(img, "height"), "900");
  assert.equal(attr(img, "alt"), alt);
  const metas = tags(page, "meta");
  const meta = (key, value) =>
    metas.find((t) => (attr(t, "property") === key || attr(t, "name") === key) && attr(t, "content") === value);
  assert.ok(meta("og:image", og), "og:image");
  assert.ok(meta("twitter:image", og), "twitter:image");
  assert.ok(meta("og:image:alt", alt), "og:image:alt");
  assert.ok(meta("twitter:image:alt", alt), "twitter:image:alt");
  assert.doesNotMatch(page, /sai-citizens-united-faq-og/);
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(ld.image.url, og);
  for (const n of ["btc-vs-eth-vs-sol-hero.webp", "btc-vs-eth-vs-sol-hero.jpg", "btc-vs-eth-vs-sol-og.jpg"]) {
    assert.ok(readFileSync(new URL(`../front-door-static/images/btc-eth-sol/${n}`, import.meta.url)).length > 0, n);
  }
});

test("satire label is visible near the top and in the not-advice copy, and Bitcoin is king", () => {
  const main = page.split('<main class="bes">')[1];
  assert.ok(main.indexOf('class="bes-satire"') >= 0 && main.indexOf('class="bes-satire"') < main.indexOf("<h1"));
  assert.match(page, /This page is satire, because Bitcoin is king\./);
  assert.match(page, /This page is also satire: Bitcoin is king/);
  assert.match(page, /"genre": "Satire"/);
});

test("Vitalik Buterin quotes: each links to his blog, verbatim lines kept, and no endorsement is implied", () => {
  const sec = page.split('id="vitalik-buterin-quotes"')[1].split("</section>")[0];
  const quotes = sec.split('<blockquote class="bes-quote"').slice(1);
  assert.equal(quotes.length, 11);
  for (const q of quotes) {
    assert.match(q, /cite="https:\/\/vitalik\.eth\.limo\/general\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9_]+\.html"/);
    assert.match(q, /<footer>Vitalik Buterin, <a href="https:\/\/vitalik\.eth\.limo\/general\//);
  }
  assert.ok(sec.includes("Bitcoin is trying to solve one problem, or at most two or three. Ethereum, on the other hand, has lots of sub-communities with lots of different focuses. There is no single dominant narrative."));
  assert.ok(sec.includes("The profound benefit of the Ethereum rollup-centric roadmap is that it means that Ethereum is open to all of the futures, and does not have to commit to an opinion about which one will necessarily win."));
  assert.match(sec, /He has no connection to S1R1US\.ai and does not endorse this page or our opinions\./);
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  for (const c of ld.citation) assert.ok(sec.includes(c.url), c.url);
});

test("Br0k3n S0ft on Vitalik keeps the opinion framing and the page closes on a Br0k3n S0ft line", () => {
  const sec = page.split('id="br0k3n-s0ft-on-vitalik"')[1].split("</section>")[0];
  assert.ok(sec.includes("The ETH roadmap, as we see it, is literal spaghetti code, and there is no end in sight to the circular nature of ETH development."));
  assert.ok(sec.includes("On Vitalik Buterin: in our view, he lacked the leadership and vision of a true warrior in an arena of gladiators."));
  const main = page.split('<main class="bes">')[1].split("</main>")[0];
  const last = main.slice(main.lastIndexOf("<section"));
  assert.match(last, /id="bitcoin-is-king"/);
  assert.match(last, /<footer>Br0k3n S0ft, November 17, 2026<\/footer>/);
});

test("flippening tracker reads the same CoinGecko market values and fails honestly", () => {
  const css = read("front-door-static/btc-eth-sol/btc-eth-sol.css");
  assert.match(page, /<meter id="bes-flip-meter" min="0" max="100" hidden/);
  assert.doesNotMatch(page, /<meter id="bes-flip-meter"[^>]*\bvalue=/);
  assert.match(css, /\.bes-flip meter\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(js, /function flip\(eth, btc\)/);
  assert.match(js, /flip\(eth, btc\);/);
  assert.match(js, /meter\.hidden = false/);
  assert.match(js, /set\("bes-flip-share", "Live data unavailable"\)/);
});

test("earlier FAQ snapshots are kept with their dates and sources", () => {
  assert.ok(page.includes("11:07 AM ET, October 30, 2026: Ethereum's market value was about 4.9 times Solana's, so Solana was worth roughly 20% of Ethereum (CoinGecko data)."));
});

test("header logo uses the 72 px icon with its display size", () => {
  const logo = tags(page, "img").find((t) => attr(t, "class") === "brand-logo");
  assert.ok(logo, "brand logo");
  assert.equal(attr(logo, "src"), "/images/icon-72.png");
  assert.equal(attr(logo, "width"), "36");
  assert.equal(attr(logo, "height"), "36");
  const png = readFileSync(new URL("../front-door-static/images/icon-72.png", import.meta.url));
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 72);
  assert.equal(png.readUInt32BE(20), 72);
});

test("footer links to Privacy and Terms with trailing slashes", () => {
  assert.ok(page.includes('<a href="/privacy/">Privacy</a>'));
  assert.ok(page.includes('<a href="/terms/">Terms</a>'));
  assert.ok(!page.includes('href="/privacy"') && !page.includes('href="/terms"'));
});

test("hero offers a smaller 800 px size for webp and jpg, stays eager, with width and height", () => {
  const sizes = "(max-width: 52rem) calc(100vw - 2.5rem), 52rem";
  const source = tags(page, "source").find((t) => attr(t, "type") === "image/webp");
  assert.equal(
    attr(source, "srcset"),
    "/images/btc-eth-sol/btc-vs-eth-vs-sol-hero-800.webp 800w, /images/btc-eth-sol/btc-vs-eth-vs-sol-hero.webp 1600w",
  );
  assert.equal(attr(source, "sizes"), sizes);
  const img = tags(page, "img").find((t) => attr(t, "src") === "/images/btc-eth-sol/btc-vs-eth-vs-sol-hero.jpg");
  assert.equal(
    attr(img, "srcset"),
    "/images/btc-eth-sol/btc-vs-eth-vs-sol-hero-800.jpg 800w, /images/btc-eth-sol/btc-vs-eth-vs-sol-hero.jpg 1600w",
  );
  assert.equal(attr(img, "sizes"), sizes);
  assert.equal(attr(img, "loading"), "eager");
  assert.equal(attr(img, "width"), "1600");
  assert.equal(attr(img, "height"), "900");
  for (const [n, w, h] of [
    ["btc-vs-eth-vs-sol-hero-800.webp", 800, 450],
    ["btc-vs-eth-vs-sol-hero-800.jpg", 800, 450],
  ]) {
    const buf = readFileSync(new URL(`../front-door-static/images/btc-eth-sol/${n}`, import.meta.url));
    assert.ok(buf.length > 0 && buf.length < 99360, n);
    if (n.endsWith(".jpg")) {
      let i = 2;
      let found = false;
      while (i < buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          assert.equal(buf.readUInt16BE(i + 5), h, n);
          assert.equal(buf.readUInt16BE(i + 7), w, n);
          found = true;
          break;
        }
        i += 2 + len;
      }
      assert.ok(found, n + " size");
    } else {
      assert.equal(buf.subarray(0, 4).toString("latin1"), "RIFF", n);
      assert.equal(buf.subarray(8, 12).toString("latin1"), "WEBP", n);
      const chunk = buf.subarray(12, 16).toString("latin1");
      if (chunk === "VP8 ") {
        assert.equal(buf.readUInt16LE(26) & 0x3fff, w, n);
        assert.equal(buf.readUInt16LE(28) & 0x3fff, h, n);
      } else if (chunk === "VP8L") {
        const bits = buf.readUInt32LE(21);
        assert.equal((bits & 0x3fff) + 1, w, n);
        assert.equal(((bits >> 14) & 0x3fff) + 1, h, n);
      } else if (chunk === "VP8X") {
        assert.equal(buf.readUIntLE(24, 3) + 1, w, n);
        assert.equal(buf.readUIntLE(27, 3) + 1, h, n);
      } else {
        assert.fail(chunk);
      }
    }
  }
});

test("nav row uses the page's own title and description", () => {
  const title = page.match(/<title>([^<]*)<\/title>/)[1];
  const d = page.match(/<meta name="description" content="([^"]*)"/)[1];
  const row = nav.split('path: "/btc-eth-sol",')[1].split("  },")[0];
  assert.ok(row.includes(`title: ${JSON.stringify(title)},`), row);
  assert.ok(row.includes(`hint: ${JSON.stringify(d)},`), row);
});

let stub;
let door;
let origin;
let browser;

before(async () => {
  stub = http.createServer((req, res) => {
    res.writeHead(307, { Location: "/elsewhere/" });
    res.end();
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  door = startFrontDoor({ port: 0, host: "127.0.0.1", nitroPort: stub.address().port });
  await new Promise((r) => (door.listening ? r() : door.once("listening", r)));
  origin = "http://127.0.0.1:" + door.address().port;
  const launch = { headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] };
  try {
    browser = await chromium.launch(launch);
    console.log("page tests: launched Playwright's Chromium " + browser.version());
  } catch (err) {
    if (!existsSync("/usr/bin/google-chrome")) throw err;
    browser = await chromium.launch({ ...launch, executablePath: "/usr/bin/google-chrome" });
    console.log("page tests: launched /usr/bin/google-chrome " + browser.version());
  }
});

after(async () => {
  if (browser) await browser.close();
  if (door) door.close();
  if (stub) stub.close();
});

function getServed(path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: door.address().port, path, headers: { host: "s1r1us.ai" } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, body }));
      })
      .on("error", reject);
  });
}

const DAY = 86400;
const NEWEST = 1794000000 - (1794000000 % DAY);
function candleRows(daysAgoList, closeOf) {
  return daysAgoList
    .slice()
    .sort((a, b) => b - a)
    .map((d) => {
      const c = closeOf(d);
      return [NEWEST - d * DAY, c, c, c, c, 10];
    });
}
const range = (n) => Array.from({ length: n }, (_, i) => i);

// Outside requests the page tests answer or block: the two market data hosts and both Google font hosts.
const OUTSIDE_REQUESTS = /^https:\/\/(api\.exchange\.coinbase\.com|api\.coingecko\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

/** Opens the page with the market data requests answered from `replies` (a missing reply fails). */
async function openPage(width, replies) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  const pending = [];
  // Outcome of every font request the browser finishes or fails, for the font-abort test below.
  const fontRequests = [];
  page.on("requestfinished", (req) => {
    if (/^https:\/\/fonts\./.test(req.url())) fontRequests.push({ url: req.url(), outcome: "finished", error: null });
  });
  page.on("requestfailed", (req) => {
    if (/^https:\/\/fonts\./.test(req.url())) fontRequests.push({ url: req.url(), outcome: "failed", error: req.failure()?.errorText ?? null });
  });
  await page.route(OUTSIDE_REQUESTS, (route) => {
    const url = route.request().url();
    if (url.startsWith("https://fonts.")) return route.abort();
    const key = Object.keys(replies).find((k) => url.includes(k));
    if (key == null) return route.abort();
    const reply = replies[key];
    if (reply === "hold") {
      pending.push(route);
      return undefined;
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reply) });
  });
  await page.goto(origin + "/btc-eth-sol/", { waitUntil: "load" });
  return { ctx, page, pending, fontRequests };
}

function liveReplies(extra = {}) {
  const full = range(41);
  return {
    "ETH-USD/stats": { last: "2000.00", open: "1900.00" },
    "ETH-BTC/stats": { last: "0.03000" },
    "ETH-BTC/candles": candleRows(full, (d) => 0.03 + d * 0.0001),
    "SOL-ETH/stats": { last: "0.04000" },
    "SOL-ETH/candles": candleRows(full, (d) => 0.04 + d * 0.0001),
    "simple/price": {
      bitcoin: { usd_market_cap: 2e12 },
      ethereum: { usd_market_cap: 4e11 },
      solana: { usd_market_cap: 1e11 },
    },
    "global": { data: { market_cap_percentage: { btc: 60, eth: 11, sol: 2.5 } } },
    ...extra,
  };
}

async function settled(page) {
  await page.waitForFunction(() => document.getElementById("bes-status-kind").textContent !== "Dated snapshot", null, {
    timeout: 15000,
  });
}

const rgb = (c) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
const lum = (c) => {
  const [r, g, b] = c.map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (c1, c2) => {
  const l1 = lum(c1);
  const l2 = lum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

const text = (page, id) => page.$eval("#" + id, (el) => el.textContent);

for (const [name, width] of [["desktop", 1280], ["phone", 390]]) {
  test("change labels keep their up and down colours on " + name, async () => {
    const { ctx, page } = await openPage(width, {});
    try {
      const got = await page.evaluate(() => {
        const probe = document.createElement("span");
        document.body.appendChild(probe);
        const colourOf = (v) => {
          probe.style.color = v;
          return getComputedStyle(probe).color;
        };
        const root = getComputedStyle(document.documentElement);
        const out = {
          teal: colourOf(root.getPropertyValue("--teal").trim()),
          danger: colourOf(root.getPropertyValue("--danger").trim()),
          text: colourOf(root.getPropertyValue("--text").trim()),
          labels: {},
        };
        for (const id of ["bes-eth-usd-chg", "bes-eth-btc-chg", "bes-eth-sol-chg"]) {
          const el = document.getElementById(id);
          out.labels[id] = { cls: el.className, color: getComputedStyle(el).color, bg: getComputedStyle(el.closest("li")).backgroundColor };
        }
        probe.remove();
        return out;
      });
      assert.notEqual(got.teal, got.text);
      assert.notEqual(got.danger, got.text);
      // Each down label is at least 4.5:1 against the card background it sits on.
      for (const id of ["bes-eth-usd-chg", "bes-eth-btc-chg"]) {
        const ratio = contrast(rgb(got.labels[id].color), rgb(got.labels[id].bg));
        assert.ok(ratio >= 4.5, id + " " + name + " contrast " + ratio.toFixed(2) + ":1 on " + got.labels[id].bg);
      }
      for (const id of ["bes-eth-usd-chg", "bes-eth-btc-chg"]) assert.deepEqual(rgb(got.labels[id].bg), [28, 33, 38], id + " card background " + name);
      for (const id of ["bes-eth-usd-chg", "bes-eth-btc-chg"]) {
        assert.match(got.labels[id].cls, /\bbes-down\b/, id);
        assert.equal(got.labels[id].color, "rgb(220, 118, 118)", id + " " + name);
      }
      assert.match(got.labels["bes-eth-sol-chg"].cls, /\bbes-up\b/);
      assert.equal(got.labels["bes-eth-sol-chg"].color, got.teal, "bes-eth-sol-chg " + name);
    } finally {
      await ctx.close();
    }
  });

  test("hidden ratio sparklines take no space before history loads or when it fails on " + name, async () => {
    const held = await openPage(width, liveReplies({ "ETH-BTC/candles": "hold", "SOL-ETH/candles": "hold" }));
    try {
      await settled(held.page);
      for (const id of ["bes-eth-btc-spark", "bes-eth-sol-spark"]) {
        const s = await held.page.$eval("#" + id, (el) => ({
          hidden: el.hasAttribute("hidden"),
          display: getComputedStyle(el).display,
          height: el.getBoundingClientRect().height,
        }));
        assert.equal(s.hidden, true, id);
        assert.equal(s.display, "none", id + " before history loads, " + name);
        assert.equal(s.height, 0, id + " before history loads, " + name);
      }
    } finally {
      await held.ctx.close();
    }
    const failed = await openPage(width, {});
    try {
      await failed.page.waitForTimeout(500);
      for (const id of ["bes-eth-btc-spark", "bes-eth-sol-spark"]) {
        const s = await failed.page.$eval("#" + id, (el) => ({
          display: getComputedStyle(el).display,
          height: el.getBoundingClientRect().height,
        }));
        assert.equal(s.display, "none", id + " when history fails, " + name);
        assert.equal(s.height, 0, id + " when history fails, " + name);
      }
    } finally {
      await failed.ctx.close();
    }
  });
}

test("loaded ratio sparklines are shown and spaced by candle date, so a missing candle leaves a gap", async () => {
  const gapDays = range(41).filter((d) => d !== 20 && d !== 10);
  const { ctx, page } = await openPage(1280, liveReplies({
    "ETH-BTC/candles": candleRows(gapDays, (d) => 0.03 + d * 0.0001),
    "SOL-ETH/candles": candleRows(gapDays, (d) => 0.04 + d * 0.0001),
  }));
  try {
    await settled(page);
    assert.equal(await text(page, "bes-status-kind"), "Live data");
    for (const id of ["bes-eth-btc-spark", "bes-eth-sol-spark"]) {
      const s = await page.$eval("#" + id, (el) => ({
        hidden: el.hasAttribute("hidden"),
        display: getComputedStyle(el).display,
        height: el.getBoundingClientRect().height,
        points: el.querySelector("polyline").getAttribute("points"),
      }));
      assert.equal(s.hidden, false, id);
      assert.notEqual(s.display, "none", id);
      assert.ok(s.height > 0, id);
      const xs = s.points.trim().split(/\s+/).map((p) => Number(p.split(",")[0]));
      // Window: the candle 30 days back through the newest, minus the two missing days.
      const daysAgo = range(31).filter((d) => d !== 20 && d !== 10).reverse();
      assert.equal(xs.length, daysAgo.length, id);
      const first = daysAgo[0];
      const last = daysAgo[daysAgo.length - 1];
      daysAgo.forEach((d, i) => {
        const want = ((first - d) / (first - last)) * 100;
        assert.ok(Math.abs(xs[i] - want) < 0.02, id + " point " + i + " at " + xs[i] + ", expected " + want.toFixed(2));
      });
    }
  } finally {
    await ctx.close();
  }
});

test("a complete 30-day history spaces its sparkline points one day apart", async () => {
  const { ctx, page } = await openPage(1280, liveReplies());
  try {
    await settled(page);
    const pts = await page.$eval("#bes-eth-btc-spark polyline", (el) => el.getAttribute("points"));
    const xs = pts.trim().split(/\s+/).map((p) => Number(p.split(",")[0]));
    assert.equal(xs.length, 31);
    xs.forEach((x, i) => assert.ok(Math.abs(x - (i / 30) * 100) < 0.02, "point " + i));
  } finally {
    await ctx.close();
  }
});

test("ETH price: a reply with a price but no usable opening price keeps the dated snapshot price and change", async () => {
  for (const open of [undefined, null, "", "0", "-5", "n/a"]) {
    const reply = { last: "2000.00" };
    if (open !== undefined) reply.open = open;
    const { ctx, page } = await openPage(1280, liveReplies({ "ETH-USD/stats": reply }));
    try {
      await settled(page);
      assert.equal(await text(page, "bes-eth-usd"), "$1,792.62", "open " + open);
      assert.equal(await text(page, "bes-eth-usd-chg"), "▼ -1.91% in 24 hours", "open " + open);
      assert.match(await text(page, "bes-status-kind"), /^Partly live data/, "open " + open);
      assert.equal(await text(page, "bes-eth-btc"), "0.03000 BTC");
    } finally {
      await ctx.close();
    }
  }
  const { ctx, page } = await openPage(1280, liveReplies());
  try {
    await settled(page);
    assert.equal(await text(page, "bes-eth-usd"), "$2,000.00");
    assert.equal(await text(page, "bes-eth-usd-chg"), "▲ +5.26% in 24 hours");
    assert.equal(await text(page, "bes-status-kind"), "Live data");
  } finally {
    await ctx.close();
  }
});

test("bitcoin dominance: a reply with bitcoin but no ETH or SOL keeps the whole dated snapshot", async () => {
  const cases = [
    { btc: 60, sol: 2.5 },
    { btc: 60, eth: 11 },
    { btc: 60 },
    { btc: 60, eth: null, sol: 2.5 },
    { btc: 60, eth: 11, sol: "0" },
  ];
  for (const p of cases) {
    const { ctx, page } = await openPage(1280, liveReplies({ global: { data: { market_cap_percentage: p } } }));
    try {
      await settled(page);
      assert.equal(await text(page, "bes-dom-btc"), "59.0%", JSON.stringify(p));
      assert.equal(await text(page, "bes-dom-alts"), "ETH 10.1% · SOL 2.0%", JSON.stringify(p));
      assert.match(await text(page, "bes-status-kind"), /^Partly live data/, JSON.stringify(p));
    } finally {
      await ctx.close();
    }
  }
  const { ctx, page } = await openPage(1280, liveReplies());
  try {
    await settled(page);
    assert.equal(await text(page, "bes-dom-btc"), "60.0%");
    assert.equal(await text(page, "bes-dom-alts"), "ETH 11.0% · SOL 2.5%");
  } finally {
    await ctx.close();
  }
});

test("the front door serves the page, redirects the no-slash path, and answers missing subpaths with 404", async () => {
  const pageRes = await getServed("/btc-eth-sol/");
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.body, /<h1 id="btc-eth-sol-h1">BTC vs ETH vs SOL:/);
  for (const asset of ["/btc-eth-sol/btc-eth-sol.css", "/btc-eth-sol/btc-eth-sol.js"]) {
    assert.equal((await getServed(asset)).status, 200, asset);
  }
  const bare = await getServed("/btc-eth-sol");
  assert.equal(bare.status, 308);
  assert.equal(bare.location, "/btc-eth-sol/");
  const bareQuery = await getServed("/btc-eth-sol?x=1");
  assert.equal(bareQuery.status, 308);
  assert.equal(bareQuery.location, "/btc-eth-sol/?x=1");
  for (const p of ["/btc-eth-sol/nope/", "/btc-eth-sol/nope", "/btc-eth-sol/missing.css"]) {
    assert.equal((await getServed(p)).status, 404, p);
  }
});

test("bitcoin dominance: a negative, NaN, infinite or non-number ETH or SOL share keeps the whole dated snapshot", async () => {
  const bad = [-5, "-5", "-0.5", "NaN", NaN, "Infinity", "-Infinity", "n/a", true, false, [11], { v: 11 }];
  for (const v of bad) {
    for (const p of [
      { btc: 60, eth: v, sol: 2.5 },
      { btc: 60, eth: 11, sol: v },
    ]) {
      const { ctx, page } = await openPage(1280, liveReplies({ global: { data: { market_cap_percentage: p } } }));
      try {
        await settled(page);
        const label = JSON.stringify(p);
        assert.equal(await text(page, "bes-dom-btc"), "59.0%", label);
        assert.equal(await text(page, "bes-dom-alts"), "ETH 10.1% · SOL 2.0%", label);
        assert.doesNotMatch(await text(page, "bes-dom-alts"), /-|∞|NaN/, label);
        assert.match(await text(page, "bes-status-kind"), /^Partly live data/, label);
      } finally {
        await ctx.close();
      }
    }
  }
});

test("sparkline date fallback: missing, mismatched or unusable dates space the points evenly", () => {
  const spark = new Function(extractFn(js, "spark") + "; return spark;")();
  // The page looks the chart up by id; give the extracted function a stand-in document.
  const run = (series, times) => {
    const had = Object.prototype.hasOwnProperty.call(globalThis, "document");
    const prev = globalThis.document;
    let points = null;
    globalThis.document = {
      getElementById: () => ({
        querySelector: () => ({ setAttribute: (k, v) => { if (k === "points") points = v; } }),
        removeAttribute: () => {},
      }),
    };
    try {
      spark("spark", series, times);
    } finally {
      if (had) globalThis.document = prev;
      else delete globalThis.document;
    }
    return points;
  };
  const xs = (points) => points.trim().split(/\s+/).map((p) => Number(p.split(",")[0]));
  const series = [3, 1, 4, 2, 5];
  const even = [0, 25, 50, 75, 100];
  const checkEven = (times, label) => {
    const got = xs(run(series, times));
    assert.equal(got.length, series.length, label);
    got.forEach((x, i) => assert.ok(Number.isFinite(x) && Math.abs(x - even[i]) < 0.02, label + " point " + i + " at " + x));
  };
  // Usable dates: placed by date, so the fallback cases below are a real difference.
  const byDate = xs(run(series, [0, 10, 20, 80, 100]));
  [0, 10, 20, 80, 100].forEach((t, i) => assert.ok(Math.abs(byDate[i] - t) < 0.02, "by date point " + i));
  // Not a list of dates.
  for (const t of [undefined, null, "0,10,20,80,100", { 0: 0, length: 5 }]) checkEven(t, "not a list: " + JSON.stringify(t));
  // A list of the wrong length.
  checkEven([0, 10, 20, 100], "too few dates");
  checkEven([0, 10, 20, 80, 90, 100], "too many dates");
  checkEven([], "no dates");
  // A date that is not a finite number.
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, "10"]) checkEven([0, 10, bad, 80, 100], "bad date " + String(bad));
  // Dates that do not move forward.
  checkEven([100, 80, 20, 10, 0], "dates run backwards");
  checkEven([5, 5, 5, 5, 5], "dates all the same");
});

test("page tests intercept both Google font hosts and leave unrelated hosts alone", () => {
  for (const url of ["https://fonts.googleapis.com/css2?family=Inter", "https://fonts.gstatic.com/s/inter/v1/font.woff2"]) {
    assert.equal(OUTSIDE_REQUESTS.test(url), true, url);
    assert.equal(url.startsWith("https://fonts."), true, url);
  }
  for (const url of ["https://api.exchange.coinbase.com/products/ETH-USD/stats", "https://api.coingecko.com/api/v3/simple/price"]) {
    assert.equal(OUTSIDE_REQUESTS.test(url), true, url);
  }
  for (const url of [
    "https://example.com/font.woff2",
    "https://fonts.example.com/x",
    "https://fonts.googleapis.com.example.com/css2",
    // Look-alikes where a dot in the font host became another character.
    "https://fontsXgoogleapis.com/css2",
    "https://fonts-googleapis.com/css2",
    "https://fontsXgstatic.com/x.woff2",
    "https://fonts-gstatic.com/x.woff2",
    // A font host that appears later, inside another site's URL.
    "https://evil.example/?u=https://fonts.googleapis.com/css2",
    "https://evil.example/https://fonts.gstatic.com/x.woff2",
  ]) {
    assert.equal(OUTSIDE_REQUESTS.test(url), false, url);
  }
});

test("page tests abort the Google Fonts stylesheet and font file requests in the browser", async () => {
  const { ctx, page, fontRequests } = await openPage(1280, liveReplies());
  try {
    // The stylesheet is aborted, so the page never asks for the font files itself; request one directly.
    const fontFile = "https://fonts.gstatic.com/s/ibmplexmono/v19/probe.woff2";
    await page.evaluate((href) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.appendChild(link);
    }, fontFile);
    const outcomeOf = (prefix) => fontRequests.find((r) => r.url.startsWith(prefix));
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !(outcomeOf("https://fonts.googleapis.com/") && outcomeOf("https://fonts.gstatic.com/"))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    for (const prefix of ["https://fonts.googleapis.com/", "https://fonts.gstatic.com/"]) {
      const got = outcomeOf(prefix);
      assert.ok(got, prefix + " request finished or failed");
      assert.equal(got.outcome, "failed", prefix + " " + JSON.stringify(got));
      assert.equal(got.error, "net::ERR_FAILED", prefix + " " + JSON.stringify(got));
    }
  } finally {
    await ctx.close();
  }
});
