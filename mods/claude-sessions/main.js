// Past Claude Code sessions from ~/.claude/projects, newest first. Type to
// filter by title, folder or the text inside sessions (search.pl over the transcripts), ↑/↓ or cmd-k/cmd-j and Enter (or click) to resume: a session already
// running in a Herdr terminal is shown (its space and tab); else a new tab runs
// `claude --resume <id>` in the session's folder, in the space already there,
// else a new space. Esc closes. Opened from the palette ("Claude sessions").

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { exec, appHome, home, spaces, run, theme, props, closeOverlay, checking, terminals } from "herdr";

const MAX_ROWS = 50;

// A JSON string body, maybe cut mid-escape by the scanner's 2000-char limit.
function decode(s) {
  for (let i = 0; i < 6; i++) {
    try { return JSON.parse(`"${s.slice(0, s.length - i)}"`); } catch {}
  }
  return s;
}

function parse(stdout) {
  return stdout.split("\n").filter(Boolean).map((line) => {
    const [file, mtime, cwd, custom, ai, prompt] = line.split("\t").map(decode);
    const title = (custom || ai || prompt || "").replace(/\s+/g, " ").trim();
    return { id: file.split("/").pop().replace(/\.jsonl$/, ""), mtime: Number(mtime), cwd, title };
  }).filter((s) => s.title && s.cwd).sort((a, b) => b.mtime - a.mtime);
}

function ago(mtime) {
  const d = Date.now() / 1000 - mtime;
  if (d < 3600) return `${Math.max(1, Math.floor(d / 60))}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  if (d < 86400 * 60) return `${Math.floor(d / 86400)}d`;
  return `${Math.floor(d / (86400 * 30))}mo`;
}

// Claude Code keeps one file per running instance in ~/.claude/sessions (pid, sessionId). The terminal an
// instance runs in is in its environment (HC_TERMINAL_ID): session id -> terminal address, for live ones only.
async function runningSessions() {
  const files = await exec("/bin/sh", ["-c", 'for f in "$HOME"/.claude/sessions/*.json; do cat "$f"; echo; done']);
  const entries = files.stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e?.pid && e.sessionId && e.entrypoint === "cli");
  if (!entries.length) return {};
  const ps = await exec("ps", ["eww", "-o", "pid=,command=", "-p", entries.map((e) => e.pid).join(",")]);
  const live = new Set(terminals().filter((x) => x.state === "live").map((x) => x.address));
  const byPid = {};
  for (const line of ps.stdout.split("\n")) {
    const pid = /^\s*(\d+)/.exec(line)?.[1], term = /\bHC_TERMINAL_ID=(\S+)/.exec(line)?.[1];
    if (pid && term) byPid[pid] = term;
  }
  const map = {};
  for (const e of entries) if (live.has(byPid[e.pid])) map[e.sessionId] = byPid[e.pid];
  return map;
}

// Per word (any case): Map of session id -> {pre, hit, post}, a snippet of its first match in the
// transcript text that index.pl keeps. search.pl does the lookup, about 0.2 s.
async function searchText(words) {
  // Spellings as typed, capitalised, upper; ASCII lowered like search.pl lowers the text.
  const spell = (w) => [...new Set([w, w[0].toUpperCase() + w.slice(1), w.toUpperCase()])].map((v) => v.replace(/[A-Z]/g, (c) => c.toLowerCase())).join("|");
  const dir = `${appHome()}/mods/claude-sessions`;
  const r = await exec("/usr/bin/perl", [`${dir}/search.pl`, `${dir}/.idx`, ...words.map(spell)], { timeout: 60000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `perl exited ${r.code}`);
  const maps = words.map(() => new Map());
  for (const l of r.stdout.split("\n")) {
    const [i, id, pre, hit, post] = l.split("\t");
    if (id) maps[i].set(id, { pre, hit, post });
  }
  return maps;
}

export default class ClaudeSessions extends View {
  init(_props, cx) {
    this.filter = "";
    this.running = {}; // session id -> terminal address, for sessions open in Herdr now
    this.at = 0;
    this.loading = true;
    this.error = null;
    this.hits = new Map(); // word -> Map(session id -> snippet), null while searching
    this.indexed = false; // index.pl has caught up with the transcripts
    this.searching = 0;
    this.stamp = 0;
    try { this.sessions = JSON.parse(localStorage.getItem("sessions") ?? "[]"); } catch { this.sessions = []; }
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Search sessions by title, folder or text…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
      this.searchText(cx);
    });
    this.input.on("submit", () => this.open(this.rows()[this.at]));
    this.input.focus();
    if (checking()) return;
    cx.timer.after(600, () => this.input.focus());
    cx.spawn(async (cx) => {
      this.running = await runningSessions().catch(() => ({}));
      cx.notify();
    });
    cx.spawn(async (cx) => {
      const dir = `${appHome()}/mods/claude-sessions`;
      // Hidden folder: Herdr doesn't reload the mod when it changes. First run reads everything, later ones what changed.
      await exec("/usr/bin/perl", [`${dir}/index.pl`, `${dir}/.idx`], { timeout: 300000 }).catch((e) => { this.error = String(e?.message ?? e); });
      this.indexed = true;
      this.hits.clear();
      this.searchText(cx);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try {
        const dir = `${appHome()}/mods/claude-sessions`;
        // Hidden file: Herdr doesn't reload the mod when it changes.
        const r = await exec("/usr/bin/perl", [`${dir}/scan.pl`, `${dir}/.scan-cache.tsv`], { timeout: 60000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `perl exited ${r.code}`);
        this.sessions = parse(r.stdout);
        localStorage.setItem("sessions", JSON.stringify(this.sessions));
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  // After a pause in typing, look up each new word in the transcripts.
  searchText(cx) {
    const stamp = ++this.stamp;
    cx.timer.after(150, (cx) => {
      if (stamp !== this.stamp || checking() || !this.indexed) return;
      const fresh = [...new Set(this.words())].filter((w) => w.length >= 2 && !this.hits.has(w));
      if (!fresh.length) return;
      for (const w of fresh) this.hits.set(w, null);
      this.searching++;
      cx.spawn(async (cx) => {
        try {
          (await searchText(fresh)).forEach((m, i) => this.hits.set(fresh[i], m));
        } catch (e) {
          for (const w of fresh) this.hits.delete(w);
          this.error = String(e?.message ?? e);
        }
        this.searching--;
        cx.notify();
      });
    });
  }

  words() {
    return this.filter.toLowerCase().split(/\s+/).filter(Boolean);
  }

  // A word matches in the title or folder, or in the transcript (once looked up). Title matches
  // come first, then transcript-only ones, each newest first; `snip` is the first transcript match.
  rows() {
    const words = this.words();
    const named = [], texty = [];
    for (const s of this.sessions) {
      const hay = `${s.title} ${s.cwd}`.toLowerCase();
      let snip = null;
      const ok = words.every((w) => {
        if (hay.includes(w)) return true;
        const hit = this.hits.get(w)?.get(s.id);
        if (hit) snip ??= hit;
        return Boolean(hit);
      });
      if (ok) (words.every((w) => hay.includes(w)) ? named : texty).push({ ...s, snip });
    }
    return named.concat(texty);
  }

  dismiss() {
    closeOverlay(props().overlay);
  }

  // Herdr's final call when the overlay goes (not the Esc handler): free the input's native state.
  async close() {
    this.input.release();
  }

  async open(s) {
    if (!s) return;
    // Fresh look: a session may have started or ended since the list opened.
    const running = await runningSessions().catch(() => this.running);
    this.dismiss();
    if (running[s.id]) return void run("agent.focus", { terminal: running[s.id] });
    const argv = ["claude", "--resume", s.id];
    const space = spaces().find((p) => !p.machine && p.folder === s.cwd);
    if (space) run("tab.new", { space: space.id, folder: s.cwd, argv });
    else run("space.new", { folder: s.cwd, argv });
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const shown = rows.slice(0, MAX_ROWS);
    this.at = Math.max(0, Math.min(this.at, shown.length - 1));
    const h = home();

    const row = (s, i) =>
      h_flex()
        .id(`cs-${s.id}`)
        .h(32)
        .flex_none()
        .mx(4)
        .px(10)
        .gap(10)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .when(i === this.at, (el) => el.bg(t.hover))
        .hover((el) => el.bg(t.hover))
        .on_click(() => this.open(s))
        .when(Boolean(this.running[s.id]), (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
        .child(s.snip
          ? div().max_w(300).flex_none().truncate().text_color(t.foreground).child(s.title)
          : div().flex_1().min_w(0).truncate().text_color(t.foreground).child(s.title))
        .when(s.snip, (el) => el.child(
          h_flex().flex_1().min_w(0).overflow_hidden().text_size(12).text_color(t.muted)
            .child(div().flex_none().whitespace_nowrap().child(`“${s.snip.pre}`))
            .child(div().flex_none().whitespace_nowrap().font_semibold().text_color(t.foreground).child(s.snip.hit))
            .child(div().flex_none().whitespace_nowrap().child(`${s.snip.post}”`))))
        .child(div().max_w(s.snip ? 110 : 220).flex_none().truncate().text_size(11).text_color(t.dim)
          .child(s.snip ? s.cwd.split("/").pop() : s.cwd.startsWith(h) ? "~" + s.cwd.slice(h.length) : s.cwd))
        .child(div().w(32).flex_none().text_size(11).text_color(t.muted).child(ago(s.mtime)));

    const status = this.error
      ? `Scan failed: ${this.error}`
      : this.loading
        ? (this.sessions.length ? "Refreshing…" : "Scanning ~/.claude/projects…")
        : this.words().length && (this.searching || !this.indexed)
        ? (this.indexed ? "Searching text…" : "Indexing text…")
        : `${rows.length} session${rows.length === 1 ? "" : "s"}${rows.length > MAX_ROWS ? `, first ${MAX_ROWS} shown: type to narrow` : ""}`;

    return v_flex()
      .id("claude-sessions")
      .track_focus(this.handle)
      .w_full()
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.dismiss();
        if (!shown.length) return;
        // cmd-j / cmd-k move like down / up.
        const cmd = e.modifiers?.platform && !e.modifiers.shift && !e.modifiers.alt;
        if (k === "down" || (cmd && k === "j")) this.at = (this.at + 1) % shown.length;
        else if (k === "up" || (cmd && k === "k")) this.at = (this.at + shown.length - 1) % shown.length;
        else return;
        this.scroll.scroll_to_item(this.at);
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex().items_center()
          .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Claude sessions"))
          .child(div().text_size(11).text_color(this.error ? t.blocked : t.dim).child(status)),
      )
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("my-icons/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex()
          .id("cs-list")
          // The popup sizes to its content, so the list needs a height of its own.
          .h(Math.min(shown.length * 32, 520))
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .children(shown.map(row)),
      );
  }
}
