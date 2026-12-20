// Rendered text of a static page, for the FAQ byte-equality tests.
const VOID = new Set(["img", "br", "hr", "input", "meta", "link", "source", "wbr", "area", "col", "embed", "track"]);
const BLOCK = new Set(["p", "li", "ul", "ol", "div", "section", "article", "aside", "header", "footer", "main", "nav", "figure", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "br", "tr", "td", "th", "table", "details", "summary", "blockquote", "pre", "dl", "dt", "dd", "form"]);
const SKIP = new Set(["button", "video", "audio", "noscript", "template", "svg", "head", "select", "textarea"]);
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201D", ldquo: "\u201C", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", copy: "\u00A9", reg: "\u00AE", trade: "\u2122" };
const dec = (s) => s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, r) => (r[0] === "#" ? String.fromCodePoint(r[1] === "x" || r[1] === "X" ? parseInt(r.slice(2), 16) : parseInt(r.slice(1), 10)) : (ENT[r.toLowerCase()] ?? m)));
function stripComments(s) {
  let out = "";
  let at = 0;
  for (;;) {
    const open = s.indexOf("<!--", at);
    if (open < 0) return out + s.slice(at);
    const close = s.indexOf("-->", open + 4);
    out += s.slice(at, open);
    if (close < 0) return out;
    at = close + 3;
  }
}
/** Rendered text a visitor can read: skips script/style/head, buttons, media fallback, sr-only, hidden and aria-hidden elements. Block tags separate with a space. */
export function renderedText(html) {
  const src = stripComments(html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "")); 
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
