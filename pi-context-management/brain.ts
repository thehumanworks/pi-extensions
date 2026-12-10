import { closeSync, constants, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lines } from "./policy.ts";

export function brainGuidance(l: Lines): string {
  const required = l.required === null ? "" :
    `\n- At ${l.required}% a handoff is required: Pi blocks other tools until you call clear_context. Reading and writing notes under .pi/brain and context lookups still work.`;
  return `Manage your context so you can finish the user's task. Handing over in time is your job, and the user should not have to remind you. Usage notices report where you stand.
- Below ${l.plan}%, keep working. Before a large operation, check that its output and the following turn fit, and clear first if they risk automatic compaction.
- From ${l.plan}%, clear at the next natural boundary: the current unit of work is verified, or a new request or event is about to start. Go by the notice, not by the size of the next step, because small steps fill the window as surely as one large one. First finish a change or diagnosis you are in the middle of.${required}
- To clear, call clear_context with a short inline handoff as the only tool call in that assistant message. Include the goal and constraints, the user's standing instructions and latest request, verified state with evidence, and the next action and its success check. Say which claims are unverified, and do not report unfinished work as done. Include a running job's handle if needed. If .pi/brain/handoff.md already contains the current continuation, call clear_context({}). If you write that file for a clear, make clear_context({}) your next call.
- Writing a note leaves you in the current session. While work remains and you can act, take the next step without waiting for another user prompt. Keep continuation notes in the tool call or the file unless the user requests a handoff.
- Use .pi/brain as working memory when useful. Record the goal in goal.md, verified progress and blockers in tasks.md, and reusable findings in learnings.md. Preserve the session IDs and transcript path in meta.json. Keep secrets and bulk logs out. After a clear, check the notes against the latest user request and take the next unfinished action.
- For missing evidence, search_context for a distinctive identifier or user phrase and read the matching entry. Check for later corrections. Use sessions_back for earlier clears or archived meta.json for older transcript paths.`;
}

export function readHandoff(dir: string): string {
  const fd = openSync(join(dir, "handoff.md"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32 * 1024) {
      throw new Error("Use a regular handoff.md of at most 32 KiB, or retry clear_context with a short inline handoff.");
    }
    const text = readFileSync(fd, "utf8");
    if (!text.split(/\r?\n/).some(line => line.trim() && !/^\s*#{1,6}(?:\s|$)/.test(line))) {
      throw new Error("handoff.md is empty or contains only headings. To clear now, retry clear_context with an inline handoff containing the goal, verified state and next action.");
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

const pages = {
  "goal.md": "# Goal\n",
  "tasks.md": "# Tasks\n",
  "learnings.md": "# Learnings\n",
  "handoff.md": "# Handoff\n\n## Goal and completion check\n\n## Constraints and decisions\n\n## Verified state and evidence\n\n## Open work, next action and verification\n",
};

function readMeta(dir: string) {
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  // This field is editable JSON and will become a directory name.
  if (typeof meta?.session_id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(meta.session_id)) {
    throw new Error("Invalid session_id in .pi/brain/meta.json; left the brain untouched");
  }
  return meta;
}

function archiveBrain(dir: string, id: string) {
  const archive = join(dir, "archive");
  const staging = mkdtempSync(join(archive, ".snapshot-"));
  try {
    for (const name of readdirSync(dir)) {
      if (name !== "archive") cpSync(join(dir, name), join(staging, name), { recursive: true, verbatimSymlinks: true });
    }
    let target = join(archive, id);
    // A resumed session can leave a second time. Keep the original snapshot intact.
    if (existsSync(target)) {
      const revisits = join(target, ".revisits");
      mkdirSync(revisits, { recursive: true });
      target = join(revisits, staging.slice(staging.lastIndexOf(".snapshot-") + 10));
    }
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Returns the snapshot holding an unreadable meta.json, if one had to be replaced. */
export function startBrain(dir: string, id: string, transcript: string): string | undefined {
  mkdirSync(join(dir, "archive"), { recursive: true });
  const path = join(dir, "meta.json");
  let previous: ReturnType<typeof readMeta> | undefined;
  let unreadable: string | undefined;
  if (existsSync(path)) {
    try {
      previous = readMeta(dir);
    } catch {
      // The model edits this file, so a bad edit must not disable the brain for good.
      // Its session_id is not trusted as a path: snapshot under a name of our own.
      const name = `unreadable-${Date.now()}`;
      archiveBrain(dir, name);
      unreadable = `archive/${name}`;
    }
  }
  if (previous && previous.session_id !== id) archiveBrain(dir, previous.session_id);

  for (const [name, initial] of Object.entries(pages)) {
    if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), initial, { flag: "wx" });
  }
  if (previous?.session_id === id) return;
  const meta = {
    sources: [], ...previous, previous_session_id: previous?.session_id ?? null, session_id: id, transcript,
    ...(unreadable && { unreadable_previous_meta: `${unreadable}/meta.json` }),
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n");
  renameSync(tmp, path);
  return unreadable;
}

/** Why this session must not write the brain or clear context, phrased for the model. */
export function brainProblem(dir: string, id: string): string | undefined {
  try {
    if (readMeta(dir).session_id === id) return;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `.pi/brain/meta.json is unreadable (${reason}). Continue the task in this session. To use project memory or clear context, first repair meta.json with "session_id": "${id}".`;
  }
  return "Another session owns .pi/brain. Continue the task in this session without writing its notes or clearing context.";
}

