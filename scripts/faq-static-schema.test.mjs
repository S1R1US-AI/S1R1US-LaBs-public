// Static /faq/ page: FAQPage JSON-LD must parse and list the visible FAQ questions in order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const html = readFileSync(new URL("../front-door-static/faq/index.html", import.meta.url), "utf8");
function decode(s) {
  let t = s;
  let prev;
  do {
    prev = t;
    t = t.replace(/<[^>]*>/g, "");
  } while (t !== prev);
  t = t.replace(/[<>]/g, "");
  return t
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

test("static FAQ JSON-LD parses and has a FAQPage published by SAI Citizens United LTD", () => {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const faq = blocks.flatMap((b) => b["@graph"] ?? [b]).find((n) => n["@type"] === "FAQPage");
  assert.ok(faq, "FAQPage present");
  assert.equal(faq.publisher.name, "SAI Citizens United LTD");
  // Visible questions: each faq-item H2, plus the short faq-wiu-* sub-questions (H3) inside the What Inspired Us entry, in document order.
  const visible = [...html.matchAll(/<section class="faq-item" id="([^"]+)"[^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>|<h3 class="faq-wiu-q" id="(faq-wiu-[^"]+)">([\s\S]*?)<\/h3>/g)].map((m) => decode(m[2] ?? m[4]));
  assert.deepEqual(faq.mainEntity.map((q) => q.name), visible);
  // 2026-10-25: What Inspired Us is the new #1 (5 Questions: main + 4 faq-wiu-* sub-questions); DMT follows.
  const WIU = 5;
  assert.equal(faq.mainEntity[0].name, "What inspired S1R1US.ai?");
  assert.ok(faq.mainEntity.slice(0, WIU).every((q) => /#faq-wiu-/.test(q.url)));
  assert.equal(faq.mainEntity[WIU].name, "What exactly is DMT and plant Medicine?");
  // Reorder 2026-10-18 (+ #6 Steve Jobs / Hindu / Akashic 2026-10-19): Future, Copyright, Book a DJ, L00K wh0 is W0K3 N0w, Jobs/Akashic, Meet the HUmAns, Cosmic C0D3, Sensei, Legal, L3AD3R B0ARD, SUP3R B0WL, W0rLd CUP, Escape the MATRIX.
  assert.deepEqual(faq.mainEntity.slice(WIU + 1, WIU + 16).map((q) => q.url.split("#")[1]), ["future", "copyright-policy", "book-dj-mo-funky", "does-s1r1us-ai-accept-crypto", "look-who-is-woke-now", "steve-jobs-hindu-akashic", "meet-the-humans", "contact-team", "cosmic-c0d3", "sense1-engineering", "legal-requirements", "gm-board", "super-bowl", "world-cup", "escape-the-matrix"]);
  // #16, right after the slot-15 featured row (DMT + Dr1pped tiles) and before the games entries.
  assert.deepEqual(faq.mainEntity.slice(WIU + 16, WIU + 18).map((q) => q.url.split("#")[1]), ["global-uprisings-money-surveillance", "call-out-welcome"]);
  assert.deepEqual(faq.mainEntity.slice(-3).map((q) => q.url.split("#")[1]), ["disclaimer", "terms", "privacy"]);
});

test("static FAQ has one H1, canonical with trailing slash and a large share card", () => {
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1);
  assert.match(html, /<link rel="canonical" href="https:\/\/s1r1us\.ai\/faq\/" \/>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.doesNotMatch(html, /™|®/);
});

test("Global Uprisings money and surveillance FAQ: hero image, AFP blockquote, 5 story links, page link", () => {
  const sec = html.match(/<section class="faq-item" id="global-uprisings-money-surveillance"[\s\S]*?<\/section>/)[0];
  assert.match(sec, /<h2[^>]*>What are the Global Uprisings over financial inequality and surveillance\?<\/h2>/);
  assert.ok(sec.includes('src="/images/captains-save-the-constitution.jpg"'));
  assert.match(sec, /<blockquote class="faq-quote"[\s\S]*India detains &#x27;cockroach&#x27; movement leaders in bid to thwart election protest[\s\S]*Arunabh SAIKIA[\s\S]*<\/blockquote>/);
  assert.equal([...sec.match(/<ul class="faq-news-links">[\s\S]*?<\/ul>/)[0].matchAll(/<li>/g)].length, 5);
  assert.ok(sec.includes('href="/global-uprisings/#money-and-surveillance"'));
  assert.doesNotMatch(sec, /Broken Soft|Mo FuNky|\b(first|second|third|fourth|fifth|sixth)\b/i);
});

const CRYPTO_ID = "does-s1r1us-ai-accept-crypto";
const cryptoSection = () => {
  const m = html.match(/<section class="faq-item" id="does-s1r1us-ai-accept-crypto"[\s\S]*?<\/section>/);
  assert.ok(m, "FAQ #6 Does S1R1US.ai Accept Crypto? section present");
  return m[0];
};

test("FAQ #6 Does S1R1US.ai Accept Crypto? links the official receive addresses at /f33d/#donate", () => {
  const sec = cryptoSection();
  assert.ok(sec.includes('<a href="/f33d/#donate">'), "FAQ #6 keeps the /f33d/#donate link to the official receive addresses");
  const f33d = readFileSync(new URL("../front-door-static/f33d/index.html", import.meta.url), "utf8");
  assert.match(f33d, /\sid="donate"/, "f33d page has the id=\"donate\" anchor");
});

test("FAQ #6 Does S1R1US.ai Accept Crypto? hero keeps its alt text, 1200x630 size and three srcset files", () => {
  const sec = cryptoSection();
  const base = "/images/faq/does-s1r1us-ai-accept-crypto-stablecoins-dnssec-verified-gameplay-tokens-hero";
  const img = sec.match(/<img\b[^>]*>/);
  assert.ok(img, "FAQ #6 hero img present");
  // Plain string lookup (no RegExp built from a variable): finds the attribute inside one tag.
  const attr = (tag, name) => {
    const key = ` ${name}="`;
    const at = tag.indexOf(key);
    if (at < 0) return undefined;
    const start = at + key.length;
    const end = tag.indexOf('"', start);
    return end < 0 ? undefined : tag.slice(start, end);
  };
  assert.equal(attr(img[0], "alt"), "Does S1R1US.ai accept crypto hero art: stablecoin discs, a verified shield and gold gameplay tokens on matrix rain.");
  assert.equal(attr(img[0], "width"), "1200");
  assert.equal(attr(img[0], "height"), "630");
  assert.equal(attr(img[0], "src"), `${base}.jpg`);
  const source = sec.match(/<source\b[^>]*>/);
  assert.ok(source, "FAQ #6 hero picture source present");
  assert.equal(attr(source[0], "width"), "1200");
  assert.equal(attr(source[0], "height"), "630");
  assert.equal(attr(source[0], "srcset"), `${base}-480.webp 480w, ${base}-960.webp 960w, ${base}.webp 1200w`);
  for (const f of [`${base}.jpg`, `${base}-480.webp`, `${base}-960.webp`, `${base}.webp`]) {
    assert.ok(existsSync(new URL(`../front-door-static${f}`, import.meta.url)), `${f} exists`);
  }
});

test("every static FAQ FAQPage JSON-LD answer equals its own visible answer (Does S1R1US.ai Accept Crypto? included)", async () => {
  const { faqVisibleAnswer } = await import("./lib/faq-visible-answer.mjs");
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const nodes = blocks.flatMap((b) => b["@graph"] ?? [b]);
  const faq = nodes.find((n) => n["@type"] === "FAQPage");
  const qs = faq.mainEntity;
  // Two older answers carry visible link rows / report lists that their JSON-LD summarizes; they predate this check.
  const summarized = new Set(["steve-jobs-hindu-akashic", "global-uprisings-money-surveillance"]);
  let equal = 0;
  let crypto = false;
  for (const q of qs) {
    const id = String(q.url || "").split("#")[1];
    if (summarized.has(id)) continue;
    const a = Array.isArray(q.acceptedAnswer) ? q.acceptedAnswer[0] : q.acceptedAnswer;
    const ld = (a?.text || "").replace(/\s+/g, " ").trim();
    const { text: vis, how } = faqVisibleAnswer(html, q, qs);
    assert.equal(vis, ld, `FAQ answer is not equal to its visible text: ${q.name} (${how})`);
    if (id === CRYPTO_ID) crypto = true;
    equal++;
  }
  assert.ok(crypto, "Does S1R1US.ai Accept Crypto? answer checked");
  assert.equal(equal, qs.length - summarized.size);
});


test("FAQ #6 Does S1R1US.ai Accept Crypto? says a subscription is not for a token, matching the live 7-B0T subscription FAQ", () => {
  const sec = cryptoSection();
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const faq = blocks.flatMap((b) => b["@graph"] ?? [b]).find((n) => n["@type"] === "FAQPage");
  const ld = faq.mainEntity.find((q) => String(q.url || "").endsWith("#does-s1r1us-ai-accept-crypto")).acceptedAnswer.text;
  const nav = readFileSync(new URL("../src/lib/desk/public-nav.ts", import.meta.url), "utf8");
  const at = nav.indexOf('id: "does-s1r1us-ai-accept-crypto",');
  assert.ok(at > 0, "FAQ_ITEMS entry present");
  const item = nav.slice(at, nav.indexOf("\n  },", at));
  const line = "A subscription is for faster access, not for a share of bitcoin and not for a token.";
  for (const [label, text] of [["visible FAQ #6", sec], ["FAQ #6 JSON-LD", ld], ["FAQ_ITEMS", item]]) {
    assert.ok(text.includes(line), `${label} carries the not-for-a-token subscription line`);
    assert.doesNotMatch(text, /10,000 free S1R1U\$|subscribes gets|Subscription benefit/, `${label} promises no subscription token reward`);
  }
  // Scoped to the 7-B0T subscription answer itself (visible section and its JSON-LD question),
  // so FAQ #6's own copy of the phrase cannot keep this check green if the 7-B0T answer changes.
  const phrase = "not for a share of bitcoin and not for a token.";
  const bot7 = html.match(/<section class="faq-item" id="bot7-saas"[\s\S]*?<\/section>/);
  assert.ok(bot7, "live 7-B0T subscription FAQ section present");
  assert.ok(bot7[0].includes(phrase), "live 7-B0T subscription FAQ keeps its not-for-a-token wording");
  const bot7Ld = faq.mainEntity.find((q) => String(q.url || "").endsWith("#bot7-saas"));
  assert.ok(bot7Ld, "live 7-B0T subscription FAQ JSON-LD question present");
  assert.ok(String(bot7Ld.acceptedAnswer.text).includes(phrase), "live 7-B0T subscription FAQ JSON-LD keeps its not-for-a-token wording");
});
