// The web app's scripts for older TV browsers (#578): LG webOS 5/6 (Chrome 68-79) and other Chromium before 85 stop
// at the first ?. or ??= and show nothing. Every script under web/ (and the scripts inside its pages) is written
// again for Chrome 64 into web/old/, which Caddy serves to those browsers instead (deploy/Caddyfile.docker).
//   node scripts/legacy-js.mjs           write web/old/
//   node scripts/legacy-js.mjs --check   fail when web/old/ isn't what the scripts give now (CI)
// Needs esbuild (npm i --no-save esbuild@0.25.12).
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const outDir = join(root, "old");
const check = process.argv.includes("--check");
const TARGET = "chrome64";

function walk(d, out = []) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (p === outDir) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?js|html)$/.test(n)) out.push(p);
  }
  return out;
}

const js = (code, module) => transformSync(code, { loader: "js", target: TARGET, format: module ? "esm" : undefined, legalComments: "inline", charset: "utf8" }).code;

const RAW_TEXT_TAGS = ["textarea", "title", "style", "xmp", "iframe", "noembed", "noframes"];
const asciiLower = (s) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const isHtmlSpace = (ch) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f";
const isTagBoundary = (ch) => ch === ">" || ch === "/" || isHtmlSpace(ch);

function findTagEnd(text, from) {
  let quote = "";
  let afterEq = false;
  let inUnquoted = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (inUnquoted) {
      if (ch === ">") return i;
      if (isHtmlSpace(ch)) inUnquoted = false;
    } else if (afterEq) {
      if (ch === ">") return i;
      if (isHtmlSpace(ch)) continue;
      if (ch === '"' || ch === "'") {
        quote = ch;
        afterEq = false;
      } else {
        inUnquoted = true;
        afterEq = false;
      }
    } else if (ch === ">") {
      return i;
    } else if (ch === "=") {
      afterEq = true;
    }
  }
  return -1;
}

function getTypeAttr(attrs) {
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && (isHtmlSpace(attrs[i]) || attrs[i] === "/")) i++;
    if (i >= attrs.length) break;
    const nameStart = i;
    while (i < attrs.length && !isHtmlSpace(attrs[i]) && attrs[i] !== "=" && attrs[i] !== "/") i++;
    const name = asciiLower(attrs.slice(nameStart, i));
    while (i < attrs.length && isHtmlSpace(attrs[i])) i++;
    let val = "";
    if (attrs[i] === "=") {
      i++;
      while (i < attrs.length && isHtmlSpace(attrs[i])) i++;
      if (attrs[i] === '"' || attrs[i] === "'") {
        const q = attrs[i++];
        const valStart = i;
        while (i < attrs.length && attrs[i] !== q) i++;
        val = attrs.slice(valStart, i);
        if (attrs[i] === q) i++;
      } else {
        const valStart = i;
        while (i < attrs.length && !isHtmlSpace(attrs[i])) i++;
        val = attrs.slice(valStart, i);
      }
    }
    if (name === "type") {
      return asciiLower(val.replace(/^[ \t\r\n\f]+|[ \t\r\n\f]+$/g, ""));
    }
  }
  return "";
}

function findClosingTag(lower, tag, from) {
  const needle = `</${tag}`;
  let pos = from;
  while ((pos = lower.indexOf(needle, pos)) !== -1) {
    const after = pos + needle.length;
    if (isTagBoundary(lower[after])) {
      const end = lower.indexOf(">", after);
      if (end !== -1) return { start: pos, end };
    }
    pos = after;
  }
  return null;
}

function html(text) {
  const lower = asciiLower(text);
  let out = "";
  let i = 0;

  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);

    if (text.startsWith("<!--", lt)) {
      if (text.startsWith("<!-->", lt)) {
        out += "<!-->";
        i = lt + 5;
        continue;
      }
      if (text.startsWith("<!--->", lt)) {
        out += "<!--->";
        i = lt + 6;
        continue;
      }
      let end = text.indexOf("-->", lt + 4);
      const bangEnd = text.indexOf("--!>", lt + 4);
      let closeLen = 3;
      if (bangEnd !== -1 && (end === -1 || bangEnd < end)) {
        end = bangEnd;
        closeLen = 4;
      }
      if (end === -1) {
        out += text.slice(lt);
        break;
      }
      out += text.slice(lt, end + closeLen);
      i = end + closeLen;
      continue;
    }

    let rawTag = null;
    for (const tag of RAW_TEXT_TAGS) {
      if (lower.startsWith(`<${tag}`, lt) && isTagBoundary(lower[lt + 1 + tag.length])) {
        rawTag = tag;
        break;
      }
    }
    if (rawTag) {
      const openEnd = findTagEnd(text, lt + 1 + rawTag.length);
      if (openEnd === -1) {
        out += text.slice(lt);
        break;
      }
      const close = findClosingTag(lower, rawTag, openEnd + 1);
      if (!close) {
        out += text.slice(lt);
        break;
      }
      out += text.slice(lt, close.end + 1);
      i = close.end + 1;
      continue;
    }

    if (lower.startsWith("<script", lt) && isTagBoundary(lower[lt + 7])) {
      const openEnd = findTagEnd(text, lt + 7);
      if (openEnd !== -1) {
        const close = findClosingTag(lower, "script", openEnd + 1);
        if (close) {
          const all = text.slice(lt, close.end + 1);
          const attrs = text.slice(lt + 7, openEnd);
          const body = text.slice(openEnd + 1, close.start);
          const scriptType = getTypeAttr(attrs);
          if (!body.trim() || /^(application\/(ld\+)?json|importmap|text\/template)([ \t\r\n\f]*;|$)/.test(scriptType)) {
            out += all;
          } else {
            const module = scriptType === "module";
            // a script's own text can't hold </script>; esbuild keeps it out
            out += `<script${attrs}>${js(body, module).trim()}</script>`;
          }
          i = close.end + 1;
          continue;
        }
      }
    }

    const nextCh = lower[lt + 1];
    if (nextCh >= "a" && nextCh <= "z") {
      const tagEnd = findTagEnd(text, lt + 2);
      if (tagEnd !== -1) {
        out += text.slice(lt, tagEnd + 1);
        i = tagEnd + 1;
        continue;
      }
    }

    out += "<";
    i = lt + 1;
  }

  return out;
}

const want = new Map();
for (const f of walk(root)) {
  const rel = relative(root, f);
  const src = readFileSync(f, "utf8");
  try {
    want.set(rel, f.endsWith(".html") ? html(src) : js(src, true));
  } catch (e) {
    console.error(`${rel}: ${e.message}`);
    process.exit(1);
  }
}

if (check) {
  const stale = [];
  for (const [rel, code] of want) {
    const p = join(outDir, rel);
    if (!existsSync(p) || readFileSync(p, "utf8") !== code) stale.push(rel);
  }
  const extra = existsSync(outDir) ? walk(outDir).map((p) => relative(outDir, p)).filter((r) => !want.has(r)) : [];
  if (stale.length || extra.length) {
    console.error("web/old/ is out of date; run: node scripts/legacy-js.mjs\n  " + [...stale, ...extra].join("\n  "));
    process.exit(1);
  }
  console.log(`web/old/: ${want.size} files up to date`);
} else {
  rmSync(outDir, { recursive: true, force: true });
  for (const [rel, code] of want) {
    const p = join(outDir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, code);
  }
  console.log(`web/old/: ${want.size} files for ${TARGET}`);
}
