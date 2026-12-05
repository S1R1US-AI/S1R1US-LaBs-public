import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, ".output/server/index.mjs");
const INJECTED = join(ROOT, ".output/server/index.morning-static-deny-test.mjs");
const PUBLIC_DIR = join(ROOT, ".output/public");
const PDF = Buffer.from("%PDF-1.4 planted-morning-report test file\n%%EOF\n");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x70, 0x6c, 0x61, 0x6e, 0x74, 0x65, 0x64, 0x2d, 0x67, 0x7a]);
const BROTLI = Buffer.from("planted-br-sibling");
const CONTROL = "planted-static-control\n";
const PLANTED = {
  "/S1R1US-Morning-Report.pdf": { file: join(PUBLIC_DIR, "S1R1US-Morning-Report.pdf"), body: PDF, type: "application/pdf" },
  "/S1R1US-Morning-Report.pdf.gz": {
    file: join(PUBLIC_DIR, "S1R1US-Morning-Report.pdf.gz"),
    body: GZIP,
    type: "application/pdf",
    encoding: "gzip",
  },
  "/S1R1US-Morning-Report.pdf.br": {
    file: join(PUBLIC_DIR, "S1R1US-Morning-Report.pdf.br"),
    body: BROTLI,
    type: "application/pdf",
    encoding: "br",
  },
  "/morning-report-1.jpg": { file: join(PUBLIC_DIR, "morning-report-1.jpg"), body: JPEG, type: "image/jpeg" },
  "/morning-report-1.jpg.gz": {
    file: join(PUBLIC_DIR, "morning-report-1.jpg.gz"),
    body: GZIP,
    type: "image/jpeg",
    encoding: "gzip",
  },
  "/morning-report-1.jpg.br": {
    file: join(PUBLIC_DIR, "morning-report-1.jpg.br"),
    body: BROTLI,
    type: "image/jpeg",
    encoding: "br",
  },
  "/morning-lib/2026-12-01.pdf": {
    file: join(PUBLIC_DIR, "morning-lib", "2026-12-01.pdf"),
    body: PDF,
    type: "application/pdf",
  },
  "/foo/S1R1US-Morning-Report.pdf": {
    file: join(PUBLIC_DIR, "foo", "S1R1US-Morning-Report.pdf"),
    body: PDF,
    type: "application/pdf",
  },
  "/assets/S1R1US-Morning-Report.pdf": {
    file: join(PUBLIC_DIR, "assets", "S1R1US-Morning-Report.pdf"),
    body: PDF,
    type: "application/pdf",
  },
  "/S1R1US-Morning-Report.pdf.map": {
    file: join(PUBLIC_DIR, "S1R1US-Morning-Report.pdf.map"),
    body: Buffer.from("planted-map-sibling"),
    type: "application/json",
  },
  "/S1R1US-Morning-Report.pdf.bak": {
    file: join(PUBLIC_DIR, "S1R1US-Morning-Report.pdf.bak"),
    body: Buffer.from("planted-bak-sibling"),
    type: "application/octet-stream",
  },
  "/__planted-static-deny-control.txt": {
    file: join(PUBLIC_DIR, "__planted-static-deny-control.txt"),
    body: Buffer.from(CONTROL),
    type: "text/plain; charset=utf-8",
  },
};

let child = null;
let origin = "";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on("error", reject);
  });
}

function injectManifest(src, dest) {
  const code = readFileSync(src, "utf8");
  const marker = "function getAsset(id) {";
  const at = code.indexOf(marker);
  if (at < 0) throw new Error("built server is missing getAsset; cannot plant static entries");
  const lines = ["\n"];
  for (const [url, meta] of Object.entries(PLANTED)) {
    const rel = `../public${url}`;
    const encoding = meta.encoding ? ` encoding: ${JSON.stringify(meta.encoding)},` : "";
    lines.push(
      `public_assets_data_default[${JSON.stringify(url)}] = { type: ${JSON.stringify(meta.type)},${encoding} etag: "planted", mtime: "2026-12-01T00:00:00.000Z", size: ${meta.body.length}, path: ${JSON.stringify(rel)} };`,
    );
  }
  lines.push("");
  writeFileSync(dest, code.slice(0, at) + lines.join("\n") + code.slice(at));
}

function plantFiles() {
  mkdirSync(join(PUBLIC_DIR, "morning-lib"), { recursive: true });
  mkdirSync(join(PUBLIC_DIR, "foo"), { recursive: true });
  mkdirSync(join(PUBLIC_DIR, "assets"), { recursive: true });
  for (const meta of Object.values(PLANTED)) writeFileSync(meta.file, meta.body);
}

function cleanupFiles() {
  for (const meta of Object.values(PLANTED)) {
    try {
      rmSync(meta.file, { force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    rmSync(INJECTED, { force: true });
  } catch {
    /* ignore */
  }
}

async function waitForHttp(url, ms) {
  const start = Date.now();
  let last = new Error("not tried");
  while (Date.now() - start < ms) {
    try {
      return await fetch(url, { redirect: "manual" });
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`built server did not become ready: ${last && last.message}`);
}

async function startInjectedServer() {
  const port = await getFreePort();
  const logs = [];
  child = spawn(process.execPath, [INJECTED], {
    cwd: ROOT,
    env: {
      ...process.env,
      NITRO_PORT: String(port),
      PORT: String(port),
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const onLog = (buf) => {
    logs.push(buf.toString());
  };
  child.stdout.on("data", onLog);
  child.stderr.on("data", onLog);
  const exit = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal, logs: logs.join("") }));
  });
  try {
    await waitForHttp(`http://127.0.0.1:${port}/llms.txt`, 45_000);
  } catch (err) {
    const ended = await Promise.race([
      exit,
      new Promise((resolve) => setTimeout(() => resolve(null), 50)),
    ]);
    const detail = ended && ended.logs ? ended.logs.slice(-2000) : String(err);
    throw new Error(`failed to start built server: ${detail}`);
  }
  return { port, exit, logs };
}

async function stopServer() {
  if (!child || child.killed) return;
  const proc = child;
  child = null;
  proc.kill("SIGTERM");
  const t = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, 3000);
  await new Promise((resolve) => proc.once("exit", resolve));
  clearTimeout(t);
}

async function assertDenied(path) {
  const res = await fetch(`${origin}${path}`, { redirect: "manual" });
  const body = Buffer.from(await res.arrayBuffer());
  const text = body.toString("utf8");
  assert.equal(res.status, 404, `${path} status ${res.status}`);
  assert.equal(res.headers.get("cache-control"), "private, no-store", path);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
  assert.equal(body.includes(Buffer.from("%PDF")), false, `${path} must not return the planted PDF`);
  assert.equal(body[0] === 0xff && body[1] === 0xd8, false, `${path} must not return the planted JPEG`);
  assert.equal(body[0] === 0x1f && body[1] === 0x8b, false, `${path} must not return the planted gzip`);
  assert.equal(text.includes("planted-br-sibling"), false, `${path} must not return the planted br body`);
  assert.equal(text.includes("planted-map-sibling"), false, `${path} must not return the planted map body`);
  assert.equal(text.includes("planted-bak-sibling"), false, `${path} must not return the planted bak body`);
  assert.equal(text, "not found", path);
}

before(async () => {
  assert.ok(existsSync(SERVER), "npm run build:do must run before this test");
  assert.ok(existsSync(PUBLIC_DIR), "build output public dir is missing");
  cleanupFiles();
  plantFiles();
  injectManifest(SERVER, INJECTED);
  const { port } = await startInjectedServer();
  origin = `http://127.0.0.1:${port}`;
});

after(async () => {
  await stopServer();
  cleanupFiles();
});

describe("built server denies planted morning files that static would otherwise serve", { timeout: 90_000 }, () => {
  it("returns 404 for planted morning URLs and 200 for a planted control file", async () => {
    const control = await fetch(`${origin}/__planted-static-deny-control.txt`, { redirect: "manual" });
    assert.equal(control.status, 200, "planted control must be served so the deny is tested against real static");
    assert.equal(await control.text(), CONTROL);

    const existing = await fetch(`${origin}/llms.txt`, { redirect: "manual" });
    assert.equal(existing.status, 200, "unrelated public files must still be served");

    for (const path of ["/S1R1US-Morning-Report.pdf", "/morning-report-1.jpg", "/morning-lib/2026-12-01.pdf"]) {
      await assertDenied(path);
    }
  });

  it("returns 404 for planted precompressed siblings of the live PDF and rasters", async () => {
    const siblings = [
      "/S1R1US-Morning-Report.pdf.gz",
      "/S1R1US-Morning-Report.pdf.br",
      "/morning-report-1.jpg.gz",
      "/morning-report-1.jpg.br",
    ];
    for (const path of siblings) {
      await assertDenied(path);
    }
  });

  it("returns 404, not 500, for matrix params, a trailing dot and a trailing %20", async () => {
    const junk = [
      "/S1R1US-Morning-Report.pdf;foo=bar",
      "/morning-report-1.jpg;session=1",
      "/S1R1US-Morning-Report.pdf.",
      "/morning-report-1.jpg.",
      "/S1R1US-Morning-Report.pdf%20",
      "/morning-report-1.jpg%20",
    ];
    for (const path of junk) {
      await assertDenied(path);
    }
  });

  it("returns 404 for a leftover in another public folder and for .map and .bak siblings", async () => {
    const nested = [
      "/foo/S1R1US-Morning-Report.pdf",
      "/assets/S1R1US-Morning-Report.pdf",
      "/S1R1US-Morning-Report.pdf.map",
      "/S1R1US-Morning-Report.pdf.bak",
    ];
    for (const path of nested) {
      await assertDenied(path);
    }
  });
});
