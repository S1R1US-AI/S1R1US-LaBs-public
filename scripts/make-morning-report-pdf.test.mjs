import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(ROOT, "scripts/make-morning-report-pdf.py"), "utf8");

describe("morning report generator writes nothing under public/", () => {
  it("roots the script at the repo, not a hardcoded workspace path", () => {
    assert.match(src, /ROOT = Path\(__file__\)\.resolve\(\)\.parent\.parent/);
    assert.doesNotMatch(src, /ROOT = Path\("\/workspace"\)/);
  });

  it("puts the live PDF, page rasters and archive under data/morning-lib", () => {
    assert.match(src, /LIB_DIR = ROOT \/ "data" \/ "morning-lib"/);
    assert.match(src, /PDF_PATH = LIB_DIR \/ PDF_NAME/);
    assert.match(src, /pub = LIB_DIR \/ f"morning-report-\{i\}\.jpg"/);
    assert.match(src, /src = LIB_DIR \/ f"morning-report-\{i\}\.jpg"/);
  });

  it("never mkdir, read or write the public/ tree", () => {
    assert.doesNotMatch(src, /\bPUBLIC\b/);
    assert.doesNotMatch(src, /ROOT \/ "public"/);
    assert.doesNotMatch(src, /"public" \/ "morning-lib"/);
  });
});
