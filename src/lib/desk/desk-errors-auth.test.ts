import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServerEntry, getResponseStatus, setResponseHeader, setResponseStatus } from "@tanstack/react-start/server";
import { loadDeskErrorsForAdmin } from "./desk-errors.server.ts";
import { systemTokenOnly } from "./auth-guards.ts";

const rpc = readFileSync(new URL("./desk-rpc.ts", import.meta.url), "utf8");
const loaderSrc = readFileSync(new URL("./desk-errors.server.ts", import.meta.url), "utf8");
const ui = readFileSync(new URL("../../components/desk-error-log.tsx", import.meta.url), "utf8");
const morning = readFileSync(new URL("../../components/morning-report-pdf.tsx", import.meta.url), "utf8");
const hardening = readFileSync(new URL("./auth-hardening.test.ts", import.meta.url), "utf8");

/** Same rule and 401 side effect as admin-gate.server requireAdminData, without loading the access-server graph. */
async function requireAdminData(token: string | undefined): Promise<boolean> {
  const ok = await systemTokenOnly(token, async () => false);
  setResponseHeader("cache-control", "private, no-store");
  if (!ok) setResponseStatus(401);
  return ok;
}

function fnBody(src: string, name: string): string {
  const start = src.indexOf(`export const ${name} = createServerFn`);
  assert.ok(start >= 0, `${name} missing`);
  const next = src.indexOf("\nexport const ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe("fetchDeskErrors requires a system-admin token", () => {
  const body = fnBody(rpc, "fetchDeskErrors");
  const loader = loaderSrc;

  it("is a POST with optionalXSession and requireAdminData before any file read", () => {
    assert.match(body, /method:\s*"POST"/);
    assert.match(body, /\.middleware\(\[optionalXSession\]\)/);
    assert.match(body, /loadDeskErrorsForAdmin\(data\.token\)/);
    const authAt = loader.indexOf("requireAdminData");
    const readAt = loader.indexOf("readDeskFile");
    const listAt = loader.indexOf("listDeskErrors");
    assert.ok(authAt >= 0, "requireAdminData is called");
    assert.ok(readAt > authAt, "files are read only after the admin check");
    assert.ok(listAt > authAt, "the error ring is returned only after the admin check");
    assert.match(loader, /if \(!\(await requireAdminData\(token\)\)\) return \{ ok: false as const, errors: \[\] \}/);
  });

  it("returns no records when the admin check fails, and the list only on success", () => {
    assert.match(loader, /ok: false as const, errors: \[\]/);
    assert.match(loader, /ok: true as const, errors: listDeskErrors\(\)/);
  });

  it("admin clients pass the signed-in token and never call the function bare", () => {
    assert.match(ui, /fetchDeskErrors\(\{ data: \{ token \} \}\)/);
    assert.match(ui, /useOperator\(\(s\) => s\.token\)/);
    assert.equal(ui.includes("fetchDeskErrors()"), false);
    assert.equal(morning.includes("fetchDeskErrors()"), false);
    assert.match(morning, /fetchDeskErrors\(\{ data: \{ token \} \}\)/);
  });

  it("is no longer listed as a reviewed public read", () => {
    assert.doesNotMatch(hardening, /fetchDeskErrors:\s*"public error list read"/);
  });
});

async function driveDeskErrors(token: string | undefined, readDeskFile: (path: string) => string) {
  const entry = createServerEntry({
    fetch: async () => {
      const result = await loadDeskErrorsForAdmin(token, { requireAdminData, readDeskFile });
      const status = getResponseStatus() ?? 200;
      return Response.json(result, { status });
    },
  });
  const res = await entry.fetch(new Request("http://127.0.0.1/desk-errors", { method: "POST" }));
  const body = (await res.json()) as { ok: boolean; errors: unknown[] };
  return { status: res.status, body };
}

describe("fetchDeskErrors handler refuses non-admins without reading desk-state files", () => {
  it("returns 401 and does not read desk-state files when no credential is supplied", async () => {
    const reads: string[] = [];
    const { status, body } = await driveDeskErrors(undefined, (path) => {
      reads.push(path);
      return "{}";
    });
    assert.equal(status, 401);
    assert.equal(body.ok, false);
    assert.deepEqual(body.errors, []);
    assert.deepEqual(reads, [], "desk-state files must not be read");
  });

  it("returns 401 and does not read desk-state files for a wrong or non-admin token", async () => {
    for (const token of ["", "not-an-admin-token", "copy-admin-placeholder"]) {
      const reads: string[] = [];
      const { status, body } = await driveDeskErrors(token, (path) => {
        reads.push(path);
        return "{}";
      });
      assert.equal(status, 401, token);
      assert.equal(body.ok, false, token);
      assert.deepEqual(body.errors, [], token);
      assert.deepEqual(reads, [], token);
    }
  });

  it("fails this test if desk-state files are read before the admin check", async () => {
    const officialAssertion = async (run: (readDeskFile: (path: string) => string) => Promise<void>) => {
      const reads: string[] = [];
      await run((path) => {
        reads.push(path);
        return "{}";
      });
      assert.deepEqual(reads, [], "desk-state files must not be read");
    };
    await officialAssertion(async (readDeskFile) => {
      await driveDeskErrors("", readDeskFile);
    });
    await assert.rejects(
      () =>
        officialAssertion(async (readDeskFile) => {
          // Mutant: read desk-state first, then run the admin check (Quality M11b).
          readDeskFile("desk-errors.json");
          await driveDeskErrors("", readDeskFile);
        }),
      /desk-state files must not be read/,
    );
  });
});
