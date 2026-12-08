import { exec, run } from "herdr";

// Cmd/Ctrl-click on a text file in a terminal: open it in its own tab instead of the system's app.
export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path || source.machine) return "pass";
  // Only the start tells text from binary (a log can be gigabytes).
  const head = await exec("head", ["-c", "8192", link.path]).catch(() => null);
  if (head?.code !== 0 || head.stdout.includes("\0")) return "pass";
  run("tab.new", { mod: "my-file-viewer", props: { file: link.path, line: link.line ?? null }, name: link.path.split("/").pop(), ...(source.space ? { space: source.space } : {}) });
  return "handled";
}
