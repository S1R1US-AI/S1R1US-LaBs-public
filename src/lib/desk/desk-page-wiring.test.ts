import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type { BtcHolder, DeskSnapshot, FreeDataTape, FreeSourceStamp } from "./types.ts";

// The page component and the browser tape client load here the way the app build loads them:
// the "@/" alias and missing extensions resolve, and .tsx files are compiled to plain JS.
// Two pieces are swapped for small stand-ins: the page frame (it pulls in sign-in and routing),
// and the server call the tape client makes (answered from a queue below).
const SRC = fileURLToPath(new URL("../../", import.meta.url));
const registerHooks = (nodeModule as { registerHooks?: (h: unknown) => unknown }).registerHooks;
assert.equal(typeof registerHooks, "function", "needs a Node that has module.registerHooks (22.15+)");
function withExt(base: string): string | null {
  for (const e of ["", ".ts", ".tsx", "/index.ts"]) if (/\.tsx?$/.test(base + e) && existsSync(base + e)) return base + e;
  return null;
}
const FRAME_STUB =
  "data:text/javascript," +
  encodeURIComponent('import { createElement } from "react"; export function Panel(p) { return createElement("section", null, p.title, p.children); }');
const RPC_STUB =
  "data:text/javascript," +
  encodeURIComponent("export const fetchDesk = async () => globalThis.__deskReplies.shift(); export const rebuildDesk = fetchDesk;");
registerHooks!({
  resolve(spec: string, ctx: { parentURL?: string }, next: (s: string, c: unknown) => unknown) {
    if (spec === "@/components/shell") return { url: FRAME_STUB, shortCircuit: true };
    if (spec === "./desk-rpc" && ctx.parentURL?.endsWith("/tape-client.ts")) return { url: RPC_STUB, shortCircuit: true };
    if (ctx.parentURL?.startsWith("data:")) return next(spec, { ...ctx, parentURL: import.meta.url });
    let hit: string | null = null;
    if (spec.startsWith("@/")) hit = withExt(SRC + spec.slice(2));
    else if (/^\.\.?\//.test(spec) && ctx.parentURL?.startsWith("file:")) hit = withExt(fileURLToPath(new URL(spec, ctx.parentURL)));
    return next(hit ? pathToFileURL(hit).href : spec, ctx);
  },
  load(url: string, ctx: unknown, next: (u: string, c: unknown) => unknown) {
    if (!url.startsWith("file:") || !url.endsWith(".tsx")) return next(url, ctx);
    const out = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  },
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { MacroTape } = await import("../../components/macro-tape.tsx");
const { debtTile } = await import("./free-sources.ts");
const { deskInternals } = await import("./sources.ts");
const { subscribeDeskTape, pullDeskTape } = await import("./tape-client.ts");

const DEBT = { totalUsd: 40690769638849.95, publicUsd: null, intragovUsd: null, asOf: "2026-11-18" };
const stamp = (over: Partial<FreeSourceStamp> = {}): FreeSourceStamp => ({
  id: "fiscal", source: "s", sourceUrl: "u", asOf: "2026-11-18", ok: true, stale: false, note: "", ...over,
});
const free = (over: Partial<FreeDataTape> = {}): FreeDataTape => ({
  debt: DEBT, strategyLedger: null, cmc: [], cmcBtcGapPct: null, stamps: [stamp()], ...over,
});
const page = (fd: FreeDataTape | undefined) =>
  renderToStaticMarkup(createElement(MacroTape, { snap: { ...deskInternals.skeletonSnapshot(), freeData: fd } }));
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

test("the rates panel shows the debt tile exactly as the tested helper describes it", () => {
  const origWarn = console.warn;
  console.warn = () => undefined; // charts have no size outside a browser and say so
  try {
    for (const fd of [free(), free({ stamps: [stamp({ ok: false, stale: true })] }), free({ stamps: [] })]) {
      const tile = debtTile(fd)!;
      const html = page(fd);
      assert.ok(html.includes(">" + escape(tile.label) + "<"), "label: " + tile.label);
      assert.ok(html.includes(">" + escape(tile.value) + "<"), "value: " + tile.value);
      assert.ok(html.includes(">" + escape(tile.hint) + "<"), "hint: " + tile.hint);
      // Compared as plain text, with no pattern built from the value: the element holding the value carries the tone class.
      const at = html.indexOf(">" + escape(tile.value) + "<");
      assert.ok(at >= 0, "value: " + tile.value);
      const tag = html.slice(html.lastIndexOf("<", at), at);
      const clsAt = tag.indexOf(` class="`);
      const cls = clsAt < 0 ? "" : tag.slice(clsAt + 8, tag.indexOf(`"`, clsAt + 8));
      assert.ok(cls.split(" ").includes(tile.tone), "tone " + tile.tone + " on " + tag);
    }
    const fresh = page(free());
    assert.ok(fresh.includes(">$40.69T<") && fresh.includes("text-y30"), "a fresh reading reads yellow");
    assert.ok(!fresh.includes("Stale: not refreshed"));
    const stale = page(free({ stamps: [stamp({ ok: false, stale: true })] }));
    assert.ok(stale.includes("U.S. debt (total public) · stale") && stale.includes("Stale: not refreshed"), "a failed refresh reads stale");
    assert.ok(!page(undefined).includes("U.S. debt"), "no tile without a reading");
    assert.ok(!page(free({ debt: null })).includes("U.S. debt"));
  } finally {
    console.warn = origWarn;
  }
});

test("the browser tape client passes on every changed tape, and only changed ones", async () => {
  const replies: DeskSnapshot[] = [];
  (globalThis as { __deskReplies?: DeskSnapshot[] }).__deskReplies = replies;
  const seen: (DeskSnapshot | null)[] = [];
  const stop = subscribeDeskTape((s) => seen.push(s));
  const pull = async (s: DeskSnapshot) => {
    replies.push(s);
    await pullDeskTape();
  };
  const a = deskInternals.skeletonSnapshot();
  await pull(a);
  assert.equal(seen.length, 1, "the first tape is passed on");
  await pull(structuredClone(a));
  assert.equal(seen.length, 1, "a tape that changes nothing is not passed on");
  const b: DeskSnapshot = { ...structuredClone(a), btc: { ...a.btc, price: (a.btc.price ?? 90_000) + 1 } };
  await pull(b);
  assert.equal(seen.length, 2, "a new price is passed on after the client already holds a tape");
  assert.equal(seen[1]!.btc.price, b.btc.price);
  const holder: BtcHolder = { rank: 1, name: "Big Fund", btc: 900_000, usd: null, sharePct: null, country: "US", held: "ETF", url: "https://example.com/fund" };
  const c: DeskSnapshot = { ...structuredClone(b), holders: { ...b.holders, holders: [...b.holders.holders, holder] } };
  await pull(c);
  assert.equal(seen.length, 3, "a tape with one more holdings row is passed on");
  assert.equal(seen[2]!.holders.holders.length, b.holders.holders.length + 1);
  stop();
  await pull({ ...structuredClone(c), btc: { ...c.btc, price: (c.btc.price ?? 0) + 5 } });
  assert.equal(seen.length, 3, "nothing reaches a listener after it stops");
});
