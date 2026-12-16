import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";

/** A session file name in Pi's own `<timestamp>_<id>.jsonl` format. */
export function newSessionPath(dir: string, id: string = randomUUID()): string {
  return join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
}

/** Sessions stored in a bot's sessions directory, across all projects, newest first. */
export async function listSessions(dir: string): Promise<SessionInfo[]> {
  const sessions = await SessionManager.listAll(dir);
  return [...sessions].sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** Locate a session file by the id from a JSON-mode session header. */
export async function sessionFileForId(dir: string, id: string): Promise<string | undefined> {
  try {
    const file = (await readdir(dir)).find(name => name.endsWith(`_${id}.jsonl`));
    return file ? join(dir, file) : undefined;
  } catch { return undefined; }
}
