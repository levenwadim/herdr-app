// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, run, exec, readTextFile, watchFolder, theme, settings, window, props, checking, shared, setShared } from "herdr";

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

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// ---- Search in files: git grep (honours .gitignore, includes untracked files), --no-index outside a repo.
const MAX_HITS = 500, ROW = 26;

// The pattern as a JS regexp, to mark the matches in a result line. Throws when it is not valid.
function matcher({ text, cs, word, regex }) {
  let src = regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (word) src = `\\b(?:${src})\\b`;
  return new RegExp(src, cs ? "g" : "gi");
}

// stdout of the search -> { path, lines: [{ n, segs }] } per file, in the order found.
function groupHits(stdout, re) {
  const files = new Map();
  for (const l of stdout.split("\n")) {
    const a = l.indexOf("\0"), b = l.indexOf("\0", a + 1);
    if (a < 0 || b < 0) continue;
    const path = l.slice(0, a);
    if (!files.has(path)) files.set(path, []);
    files.get(path).push({ n: +l.slice(a + 1, b), segs: snippet(l.slice(b + 1), re) });
  }
  return [...files].map(([path, lines]) => ({ path, lines }));
}

// A result line without its indent, cut to about 240 characters, starting just before the first match: [{ t, hit? }].
function snippet(text, re) {
  const body = text.trim(); // no indent, no CR of a CRLF file
  if (!re) return [{ t: body.slice(0, 240) }];
  const first = new RegExp(re.source, re.flags).exec(body);
  const from = first && first.index > 24 ? first.index - 14 : 0, win = body.slice(from, from + 240);
  const segs = from ? [{ t: "…" }] : [];
  let pos = 0;
  for (const m of win.matchAll(re)) {
    if (!m[0]) continue;
    if (m.index > pos) segs.push({ t: win.slice(pos, m.index) });
    segs.push({ t: m[0], hit: true });
    pos = m.index + m[0].length;
  }
  if (pos < win.length) segs.push({ t: win.slice(pos) });
  return segs;
}

// The first MAX_HITS + 1 matching lines of the folder, as git grep prints them with -z: path \0 line \0 text.
// In a repo: tracked and untracked files, minus the ignored ones. Elsewhere (git says "not a git repository"):
// --no-index, which also honours a .gitignore and, being multithreaded, is ~35x faster than BSD grep -r.
// Errors come back in stderr (the pipe leaves it alone).
async function search(q, cwd, on) {
  // Locale: C for an ASCII query (git grep -i in a UTF-8 locale is 30-200x slower: "the" took 14 s in a repo with
  // a CJK file); UTF-8 otherwise, or -i would not fold Cyrillic and the like.
  const locale = /^[\x00-\x7f]*$/.test(q.text) ? "C" : "en_US.UTF-8";
  const script = `export LC_ALL="$1"; shift; "$@" | cut -b1-3000 | head -n ${MAX_HITS + 1}`; // cut: a minified file's one-megabyte line is not shipped 500 times
  const git = (scope, mode, rest = []) => exec("sh", ["-c", script, "sh", locale,
    "git", "--no-optional-locks", "grep", ...scope, "-I", "-n", "-z", ...(q.cs ? [] : ["-i"]), ...(q.word ? ["-w"] : []), mode, "-e", q.text, "--", ...rest], { cwd, on, timeout: 20000 });
  const find = (scope, rest) => git(scope, q.regex ? "-P" : "-F", rest).then((r) =>
    q.regex && /Perl-compatible/.test(r.stderr) ? git(scope, "-E", rest) : r); // a git built without PCRE
  const r = await find(["--untracked"]);
  if (r.stdout || !/not a git repository/i.test(r.stderr)) return r;
  return find(["--no-index", "--exclude-standard"], [":(exclude,glob)**/node_modules/**", ":(exclude,glob)**/.venv/**"]);
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // Search: the query and its three switches, and the answer (null, { error } or { files, total, more }).
    this.q = { text: "", cs: false, word: false, regex: false };
    this.searchOpen = false; this.searchSeen = 0; this.hits = null; this.searching = false; this.stamp = 0; this.foldedHits = new Set();
    this.input = InputState.new({ placeholder: "Search" });
    this.input.on("change", (_e, cx) => { this.q.text = this.input.value(); this.find(cx, 150); });
    this.input.on("submit", (_e, cx) => this.find(cx, 0));
    if (checking()) return;
    setShared("files.searchOpen", false); // my-tabs reads it to make the key a toggle
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  // Searches the folder after `wait` ms without another keystroke or switch.
  find(cx, wait) {
    const stamp = ++this.stamp, { text } = this.q;
    if (!text) { this.hits = null; this.searching = false; return cx.notify(); }
    cx.timer.after(wait, (cx) => {
      if (stamp !== this.stamp || !this.context?.cwd) return;
      const q = { ...this.q }, { cwd, on } = this.context, context = this.context;
      let re = null;
      try { re = matcher(q); } catch { /* PCRE-only syntax: still searched, just not marked */ }
      this.searching = true; cx.notify();
      cx.spawn(async (cx) => {
        let hits;
        try {
          const r = await search(q, cwd, on);
          if (!r.stdout && r.stderr.trim()) hits = { error: `${q.regex ? "Invalid regular expression · " : ""}${r.stderr.trim().split("\n")[0].replace(/^fatal: /, "")}` };
          else {
            const lines = r.stdout.split("\n").filter(Boolean), more = lines.length > MAX_HITS;
            const files = groupHits(lines.slice(0, MAX_HITS).join("\n"), re);
            hits = { files, total: Math.min(lines.length, MAX_HITS), more };
          }
        } catch (e) { hits = { error: /timed out|timeout/i.test(String(e)) ? "The search took too long" : String(e?.message ?? e) }; }
        if (stamp !== this.stamp || !this.current(context)) return;
        this.hits = hits; this.searching = false; this.foldedHits.clear();
        cx.notify();
      });
    });
  }

  setSearchOpen(open, cx) {
    this.searchOpen = open;
    setShared("files.searchOpen", open);
    if (open) { this.show(null); this.input.focus(); }
    else this.input.blur();
    cx.notify();
  }

  // The key (my-tabs sets shared "files.search" to { at, close }): open the search, with the typed text
  // selected so the next letters replace it, or close it when it was already open.
  keySearch(close, cx) {
    this.setSearchOpen(!close, cx);
    if (close) return;
    this.input.set_selected_range({ start: 0, end: this.input.value().length });
    // The panel may only just have appeared: take the keyboard once more when it has.
    cx.timer.after(200, () => { if (this.searchOpen) this.input.focus(); });
  }

  toggleSearch(cx) { this.setSearchOpen(!this.searchOpen, cx); }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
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

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.stamp++; this.hits = null; this.searching = false;
      if (this.searchOpen && this.q.text) this.find(cx, 0); // the results follow the folder
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // A local file opens in its own tab in the viewer; a remote one (the viewer reads local files only) keeps the inline preview.
  open(path, name, cx, line = null) {
    if (this.on) return this.show(path, cx);
    run("tab.new", { mod: "my-file-viewer", props: { file: under(this.root, path), line }, name });
  }

  // The preview editor and the search input hold native state: free them with the copy.
  async close() {
    this.code?.release();
    this.input.release();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.open(path, entry.name, cx))
        .child(entry.dir ? svg(`my-icons/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`my-icons/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // The search row: the field with its three switches (case, whole word, regular expression).
  searchBox(t) {
    const sw = (id, label, key, tip) => {
      const on = this.q[key];
      return div().id(id).h(22).min_w(24).px(4).flex().flex_none().items_center().justify_center().rounded(5).text_size(11.5).font_semibold().cursor_pointer()
        .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.accent + "55")).hover((x) => x.bg(t.hover))
        .on_click((_e, cx) => { this.q[key] = !this.q[key]; this.find(cx, 0); cx.notify(); })
        .tooltip(tip).child(div().when(key === "word", (el) => el.underline()).child(label));
    };
    return div().px(10).pt(8).pb(8).flex_none().child(
      h_flex().id("search-box").h(32).pl(10).pr(5).gap(2).items_center().rounded(8).border_1().border_color(t.accent).bg(t.background)
        .on_key_down((e, cx) => { if (e.key === "escape") this.toggleSearch(cx); })
        .child(Input.new(this.input).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        .child(sw("sw-case", "Aa", "cs", "Match case")).child(sw("sw-word", "ab", "word", "Match whole word")).child(sw("sw-regex", ".*", "regex", "Use regular expression")));
  }

  // The answer: a summary line, then the matching lines grouped by file (click a line to open the file there).
  // A virtual list: 500 lines built at once cost ~60 ms per render, the visible 30 almost nothing.
  results(t) {
    const h = this.hits, mono = settings().font_family ?? "JetBrains Mono";
    const summary = h?.error ? { text: h.error, color: t.blocked }
      : !h ? { text: "Searching…", color: t.muted }
      : !h.total ? { text: this.searching ? "Searching…" : "No results", color: t.muted }
      : { text: `${h.total}${h.more ? "+" : ""} result${h.total === 1 ? "" : "s"} in ${h.files.length} file${h.files.length === 1 ? "" : "s"}${h.more ? " · refine the search" : ""}${this.searching ? " · searching…" : ""}`, color: t.muted };
    // One row per file, then one per shown line; every row is ROW high. Keys: "f:<path>" and "l:<line>:<path>".
    const rows = [];
    for (const f of h?.files ?? []) {
      rows.push({ key: `f:${f.path}`, f });
      if (!this.foldedHits.has(f.path)) for (const l of f.lines) rows.push({ key: `l:${l.n}:${f.path}`, f, l });
    }
    const row = ({ f, l }) => {
      const slash = f.path.lastIndexOf("/");
      if (!l) {
        const open = !this.foldedHits.has(f.path);
        return h_flex().h(ROW).px(8).gap(6).items_center().rounded(7).cursor_pointer().hover((x) => x.bg(t.hover))
          .child(svg(`my-icons/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim))
          .child(div().flex_none().max_w(200).truncate().child(f.path.slice(slash + 1)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(slash > 0 ? f.path.slice(0, slash) : ""))
          .child(div().min_w(18).h(18).px(5).flex().flex_none().items_center().justify_center().rounded(9).bg(t.accent).text_color(t.accent_foreground).text_size(10.5).child(String(f.lines.length)));
      }
      return h_flex().h(ROW).pl(32).pr(8).gap(8).items_center().rounded(6).cursor_pointer().hover((x) => x.bg(t.hover))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(12).font_family(mono)
          .children(l.segs.map((g) => div().flex_none().whitespace_nowrap().text_color(g.hit ? t.foreground : t.muted).when(g.hit, (x) => x.bg(t.accent + "55")).child(g.t))))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(l.n)));
    };
    const click = (key, cx) => {
      const r = rows.find((x) => x.key === key); // the list is rebuilt before a click lands: look the key up in the current rows
      if (!r) return;
      if (r.l) this.open(r.f.path, r.f.path.slice(r.f.path.lastIndexOf("/") + 1), cx, r.l.n);
      else { this.foldedHits.has(r.f.path) ? this.foldedHits.delete(r.f.path) : this.foldedHits.add(r.f.path); cx.notify(); }
    };
    return v_flex().flex_1().min_h(0).p(6)
      .child(div().px(8).py(4).flex_none().text_size(12).text_color(summary.color).child(summary.text))
      .child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list("search-results", rows.length, ROW, (i) => rows[i].key, (range) => rows.slice(range.start, range.end).map(row)).size_full().on_item_click(click))
        .child(Scrollbar.vertical("search-results").viewport_from_layout().absolute().inset_0()));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const press = shared("files.search");
    if (press && press.at !== this.searchSeen) {
      this.searchSeen = press.at;
      if (Date.now() - press.at < 3000) cx.spawn(async (cx) => this.keySearch(press.close, cx)); // not an old press seen by a copy that just started
    }
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    const showResults = this.searchOpen && Boolean(this.q.text);
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child(svg("my-icons/arrow-left.svg").size(14))))
        .child((bare ? div().font_medium() : div().font_semibold()).child(this.searchOpen && !this.file ? "Search" : "Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!this.file, el => el.child(div().id("files-search").p(4).flex_none().rounded(6).cursor_pointer().text_color(this.searchOpen ? t.foreground : t.dim)
          .when(this.searchOpen, x => x.bg(t.raised)).hover(x => x.bg(t.hover))
          .tooltip("Search in files (⌘⇧F)").on_click((_e, cx) => this.toggleSearch(cx)).child(svg("my-icons/search.svg").size(14)))))
      .when(!this.file && this.searchOpen, el => el.child(this.searchBox(t)))
      .when(showResults && !this.file, el => el.child(this.results(t)))
      .when(!this.file && !this.searchOpen, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
