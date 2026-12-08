// Read-only file viewer: props { file, line }, in its own tab. Own rows (not the built-in Editor) so the gutter
// can show VS Code-style change bars and spacing; selection and copy are ours too, like in my-changes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView, EditorState, Editor, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { props, theme, settings, exec, home, readTextFile, writeTextFile } from "herdr";
import { rowHeight, charWidth, PAD, GAP, BAR, tokenize, codeRows, markChanges, readHead } from "./codeview.js";

const RENDERED = { md: "markdown", markdown: "markdown", mdx: "markdown", html: "html", htm: "html" };
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html", mdx: "md", zsh: "sh", bash: "sh", pyi: "py" };
const extOf = (file) => (file.includes(".") ? file.split(".").pop().toLowerCase() : "txt");
const SAVE_DELAY = 800; // ms of quiet after the last keystroke before autosave

export default class FileViewer extends View {
  init(_props, cx) {
    this.key = null; this.rows = null; this.error = null; this.file = null; this.lang = "txt"; this.longest = 0; this.gutterChars = 3;
    this.sel = null; this.dragging = false; this.text = ""; this.mode = "preview"; this.cut = false; this.edit = null; this.editTok = 0; this.note = null;
    this.scroll = VirtualListScrollHandle.new(); this.scrollX = ScrollHandle.new(); this.handle = cx.focus_handle();
  }

  want() {
    const p = props();
    return p?.file ? { file: p.file, line: p.line ?? null, n: 0 } : null;
  }

  load(want, cx) {
    const old = this.edit; this.edit = null; this.editTok++; if (old) this.closeEdit(old);
    this.rows = null; this.sel = null; this.error = null; this.note = null; this.file = want.file; this.text = "";
    this.mode = RENDERED[extOf(want.file)] && !want.line ? "preview" : "source"; // a line is in the source, not the rendered page
    cx.spawn(async (cx) => {
      try {
        const head = await readHead(want.file);
        if (this.key !== this.keyOf(want)) return;
        if (!head) { this.error = "This file is no longer available"; return; }
        if (head.text.includes("\0")) { this.error = "Binary file · no text preview"; return; }
        this.cut = head.cut; // a truncated file must not be edited: saving would drop the rest
        const rows = this.setText(head.text, head.cut);
        if (want.line > 1) this.scroll.scroll_to_item(Math.min(rows.length - 1, want.line - 1));
        cx.notify();
        await this.mark(rows, want.file); // the bars come in when git answers; the text is already there
      } catch { this.error = "Cannot open this file"; }
      finally { cx.notify(); }
    });
  }

  setText(text, cut) {
    this.text = text;
    const rows = codeRows(cut ? text + "\n… (file truncated)" : text);
    this.lang = extOf(this.file);
    this.longest = rows.reduce((m, r) => Math.max(m, r.text.length), 0); // not Math.max(...): too many rows overflow the stack
    this.gutterChars = Math.max(3, String(rows.length).length);
    return this.rows = rows;
  }

  // ---- Edit mode: the built-in Editor on the full file, autosaved. ----
  setMode(mode, cx) {
    if (mode === this.mode) return;
    const e = this.mode === "edit" ? this.edit : null;
    this.editTok++; this.note = null; this.edit = null; this.mode = mode;
    if (e) this.leaveEdit(e, cx); else if (mode === "edit") this.enterEdit(cx);
  }

  enterEdit(cx) {
    const file = this.file, tok = this.editTok;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(file); // the snapshot writeTextFile compares against
        if (tok !== this.editTok) return;
        if (text === null) throw new Error("This file is no longer available");
        const t = theme(), ext = extOf(file);
        const state = EditorState.new({ language: LANG[ext] ?? ext, readonly: false, value: text, font_family: settings().font_family,
          syntax: { keyword: t.ansi5, string: t.ansi3, comment: t.muted, function: t.ansi4, type: t.ansi6, number: t.ansi6, constant: t.ansi6 } });
        const e = this.edit = { file, state, expected: text, seq: 0, dirty: false, saving: false, error: null, chain: Promise.resolve() };
        state.on("change", (_ev, cx) => {
          e.dirty = true; const seq = ++e.seq; cx.notify();
          cx.spawn(async (cx) => { await cx.sleep(SAVE_DELAY); if (seq === e.seq) { await this.save(e); cx.notify(); } });
        });
        state.on("blur", (_ev, cx) => cx.spawn(async (cx) => { await this.save(e); cx.notify(); }));
        state.focus();
      } catch (err) { this.mode = "source"; this.note = String(err?.message ?? err); }
      finally { cx.notify(); }
    });
  }

  // Saves are chained so two never race; a rejected write (the file changed on disk) stops autosave and shows why.
  save(e) {
    return e.chain = e.chain.then(async () => {
      const text = e.state.value();
      if (e.error || text === e.expected) { e.dirty = false; return; }
      e.saving = true;
      try { await writeTextFile(e.file, text, e.expected); e.expected = text; e.dirty = e.state.value() !== text; }
      catch (err) { e.error = "Not saved: " + String(err?.message ?? err).slice(0, 120); }
      finally { e.saving = false; }
    });
  }

  async closeEdit(e) { await this.save(e); e.state.release(); }

  // Back to a read mode: the rows show what was written (or what is on disk, if saving failed).
  leaveEdit(e, cx) {
    cx.spawn(async (cx) => {
      try {
        await this.save(e);
        const text = e.error ? await readTextFile(e.file) : e.state.value();
        e.state.release();
        if (text !== null && this.file === e.file && !this.edit) { const rows = this.setText(text, false); this.sel = null; cx.notify(); await this.mark(rows, e.file); }
      } finally { cx.notify(); }
    });
  }

  async close() { if (this.edit) await this.closeEdit(this.edit); }

  // Change marks against HEAD. Outside git (or on any git error) the bars just stay off.
  async mark(rows, file) {
    const cwd = file.slice(0, file.lastIndexOf("/")) || "/";
    const git = (args) => exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd }).catch(() => null);
    const st = await git(["status", "--porcelain=v1", "--", file]);
    if (!st || st.code !== 0 || !st.stdout) return; // clean, ignored or not in a repo
    if (/^(\?\?|A )/.test(st.stdout)) { for (const r of rows) r.change = "a"; return; } // new file
    const d = await git(["diff", "HEAD", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--", file]);
    if (d?.code === 0) markChanges(rows, d.stdout);
  }

  keyOf(w) { return `${w.file}:${w.line}:${w.n}`; }

  numW(size) { return Math.ceil(this.gutterChars * charWidth(size)); }
  textLeft(size) { return PAD + this.numW(size) + 2 * GAP + BAR; }

  // Row and column under the pointer (monospace: a column is a character).
  pos(e) {
    const size = settings().font_size, z = settings().zoom || 1;
    const x = e.local_position.x / z + this.scrollX.offset().x, y = e.local_position.y / z + this.scroll.offset().y;
    const row = Math.max(0, Math.min(this.rows.length - 1, Math.floor(y / rowHeight(size))));
    const len = this.rows[row]?.text.length ?? 0;
    if (y >= this.rows.length * rowHeight(size)) return { row, col: len };
    if (y < 0) return { row, col: 0 };
    return { row, col: Math.max(0, Math.min(len, Math.round((x - this.textLeft(size)) / charWidth(size)))) };
  }

  selRange() {
    const s = this.sel;
    if (!s || (s.a.row === s.b.row && s.a.col === s.b.col)) return null;
    return s.a.row < s.b.row || (s.a.row === s.b.row && s.a.col < s.b.col) ? [s.a, s.b] : [s.b, s.a];
  }

  press(e, cx) {
    if (!this.rows?.length) return;
    this.handle.focus(); // cmd-a / cmd-c reach this mod
    const at = this.pos(e), row = this.rows[at.row];
    if (e.modifiers?.shift && this.sel) { this.sel.b = at; this.dragging = true; return cx.notify(); }
    if (e.click_count === 2) {
      const text = row.text, isWord = (c) => /\w/.test(c ?? "");
      let a = Math.min(at.col, text.length), b = a;
      if (!isWord(text[a]) && isWord(text[a - 1])) a = b = a - 1;
      while (a > 0 && isWord(text[a - 1])) a--;
      while (b < text.length && isWord(text[b])) b++;
      this.sel = { a: { row: at.row, col: a }, b: { row: at.row, col: b } }; this.dragging = true; return this.endDrag(cx);
    }
    if (e.click_count >= 3) { this.sel = { a: { row: at.row, col: 0 }, b: { row: at.row, col: row.text.length } }; this.dragging = true; return this.endDrag(cx); }
    this.sel = { a: at, b: { ...at } }; this.dragging = true; cx.notify();
  }

  selectAll(cx) {
    if (!this.rows?.length) return;
    const last = this.rows.length - 1;
    this.sel = { a: { row: 0, col: 0 }, b: { row: last, col: this.rows[last].text.length } };
    this.dragging = true; this.endDrag(cx);
  }

  drag(e, cx) {
    if (!this.dragging) return;
    if (e.pressed_button !== "left") return void this.endDrag(cx);
    const b = this.pos(e);
    const z = settings().zoom || 1, h = e.bounds?.height ? e.bounds.height / z : null, y = e.local_position.y / z;
    if (y < 0) this.scroll.scroll_to_item(Math.max(0, b.row - 1));
    else if (h && y > h) this.scroll.scroll_to_item(Math.min(this.rows.length - 1, b.row + 1));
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
    for (let i = from.row; i <= to.row; i++) out.push(this.rows[i].text.slice(i === from.row ? from.col : 0, i === to.row ? to.col : undefined));
    cx.write_to_clipboard(out.join("\n"));
  }

  row(row, i, t, size) {
    const height = rowHeight(size), cw = charWidth(size), sel = this.selRange();
    row.parts ??= tokenize(row.text, this.lang, t);
    let hi = null;
    if (sel && i >= sel[0].row && i <= sel[1].row) {
      const c0 = i === sel[0].row ? sel[0].col : 0, c1 = i === sel[1].row ? sel[1].col : row.text.length + 1;
      if (c1 > c0) hi = [c0, c1];
    }
    const color = row.change === "a" ? t.ansi2 : row.change === "m" ? t.ansi4 : null;
    return h_flex().relative().w_full().h(height).flex_none().pl(PAD)
      .child(div().w(this.numW(size)).flex_none().text_right().text_color(t.dim).child(String(row.number)))
      .child(div().w(GAP).flex_none())
      .child(div().w(BAR).h(height).flex_none().when(Boolean(color), (e) => e.bg(color)))
      .child(div().w(GAP).flex_none())
      .child(h_flex().flex_1().min_w(0).overflow_hidden().children(row.parts.map((p) => div().flex_none().whitespace_nowrap().text_color(p.color).child(p.text))))
      // Removed lines: a red tick on the bar, below this row (above the first row for "dt").
      .when(row.change === "d" || row.change === "dt", (e) => e.child(div().absolute().left(PAD + this.numW(size) + GAP).w(BAR + 3).h(2).bg(t.ansi1).when(row.change === "dt", (x) => x.top(0)).when(row.change === "d", (x) => x.bottom(0))))
      .when(Boolean(hi), (e) => e.child(div().absolute().top(0).h(height).left(this.textLeft(size) + hi[0] * cw).w((hi[1] - hi[0]) * cw).bg(t.selection + "99")));
  }

  // Markdown and HTML drawn as a document (no CSS or scripts: the text view supports neither).
  rendered(kind, t) {
    const body = kind === "html" ? this.text.replace(/<(head|script|style)\b[\s\S]*?<\/\1>/gi, "") : this.text;
    const view = kind === "html" ? TextView.html("doc", body) : TextView.markdown("doc", body);
    return div().id("doc-scroll").flex_1().min_h(0).overflow_y_scrollbar().flex().justify_center()
      .child(div().w_full().max_w(860).px(32).py(24).text_size(15).text_color(t.foreground).child(view.selectable(true)));
  }

  render(cx) {
    const t = theme(), want = this.want(), size = settings().font_size;
    if (want && this.keyOf(want) !== this.key) { this.key = this.keyOf(want); this.load(want, cx); }
    const kind = this.file ? RENDERED[this.file.split(".").pop().toLowerCase()] : null;
    const tab = (mode, label) => div().id("view-" + mode).h(20).px(10).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
      .text_color(this.mode === mode ? t.foreground : t.muted).when(this.mode === mode, (e) => e.bg(t.selected)).on_click((_e, cx) => { this.setMode(mode, cx); cx.notify(); }).child(label);
    const ed = this.edit, status = this.mode === "edit" && ed ? (ed.error ?? (ed.saving ? "Saving…" : ed.dirty ? "Unsaved" : "Saved")) : this.note;
    const shown = this.file?.startsWith(home()) ? "~" + this.file.slice(home().length) : this.file;
    return v_flex().id("file-viewer").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const m = e.modifiers;
        if (this.mode === "edit" && this.edit && m?.platform && e.key === "s") { cx.spawn(async (cx) => { await this.save(this.edit); cx.notify(); }); cx.stop_propagation(); }
        else if (this.rows && this.mode !== "edit" && m?.platform && !m.shift && !m.alt && !m.control) {
          if (e.key === "a") { this.selectAll(cx); cx.stop_propagation(); }
          else if (e.key === "c" && this.selRange()) { this.copySel(cx); cx.stop_propagation(); }
        }
      })
      .child(h_flex().h(28).flex_none().px(12).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(shown ?? "No file"))
        .when(Boolean(status), (e) => e.child(div().flex_none().mr(10).text_size(11.5).text_color(ed?.error || this.note ? t.ansi1 : t.dim).child(status)))
        .when(Boolean(this.rows), (e) => e.child(h_flex().flex_none().gap(2).p(2).rounded(7).bg(t.raised)
          .when(Boolean(kind), (x) => x.child(tab("preview", "Preview")))
          .child(tab("source", "Source"))
          .when(!this.cut, (x) => x.child(tab("edit", "Edit"))))))
      .child(this.mode === "edit"
        ? ed ? Editor.new(ed.state).font_family(settings().font_family ?? "JetBrains Mono").text_size(size).flex_1().min_h(0)
             : div().p(12).text_color(t.dim).child("Loading file…")
        : this.rows && kind && this.mode === "preview"
        ? this.rendered(kind, t)
        : this.rows
        ? div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
          .child(div().id("code-x").size_full().overflow_x_scrollbar().cursor_text().track_scroll(this.scrollX)
            .on_mouse_down("left", (e, cx) => this.press(e, cx))
            .on_window_mouse_move((e, cx) => this.drag(e, cx))
            .on_window_mouse_up("left", (_e, cx) => this.endDrag(cx))
            .child(div().w_full().min_w(Math.max(300, this.textLeft(size) + this.longest * charWidth(size) + 30)).h_full().child(v_virtual_list("code-rows", this.rows.length, rowHeight(size), (i) => String(i),
              (range) => this.rows.slice(range.start, range.end).map((row, k) => this.row(row, range.start + k, t, size))).size_full().track_scroll(this.scroll))))
          .child(Scrollbar.vertical("code-rows").viewport_from_layout().absolute().inset_0())
        : div().p(12).text_color(t.dim).child(this.error ?? (want ? "Loading file…" : "No file")));
  }
}
