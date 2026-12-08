// Dev panel: in the focused terminal's repo/worktree, run the services of the tasks that
// `.herdr/dev.json` lists, as `.vscode/tasks.json` defines them; show their links and output.
// Both files are read from the worktree root, else from the main worktree's (so an untracked
// dev.json in the main checkout serves all its worktrees).
//
//   .herdr/dev.json:   { "tasks": ["Backend", "Frontend"] }            // labels, in card order
//   .vscode/tasks.json (JSONC), per listed task: label = card name, command = what "${command}" stands
//     for, options.cwd / options.env as VS Code reads them, plus panel extras in "herdr":
//     { "label": "Backend", "command": ".venv/bin/python -m uvicorn app:app --port {port.backend}",
//       "options": { "cwd": "${workspaceFolder}/backend", "env": { "A": "x" } },
//       "herdr": { "port": 8000, "url": "http://localhost:{port.backend}/docs", "browser": false,
//         "buttons": [
//           { "label": "Install", "run": "poetry install", "status": "installing…" },
//           { "label": "Start", "run": ["until curl -s localhost:{port.db}; do sleep 1; done", "${command}"], "show": "stopped" },
//           { "label": "Restart", "id": "Start", "run": "${command}", "show": "running" },
//           { "label": "Stop", "stop": true, "run": "docker compose down", "show": "running" } ] } }
//   A button runs its "run" (a command, or an array joined with &&; "${command}" = the task's command;
//   none: the task's command) in the task's terminal, replacing a live one. Its "label" is the text;
//   "id" (default: label) is how groups name it; "status" is the card's text while that terminal is alive
//   (default "running"); "show": "running" | "stopped" shows it only then (default always); "primary": true
//   styles it as the main button. "stop": true ends the terminal instead, first running "run" if given.
//   A task with no "buttons" gets Start / Restart / Stop.
//   top level of tasks.json: "herdr": { "env": { "A": "x" }, "worktree_env": { "B": "wt-{name}" },
//     "browser_query": "a=b", "shell": ["/bin/bash", "-lc"],
//     "buttons": [ { "label": "Install & start", "do": ["Install", "Start"], "primary": true },
//                  { "label": "Stop all", "do": ["Stop"] } ] }
//     (env: all tasks; worktree_env: linked worktrees only; browser_query: URL query the browser link
//     opens with; shell: what runs the commands, default a login interactive zsh; buttons: the header
//     row. "do" names buttons by id: each task runs those it has, one after another in one terminal;
//     default: Start all / Stop all)
// Not a git repo: the nearest parent folder with .herdr/dev.json is the project (no worktrees).
// Placeholders in strings: ${workspaceFolder} {root} {main} {name} (master or folder name) {index}
// {port.<slug of label>} (the task's port + worktree index, main = 0).
// Services are herdr-core terminals (label herdr-dev=<root>): they keep running when the
// window closes. `"browser": true` opens the url in its own Chrome app window per worktree.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, EditorState, Editor, InputState, Input } from "gpui-base";
import { exec, hc, focused, panes, spaces, theme, run, notify, settings, checking, home, readTextFile } from "herdr";

const LABEL = "herdr-dev";
const CONFIG = ".herdr/dev.json";
const TASKS = ".vscode/tasks.json";
const CONFIG_HINT = `{ "tasks": ["Web"] }

and in ${TASKS}:
{ "label": "Web", "type": "shell", "command": "npm run dev -- --port {port.web}",
  "options": { "cwd": "\${workspaceFolder}" },
  "herdr": { "port": 3000, "install": "npm install", "url": "http://localhost:{port.web}" } }`;

const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

// Placeholders in the config's strings: {root} {main} {name} {index} {port.<id>} (base port + worktree index).
function expand(str, env, cfg) {
  return String(str ?? "").replace(/\$\{workspaceFolder\}|\{(root|main|name|index|port\.[\w-]+)\}/g, (m, k) => {
    if (!k) return env.root;
    if (k.startsWith("port.")) { const b = cfg.ports?.[k.slice(5)]; return b == null ? m : String(b + env.index); }
    return String(env[k]);
  });
}

// What buttons run in a task's terminal: [exports of the env, the commands joined with &&].
function compose(btns, svc, env, cfg) {
  const vars = { ...cfg.env, ...svc.env, ...(env.root === env.main ? {} : cfg.worktree_env) };
  const pre = Object.entries(vars).map(([k, v]) => `export ${k}=${q(expand(v, env, cfg))}; `).join("");
  // A part with several commands is grouped, so a failure in an earlier part stops the chain.
  const parts = btns.flatMap((b) => [].concat(b.run ?? "${command}")).map((r) => (/[;\n]/.test(r.replaceAll("${command}", svc.start)) ? `{ ${r}; }` : r));
  return [pre, expand(parts.join(" && ").replaceAll("${command}", svc.start), env, cfg)];
}

const idOf = (b) => b.id ?? b.label;
const DEFAULT_BUTTONS = [{ label: "Start", show: "stopped" }, { label: "Restart", id: "Start", show: "running" }, { label: "Stop", stop: true, show: "running" }];
const DEFAULT_GROUP = [{ label: "Start all", do: ["Start"], primary: true }, { label: "Stop all", do: ["Stop"] }];

// tasks.json is JSONC: drop comments and trailing commas, leave strings alone.
const jsonc = (s) => JSON.parse(s
  .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ""))
  .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m[0] === '"' ? m : "")));

// Latin letters and digits only: other scripts fall back to the task's position.
const slug = (label, i) => label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `task-${i + 1}`;

// The panel's config: the services of the tasks dev.json lists, from tasks.json. Throws what is wrong.
function build(dev, file, main) {
  if (!Array.isArray(dev?.tasks) || !dev.tasks.length) throw new Error('needs a non-empty "tasks" array of task labels');
  if (!file) throw new Error(`no ${TASKS}`);
  const cfg = { name: main.split("/").pop(), ...file.herdr, ports: {}, services: [] };
  for (const [i, label] of dev.tasks.entries()) {
    const t = file.tasks?.find((x) => x.label === label);
    if (!t) throw new Error(`${TASKS} has no task "${label}"`);
    if (typeof t.command !== "string" || !t.command) throw new Error(`task "${label}" needs a "command"`);
    const id = slug(label, i), h = t.herdr ?? {};
    if (!id || cfg.services.some((s) => s.id === id)) throw new Error(`task "${label}" repeats another label`);
    if (h.port != null) cfg.ports[id] = h.port;
    const buttons = h.buttons ?? DEFAULT_BUTTONS;
    if (!Array.isArray(buttons) || buttons.some((b) => typeof b?.label !== "string")) throw new Error(`task "${label}": "buttons" is an array of objects with a "label"`);
    cfg.services.push({ id, name: label, cwd: t.options?.cwd, env: t.options?.env, start: [t.command, ...(t.args ?? [])].join(" "), buttons, url: h.url, browser: h.browser });
  }
  cfg.buttons ??= DEFAULT_GROUP;
  if (!Array.isArray(cfg.buttons) || cfg.buttons.some((b) => typeof b?.label !== "string" || !Array.isArray(b.do))) throw new Error('herdr "buttons" is an array of { "label", "do": [button ids] }');
  return cfg;
}

// A read-only, wrapping text view: its text can be selected and copied.
const textView = () => EditorState.new({ readonly: true, line_numbers: false, folding: false, soft_wrap: true, font_family: settings().font_family });

// Shows new output. The view follows the end, unless some text is selected (someone is reading or copying).
// Returns true when the view moved to the end.
function feed(state, text) {
  if (state.value() === text) return false;
  const sel = state.selected_range();
  state.set_value(text);
  if (sel.start !== sel.end && sel.end <= text.length) { state.set_selected_range(sel); return false; }
  state.set_selected_range({ start: text.length, end: text.length });
  return true;
}

// The terminal's text, without the 200-column padding vite adds.
const clean = (out) => out.replace(/\s+$/, "").split("\n").map((l) => l.trimEnd().replace(/ {6,}/g, "  "));

// The folder a space works in: the focused terminal's, else its first terminal's (a Changes or file tab has no terminal).
function workDir(space) {
  const f = focused()?.cwd;
  if (f) return f;
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space?.folder || "";
}

export default class Dev extends View {
  init(_props, cx) {
    this.cwd = null;
    this.env = null; // { root, main, pb, pf } of the current worktree, or { error }
    this.term = {}; // role -> { addr, state, code, reason, lines }
    this.rawOut = {}; // role -> the terminal text lines came from, to clean it again only when it changed
    this.view = {}; // service id -> read-only output editor
    this.back = {}; // service id -> px its output is scrolled back from the end (estimated from the wheel)
    this.outW = {}; // service id -> width of its output box
    this.cfg = null; // built from .herdr/dev.json and .vscode/tasks.json of the current worktree
    this.cfgKey = undefined; // their last text, to parse again only on change
    // URL query the browser link opens with, saved per repo (config "name").
    this.showStart = false;
    this.startInput = InputState.new({ placeholder: "no parameters" });
    this.startInput.on("change", () => this.cfg && localStorage.setItem(this.queryKey(), this.startInput.value()));
    if (checking()) return;
    cx.timer.every(1500, (cx) => this.tick(cx));
    this.tick(cx);
  }

  // Polls wherever its tab copy is alive (a covered window reports not visible: polling goes on).
  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        await this.resolve();
        await this.poll();
      } catch (e) {
        console.log("dev:", e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  // The editors and the input hold native state: free it with the copy.
  async close() {
    for (const v of Object.values(this.view)) v.release();
    this.startInput.release();
  }

  queryKey() { return `startQuery:${this.cfg?.name ?? ""}`; }
  view_(id) { return (this.view[id] ??= textView()); }

  // How far back from the end an output can scroll, estimated: the editor reports no scroll position.
  // Rows = its lines wrapped at the box width (11px mono: 6.6px a column, 16px a row), the box shows 172px.
  maxBack(id) {
    const cols = Math.max(10, Math.floor(((this.outW[id] ?? 0) - 24) / 6.6));
    const rows = (this.term[id]?.lines ?? []).reduce((n, l) => n + Math.ceil(Math.max(l.length, 1) / cols), 0);
    return Math.max(0, rows * 16 + 8 - 172);
  }

  // The wheel over an output scrolls the output while it has room that way, else the whole panel.
  // delta.y > 0 goes back toward older lines.
  wheel(id, e, cx) {
    const from = this.back[id] ?? 0;
    const to = Math.min(this.maxBack(id), Math.max(0, from + e.delta.y));
    if (to === from) return;
    this.back[id] = to;
    cx.stop_propagation();
  }

  // The worktree of the focused terminal (else the shown space's folder), and its dev config.
  async resolve() {
    const cwd = workDir(spaces().find((p) => p.active)) || null;
    if (cwd !== this.cwd) {
      this.cwd = cwd;
      this.cfgKey = undefined;
      this.cfg = null; // the old folder's services must not show in a folder without its own config
      this.cfgError = null;
      this.noConfig = false;
      this.env = await this.worktree(cwd);
    }
    if (this.env?.root) await this.loadConfig();
  }

  async worktree(cwd) {
    if (!cwd) return { error: "No folder here." };
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
    if (!top || top.code !== 0) {
      for (let d = cwd; d.length > 1; d = d.slice(0, d.lastIndexOf("/")) || "/") {
        if (await readTextFile(`${d}/${CONFIG}`).catch(() => null) != null) return { root: d, main: d, index: 0, name: d.split("/").pop() };
      }
      return { error: `${cwd} is not in a git repository, and no parent folder has ${CONFIG}.` };
    }
    const root = top.stdout.trim();
    const list = await exec("git", ["worktree", "list", "--porcelain"], { cwd: root });
    const trees = list.stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
    const main = trees[0];
    const index = Math.max(0, trees.indexOf(root));
    return { root, main, index, name: root === main ? "master" : root.split("/").pop() };
  }

  // Each file: the worktree's own, else the main worktree's.
  async loadConfig() {
    const { root, main } = this.env;
    const read = async (file) => {
      for (const dir of new Set([root, main])) {
        const text = await readTextFile(`${dir}/${file}`).catch(() => null);
        if (text != null) return text;
      }
      return null;
    };
    const dev = await read(CONFIG);
    const tasks = dev == null ? null : await read(TASKS);
    const key = `${dev}\0${tasks}`;
    if (key === this.cfgKey) return;
    this.cfgKey = key;
    this.cfg = null;
    this.cfgError = null;
    this.noConfig = dev == null;
    if (this.noConfig) return;
    try {
      this.cfg = build(JSON.parse(dev), tasks == null ? null : jsonc(tasks), main);
    } catch (e) {
      this.cfgError = e.message;
    }
    if (this.cfg) this.startInput.set_value(localStorage.getItem(this.queryKey()) ?? this.cfg.browser_query ?? "");
  }

  runs() {
    try { return JSON.parse(localStorage.getItem("runs") ?? "{}"); } catch { return {}; }
  }

  async poll() {
    if (!this.env?.root || !this.cfg) return;
    const mine = this.runs()[this.env.root] ?? {};
    const r = await hc(["ls", "--json", "--all", "--label", `${LABEL}=${this.env.root}`]);
    if (r.code !== 0) return;
    const all = JSON.parse(r.stdout).terminals ?? [];
    // Forget runs whose terminal is gone, so the saved list doesn't grow for ever.
    const gone = Object.keys(mine).filter((id) => !all.some((x) => x.address === mine[id].addr));
    if (gone.length) {
      const runs = this.runs();
      for (const id of gone) delete runs[this.env.root][id];
      localStorage.setItem("runs", JSON.stringify(runs));
    }
    await Promise.all(this.cfg.services.map(async (svc) => {
      const run = mine[svc.id];
      const t = run && all.find((x) => x.address === run.addr);
      if (!t) { this.term[svc.id] = null; this.back[svc.id] = 0; feed(this.view_(svc.id), ""); return; }
      const out = await hc(["read", t.address, "--lines", "400"]);
      const lines = this.rawOut[svc.id] === out.stdout && this.term[svc.id] ? this.term[svc.id].lines : clean(out.stdout).slice(-200);
      this.rawOut[svc.id] = out.stdout;
      this.term[svc.id] = { addr: t.address, status: run.status, state: t.state, code: t.exit_code, reason: t.reason, lines };
      if (feed(this.view_(svc.id), lines.join("\n"))) this.back[svc.id] = 0;
    }));
  }

  // One Chrome per worktree in an app window. Its own profile: cookies belong to
  // the host, not the port, so localhost:3000 and :3001 would share one login.
  // Its own DevTools port finds the window again, to bring it forward. A second click, or a Chrome too
  // busy to answer for a moment, never opens another window: it is raised, or left alone.
  async browser(env, svc, activate = true) {
    if (this.browsing) return;
    this.browsing = true;
    try {
      const cfg = this.cfg;
      const query = (localStorage.getItem(this.queryKey()) ?? cfg.browser_query ?? "").trim().replace(/^[?&]+/, "");
      const url = expand(svc.url, env, cfg);
      const port = new URL(url).port;
      const cdp = (cfg.cdp_port ?? 9300) + env.index;
      const start = query ? `${url.replace(/\/$/, "")}/?${query}` : url;
      const devtools = `http://127.0.0.1:${cdp}`;
      const profile = `${home()}/Library/Application Support/${cfg.name}-dev-browser/${env.name}`;
      const running = async () => (await exec("pgrep", ["-f", `user-data-dir=${profile}`])).code === 0;
      // null: no answer. The app may have moved to another address of the same server (localhost, 127.0.0.1).
      const pages = async () => {
        const r = await exec("curl", ["-s", "--max-time", "3", `${devtools}/json/list`]).catch(() => null);
        if (r?.code !== 0) return null;
        try { return JSON.parse(r.stdout); } catch { return null; }
      };
      const ours = (p) => p.type === "page" && new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${port}(/|$)`).test(p.url);
      let list = await pages();
      // Chrome just started, or busy: wait for its DevTools port rather than start a second one.
      for (let i = 0; i < 6 && !list && await running(); i++) { await exec("sleep", ["0.5"]); list = await pages(); }
      if (!list && await running()) return void notify({ title: "Chrome doesn't answer", body: "Its dev window is running but not responding; try again in a moment.", level: "error" });
      const page = list?.find(ours);
      if (page) {
        if (activate) await exec("curl", ["-s", "--max-time", "3", `${devtools}/json/activate/${page.id}`]);
        return;
      }
      // No window of ours (never opened, or closed with Chrome still running): open one. With Chrome
      // running on this profile it opens in that instance.
      const r = await exec("open", ["-na", "Google Chrome", "--args", `--user-data-dir=${profile}`, `--app=${start}`,
        `--remote-debugging-port=${cdp}`, "--no-first-run", "--no-default-browser-check"]);
      if (r.code !== 0) notify({ title: "Couldn't open Chrome", body: r.stderr.trim(), level: "error" });
    } finally {
      this.browsing = false;
    }
  }

  // The task's folder: its options.cwd, relative to the worktree root.
  dir(svc) {
    const cwd = expand(svc.cwd || ".", this.env, this.cfg);
    return cwd.startsWith("/") ? cwd : `${this.env.root}/${cwd}`;
  }

  // Default: a login, interactive zsh, for the PATH with nvm's pnpm and pyenv's python.
  shell() { return this.cfg.shell ?? ["/bin/zsh", "-lic"]; }

  // Presses the task's buttons with these ids, one after another: stop ends its terminal (first running
  // the button's own command, which may stop what the terminal doesn't own, like docker compose down);
  // the others run in a new terminal, in place of a live one.
  async press(role, ids) {
    const env = this.env, cfg = this.cfg;
    const svc = cfg?.services.find((s) => s.id === role);
    const btns = ids.map((id) => svc?.buttons.find((b) => idOf(b) === id)).filter(Boolean);
    if (!env?.root || !btns.length) return;
    const running = btns.filter((b) => !b.stop);
    const live = this.term[role];
    if (live?.state === "live") {
      const stop = btns.find((b) => b.stop) ?? svc.buttons.find((b) => b.stop);
      if (stop?.run) {
        const [sh, ...flags] = this.shell();
        await exec(sh, [...flags, compose([stop], svc, env, cfg).join("")], { cwd: this.dir(svc) });
      }
      await hc(["kill", live.addr]);
    }
    if (running.length) {
      const [pre, cmd] = compose(running, svc, env, cfg);
      const r = await hc(["run", "--json", "--bg", "--no-parent", "--label", `${LABEL}=${env.root}`, "--cwd", this.dir(svc), "--", ...this.shell(), `${pre}echo ${q(`$ ${cmd}`)}; ${cmd}`]);
      if (r.code !== 0) return void notify({ title: "Couldn't start", body: r.stderr.trim() || r.stdout.trim(), level: "error" });
      const runs = this.runs();
      runs[env.root] = { ...runs[env.root], [role]: { addr: JSON.parse(r.stdout).address, status: running.at(-1).status } };
      localStorage.setItem("runs", JSON.stringify(runs));
    }
    await this.poll();
  }

  act(fn) {
    return (_e, cx) => cx.spawn(async (cx) => {
      await fn().catch((e) => notify({ title: "Dev", body: String(e?.message ?? e), level: "error" }));
      cx.notify();
    });
  }

  render(cx) {
    // A new folder is looked up now, not at the next timer tick.
    if ((workDir(spaces().find((p) => p.active)) || null) !== this.cwd) this.tick(cx);
    const t = theme();
    const env = this.env, cfg = this.cfg;
    const btn = (id, label, fn, primary = false) =>
      div().id(id).h(24).px(9).flex().flex_none().items_center().rounded(6).text_size(12).cursor_pointer()
        .border_1().border_color(primary ? t.solid : t.border)
        .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
        .hover((s) => (primary ? s.opacity(0.85) : s.bg(t.hover)))
        .on_click(this.act(fn))
        .child(label);

    const status = (x) => {
      if (!x) return { text: "not started", color: t.dim };
      if (x.state === "live") return x.status ? { text: x.status, color: t.working } : { text: "running", color: t.done };
      if (x.reason === "killed") return { text: "stopped", color: t.dim };
      return x.code === 0 ? { text: "finished", color: t.idle } : { text: x.code == null ? "ended" : `failed (${x.code})`, color: t.blocked };
    };

    const card = (svc) => {
      const role = svc;
      const x = this.term[role.id];
      const st = status(x);
      const url = svc.url ? expand(svc.url, env, cfg) : null;
      return v_flex().gap(8).p(10).rounded(8).border_1().border_color(t.border).bg(t.surface)
        .child(h_flex().gap(8).items_center()
          .child(div().size(8).rounded(4).bg(st.color))
          .child(div().font_semibold().text_color(t.foreground).child(role.name))
          .child(div().text_size(11).text_color(st.color).child(st.text))
          .child(div().flex_1())
          .when(Boolean(svc.browser && url), (el) => el.child(
            div().id("start-gear").p(4).rounded(5).cursor_pointer().text_color(this.showStart ? t.foreground : t.dim).hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { this.showStart = !this.showStart; cx.notify(); })
              .child(svg("my-icons/gear.svg").size(13))))
          .when(Boolean(url), (el) => el.child(
            div().id(`url-${role.id}`).text_size(12).text_color(t.accent).cursor_pointer().hover((s) => s.underline())
              .on_click(this.act(() => (svc.browser ? this.browser(env, svc) : exec("open", [url]))))
              .child(url.replace("http://", "")))))
        .when(Boolean(svc.browser) && this.showStart, (el) => el.child(v_flex().gap(4)
          .child(div().text_size(11).text_color(t.dim).child("Browser opens with these URL parameters. Applies when a new window opens."))
          .child(h_flex().h(30).px(8).gap(2).items_center().rounded(6).border_1().border_color(t.input).bg(t.background)
            .child(svg("my-icons/help.svg").size(13).text_color(t.dim).flex_none())
            .child(Input.new(this.startInput).flex_1().h_full().text_size(12).text_color(t.foreground)))))
        .child(h_flex().gap(6).flex_wrap().children(role.buttons
          .filter((b) => b.show !== "running" && b.show !== "stopped" || (b.show === "running") === (x?.state === "live"))
          .map((b, i) => btn(`${role.id}-${i}`, b.label, () => this.press(role.id, [idOf(b)]), b.primary))))
        .child(div().id(`outbox-${role.id}`).relative().h(180).rounded(6).bg(t.background).p(4).on_scroll_wheel((e, cx) => this.wheel(role.id, e, cx))
          .on_size_change((size) => { this.outW[role.id] = size.width; })
          .on_hover((on, cx) => { this.hoverOut = on ? role.id : (this.hoverOut === role.id ? null : this.hoverOut); cx.notify(); })
          .child(Editor.new(this.view_(role.id)).size_full().font_family(settings().font_family ?? "JetBrains Mono").text_size(11))
          .when(!x, (el) => el.child(div().absolute().top(8).left(10).text_size(11).text_color(t.dim).child("No output yet.")))
          .when(Boolean(x) && this.hoverOut === role.id, (el) => el.child(div().id(`expand-${role.id}`).absolute().top(4).right(4).p(4).rounded(5).bg(t.raised).text_color(t.dim).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => run("terminal.peek", { terminal: x.addr }))
            .child(svg("my-icons/expand.svg").size(12)))));
    };

    // A message in the middle of the panel.
    const center = (...kids) => v_flex().flex_1().gap(8).justify_center().items_center().px(12).children(kids);
    return v_flex().id("dev").size_full().bg(t.chrome).p(12).gap(10).text_size(13).overflow_y_scrollbar()
      .when(!env, (el) => el.child(center(div().text_color(t.dim).child("Looking for the project…"))))
      .when(Boolean(env?.error), (el) => el.child(center(
        div().text_color(t.muted).child("Dev runs the tasks .herdr/dev.json lists from .vscode/tasks.json."),
        div().text_size(12).text_color(t.dim).child("Open a space in a project folder."),
        div().text_size(11).text_color(t.dim).child(env.error))))
      .when(Boolean(env?.root && this.cfgError), (el) => el.child(center(
        div().text_color(t.blocked).child(`${CONFIG}: ${this.cfgError}`))))
      .when(Boolean(env?.root && !cfg && !this.cfgError && this.noConfig), (el) => el.child(center(
        div().text_color(t.muted).child(`No ${CONFIG} in this project.`),
        div().text_size(12).text_color(t.dim).child("Create it in the project root (or the main checkout) to list the tasks (labels from .vscode/tasks.json) Dev runs, e.g.:"),
        div().p(8).rounded(6).bg(t.background).text_size(11).text_color(t.foreground).font_family(settings().font_family ?? "JetBrains Mono").child(CONFIG_HINT))))
      .when(Boolean(cfg), (el) => el
        .child(h_flex().gap(6).flex_wrap().children(cfg.buttons.map((b, i) =>
          btn(`all-${i}`, b.label, () => Promise.all(cfg.services.map((r) => this.press(r.id, b.do))), b.primary))))
        .children(cfg.services.map(card)));
  }
}
