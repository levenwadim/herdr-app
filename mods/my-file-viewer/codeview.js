import { exec } from "herdr";

// File preview rows: our own render (the built-in Editor has no change marks and no gutter spacing).
// shortcut: one regex tokenizer for every language (single-line comments and strings only); swap for a grammar if it misleads.
export const rowHeight = (size) => Math.ceil(size * 1.8);
export const charWidth = (size) => size * 0.62;
export const PAD = 12, GAP = 12, BAR = 3; // left padding, space around the number column, change bar width

// Text draws a tab as nothing: pad each to the next 4-column stop.
export const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

const KEYWORDS = new Set(("def class return if elif else for while in not and or is import from as with try except finally raise yield lambda pass break continue global nonlocal async await " +
  "const let var function new typeof instanceof void delete throw switch case default export extends implements interface type enum public private protected static final abstract package namespace use fn mut impl struct trait match loop pub mod where do echo foreach").split(" "));
const CONSTANTS = new Set("None True False null undefined true false NULL nil".split(" "));
const SELF = new Set(["self", "this", "cls"]);
const HASH_COMMENTS = new Set(["py", "pyi", "sh", "bash", "zsh", "yml", "yaml", "toml", "rb", "env", "conf", "ini", "dockerfile", "mk", "r"]);
const tokenRes = {};
const tokenRe = (hash) => tokenRes[hash] ??= new RegExp(`(${hash ? "#.*$" : "//.*$|/\\*.*?(?:\\*/|$)"})|("(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`(?:[^\`\\\\]|\\\\.)*\`?)|(\\b\\d[\\w.]*)|([A-Za-z_$][\\w$]*)|(\\s+)|([^])`, "g");

export function tokenize(text, ext, t) {
  const out = [];
  const push = (s, color) => { const l = out.at(-1); if (l && l.color === color) l.text += s; else out.push({ text: s, color }); };
  for (const m of text.matchAll(tokenRe(HASH_COMMENTS.has(ext)))) {
    const s = m[0];
    if (m[1] !== undefined) push(s, t.muted);
    else if (m[2] !== undefined) push(s, t.ansi3);
    else if (m[3] !== undefined) push(s, t.ansi6);
    else if (m[4] !== undefined) {
      push(s, KEYWORDS.has(s) ? t.ansi5 : CONSTANTS.has(s) ? t.ansi6 : SELF.has(s) ? t.ansi4 : text[m.index + s.length] === "(" ? t.ansi11 : /^[A-Z]/.test(s) ? t.ansi14 : t.foreground);
    } else push(s, t.foreground);
  }
  return out;
}

// Rows for the text: { text, number }; `change` is set later: "a" added, "m" modified, "d" removed lines below, "dt" above the first row.
export function codeRows(text) {
  return text.replace(/\n$/, "").split("\n").map((l, i) => ({ number: i + 1, text: untab(l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l) || " " }));
}

// Marks rows from `git diff --unified=0` output (new-side line numbers), as VS Code's gutter does.
export function markChanges(rows, diff) {
  for (const m of diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const del = m[1] === undefined ? 1 : +m[1], at = +m[2], add = m[3] === undefined ? 1 : +m[3];
    if (add === 0) { const r = rows[at === 0 ? 0 : at - 1]; if (r) r.change ??= at === 0 ? "dt" : "d"; continue; }
    for (let i = 0; i < add; i++) { const r = rows[at - 1 + i]; if (r) r.change = i < del ? "m" : "a"; }
  }
}

// The first `max` bytes of a local file as text (a log can be gigabytes: never read it whole), and whether the
// file is longer. null when it can't be read.
export async function readHead(file, max = 400000) {
  const r = await exec("sh", ["-c", 'wc -c < "$1" && head -c "$2" "$1"', "sh", file, String(max)]).catch(() => null);
  if (r?.code !== 0) return null;
  const nl = r.stdout.indexOf("\n");
  return { text: r.stdout.slice(nl + 1), cut: Number(r.stdout.slice(0, nl)) > max };
}
