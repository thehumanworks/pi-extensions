import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BRAIN_GUIDANCE = `Keep project working memory on disk in .pi/brain, not just in the conversation. At the start of a session (or after losing context), read meta.json, goal.md, tasks.md, handoff.md, and learnings.md before acting. Pi snapshots the outgoing working files into archive/<session_id>/ on a session change and carries the live files forward. Do not reset them or edit archived snapshots. The user's current instructions take precedence over notes.
Maintain all five live files as facts change, not on a percentage timer:
- goal.md: current direction, scope, and what success means.
- tasks.md: the ledger. Consult it to choose the next action; tick verified work and record blockers or changed priorities.
- learnings.md: surprising observations, evidence, and what to do differently next time (working memory, not a chat log).
- handoff.md: keep a short, standalone brief current throughout the session: goal, decisions and why, verified state with paths/tests, open questions, next concrete step or “nothing pending”. Update at milestones, before long operations and before yielding; do not wait for rollover.
- meta.json: maintain relevant source URLs and useful pointers. Preserve the extension-managed session_id, previous_session_id and transcript fields. Never put credentials or secrets in these files.
Use the archived meta.json transcript path if you need to search an earlier session. After a lookup, record the missing fact where the next agent will look. If the layout caused the gap, add or reorganize files/subdirectories and link them from handoff.md so the lookup need not be repeated. Avoid rewriting unchanged notes. One session at a time owns the writable brain in a working directory.`;

const pages = { "goal.md": "Goal", "tasks.md": "Tasks", "learnings.md": "Learnings", "handoff.md": "Handoff" };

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

  for (const [name, title] of Object.entries(pages)) {
    if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), `# ${title}\n`, { flag: "wx" });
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
    return `.pi/brain/meta.json is unreadable (${reason}). Repair it before anything else, with "session_id": "${id}"; context cannot be cleared until it parses.`;
  }
  return "Another session owns .pi/brain. Do not write its files or clear context. Tell the user about the ownership change.";
}

