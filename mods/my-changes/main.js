import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, EditorState, Editor, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, run, exec, readTextFile, watchFolder, theme, settings, window, props, checking } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// A file's text, or null when it can't be read or is too big to preview (an untracked build output can be gigabytes).
async function readSmall(path, on) {
  const wc = await exec("wc", ["-c", path], { on }).catch(() => null);
  if (wc?.code !== 0 || Number(wc.stdout.trim().split(/\s+/)[0]) > 3e6) return null;
  return readTextFile(path, { on }).catch(() => null);
}

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  // A tab holding only this mod has no terminal of its own: use its folder prop, else the space's first terminal.
  const cwd = pane?.cwd || f?.cwd || props()?.folder
    || panes().find((p) => p.terminal && p.cwd && space?.tabs.some((x) => x.id === p.tab))?.cwd || space?.folder;
  return { cwd, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
// A gap between hunks (and before the first / after the last) becomes one "N hidden lines" row.
function diffRows(lines, total, whole, isOpen) {
  let old = 0, next = 0, last = 0;
  const rows = [];
  // Lines from..to are unchanged and not shown: one clickable row, or the lines themselves once opened.
  const hidden = (from, to, ctx, delta) => {
    const n = to - from + 1;
    if (n <= 0) return;
    if (whole && isOpen(from)) { for (let ln = from; ln <= to; ln++) rows.push({ kind: " ", old: ln + delta, number: ln, text: untab(whole[ln - 1] ?? "") || " " }); return; }
    rows.push({ kind: "@", gap: whole ? { from } : null, text: `${n} hidden line${n === 1 ? "" : "s"}${ctx ? ` | ${ctx}` : ""}` });
  };
  for (const line of lines) {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@ ?(.*)/.exec(line);
    if (match) {
      const delta = old - next; // old line = new line + delta in the lines between hunks
      old = +match[1]; next = +match[2];
      const d = match[3] === undefined ? 1 : +match[3];
      hidden(last + 1, (d === 0 ? next + 1 : next) - 1, match[4], delta);
      last = d === 0 ? next : next + d - 1;
      continue;
    }
    const kind = line[0];
    if (kind === "-") rows.push({ kind, old: old++, text: untab(line.slice(1)) || " " });
    else if (kind === "+") rows.push({ kind, number: next++, text: untab(line.slice(1)) || " " });
    else if (kind === " ") rows.push({ kind, old: old++, number: next++, text: untab(line.slice(1)) || " " });
    else rows.push({ kind: "", text: line });
  }
  if (total !== undefined && last) hidden(last + 1, total, "", old - next);
  markWords(rows);
  return rows;
}

// Marks what changed inside a run of removed lines and the run of added lines after it. The runs are compared as
// a whole, word by word, so one line that became three (a reformat) still marks only the words that really differ.
// shortcut: runs above ~2000 words each side get no marks; swap for a Myers diff if that matters.
function markWords(rows) {
  const words = (run) => run.flatMap((row) => [...row.text.matchAll(/\w+|[^\w\s]/g)].map((m) => ({ s: m[0], row, at: m.index })));
  for (let i = 0; i < rows.length;) {
    let a = i; while (rows[a]?.kind === "-") a++;
    let b = a; while (rows[b]?.kind === "+") b++;
    if (a === i || b === a) { i = Math.max(a, i + 1); continue; }
    const x = words(rows.slice(i, a)), y = words(rows.slice(a, b));
    i = b;
    let p = 0, q = 0;
    while (p < x.length && p < y.length && x[p].s === y[p].s) p++;
    while (q < x.length - p && q < y.length - p && x[x.length - 1 - q].s === y[y.length - 1 - q].s) q++;
    const mx = x.slice(p, x.length - q), my = y.slice(p, y.length - q);
    if (mx.length * my.length > 4e6) continue;
    // Longest common subsequence of the middle parts.
    const w = my.length + 1, lcs = new Uint16Array((mx.length + 1) * w);
    for (let r = mx.length - 1; r >= 0; r--) for (let c = my.length - 1; c >= 0; c--)
      lcs[r * w + c] = mx[r].s === my[c].s ? lcs[(r + 1) * w + c + 1] + 1 : Math.max(lcs[(r + 1) * w + c], lcs[r * w + c + 1]);
    const keepX = new Set(), keepY = new Set();
    for (let r = 0, c = 0; r < mx.length && c < my.length;) {
      if (mx[r].s === my[c].s) { keepX.add(mx[r]); keepY.add(my[c]); r++; c++; }
      else if (lcs[(r + 1) * w + c] >= lcs[r * w + c + 1]) r++;
      else c++;
    }
    const same = p + q + keepX.size;
    if (same < 0.3 * Math.min(x.length, y.length)) continue; // little in common: marking everything says nothing
    const mark = (list, kept) => {
      let last = null;
      for (const t of list) {
        if (kept.has(t)) continue;
        const e = t.at + t.s.length;
        if (last && last.row === t.row && !t.row.text.slice(last.end, t.at).trim()) last.range[1] = last.end = e;
        else { const range = [t.at, e]; (t.row.marks ??= []).push(range); last = { row: t.row, range, end: e }; }
      }
    };
    mark(mx, keepX); mark(my, keepY);
  }
}

// shortcut: one regex tokenizer for every language (single-line comments and strings only); swap for a grammar if it misleads.
const KEYWORDS = new Set(("def class return if elif else for while in not and or is import from as with try except finally raise yield lambda pass break continue global nonlocal async await " +
  "const let var function new typeof instanceof void delete throw switch case default export extends implements interface type enum public private protected static final abstract package namespace use fn mut impl struct trait match loop pub mod where do echo foreach").split(" "));
const CONSTANTS = new Set("None True False null undefined true false NULL nil".split(" "));
const SELF = new Set(["self", "this", "cls"]);
const HASH_COMMENTS = new Set(["py", "sh", "bash", "zsh", "yml", "yaml", "toml", "rb", "env", "conf", "ini", "dockerfile", "mk", "r"]);
const tokenRes = {};
const tokenRe = (hash) => tokenRes[hash] ??= new RegExp(`(${hash ? "#.*$" : "//.*$|/\\*.*?(?:\\*/|$)"})|("(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`(?:[^\`\\\\]|\\\\.)*\`?)|(\\b\\d[\\w.]*)|([A-Za-z_$][\\w$]*)|(\\s+)|([^])`, "g");

function tokenize(text, ext, t) {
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

// The row's tokens, cut where a changed range (row.marks) starts or ends.
function segments(row, ext, t) {
  const out = [];
  let pos = 0;
  for (const tk of tokenize(row.text, ext, t)) {
    const end = pos + tk.text.length;
    const cuts = (row.marks ?? []).flatMap(([s, e]) => [s, e]).filter((c) => c > pos && c < end).sort((a, b) => a - b);
    let from = pos;
    for (const c of [...cuts, end]) {
      out.push({ text: tk.text.slice(from - pos, c - pos), color: tk.color, strong: (row.marks ?? []).some(([s, e]) => from >= s && from < e) });
      from = c;
    }
    pos = end;
  }
  return out;
}

// The changed files of one section as a folder tree (rows, in display order).
// A folder holding only one folder shows as one "a/b/c" row, as VS Code does.
function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/"), name = parts.pop();
    let node = root;
    for (const p of parts) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push({ f, name });
  }
  return root;
}
const allFiles = (node) => [...node.files.map((x) => x.f), ...[...node.dirs.values()].flatMap(allFiles)];
const byName = (a, b) => a.localeCompare(b);

function treeRows(node, tag, depth, prefix, collapsed, out = []) {
  for (const [first, d0] of [...node.dirs].sort(([a], [b]) => byName(a, b))) {
    let name = first, dir = d0;
    while (!dir.files.length && dir.dirs.size === 1) { const [n, c] = [...dir.dirs][0]; name += `/${n}`; dir = c; }
    const path = `${prefix}${name}/`, id = `${tag}:${path}`;
    out.push({ dir: true, id, name, depth, files: allFiles(dir), open: !collapsed.has(id) });
    if (!collapsed.has(id)) treeRows(dir, tag, depth + 1, path, collapsed, out);
  }
  for (const x of [...node.files].sort((a, b) => byName(a.name, b.name))) out.push({ dir: false, f: x.f, name: x.name, depth });
  return out;
}

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = ""; this.amend = false; this.branch = ""; this.lastMessage = ""; this.expanded = new Set(); this.noteBig = false; this.noteText = "";
    // Read-only editor: its text can be selected and copied, and it wraps.
    this.noteView = EditorState.new({ readonly: true, line_numbers: false, folding: false, soft_wrap: true, font_family: settings().font_family }); this.collapsed = new Set(); this.wide = false; this.diffScroll = VirtualListScrollHandle.new(); this.diffX = ScrollHandle.new(); this.sel = null; this.dragging = false; this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  // The input and the git-output editor hold native state: free it with the copy.
  async close() {
    this.context?.watch?.pending?.cancel();
    this.input.release();
    this.noteView.release();
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.files = []; this.open = null;
      this.setLines([]); this.message = ""; this.amend = false; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        // The four reads are independent: run them together.
        const [head, cached, worktree, branch, trees] = await Promise.all([
          git(["rev-parse", "--verify", "HEAD"]),
          tracked ? git(["diff", "--cached", "--numstat", "-z", "--no-renames"]) : null,
          tracked ? git(["diff", "--numstat", "-z", "--no-renames"]) : null,
          git(["branch", "--show-current"]),
          git(["worktree", "list", "--porcelain"]),
        ]);
        // A linked worktree: how far its branch is from the main worktree's (behind = main's new commits, ahead = ours).
        let merge = null;
        const first = trees.stdout.split("\n\n")[0], mainPath = /^worktree (.+)$/m.exec(first)?.[1], mainBranch = /^branch refs\/heads\/(.+)$/m.exec(first)?.[1];
        if (trees.code === 0 && mainPath && mainBranch && mainPath !== root && branch.stdout.trim() && branch.stdout.trim() !== mainBranch) {
          const count = await git(["rev-list", "--left-right", "--count", `${mainBranch}...HEAD`]);
          const [behind, ahead] = count.stdout.trim().split(/\s+/).map(Number);
          if (count.code === 0) merge = { main: mainPath, branch: mainBranch, ahead, behind };
        }
        const hasHead = head.code === 0;
        // Staged and unstaged counts come apart: s = index vs HEAD, u = worktree vs index.
        const stats = { s: {}, u: {} };
        const results = tracked ? [["s", cached], ["u", worktree]] : [];
        for (const [side, result] of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            stats[side][parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
          }
        }
        const letter = (c) => c === "D" ? "D" : c === "A" || c === "?" ? "A" : "M";
        const files = [];
        for (const entry of shown) {
          const x = entry[0], y = entry[1], path = entry.slice(3), fresh = x === "?";
          if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
            files.push({ path, key: `u:${path}`, staged: false, status: "U", add: 0, del: 0 });
            continue;
          }
          if (x !== " " && !fresh) files.push({ path, key: `s:${path}`, staged: true, status: letter(x), ...(stats.s[path] ?? { add: 0, del: 0 }) });
          if (y !== " " || fresh) files.push({ path, key: `u:${path}`, staged: false, fresh, status: letter(fresh ? "?" : y), ...(stats.u[path] ?? { add: 0, del: 0 }) });
        }
        if (!this.current(context)) return;
        this.root = root; this.on = on; this.hasHead = hasHead; this.merge = merge; this.files = files; this.limited = entries.length > 1000; this.error = null;
        this.branch = branch.stdout.trim();
        if (this.open && !files.some((f) => f.key === this.open)) {
          // Staging moves a file to the other section: keep showing it.
          this.open = files.find((f) => f.path === this.open.slice(2))?.key ?? null;
          this.setLines([]);
        }
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].key;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch (e) { if (this.current(context)) { this.rows = []; this.note = `Cannot preview this diff: ${e?.stack ?? e}`; } }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(key, context) {
    const file = this.files.find((f) => f.key === key), root = this.root, on = this.on;
    if (!file) return;
    const path = file.path;
    let lines, total, whole;
    if (file.fresh) {
      const text = await readSmall(`${root}/${path}`, on);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(file.staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
      // Whole-file length, for the "N hidden lines" after the last hunk.
      if (first >= 0 && file.status !== "D" && !file.binary) {
        const text = file.staged ? await exec("git", [...READ, "show", `:${path}`], { cwd: root, on }).then((x) => (x.code === 0 ? x.stdout : null), () => null) : await readSmall(`${root}/${path}`, on);
        if (text !== null) { total = countLines(text); whole = text.split("\n"); }
      }
    }
    this.lang = path.includes(".") ? path.split(".").pop().toLowerCase() : path.toLowerCase();
    if (this.current(context) && this.open === key) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line), lines.length > 1500 ? undefined : total, lines.length > 1500 ? undefined : whole);
  }

  // whole: the file's lines on the diff's new side; with it, a "hidden lines" row opens on click.
  setLines(lines, total, whole) {
    this.raw = { lines, total, whole };
    this.sel = null;
    this.rows = diffRows(lines, total, whole, (from) => this.expanded.has(`${this.open}:${from}`));
    // reduce, not Math.max(...rows): a file of over ~120k lines opened in full overflows the stack.
    this.longest = this.rows.reduce((m, row) => Math.max(m, displayColumns(row.text)), 0);
    this.gutterChars = Math.max(4, String(this.rows.reduce((m, row) => Math.max(m, row.number ?? 0, row.old ?? 0), 0)).length);
  }

  // A press on a "hidden lines" row: rows are plain (an id inside the virtual list blanks it), so find the row from the pointer.
  clickDiff(e, cx) {
    const y = e.local_position.y / (settings().zoom || 1) + this.diffScroll.offset().y;
    const row = this.rows[Math.floor(y / rowHeight(settings().font_size))];
    if (row?.gap) return this.expand(row.gap.from, cx);
    if (!row || row.kind === "@") { this.sel = null; return cx.notify(); }
    // Text selection of our own: the rows are plain divs in a virtual list, so nothing selects them natively.
    this.handle.focus(); // cmd-a / cmd-c reach this mod
    const at = this.diffPos(e);
    if (e.modifiers?.shift && this.sel) { this.sel.b = at; this.dragging = true; return cx.notify(); } // shift-click extends
    if (e.click_count === 2) { // a word
      const text = row.text, isWord = (c) => /\w/.test(c ?? "");
      let a = Math.min(at.col, text.length), b = a;
      if (!isWord(text[a]) && isWord(text[a - 1])) a = b = a - 1;
      while (a > 0 && isWord(text[a - 1])) a--;
      while (b < text.length && isWord(text[b])) b++;
      this.sel = { a: { row: at.row, col: a }, b: { row: at.row, col: b } }; this.dragging = true; this.endDrag(cx); return;
    }
    if (e.click_count >= 3) { this.sel = { a: { row: at.row, col: 0 }, b: { row: at.row, col: row.text.length } }; this.dragging = true; this.endDrag(cx); return; }
    this.sel = { a: at, b: { ...at } }; this.dragging = true; cx.notify();
  }

  selectAll(cx) {
    const real = this.rows.map((r, i) => (r.kind === "@" ? -1 : i)).filter((i) => i >= 0);
    if (!real.length) return;
    const last = real.at(-1);
    this.sel = { a: { row: real[0], col: 0 }, b: { row: last, col: this.rows[last].text.length } };
    this.dragging = true; this.endDrag(cx);
  }

  // Row and column under the pointer (monospace: a column is a character).
  diffPos(e) {
    const size = settings().font_size, z = settings().zoom || 1;
    const x = e.local_position.x / z + this.diffX.offset().x, y = e.local_position.y / z + this.diffScroll.offset().y;
    const row = Math.max(0, Math.min(this.rows.length - 1, Math.floor(y / rowHeight(size))));
    const col = Math.round((x - this.textLeft(size)) / charWidth(size));
    const len = this.rows[row]?.text.length ?? 0;
    // Past the last line (or above the first): the whole of it, not wherever the pointer is sideways.
    if (y >= this.rows.length * rowHeight(size)) return { row, col: len };
    if (y < 0) return { row, col: 0 };
    return { row, col: Math.max(0, Math.min(len, col)) };
  }

  textLeft(size) { return 2 * this.gutter(size) + 20; }

  // The selection as [first, last] positions in reading order.
  selRange() {
    const s = this.sel;
    if (!s || (s.a.row === s.b.row && s.a.col === s.b.col)) return null;
    return s.a.row < s.b.row || (s.a.row === s.b.row && s.a.col < s.b.col) ? [s.a, s.b] : [s.b, s.a];
  }

  dragDiff(e, cx) {
    if (!this.dragging) return;
    if (e.pressed_button !== "left") return void this.endDrag(cx); // released outside the window
    const b = this.diffPos(e);
    // Pointer above or below the diff: keep revealing the next row, as an editor does.
    const z = settings().zoom || 1, h = e.bounds?.height ? e.bounds.height / z : null, y = e.local_position.y / z;
    if (y < 0) this.diffScroll.scroll_to_item(Math.max(0, b.row - 1));
    else if (h && y > h) this.diffScroll.scroll_to_item(Math.min(this.rows.length - 1, b.row + 1));
    if (b.row !== this.sel.b.row || b.col !== this.sel.b.col) { this.sel.b = b; cx.notify(); }
  }

  // Like a terminal: the selection is copied when the button comes up.
  endDrag(cx) {
    if (!this.dragging) return;
    this.dragging = false;
    if (!this.selRange()) this.sel = null;
    this.copySel(cx);
    cx.notify();
  }

  copySel(cx) {
    const r = this.selRange();
    if (!r) return;
    const [from, to] = r, out = [];
    for (let i = from.row; i <= to.row; i++) {
      const row = this.rows[i];
      if (!row || row.kind === "@") continue;
      out.push(row.text.slice(i === from.row ? from.col : 0, i === to.row ? to.col : row.text.length));
    }
    cx.write_to_clipboard(out.join("\n"));
  }

  expand(from, cx) {
    this.expanded.add(`${this.open}:${from}`);
    this.setLines(this.raw.lines, this.raw.total, this.raw.whole);
    cx.notify();
  }

  pick(key, cx) {
    this.open = this.open === key ? null : key; this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(key, context); }
      catch (e) { if (this.current(context) && this.open === key) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  // Runs git in the repo; rejects with git's own message.
  async git(root, on, args) {
    // Hooks run in the app's bare PATH (no pyenv, no nvm): a commit goes through the login shell, as a terminal would.
    const r = args[0] === "commit" && !on
      ? await exec("/bin/zsh", ["-lic", 'exec git "$@"', "git", ...args], { cwd: root })
      : await exec("git", args, { cwd: root, on });
    if (r.code !== 0) throw new Error([r.stdout, r.stderr].map((x) => x.trim()).filter(Boolean).join("\n"));
    return r.stdout;
  }

  // Git changes (stage, unstage, commit) run one after another in the background. `apply` updates the
  // list at once, so a click shows its effect without waiting for git; the refresh at the end corrects it.
  change(args, cx, done, apply) {
    if (!this.root || this.context?.key !== key()) return;
    (this.queue ??= []).push({ args, done, root: this.root, on: this.on, context: this.context });
    this.note = null; this.noteOk = false;
    apply?.();
    if (!this.busy) {
      this.busy = true;
      cx.spawn(async (cx) => {
        while (this.queue.length) {
          const job = this.queue.shift();
          try {
            // A function job is a multi-step action: it returns the message to show.
            const out = typeof job.args === "function" ? await job.args() : await this.git(job.root, job.on, job.args);
            if (this.current(job.context)) { job.done?.(); if (typeof job.args === "function") { this.note = out; this.noteOk = true; } }
          }
          catch (e) { if (this.current(job.context)) this.note = String(e.message ?? e); }
        }
        this.busy = false;
        if (this.loading) this.context.dirtyAt = Date.now() + 1; else this.refresh(cx, true);
        cx.notify();
      });
    }
    cx.notify();
  }

  // Merges this worktree's branch into the main worktree's: checks for conflicts first, brings this branch up to date with
  // the main branch if it moved on, then fast-forwards the main branch. Nothing is changed if the merge would conflict.
  mergeMain(cx) {
    const m = this.merge, { root, on } = this, branch = this.branch;
    if (!m || this.busy) return;
    this.change(async () => {
      if (this.files.length) throw new Error("Commit or discard your uncommitted changes before merging.");
      if (!m.ahead) throw new Error(`Nothing to merge: ${branch} has no commits that ${m.branch} lacks.`);
      const probe = await exec("git", ["merge-tree", "--write-tree", "--name-only", m.branch, "HEAD"], { cwd: root, on });
      if (probe.code === 1) throw new Error(`Merging ${branch} and ${m.branch} would conflict in:\n${probe.stdout.split("\n").slice(1).join("\n").split("\n\n")[0].trim()}\n\nNothing was changed.`);
      if (probe.code !== 0) throw new Error(probe.stderr.trim() || "Could not check the merge");
      if (m.behind) await this.git(root, on, ["merge", "--no-edit", m.branch]);
      try { await this.git(m.main, on, ["merge", "--ff-only", branch]); }
      catch (e) { throw new Error(`${m.behind ? `${branch} was updated from ${m.branch}, but ` : ""}${m.branch} could not be fast-forwarded:\n${e.message}`); }
      return `Merged ${branch} into ${m.branch}${m.behind ? ` (first updated ${branch} from ${m.branch})` : ""}.`;
    }, cx);
  }

  // Shows these entries on the other side (staged <-> changes) before git has done it.
  move(files, toStaged) {
    const moving = new Set(files.map((f) => f.key)), out = [];
    for (const f of this.files) {
      if (!moving.has(f.key)) { out.push(f); continue; }
      const next = `${toStaged ? "s" : "u"}:${f.path}`, twin = this.files.find((x) => x.key === next);
      if (this.open === f.key) this.open = next;
      if (twin) { twin.add += f.add; twin.del += f.del; continue; }
      out.push({ ...f, staged: toStaged, key: next, fresh: toStaged ? false : f.fresh });
    }
    this.files = out;
  }

  stageFiles(files, staged, cx) {
    const paths = files.map((f) => f.path);
    this.change(staged ? (this.hasHead ? ["restore", "--staged", "--", ...paths] : ["rm", "--cached", "-q", "--", ...paths]) : ["add", "--", ...paths], cx, null, () => this.move(files, !staged));
  }

  // Throws the changes of these files away. The first click arms the icon (red); a second click on the same key does it.
  revertFiles(files, key, cx) {
    if (this.armed !== key) { this.armed = key; cx.notify(); return; }
    this.armed = null;
    const groups = { clean: [], rm: [], head: [], restore: [] };
    for (const f of files) {
      (f.fresh ? groups.clean : f.staged && (f.status === "A" || !this.hasHead) ? groups.rm : f.staged || f.status === "U" ? groups.head : groups.restore).push(f);
    }
    const cmds = { clean: ["clean", "-fq"], rm: ["rm", "-rfq"], head: ["restore", "--source=HEAD", "--staged", "--worktree"], restore: ["restore"] };
    const gone = new Set(files.map((f) => f.key));
    let first = true;
    for (const [k, list] of Object.entries(groups)) {
      if (!list.length) continue;
      this.change([...cmds[k], "--", ...list.map((f) => f.path)], cx, null, first ? () => { this.files = this.files.filter((x) => !gone.has(x.key)); } : undefined);
      first = false;
    }
  }

  stageAll(staged, cx) {
    this.change(staged ? ["reset", "-q"] : ["add", "-A"], cx, null, () => this.move(this.files.filter((f) => f.staged === staged), !staged));
  }

  setMessage(text) { this.message = text; this.input.set_value(text); }

  // Amend: the box starts with the last commit's message (empty box keeps it as is).
  toggleAmend(cx) {
    if (!this.hasHead || !this.root) return;
    this.amend = !this.amend;
    if (!this.amend) {
      if (this.message === this.lastMessage) this.setMessage("");
      return void cx.notify();
    }
    const { root, on, context } = this;
    cx.spawn(async (cx) => {
      const r = await exec("git", ["log", "-1", "--format=%B"], { cwd: root, on });
      if (this.current(context) && this.amend && r.code === 0) {
        this.lastMessage = r.stdout.trim();
        if (!this.message.trim()) this.setMessage(this.lastMessage);
      }
      cx.notify();
    });
    cx.notify();
  }

  // Commits what is staged; with Amend, folds it into the last commit.
  commit(cx) {
    const message = this.message.trim();
    if (this.amend ? !this.hasHead : !(message && this.files.some((f) => f.staged))) return;
    const args = this.amend ? ["commit", "--amend", ...(message ? ["-m", message] : ["--no-edit"])] : ["commit", "-m", message];
    this.change(args, cx, () => { this.setMessage(""); this.amend = false; });
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow(row, at, t, size) {
    const height = rowHeight(size), { kind, number, old } = row;
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.muted).child(row.gap ? h_flex().gap(4).items_center().child(svg("my-icons/chevron-right.svg").size(11).flex_none()).child(row.text) : row.text);
    const strong = kind === "+" ? t.ansi2 + "66" : t.ansi1 + "66";
    row.parts ??= segments(row, this.lang, t);
    const sel = this.selRange();
    let hi = null;
    if (sel && kind !== "@" && at >= sel[0].row && at <= sel[1].row) {
      const c0 = at === sel[0].row ? sel[0].col : 0, c1 = at === sel[1].row ? sel[1].col : row.text.length + 1;
      if (c1 > c0) hi = [c0, c1];
    }
    return h_flex().relative().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "2a")).when(kind === "-", (e) => e.bg(t.ansi1 + "2a"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(old === undefined ? "" : String(old)))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().children(row.parts.map((p) => div().flex_none().whitespace_nowrap().text_color(p.color).when(p.strong, (e) => e.bg(strong)).child(p.text))))
      .when(Boolean(hi), (e) => e.child(div().absolute().top(0).h(height).left(this.textLeft(size) + hi[0] * charWidth(size)).w((hi[1] - hi[0]) * charWidth(size)).bg(t.selection + "99")));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, wide = this.wide;
    const staged = this.files.filter((f) => f.staged), unstaged = this.files.filter((f) => !f.staged);
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const canCommit = Boolean(this.root && !this.busy && !this.loading && (this.amend ? this.hasHead : this.message.trim() && staged.length));
    const bare = props()?.bare === true;
    const statusColor = (s) => s === "A" ? t.ansi2 : s === "M" ? t.blocked : t.ansi1;
    const box = (id, on, fn) => div().id(id).size(16).flex_none().flex().items_center().justify_center().rounded(4).border_1().text_size(11)
      .border_color(on ? t.accent : t.input).when(on, (e) => e.bg(t.accent).text_color(t.accent_foreground)).cursor_pointer()
      .on_click((_e, cx) => fn(cx)).when(on, (e) => e.child(svg("my-icons/check.svg").size(11)));
    const icon = (id, path, color, fn) => div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer().text_color(color)
      .hover((s) => s.bg(t.raised)).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(svg(path).size(14));
    const link = (id, label, fn) => div().id(id).text_size(11).text_color(t.accent).cursor_pointer().hover((s) => s.underline()).on_click((_e, cx) => fn(cx)).child(label);
    const treeRow = (r, tag) => {
      const isStaged = tag === "s", pad = div().w(r.depth * 14).flex_none();
      if (r.dir) {
        const hot = this.hover === r.id;
        return h_flex().id(`row-${r.id}`).h(28).flex_none().px(8).gap(8).items_center().rounded(7).hover((s) => s.bg(t.hover))
          .on_hover((h, cx) => { if (h) this.hover = r.id; else if (this.hover === r.id) { this.hover = null; this.armed = null; } cx.notify(); })
          .child(pad)
          .child(box(`stage-${r.id}`, isStaged, (cx) => this.stageFiles(r.files, isStaged, cx)))
          .child(h_flex().id(`dir-${r.id}`).flex_1().min_w(0).h_full().gap(6).items_center().cursor_pointer()
            .on_click((_e, cx) => { this.collapsed.has(r.id) ? this.collapsed.delete(r.id) : this.collapsed.add(r.id); cx.notify(); })
            .child(svg(`my-icons/chevron-${r.open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
            .child(div().min_w(0).truncate().text_color(t.muted).child(r.name))
            .child(div().text_size(11).text_color(t.dim).child(String(r.files.length))))
          .when(hot, (e) => e.child(icon(`revert-${r.id}`, "my-icons/revert.svg", this.armed === r.id ? t.ansi1 : t.muted, (cx) => this.revertFiles(r.files, r.id, cx))));
      }
      const f = r.f, hovered = this.hover === f.key, armed = this.armed === f.key;
      return h_flex().id(`row-${f.key}`).on_hover((h, cx) => { if (h) this.hover = f.key; else if (this.hover === f.key) { this.hover = null; this.armed = null; } cx.notify(); }).h(28).flex_none().px(8).gap(8).items_center().rounded(7)
        .when(this.open === f.key, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .child(pad)
        .child(box(`stage-${f.key}`, f.staged, (cx) => this.stageFiles([f], f.staged, cx)))
        .child(h_flex().id(`open-${f.key}`).flex_1().min_w(0).h_full().gap(8).items_center().cursor_pointer().on_click((_e, cx) => this.pick(f.key, cx))
          .child(div().w(14).flex_none().text_size(11).text_color(statusColor(f.status)).child(f.status))
          .child(div().flex_1().min_w(0).truncate().child(r.name))
          .when(!hovered && f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
          .when(!hovered && f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`))))
        .when(hovered, (e) => e.child(h_flex().gap(2).flex_none().items_center()
          .when(!this.on && f.status !== "D", (e) => e.child(icon(`file-${f.key}`, "my-icons/open-file.svg", t.muted, () => run("tab.new", { mod: "my-file-viewer", props: { file: `${this.root}/${f.path}` }, name: f.path.split("/").pop() }))))
          .child(icon(`revert-${f.key}`, "my-icons/revert.svg", armed ? t.ansi1 : t.muted, (cx) => this.revertFiles([f], f.key, cx)))));
    };
    let rowCount = 0;
    const section = (title, list, tag) => {
      if (!list.length) return [];
      const rows = treeRows(buildTree(list), tag, 0, "", this.collapsed);
      rowCount += rows.length + 1;
      return [
        h_flex().h(26).flex_none().px(8).items_center()
          .child(div().text_size(11).font_semibold().text_color(t.muted).child(`${title} · ${list.length}`)).child(div().flex_1())
          .child(link(`all-${tag}`, tag === "s" ? "Unstage all" : "Stage all", (cx) => this.stageAll(tag === "s", cx))),
        ...rows.map((r) => treeRow(r, tag)),
      ];
    };
    const tree = [...section("Staged", staged, "s"), ...section("Changes", unstaged, "u")];

    const head = h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
      .when(bare, (el) => el.text_size(12.5))
      .when(!bare, (el) => el.border_b(1).border_color(t.border))
      .child((bare ? div().font_medium() : div().font_semibold()).child("Changes"))
      .when(Boolean(this.branch), (e) => e.child(div().px(5).py(1).max_w(150).truncate().rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(this.branch)))
      .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`))
      .when(!wide, (e) => e.child(div().id("to-tab").p(4).rounded(6).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("tab.new", { mod: "my-changes", name: "Changes", props: { folder: this.root } })).child(svg("my-icons/expand.svg").size(14))));
    // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
    const list = div().flex_1().min_h(44).when(!wide, (e) => e.max_h(rowCount * 28 + 12)).relative().border_b(1).border_color(t.border)
      .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6)
        .children(tree)
        .when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
      .child(Scrollbar.vertical("changes-list").absolute().inset_0());
    const limited = this.limited ? div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files") : null;
    const diff = div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
      .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar().cursor_text().track_scroll(this.diffX)
        .on_mouse_down("left", (e, cx) => this.clickDiff(e, cx))
        .on_window_mouse_move((e, cx) => this.dragDiff(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.endDrag(cx))
        .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + 2 * this.gutter(size) + 30)).h_full().child(v_virtual_list("changes-diff", this.rows.length, rowHeight(size), (i) => String(i),
          (range) => this.rows.slice(range.start, range.end).map((row, k) => this.diffRow(row, range.start + k, t, size))).size_full().track_scroll(this.diffScroll))))
      .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
      .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes")));
    if ((this.note ?? "") !== this.noteText) { this.noteText = this.note ?? ""; this.noteView.set_value(this.noteText); }
    const noteBtn = (id, icon, fn) => div().id(id).p(4).rounded(5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { fn(); cx.notify(); }).child(svg(icon).size(12));
    const note = this.note ? v_flex().flex_none().border_t(1).border_color(t.border)
      .child(h_flex().h(28).px(10).gap(4).items_center().child(div().flex_1().text_size(11).text_color(this.noteOk ? t.ansi2 : t.ansi1).child(this.noteOk ? "Done" : "Git output"))
        .child(noteBtn("note-size", this.noteBig ? "my-icons/unzoom.svg" : "my-icons/expand.svg", () => { this.noteBig = !this.noteBig; }))
        .child(noteBtn("note-close", "my-icons/close.svg", () => { this.note = null; })))
      .child(div().h(this.noteBig ? 440 : 150).px(6).pb(6).child(Editor.new(this.noteView).size_full().font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5))) : null;
    const footer = v_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
      .child(h_flex().gap(8)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(canCommit ? t.solid : t.raised).text_color(canCommit ? t.solid_foreground : t.dim).text_size(12).when(canCommit, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx))
          .child(this.busy ? "Working…" : this.amend ? "Amend" : staged.length ? `Commit (${staged.length})` : "Commit")))
      .child(h_flex().gap(8).items_center().text_size(12).when(!this.hasHead, (e) => e.opacity(0.5))
        .child(box("amend", this.amend, (cx) => this.toggleAmend(cx)))
        .child(div().text_color(t.muted).child("Amend last commit"))
        .when(Boolean(this.merge), (e) => {
          const m = this.merge, ready = m.ahead > 0 && !this.busy && !this.files.length;
          const count = (icon, n, color) => h_flex().gap(2).items_center().text_size(11.5).text_color(n ? color : t.dim).child(svg(icon).size(11)).child(String(n));
          return e.child(div().flex_1())
            .child(h_flex().gap(6).items_center().child(count("my-icons/arrow-up.svg", m.ahead, t.ansi2)).child(count("my-icons/arrow-down.svg", m.behind, t.blocked)))
            .child(div().id("merge").text_size(12).text_color(ready ? t.accent : t.dim)
              .when(ready, (x) => x.cursor_pointer().hover((h) => h.underline())).on_click((_e, cx) => this.mergeMain(cx)).child(h_flex().gap(4).items_center().child("Merge").child(svg("my-icons/arrow-right.svg").size(12)).child(m.branch)));
        }));
    const open = this.files.find((f) => f.key === this.open);
    const title = h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
      .when(Boolean(open), (e) => e.child(div().text_size(11).text_color(statusColor(open.status)).child(open.status))
        .child(div().flex_1().min_w(0).truncate().child(open.path))
        .child(div().text_size(11).text_color(t.dim).child(open.staged ? "staged" : "")))
      .when(!open, (e) => e.child(div().text_color(t.dim).child("No file selected")));

    return h_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .on_size_change((s, cx) => { if ((s.width >= 720) !== this.wide) { this.wide = s.width >= 720; cx.notify(); } })
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        const m = e.modifiers;
        if (!this.typing && m?.platform && !m.shift && !m.alt && !m.control) {
          if (e.key === "a" && this.rows.length) { this.selectAll(cx); cx.stop_propagation(); }
          else if (e.key === "c" && this.selRange()) { this.copySel(cx); cx.stop_propagation(); }
        }
      })
      .when(!wide, (el) => el.child(v_flex().size_full().min_h(0).flex_1().child(head).child(list).children(limited ? [limited] : []).child(diff).children(note ? [note] : []).child(footer)))
      .when(wide, (el) => el
        .child(v_flex().w(340).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
          .child(head).child(list).children(limited ? [limited] : []).children(note ? [note] : []).child(footer))
        .child(v_flex().flex_1().min_w(0).h_full().min_h(0).child(title).child(diff)));
  }
}
