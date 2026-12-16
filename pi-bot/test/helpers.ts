import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

/** A temporary bots root exposed through PI_BOT_HOME for the duration of a test. */
export async function tempRoot(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-bot-"));
  const previous = process.env.PI_BOT_HOME;
  process.env.PI_BOT_HOME = join(dir, "bots");
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_BOT_HOME; else process.env.PI_BOT_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return join(dir, "bots");
}

export const persona = "You review code for correctness.\n\nBe direct.";
