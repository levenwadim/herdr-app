import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, focused, theme, readTextFile, home, checking, notify, openOverlay, shared } from "herdr";

// Claude's 5-hour and weekly limits, from the snapshot a Claude Code statusLine command writes on every turn;
// stale until a session runs. Ours is snapshot.pl (setup in its header); Claude Manager's file is read too,
// and the newer of the two wins.
const LIMITS = () => [`${home()}/.claude/herdr-status.json`, `${home()}/.claude/.claude-manager/statusline.json`];
const readJson = async (path) => { try { return JSON.parse(await readTextFile(path)); } catch { return null; } };
const left = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};

const MODEL_NAMES = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5", "claude-fable-5-2": "Fable 5.2" };
const SETTINGS = () => `${home()}/.claude/settings.json`;

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    try { this.seen = JSON.parse(localStorage.getItem("limits") ?? "{}"); } catch { this.seen = {}; }
    if (checking()) return;
    cx.timer.every(15000, (cx) => this.load(cx));
    this.load(cx);
  }

  // The snapshot is overwritten by whichever Claude session ran last, and a new session
  // reports an older (lower) number. Usage only grows inside a window, so keep the highest
  // value seen per window (identified by its reset time); a later reset time starts a new one.
  // No visibility gate: the file is tiny.
  load(cx) {
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const snap = (await Promise.all(LIMITS().map(readJson))).filter(Boolean).sort((a, b) => (b.capturedAt ?? 0) - (a.capturedAt ?? 0))[0];
        if (!snap) throw new Error("no snapshot");
        // A newer snapshot is what the session really runs on: drop our optimistic guess.
        if (snap.capturedAt !== this.snapAt) { this.snapAt = snap.capturedAt; this.over = {}; this.modelId = snap.model?.id; changed = true; }
        const st = (await readJson(SETTINGS())) ?? {};
        this.effort = st.modelSettings?.[this.modelId]?.effortLevel ?? st.effortLevel;
        const rl = snap.rateLimits ?? {};
        for (const name of ["fiveHour", "sevenDay"]) {
          const l = rl[name], s = this.seen[name];
          if (!l || (s && l.resetsAt < s.resetsAt)) continue;
          const used = s && s.resetsAt === l.resetsAt ? Math.max(s.usedPercent, l.usedPercent) : l.usedPercent;
          if (s && s.resetsAt === l.resetsAt && s.usedPercent === used) continue;
          this.seen[name] = { resetsAt: l.resetsAt, usedPercent: used };
          changed = true;
        }
        if (changed) localStorage.setItem("limits", JSON.stringify(this.seen));
      } catch { /* a missing or half-written file: keep what we have */ }
      // The time left counts minutes: redraw when it moves, not only when the numbers change.
      const minute = Math.floor(Date.now() / 60000);
      if (changed || minute !== this.minute) { this.minute = minute; cx.notify(); }
    });
  }

  // shortcut: effort shown is settings.json's, not the session's; a pick shows until the next snapshot.
  chip(t) {
    const p = shared("claude.pick"), o = p && p.at > (this.snapAt ?? 0) ? p : {};
    const model = o.model ?? this.modelId, effort = o.effort ?? this.effort;
    return h_flex().id("pick").gap(6).items_center().text_color(this.hov ? t.foreground : t.muted).cursor_pointer().on_hover((h, cx) => { this.hov = h; cx.notify(); })
      .on_click(() => {
        const f = focused(), a = agents().find((a) => a.address === (f?.agent ?? f?.terminal));
        if (!a) return notify({ title: "No agent focused", level: "warning" });
        openOverlay({ mod: "my-status-pick", kind: "popup", at: "pointer", width: 200, height: 196, props: { terminal: a.address, model, effort } });
      })
      .child(MODEL_NAMES[model] ?? model ?? "model").child(div().text_color(this.hov ? t.muted : t.dim).child(`· ${effort ?? "effort"}`));
  }

  // "5h ▬▬ 5% · 2h 12m"; a window that already reset counts as 0.
  limit(name, l, t) {
    if (!l) return null;
    const ms = l.resetsAt * 1000 - Date.now(), pct = ms > 0 ? Math.min(100, l.usedPercent) : 0;
    const color = pct >= 90 ? t.blocked : pct >= 70 ? t.working : t.muted;
    return h_flex().gap(6).items_center().child(name)
      .child(div().w(28).h(4).rounded(2).bg(t.raised).child(div().h(4).w(Math.max(2, 28 * pct / 100)).rounded(2).bg(color)))
      .child(div().text_color(color).child(`${pct}%`))
      .when(ms > 0, (e) => e.child(div().text_color(t.dim).child(left(ms))));
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`my-icons/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(div().flex_1())
      .child(this.chip(t))
      .children([this.limit("5h", this.seen.fiveHour, t), this.limit("7d", this.seen.sevenDay, t)].filter(Boolean));
  }
}
