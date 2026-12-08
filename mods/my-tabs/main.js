import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, focused, nextCommand, checking, hc, exec } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// The folder a space works in: the focused terminal's, else its first terminal's (a Changes or file tab has no terminal).
function workDir(space) {
  const f = focused()?.cwd;
  if (f) return f;
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space?.folder || "";
}

// Tabs that are always on the right, never closed: a button per entry that shows this space's tab (made on first use).
const PINNED = [
  { id: "dev", mod: "dev", name: "Dev", icon: "my-icons/play.svg" },
  { id: "changes", mod: "my-changes", name: "Changes", icon: "my-icons/changes.svg" },
];
const pinnedTab = (space, def) => space?.tabs.find((x) => panes().some((p) => p.tab === x.id && p.mod === def.mod));

export default class Tabs extends View {
  init(_props, cx) {
    this.devLive = 0; // live dev terminals of the current worktree, for the Dev button's badge
    if (!checking()) { cx.timer.every(1500, (cx) => this.pollDev(cx)); this.pollDev(cx); }
    if (!checking()) cx.spawn(async () => {
      for (;;) {
        const c = await nextCommand();
        if (c === "changes" || c === "dev") this.openPinned(c);
        else if (c === "close") this.closeTab();
        else if (c === "search") this.openSearch();
      }
    });
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  // Dev processes are herdr-core terminals labeled herdr-dev=<worktree root> (see the dev mod). The badge
  // counts the live ones of the current worktree; its root is found once per folder.
  pollDev(cx) {
    if (window()?.active === false) return;
    const cwd = workDir(spaces().find((p) => p.active));
    cx.spawn(async (cx) => {
      if (cwd && this.devCwd !== cwd) {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
        this.devCwd = cwd;
        this.devRoot = top?.code === 0 ? top.stdout.trim() : null;
      }
      const r = this.devRoot ? await hc(["ls", "--json", "--label", `herdr-dev=${this.devRoot}`]).catch(() => null) : null;
      const n = r?.code === 0 ? (JSON.parse(r.stdout).terminals ?? []).filter((x) => x.state === "live").length : 0;
      if (n !== this.devLive) { this.devLive = n; cx.notify(); }
    });
  }

  // cmd-w ("my-tabs.close"): the shown tab, except a pinned one.
  closeTab() {
    const space = spaces().find(p => p.active), tab = space?.tabs.find(x => x.active);
    if (!tab || PINNED.some((d) => pinnedTab(space, d)?.id === tab.id)) return;
    run("tab.close", {});
  }

  // cmd-shift-f ("my-tabs.search"): the Files panel, on its search; pressed again while that is showing, it closes
  // the search. The Files mod acts on the shared press, and says whether its search is open ("files.searchOpen").
  openSearch() {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    const close = Boolean(panel && !panel.hidden && body?.active === "files" && shared("files.searchOpen"));
    if (!close) {
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
    }
    setShared("files.search", { at: Date.now(), close });
  }

  // cmd-0 / cmd-9 ("my-tabs.changes", "my-tabs.dev") and the buttons: this space's tab if it has one, else a new one.
  openPinned(id) {
    const def = PINNED.find((d) => d.id === id), tab = pinnedTab(spaces().find(p => p.active), def);
    if (tab) run("tab.select", { id: tab.id });
    else run("tab.new", { mod: def.mod, name: def.name });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    // Pinned tabs (Changes, Dev) are drawn on the right, not in the strip.
    const pins = new Set(PINNED.map((d) => pinnedTab(space, d)?.id).filter(Boolean));
    const shown = (space?.tabs ?? []).filter(tab => !pins.has(tab.id));
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(lead?.mod === "my-changes", el => el.child(svg("my-icons/changes.svg").size(14).text_color(t.muted)))
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("my-icons/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("my-icons/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // Changes and Dev are tabs (cmd-0, cmd-9); only Files stays a side panel.
    const enabled = (shared("workspace.panels") ?? ["files"]).filter(x => x === "files");
    this.syncPanel(space, panel, body, enabled);
    const badgeEl = (n) => div().min_w(16).h(16).px(4).flex().items_center().justify_center().rounded(8).bg(t.done).text_color(t.background).text_size(10.5).font_semibold().child(String(n));
    const pinnedItem = (def) => {
      const on = Boolean(pinnedTab(space, def)?.active), n = def.id === "dev" ? this.devLive : 0;
      return h_flex().id(`pin-${def.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(on ? t.border : t.chrome).bg(on ? t.raised : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => this.openPinned(def.id))
        .child(svg(def.icon).size(14).text_color(t.muted)).child(def.name).when(n > 0, el => el.child(badgeEl(n)));
    };
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map((c, i) => item(c, i))))
      .child(button("tab-new", svg("my-icons/plus.svg").size(14), () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .children(PINNED.map(pinnedItem))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "my-icons/file.svg")))
      .when(w?.buttons, el => el.child(button("minimize", svg("my-icons/win-min.svg").size(16), () => run("window.minimize")))
        .child(button("maximize", svg(`my-icons/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16), () => run("window.maximize")))
        .child(button("close-window", svg("my-icons/win-close.svg").size(16), () => run("window.close"))));
  }
}
