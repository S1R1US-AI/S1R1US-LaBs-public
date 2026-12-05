/**
 * Paths under the public static tree that must never be served. The archive
 * and the live drop live in the private data folder. The server still denies
 * these URLs so leftover files under public/ or .output/public cannot leak,
 * including the same names in a subfolder and .gz / .br / .map / .bak siblings.
 */
export const MORNING_PUBLIC_DENY_CACHE = "private, no-store";
export const LIVE_MORNING_PDF_NAME = "s1r1us-morning-report.pdf";
export const MORNING_LIB_SEGMENT = "morning-lib";
const EXTRA_SUFFIXES = [".gz", ".br", ".map", ".bak"] as const;

function normalizedPath(pathname: string): string {
  let p = pathname.split("?")[0] ?? "";
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep raw */
  }
  p = p.replace(/\\/g, "/");
  const parts: string[] = [];
  for (const part of p.split("/")) {
    const segment = part.split(";", 1)[0] ?? "";
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  let out = `/${parts.join("/")}`.toLowerCase();
  while (out.endsWith(" ") || out.endsWith("\t") || out.endsWith("\n") || out.endsWith("\r") || out.endsWith(".")) {
    out = out.slice(0, -1);
  }
  if (!out.startsWith("/")) out = `/${out}`;
  if (out.length === 0) return "/";
  return out;
}

/** Strip leftover encoding suffixes from a lower-cased file name. */
export function stripMorningArtifactSuffixes(name: string): string {
  let n = name;
  let again = true;
  while (again) {
    again = false;
    for (const suffix of EXTRA_SUFFIXES) {
      if (n.endsWith(suffix)) {
        n = n.slice(0, -suffix.length);
        again = true;
        break;
      }
    }
  }
  return n;
}

function isLiveRasterName(name: string): boolean {
  const liveStem = name.match(/^morning-report-(\d+)\.([a-z]+)$/);
  return Boolean(liveStem && (liveStem[2] === "jpg" || liveStem[2] === "jpeg"));
}

/** True when a file basename is a live morning report, a raster, or a sibling of those. */
export function isDeniedMorningPublicName(name: string): boolean {
  const base = stripMorningArtifactSuffixes(name.toLowerCase());
  if (base === LIVE_MORNING_PDF_NAME) return true;
  if (base === MORNING_LIB_SEGMENT) return true;
  return isLiveRasterName(base);
}

function isDeniedMorningPath(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.some((seg) => stripMorningArtifactSuffixes(seg) === MORNING_LIB_SEGMENT)) return true;
  const last = parts[parts.length - 1] ?? "";
  return isDeniedMorningPublicName(last);
}

/** True when a request path would expose a morning-report file from public/. */
export function blockedPublicMorningPath(pathname: string): boolean {
  return isDeniedMorningPath(normalizedPath(pathname));
}

export function deniedPublicMorningResponse(): Response {
  return new Response("not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": MORNING_PUBLIC_DENY_CACHE,
      "x-content-type-options": "nosniff",
    },
  });
}
