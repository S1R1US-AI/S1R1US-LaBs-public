import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { blockedPublicMorningPath, deniedPublicMorningResponse, MORNING_PUBLIC_DENY_CACHE } from "./morning-lib-public.ts";
import { attachMorningLibDeny } from "./morning-lib-deny-attach.ts";

const middleware = readFileSync(new URL("../../../server/middleware/morning-lib-deny.ts", import.meta.url), "utf8");
const plugin = readFileSync(new URL("../../../server/plugins/00-morning-lib-deny.ts", import.meta.url), "utf8");
const viteConfig = readFileSync(new URL("../../../vite.config.ts", import.meta.url), "utf8");

describe("static morning-report paths are denied", () => {
  it("blocks the archive prefix, the live PDF and the live page rasters", () => {
    const blocked = [
      "/morning-lib/2026-12-01.pdf",
      "/morning-lib/2026-12-01-1.jpg",
      "/morning-lib/",
      "/morning-lib",
      "/S1R1US-Morning-Report.pdf",
      "/s1r1us-morning-report.pdf",
      "/morning-report-1.jpg",
      "/morning-report-8.jpeg",
      "/morning-lib/%32%30%32%36-12-01.pdf",
      "/public/../morning-lib/2026-12-01.pdf",
      "/morning-lib/foo/../../S1R1US-Morning-Report.pdf",
      "/morning-lib//2026-12-01.pdf",
      "/S1R1US-Morning-Report.pdf.gz",
      "/S1R1US-Morning-Report.pdf.br",
      "/s1r1us-morning-report.pdf.GZ",
      "/morning-report-1.jpg.gz",
      "/morning-report-8.jpeg.br",
      "/S1R1US-Morning-Report.pdf;foo=bar",
      "/morning-report-1.jpg;session=1",
      "/S1R1US-Morning-Report.pdf.",
      "/morning-report-1.jpg.",
      "/S1R1US-Morning-Report.pdf%20",
      "/morning-report-1.jpg%20",
      "/S1R1US-Morning-Report.pdf.gz.",
      "/morning-report-1.jpg;session=1%20",
      "/foo/S1R1US-Morning-Report.pdf",
      "/assets/S1R1US-Morning-Report.pdf",
      "/assets/images/morning-report-1.jpg",
      "/S1R1US-Morning-Report.pdf.map",
      "/S1R1US-Morning-Report.pdf.bak",
      "/foo/S1R1US-Morning-Report.pdf.map",
      "/assets/morning-report-2.jpeg.bak",
      "/S1R1US-Morning-Report.pdf.gz.map",
    ];
    for (const path of blocked) {
      assert.equal(blockedPublicMorningPath(path), true, path);
    }
  });

  it("does not block unrelated public files or the authenticated routes", () => {
    const allowed = [
      "/morning-pdf/2026-12-01",
      "/morning-thumb/2026-12-01/1",
      "/og.jpg",
      "/favicon.ico",
      "/llms.txt",
      "/assets/styles.css.map",
      "/brand.txt.bak",
    ];
    for (const path of allowed) {
      assert.equal(blockedPublicMorningPath(path), false, path);
    }
  });

  it("answers 404 with private, no-store and does not confirm that a file exists", () => {
    const res = deniedPublicMorningResponse();
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), MORNING_PUBLIC_DENY_CACHE);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  it("the Nitro middleware calls the helper before continuing", () => {
    assert.match(middleware, /blockedPublicMorningPath\(event\.url\.pathname\)/);
    assert.match(middleware, /deniedPublicMorningResponse\(\)/);
    const denyAt = middleware.indexOf("blockedPublicMorningPath");
    const nextAt = middleware.indexOf("return next()");
    assert.ok(denyAt >= 0 && nextAt > denyAt, "deny runs before next()");
  });

  it("a Nitro plugin unshifts the deny ahead of serveStatic", () => {
    assert.match(plugin, /definePlugin/);
    assert.match(plugin, /attachMorningLibDeny\(/);
    assert.match(plugin, /morning-lib-deny-attach/);
    assert.match(plugin, /from "\.\.\/middleware\/morning-lib-deny"/);
    assert.doesNotMatch(plugin, /if \(!Array\.isArray\(stack\)\) return/);
  });

  it("fails closed at boot if the h3 middleware hook is missing", () => {
    const deny = () => "deny";
    assert.throws(() => attachMorningLibDeny(undefined, deny), /~middleware hook is missing/);
    assert.throws(() => attachMorningLibDeny(null, deny), /~middleware hook is missing/);
    assert.throws(() => attachMorningLibDeny({}, deny), /~middleware hook is missing/);
    assert.throws(
      () => attachMorningLibDeny({ "~middleware": "nope" }, deny),
      /~middleware hook is missing/,
    );
    const stack: unknown[] = ["static"];
    const attached = attachMorningLibDeny({ "~middleware": stack }, deny);
    assert.equal(attached[0], deny);
    assert.equal(stack[0], deny);
    assert.equal(stack[1], "static");
    attachMorningLibDeny({ "~middleware": stack }, deny);
    assert.equal(stack.length, 2, "does not unshift twice when already first");
  });

  it("Vite dev registers the deny immediately, before internal static middleware", () => {
    assert.match(viteConfig, /function morningLibDenyDevPlugin\(\)/);
    assert.match(viteConfig, /morningLibDenyDevPlugin\(\),/);
    assert.match(viteConfig, /blockedPublicMorningPath\(pathOnly\)/);
    const fnAt = viteConfig.indexOf("function morningLibDenyDevPlugin");
    const hookAt = viteConfig.indexOf("configureServer(server)", fnAt);
    const useAt = viteConfig.indexOf("server.middlewares.use(", hookAt);
    const returnAt = viteConfig.indexOf("return {", fnAt);
    assert.ok(fnAt >= 0 && hookAt > fnAt && useAt > hookAt, "configureServer registers middleware");
    assert.ok(returnAt === -1 || useAt < viteConfig.indexOf("};", hookAt), "middleware is not registered from a returned post-hook");
    const body = viteConfig.slice(hookAt, hookAt + 800);
    assert.doesNotMatch(body, /return \([\s\S]*configureServer|[\s\S]*=>[\s\S]*middlewares\.use/);
    assert.doesNotMatch(viteConfig.slice(fnAt, fnAt + 900), /return \(\s*\)[\s\S]{0,80}server\.middlewares\.use/);
  });

  it("the Nitro public-asset copy ignores morning leftovers under public/", () => {
    assert.match(viteConfig, /dir:\s*"public"/);
    assert.match(viteConfig, /"\*\*\/morning-lib\/\*\*"/);
    assert.match(viteConfig, /"\*\*\/S1R1US-Morning-Report\.pdf"/);
    assert.match(viteConfig, /"\*\*\/S1R1US-Morning-Report\.pdf\.gz"/);
    assert.match(viteConfig, /"\*\*\/S1R1US-Morning-Report\.pdf\.br"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpg"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpg\.gz"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpg\.br"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpeg\.gz"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpeg\.br"/);
    assert.match(viteConfig, /"\*\*\/S1R1US-Morning-Report\.pdf\.map"/);
    assert.match(viteConfig, /"\*\*\/S1R1US-Morning-Report\.pdf\.bak"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpg\.map"/);
    assert.match(viteConfig, /"\*\*\/morning-report-\*\.jpg\.bak"/);
  });
});
