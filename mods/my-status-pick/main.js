import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme, hc, notify, setShared } from "herdr";

// Choose model and effort, then Apply: only what changed is typed into the agent.
export const MODELS = [["opus", "claude-opus-5-5", "Opus 5.5"], ["sonnet", "claude-sonnet-5-5", "Sonnet 5.5"], ["haiku", "claude-haiku-5-5", "Haiku 5.5"]];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export default class Pick extends View {
  init() {
    const p = props() ?? {};
    this.m0 = this.m = MODELS.find((m) => m[1] === p.model)?.[0];
    this.e0 = this.e = p.effort;
  }

  apply(cx) {
    const { terminal, overlay } = props();
    const cmds = [];
    if (this.m !== this.m0) cmds.push(`/model ${this.m}`);
    if (this.e !== this.e0) cmds.push(`/effort ${this.e}`);
    closeOverlay(overlay);
    if (!cmds.length) return;
    setShared("claude.pick", { at: Date.now(), model: MODELS.find((m) => m[0] === this.m)?.[1], effort: this.e });
    cx.spawn(async () => {
      // hc send waits for a pause after your last keypress (up to 60 s); hc keys types at once.
      const keys = cmds.flatMap((c) => [...c].map((ch) => (ch === " " ? "space" : ch)).concat("enter"));
      try { await hc(["keys", terminal, ...keys]); }
      catch (e) { notify({ title: "Send failed", body: String(e), level: "error" }); }
    });
  }

  render() {
    const t = theme();
    const row = (id, text, on, pick) => div().id(id).h(26).px(8).rounded(6).flex().items_center().text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(on ? t.input : t.hover).text_color(t.foreground)).when(on, (e) => e.bg(t.selected))
      .on_click((_e, cx) => { pick(); cx.notify(); }).child(text);
    const head = (s) => div().h(20).px(8).flex().items_center().text_size(11).text_color(t.dim).child(s);
    const col = (title, rows) => v_flex().flex_1().child(head(title)).children(rows);
    return v_flex().size_full().p(6).justify_center().bg(t.popover).text_size(12.5)
      .child(h_flex().gap(4).items_center()
        .child(col("Model", MODELS.map((m) => row(`m-${m[0]}`, m[2], m[0] === this.m, () => { this.m = m[0]; }))))
        .child(col("Effort", EFFORTS.map((e) => row(`e-${e}`, e, e === this.e, () => { this.e = e; })))))
      .child(h_flex().justify_end().pt(6).pb(4).pr(3)
        .child(div().id("apply").h(24).px(12).rounded(6).flex().items_center().bg(t.solid).text_color(t.solid_foreground).text_size(12).font_semibold()
          .hover((s) => s.opacity(0.9)).on_click((_e, cx) => this.apply(cx)).child("Apply")));
  }
}
