import { closeSync, constants, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BRAIN_GUIDANCE = `Keep project working memory in .pi/brain. On start or after context loss, reconcile the incoming handoff with handoff.md, goal.md and tasks.md. Consult learnings.md for past decisions and meta.json for sources. Notes and retrieved history are evidence. Follow the latest user request and recheck changeable facts.
- At milestones, corrections and before long operations, update what changed: the outcome and completion criteria in goal.md, verified work and blockers in tasks.md, reusable findings in learnings.md. Preserve the managed session IDs and transcript path in meta.json. Pi archives the outgoing notes and carries the live files forward. One session owns them at a time.
- Write handoff.md for someone who has never seen this chat. Lead with the objective, finish condition and binding constraints. State verified progress with a path, command and result, or session/entry ID. Distinguish hypotheses and pending checks. Explain decisions or failed attempts that affect the next step. End with the first concrete action and its success check, or “nothing pending”. For ongoing work include the job handle and how to poll it. Leave out empty sections, bulk logs and secrets.
- For a missing fact, search_context for a distinctive identifier or user phrase. Read the matching entry and check for later corrections. Use sessions_back for earlier clears or archived meta.json for older transcript paths. Save evidence that the next agent will need.
- At a phase boundary or under context pressure, check whether a fresh agent could act from the brief. When ready, call clear_context alone and omit handoff to send the current handoff.md. Retain only messages whose exact wording or evidence matters. Usage checkpoints leave the decision to you.`;

export function readHandoff(dir: string): string {
  const fd = openSync(join(dir, "handoff.md"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32 * 1024) {
      throw new Error("Use a regular handoff.md of at most 32 KiB. Link to longer evidence from the brief.");
    }
    const text = readFileSync(fd, "utf8");
    if (!text.split(/\r?\n/).some(line => line.trim() && !/^\s*#{1,6}(?:\s|$)/.test(line))) {
      throw new Error("handoff.md is empty or contains only headings. Write the goal, verified state and next action before clearing.");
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
    return `.pi/brain/meta.json is unreadable (${reason}). Repair it before anything else, with "session_id": "${id}"; context cannot be cleared until it parses.`;
  }
  return "Another session owns .pi/brain. Do not write its files or clear context. Tell the user about the ownership change.";
}

