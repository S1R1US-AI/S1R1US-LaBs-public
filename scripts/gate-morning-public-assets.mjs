#!/usr/bin/env node
/**
 * Fail the build if a morning-report leftover landed in the public folder or
 * in Nitro's static asset table. Uses the same basename matcher as the runtime deny.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { blockedPublicMorningPath } from "../src/lib/desk/morning-lib-public.ts";

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return out;
    throw err;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function urlOfPublicFile(publicDir, file) {
  const rel = relative(publicDir, file).split("\\").join("/");
  return `/${rel}`;
}

function manifestUrls(manifestPath) {
  const code = readFileSync(manifestPath, "utf8");
  const start = code.indexOf("var public_assets_data_default");
  const end = code.indexOf("function getAsset");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`static asset table not found in ${manifestPath}`);
  }
  const blob = code.slice(start, end);
  const urls = [];
  for (const m of blob.matchAll(/"(\/[^"]+)":/g)) urls.push(m[1]);
  return urls;
}

export function findDeniedMorningAssets({ manifestPath, publicDir }) {
  const hits = [];
  if (manifestPath) {
    for (const url of manifestUrls(manifestPath)) {
      if (blockedPublicMorningPath(url)) hits.push({ kind: "manifest", path: url });
    }
  }
  if (publicDir) {
    for (const file of walk(publicDir)) {
      const url = urlOfPublicFile(publicDir, file);
      if (blockedPublicMorningPath(url)) hits.push({ kind: "public", path: url, file });
    }
  }
  return hits;
}

export function gateMorningPublicAssets(opts) {
  const hits = findDeniedMorningAssets(opts);
  if (hits.length) {
    const list = hits.map((h) => `${h.kind} ${h.path}`).join("\n");
    const err = new Error(`morning-report leftovers must not land in the static tree:\n${list}`);
    err.hits = hits;
    throw err;
  }
  return hits;
}

function defaultRoot() {
  return arg("--root", process.cwd());
}

function main() {
  const root = defaultRoot();
  const manifestPath = arg("--manifest", join(root, ".output/server/index.mjs"));
  const publicDir = arg("--public", join(root, ".output/public"));
  try {
    gateMorningPublicAssets({ manifestPath, publicDir });
  } catch (err) {
    console.error(`[gate-morning-public-assets] ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
  console.log("[gate-morning-public-assets] ok: no morning-report files in the static table or public folder");
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) main();
