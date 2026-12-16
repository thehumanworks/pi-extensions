import { generateSummaryWithUsage, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { planCheckpoint, validatedCheckpoint, type Plan, type Summary, type View } from "./checkpoint.ts";

type Worker = (plan: Plan, signal: AbortSignal) => Promise<Summary>;
type Job =
  | { phase: "idle" | "failed" }
  | { phase: "writing"; controller: AbortController; timer: NodeJS.Timeout }
  | { phase: "ready"; plan: Plan; summary: Summary; expires: number };

const FOCUS = `Preserve the user's goal, constraints and corrections, decisions with evidence, paths, unfinished steps,
external operations already performed, outstanding approvals, and the next verification or monitoring condition.
The recent tail will be supplied verbatim. Never claim an unverified action succeeded. Keep the checkpoint concise.`;

/** Use Pi's isolated, tool-free summary prompt and normal provider authentication. */
export function writer(ctx: ExtensionContext): Worker {
  const model = ctx.model;
  return async (plan, signal) => {
    if (!model || model.api === "pi-virtual") throw new Error("A concrete model is needed.");
    return generateSummaryWithUsage(plan.messages, model, undefined, undefined, undefined, signal,
      FOCUS, plan.previous, "off", (selected, context, options) =>
        ctx.modelRegistry.streamSimple(selected, context, {
          ...options, maxRetries: 0, maxTokens: Math.min(4096, selected.maxTokens),
        }));
  };
}

/** A single turn owns each job. Only Pi's foreground thread can commit a result. */
export class Background {
  private job: Job = { phase: "idle" };
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  get phase() {
    return this.job.phase;
  }

  reset() {
    const old = this.job;
    this.job = { phase: "idle" };
    if (old.phase === "writing") {
      clearTimeout(old.timer);
      old.controller.abort();
    }
  }

  start(view: View, deadline: number, worker: Worker) {
    const remaining = deadline - this.now();
    if (this.job.phase !== "idle" || remaining <= 0 || view.tokens >= view.threshold) return false;
    const plan = planCheckpoint(view);
    if (!plan) return false;

    const controller = new AbortController();
    const fail = () => {
      if (this.job !== pending) return;
      clearTimeout(pending.timer);
      this.job = { phase: "failed" };
      controller.abort();
    };
    const timer = setTimeout(fail, Math.min(120000, remaining));
    timer.unref();
    const pending = { phase: "writing" as const, controller, timer };
    this.job = pending;
    // Invalidate before aborting. Some providers settle late even after cancellation.
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return worker(plan, controller.signal);
    }).then(summary => {
      if (this.job !== pending) return;
      if (this.now() >= deadline || !summary.text.trim()) return fail();
      clearTimeout(timer);
      this.job = { phase: "ready", plan, summary, expires: deadline };
    }).catch(fail);
    return true;
  }

  take(view: View) {
    const job = this.job;
    if (job.phase !== "ready") return;
    this.reset();
    if (this.now() >= job.expires) return;
    const result = validatedCheckpoint(view, job.plan, job.summary);
    if (!result) this.job = { phase: "failed" };
    return result;
  }
}
