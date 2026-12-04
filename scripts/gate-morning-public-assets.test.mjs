import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GATE = join(ROOT, "scripts/gate-morning-public-assets.mjs");

function plantedManifest(dir, urls) {
  const server = join(dir, "server");
  const pub = join(dir, "public");
  mkdirSync(server, { recursive: true });
  mkdirSync(pub, { recursive: true });
  const entries = urls
    .map(
      (url) =>
        `  ${JSON.stringify(url)}: { type: "application/pdf", etag: "planted", mtime: "2026-12-01T00:00:00.000Z", size: 4, path: ${JSON.stringify(`../public${url}`)} },`,
    )
    .join("\n");
  const manifest = join(server, "index.mjs");
  writeFileSync(
    manifest,
    `var public_assets_data_default = {\n${entries}\n};\nfunction getAsset(id) { return public_assets_data_default[id]; }\n`,
  );
  return { manifest, pub };
}

function runGate(manifest, pub) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", GATE, "--manifest", manifest, "--public", pub],
    { encoding: "utf8" },
  );
}

describe("morning-report leftovers fail the static-table build guard", () => {
  it("exits 0 for a clean manifest and public folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "morning-gate-clean-"));
    try {
      const { manifest, pub } = plantedManifest(dir, ["/llms.txt", "/assets/styles.css.map"]);
      writeFileSync(join(pub, "llms.txt"), "ok\n");
      const run = runGate(manifest, pub);
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /no morning-report files in the static table/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 1 when a nested leftover or a .map sibling is in the static table", () => {
    const dir = mkdtempSync(join(tmpdir(), "morning-gate-hit-"));
    try {
      const { manifest, pub } = plantedManifest(dir, [
        "/llms.txt",
        "/foo/S1R1US-Morning-Report.pdf",
        "/S1R1US-Morning-Report.pdf.map",
      ]);
      const run = runGate(manifest, pub);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.match(run.stderr, /morning-report leftovers must not land in the static tree/);
      assert.match(run.stderr, /\/foo\/S1R1US-Morning-Report\.pdf/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
