// Rendered text of a static page, for the FAQ byte-equality tests.
const VOID = new Set(["img", "br", "hr", "input", "meta", "link", "source", "wbr", "area", "col", "embed", "track"]);
const BLOCK = new Set(["p", "li", "ul", "ol", "div", "section", "article", "aside", "header", "footer", "main", "nav", "figure", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "br", "tr", "td", "th", "table", "details", "summary", "blockquote", "pre", "dl", "dt", "dd", "form"]);
const SKIP = new Set(["button", "video", "audio", "noscript", "template", "svg", "head", "select", "textarea"]);
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201D", ldquo: "\u201C", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", copy: "\u00A9", reg: "\u00AE", trade: "\u2122" };
const dec = (s) => s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, r) => (r[0] === "#" ? String.fromCodePoint(r[1] === "x" || r[1] === "X" ? parseInt(r.slice(2), 16) : parseInt(r.slice(1), 10)) : (ENT[r.toLowerCase()] ?? m)));
// One left-to-right pass drops HTML comments and <script>/<style> elements (contents included).
// Script and style bodies are raw text, so "<" inside them never starts a tag. Nothing is removed by
// rewriting the string, so text on either side of a removed element is never joined into a new tag.
const RAW = new Set(["script", "style"]);
function tagNameAt(lower, i) {
  // i points at "<"; returns [closing, name] or null when this is not a tag.
  let p = i + 1;
  const closing = lower[p] === "/";
  if (closing) p++;
  const start = p;
  while (p < lower.length && /[a-z0-9-]/.test(lower[p])) p++;
  if (p === start || !/[a-z]/.test(lower[start])) return null;
  return [closing, lower.slice(start, p)];
}
function tagClose(html, i) {
  let q = null;
  for (let p = i + 1; p < html.length; p++) {
    const c = html[p];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === ">") return p;
  }
  return -1;
}
function stripCommentsAndRawText(html) {
  const lower = html.toLowerCase();
  const parts = [];
  let i = 0;
  let text = 0; // start of the pending plain run
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      parts.push(html.slice(text, lt));
      i = end < 0 ? html.length : end + 3;
      text = i;
      continue;
    }
    const t = tagNameAt(lower, lt);
    if (t && !t[0] && RAW.has(t[1])) {
      const open = tagClose(html, lt);
      if (open < 0) break;
      // Find the matching end tag: "</script" or "</style" followed by whitespace, "/" or ">".
      let k = open + 1;
      let stop = -1;
      for (;;) {
        k = lower.indexOf("</" + t[1], k);
        if (k < 0) break;
        const after = lower[k + 2 + t[1].length];
        if (after === undefined || /[\s/>]/.test(after)) { stop = tagClose(html, k); break; }
        k += 2 + t[1].length;
      }
      if (stop < 0) { i = open + 1; continue; } // unterminated: left as is, like before
      parts.push(html.slice(text, lt));
      i = stop + 1;
      text = i;
      continue;
    }
    i = lt + 1;
  }
  parts.push(html.slice(text));
  return parts.join("");
}

/** Rendered text a visitor can read: skips script/style/head, buttons, media fallback, sr-only, hidden and aria-hidden elements. Block tags separate with a space. */
export function renderedText(html) {
  const src = stripCommentsAndRawText(html);
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let out = "", last = 0, m;
  const stack = [];
  let skip = 0;
  while ((m = re.exec(src))) {
    if (!skip) out += dec(src.slice(last, m.index));
    last = re.lastIndex;
    const [, close, rawName, attrs] = m;
    const name = rawName.toLowerCase();
    if (!close) {
      if (VOID.has(name) || /\/\s*$/.test(attrs)) { if (BLOCK.has(name) && !skip) out += " "; continue; }
      const hide = SKIP.has(name) || /\bclass="[^"]*\bsr-only\b/.test(attrs) || /\shidden(\s|=|$)/.test(attrs) || /aria-hidden="true"/.test(attrs);
      stack.push(hide);
      if (hide) skip++;
      if (BLOCK.has(name) && !skip) out += " ";
    } else {
      const hide = stack.pop();
      if (hide) skip--;
      if (BLOCK.has(name) && !skip) out += " ";
    }
  }
  if (!skip) out += dec(src.slice(last));
  return out.replace(/\s+/g, " ").trim();
}
