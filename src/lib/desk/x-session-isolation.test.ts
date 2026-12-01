import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServerEntry } from "@tanstack/react-start/server";
import { applyOptionalXSession } from "./x-session.ts";
import { assertSameSiteRequest } from "../auth/isolation.server.ts";

const session = readFileSync(new URL("./x-session.ts", import.meta.url), "utf8");
const access = readFileSync(new URL("./access.ts", import.meta.url), "utf8");

function fnBody(src: string, name: string): string {
  const start = src.indexOf(`export const ${name} = createServerFn`);
  assert.ok(start >= 0, `${name} missing`);
  const next = src.indexOf("\nexport const ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe("optionalXSession rejects scripted sibling-origin requests", () => {
  it("calls assertSameSiteRequest in the server branch before resolving the session", () => {
    const applyAt = session.indexOf("export async function applyOptionalXSession");
    const serverAt = session.indexOf(".server(");
    const assertAt = session.indexOf("assertSite()");
    const userAt = session.indexOf("await loadUser(");
    assert.ok(applyAt >= 0, "applyOptionalXSession is exported");
    assert.ok(serverAt > applyAt, "the middleware server hook calls applyOptionalXSession");
    assert.match(session, /applyOptionalXSession\(context as OptionalXSessionContext, next\)/);
    assert.ok(assertAt > applyAt && assertAt < serverAt, "the same-site check runs in applyOptionalXSession");
    assert.ok(userAt > assertAt && userAt < serverAt, "the session is resolved only after the same-site check");
    assert.match(session, /@\/lib\/auth\/isolation\.server/);
  });

  it("does not import isolation.server at module scope, so the browser bundle stays clean", () => {
    const head = session.slice(0, session.indexOf("export async function applyOptionalXSession"));
    assert.doesNotMatch(head, /isolation\.server/);
    assert.doesNotMatch(head, /assertSameSiteRequest/);
    assert.doesNotMatch(head, /verify\.server/);
  });

  it("signInDesk, requestAdminReset and claimCopyAdmin use optionalXSession", () => {
    for (const name of ["signInDesk", "requestAdminReset", "claimCopyAdmin"]) {
      const body = fnBody(access, name);
      assert.match(body, /method:\s*"POST"/, `${name} is a POST`);
      assert.match(body, /\.middleware\(\[optionalXSession\]\)/, `${name} uses optionalXSession`);
    }
  });
});

const stubs = {
  getSessionUser: async () => ({ id: "session-user" }),
  runWithBearer: async <R>(_bearer: string | undefined, fn: () => R | Promise<R>): Promise<R> => fn(),
};

describe("optionalXSession handler rejects scripted cross-site requests", () => {
  it("returns 403 for a scripted cross-site request and does not resolve the session", async () => {
    let sessionLoaded = 0;
    let nextCalled = 0;
    const entry = createServerEntry({
      fetch: async () => {
        const context = await applyOptionalXSession(
          { bearerToken: undefined },
          async ({ context: ctx }) => {
            nextCalled += 1;
            return ctx;
          },
          {
            assertSameSiteRequest,
            getSessionUser: async () => {
              sessionLoaded += 1;
              return { id: "session-user" };
            },
            runWithBearer: stubs.runWithBearer,
          },
        );
        return Response.json({ ok: true, context });
      },
    });
    const blocked = await entry.fetch(
      new Request("http://127.0.0.1/session", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      }),
    );
    assert.equal(blocked.status, 403);
    assert.equal(sessionLoaded, 0, "getSessionUser must not run after a cross-site block");
    assert.equal(nextCalled, 0, "the rest of the middleware must not run");
  });

  it("passes a same-origin request through after the check", async () => {
    let sessionLoaded = 0;
    const entry = createServerEntry({
      fetch: async () => {
        const context = await applyOptionalXSession(
          { bearerToken: "preview-bearer" },
          async ({ context: ctx }) => ctx,
          {
            assertSameSiteRequest,
            getSessionUser: async () => {
              sessionLoaded += 1;
              return { id: "session-user" };
            },
            runWithBearer: stubs.runWithBearer,
          },
        );
        return Response.json({ ok: true, xUserId: context.xUserId });
      },
    });
    const res = await entry.fetch(
      new Request("http://127.0.0.1/session", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(sessionLoaded, 1);
    const body = (await res.json()) as { ok: boolean; xUserId: string | null };
    assert.equal(body.ok, true);
    assert.equal(body.xUserId, "session-user");
  });

  it("fails this test if the same-site check is swallowed", async () => {
    const swallowed = () => {
      try {
        assertSameSiteRequest();
      } catch {
        /* Quality M7 */
      }
    };
    const officialAssertion = async (assertSite: () => void) => {
      const entry = createServerEntry({
        fetch: async () => {
          await applyOptionalXSession(
            { bearerToken: undefined },
            async ({ context }) => context,
            { assertSameSiteRequest: assertSite, ...stubs },
          );
          return new Response("ok");
        },
      });
      const res = await entry.fetch(
        new Request("http://127.0.0.1/session", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site" },
        }),
      );
      assert.equal(res.status, 403, "a scripted cross-site request must be 403");
    };
    await officialAssertion(assertSameSiteRequest);
    await assert.rejects(() => officialAssertion(swallowed), /must be 403/);
  });
});
