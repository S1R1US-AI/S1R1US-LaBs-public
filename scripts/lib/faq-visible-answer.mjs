// Visible FAQ answer for one JSON-LD question: HTML stripped, whitespace
// normalized the same way as renderedText(). Figcaptions and image credits
// are left out. Bounds: after the question heading or <summary>, stop at the
// next heading that is itself a JSON-LD question, or at the end of the FAQ item
// or enclosing section.
import { renderedText } from "./rendered-text.mjs";

const norm = (s) => s.replace(/\s+/g, " ").trim();

const stripCredits = (html) =>
  html
    .replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, "")
    .replace(/<figcaption\b[^>]*>[\s\S]*?<\/figcaption>/gi, "")
    .replace(/<p class="faq-img-note"[^>]*>[\s\S]*?<\/p>/gi, "");

function headings(html) {
  const out = [];
  const re = /<h([1-4])\b([^>]*)>([\s\S]*?)<\/h[1-4]>/gi;
  let m;
  while ((m = re.exec(html))) {
    const id = (m[2].match(/\bid="([^"]+)"/) || [])[1] || "";
    out.push({ start: m.index, end: re.lastIndex, level: +m[1], name: norm(renderedText(m[0])), id });
  }
  return out;
}

function tagCharOk(ch) {
  return !ch || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ">" || ch === "/";
}

function indexOfOpenTag(html, tag, from) {
  const tok = "<" + tag;
  let i = from;
  while ((i = html.indexOf(tok, i)) !== -1) {
    if (tagCharOk(html[i + tok.length])) return i;
    i += tok.length;
  }
  return -1;
}

function indexOfCloseTag(html, tag, from) {
  const tok = "</" + tag;
  let i = from;
  while ((i = html.indexOf(tok, i)) !== -1) {
    if (tagCharOk(html[i + tok.length])) return i;
    i += tok.length;
  }
  return -1;
}

function elementFrom(html, start) {
  const open = html.slice(start).match(/^<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  if (/\/>$/.test(open[0])) return { start, innerStart: start + open[0].length, innerEnd: start + open[0].length, end: start + open[0].length };
  let depth = 1;
  let i = start + open[0].length;
  while (i < html.length) {
    const a = indexOfOpenTag(html, tag, i);
    const b = indexOfCloseTag(html, tag, i);
    if (b === -1) return null;
    if (a !== -1 && a < b) {
      const endOpen = html.indexOf(">", a);
      if (endOpen === -1) return null;
      if (html[endOpen - 1] !== "/") depth++;
      i = endOpen + 1;
      continue;
    }
    const endClose = html.indexOf(">", b);
    if (endClose === -1) return null;
    depth--;
    if (depth === 0) return { start, innerStart: start + open[0].length, innerEnd: b, end: endClose + 1 };
    i = endClose + 1;
  }
  return null;
}

function enclosing(html, pos, tag, classTest) {
  let i = 0, best = null;
  while ((i = indexOfOpenTag(html, tag, i)) !== -1) {
    const endOpen = html.indexOf(">", i);
    if (endOpen === -1) break;
    const openTok = html.slice(i, endOpen + 1);
    if (!classTest || classTest(openTok)) {
      const el = elementFrom(html, i);
      if (el && el.start <= pos && el.end > pos) best = el;
    }
    if (i > pos) break;
    i = endOpen + 1;
  }
  return best;
}

export function faqVisibleAnswer(html, question, allQuestions) {
  const name = (question.name || "").trim();
  const prefer = String(question.url || "").split("#")[1] || "";
  const qnames = new Set((allQuestions || []).map((q) => (q.name || "").trim()));
  qnames.add(name);

  const detailsRe = /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
  let m;
  while ((m = detailsRe.exec(html))) {
    if (norm(renderedText(m[1])) === name) {
      return { text: norm(renderedText(stripCredits(m[2]))), how: "DETAILS" };
    }
  }

  const hs = headings(html);
  let chosen = prefer ? hs.find((h) => h.id === prefer || h.id === `${prefer}-h`) : null;
  if (!chosen) {
    const cands = hs.filter((h) => h.name === name);
    chosen = cands.sort((a, b) => b.level - a.level)[0];
  }
  if (!chosen) return { text: null, how: "NOT_FOUND" };

  const item = enclosing(html, chosen.start, "section", (tag) => /\bclass="[^"]*\bfaq-item\b/.test(tag));
  const section = item || enclosing(html, chosen.start, "section") || enclosing(html, chosen.start, "article");

  let from = chosen.end;
  let to = section ? section.innerEnd : html.length;
  let how = item ? "SECTION" : section ? "ENCLOSING" : "HEADING";
  for (const h of hs) {
    if (h.start <= chosen.start) continue;
    if (h.start >= to) break;
    if (qnames.has(h.name) && h.name !== name) {
      to = h.start;
      break;
    }
    // Outside a faq-item, a same-or-higher heading ends the answer (e.g. "Related").
    if (!item && h.level <= chosen.level) {
      to = h.start;
      break;
    }
  }
  const slice = stripCredits(html.slice(from, to));
  return { text: norm(renderedText(slice)), how };
}

export { norm, stripCredits };
