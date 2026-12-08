# Local setup notes

Layout in use: `my-main` (clone of `main`). Tab bar is `my-tabs`, status row is `my-status`, the
Changes block is `my-changes`, Files is `my-files`. Only Files is a side panel; Dev and Changes are
tabs, pinned as buttons on the right of the tab bar.

## Mods (all mine, none shipped)

- `dev`: the Dev panel. `.herdr/dev.json` is only `{ "tasks": [labels] }`; everything else comes from
  `.vscode/tasks.json` (command, options.cwd/env, a `herdr` block per task with port/url/browser and a
  `buttons` array; a top-level `herdr` block for env, worktree_env, browser_query, shell and the header
  buttons). No hardcoded actions. Schema: header of `mods/dev/main.js`. Not in a git repo: the nearest
  parent with `.herdr/dev.json` is the project. Terminals are labeled `herdr-dev=<root>`. Ports = task
  port + worktree index. Browser: a Chrome app window per worktree (own profile under
  ~/Library/Application Support/<repo>-dev-browser, DevTools port 9300 + index), only when its link is
  clicked. Output cards are read-only editors (selectable, follow the end); the wheel scrolls an output
  only while it has room that way (estimated: the editor reports no scroll position), else the panel.
- `my-tabs`: clone of `tabs`. `PINNED` = Dev (mod `dev`) and Changes (mod `my-changes`): click, or
  cmd-9 / cmd-0 (`my-tabs.dev` / `my-tabs.changes`), shows the space's tab, made on first use.
  cmd-w is `my-tabs.close` and skips pinned tabs. The Dev button's badge counts live `herdr-dev=<root>`
  terminals of the current git root (polled every 1.5 s).
- `my-changes`: clone of `changes`. Staged/Changes tree with a checkbox per file or folder, Stage all /
  Unstage all, per-file revert (first click arms, second does it; also discards untracked files),
  Commit (only staged), "Amend last commit". `git commit` runs through `/bin/zsh -lic` (~0.3 s: the
  app's PATH has no pyenv/nvm for pre-commit hooks). In a linked worktree the footer shows
  ahead/behind vs the main worktree's branch and "Merge" + an arrow icon + the main branch (needs a clean tree; `merge-tree`
  conflict probe; ff-only in the main worktree). At width >= 720 it shows tree + diff side by side
  (also as a tab: the expand icon in its header, or palette). Diff: two gutters, changed words marked
  (`markWords`), own text selection (rows are plain divs; never tested with a real mouse by the agent),
  expandable "hidden lines" rows. Files over 3 MB are not previewed.
- `my-files`: clone of `files`; a local file opens in `my-file-viewer` in its own tab. Search: the magnifier in
  its header opens a field with Aa (case), ab (whole word), .* (regex); results are grouped by file with a
  count, click a line to open the file at it (one `v_virtual_list` + `on_item_click`: 500 plain rows cost ~60 ms
  per render). `git grep --untracked` in a repo, `git grep --no-index --exclude-standard` elsewhere (35x faster than
  BSD grep -r; node_modules/.venv excluded); `-P` for regex (`-E` if git has no PCRE); an ASCII query runs in
  LC_ALL=C (git -i in UTF-8 is 30-200x slower, "the" took 14 s), others in en_US.UTF-8; lines cut at 3000 bytes;
  500 lines at most, 20 s timeout, runs 150 ms after the last keystroke, re-runs when the folder changes. Works
  on remote machines too (needs git there; files open inline).
  `rg` is not used: here it is only a shell function inside Claude Code, not a binary. cmd-shift-f
  (`my-tabs.search`, in keys.json) shows the Files panel and opens the search: my-tabs sets shared
  `files.search` = { at, close } and my-files acts on a fresh one; my-files publishes `files.searchOpen`, so
  pressing it again while the search shows closes it (Esc in the field and the magnifier close it too).
  While the search is open the header says "Search" and, with an empty field, nothing is listed. The three
  switches have tooltips.
- `my-file-viewer` (+ `link.js`): read-only viewer with change bars against HEAD, own selection and
  copy; Markdown/HTML get a Preview/Source switch. Cmd-click on a text file path in a terminal opens
  it (listed in `my-main`'s `link_handlers`); binary files fall through to the system opener. It reads
  only the first 400 KB (`wc` + `head`), so a gigabyte log doesn't load whole.
- `my-status`: clone of `workspace-status`; adds Claude 5h/7d limits (bar, %, time left), re-read every 15 s,
  from the snapshot of the last Claude turn (so only as fresh as that): `~/.claude/herdr-status.json`, written by
  `mods/my-status/snapshot.pl`, and Claude Manager's `~/.claude/.claude-manager/statusline.json`; the newer wins.
  **New machine: no snapshot, no limits, until Claude Code's `statusLine` runs `snapshot.pl`.** In
  `~/.claude/settings.json`: `"statusLine": { "type": "command", "command": "perl \"$HOME/.config/herdr-app/mods/my-status/snapshot.pl\"" }`
  (it prints nothing; macOS/Linux, needs perl). Then the bars appear after the first turn.
- `claude-sessions`: cmd-r (`mod.open:claude-sessions`) lists past Claude Code sessions (`scan.pl`,
  cached in `.scan-cache.tsv`), searches their text (`index.pl` -> hidden `.idx/`, pruned of deleted
  transcripts; `search.pl`), cmd-j / cmd-k move, Enter resumes or focuses the running one
  (`agent.focus`; running ones come from ~/.claude/sessions/*.json + HC_TERMINAL_ID via `ps eww`).

## Rules these mods follow (keep them when editing)

- A mod that makes an `InputState` / `EditorState` frees it in `async close()`. A method named `close`
  is Herdr's final cleanup call, never a UI action (claude-sessions' Esc is `dismiss()`).
- Never `Math.max(...rows)` on lists that can grow past ~120k items: use `reduce`.
- Local files that can be huge are read through `wc -c` / `head -c`, not `readTextFile`.
- `cx.timer` and process work in `init()` come after `if (checking()) return;`.
- Mods cannot import across folders (`../other-mod/x.js` is refused), so the tokenizer and selection
  code in `my-changes` and `my-file-viewer` are two copies: change both.
- Shipped mods are replaced on every start: this setup lives in the clones above and in
  `layouts/my-main.json`, `keys.json`, `settings.json`.

## Icons

All icons of my mods are SVG files in `my-icons/` (home folder, not `icons/`: Herdr owns that one) and are
loaded as `svg("my-icons/<name>.svg")`. No glyph or character is used as an icon. Mods do not keep their own
`.svg` files and do not point into other mods' folders. New icon: add the file there (lucide, 24x24,
`stroke="currentColor"`).
