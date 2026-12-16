import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isItem } from "./responses.ts";

export type Limits = { threshold: number; keep: number };

// Pi 1.4 and 1.10 subtract this margin in clampMaxTokensToContext.
// The extension never changes the host's output limit.
export const PI_INPUT_MARGIN = 4096;

type Settings = ReturnType<ExtensionAPI["getSettings"]> & { persistentReasoning?: unknown };

export function wantsBackground(settings: Settings) {
  const options = settings.persistentReasoning;
  return isItem(options) && options.backgroundCompaction === true;
}

export function limits(settings: Settings, model: ExtensionContext["model"]): Limits | undefined {
  const value = settings.persistentReasoning;
  const config = settings.compaction;
  if (!model || !model.contextWindow || model.contextWindow <= PI_INPUT_MARGIN || config?.enabled === false ||
      (isItem(value) && value.compaction === false)) return;
  const override = config?.modelOverrides?.[`${model.provider}/${model.id}`];
  // Pi's large-model defaults can exceed an entire small window. Scale
  // only implicit defaults. Explicit user settings always win.
  const implicitReserve = Math.max(PI_INPUT_MARGIN, Math.min(16384, Math.floor(model.contextWindow / 4)));
  const reserve = override?.reserveTokens ?? config?.reserveTokens ?? implicitReserve;
  const threshold = model.contextWindow - reserve;
  const keep = override?.keepRecentTokens ?? config?.keepRecentTokens ?? Math.min(20000, Math.floor(threshold / 4));
  if (threshold > 0) return { threshold, keep };
}

// Leave room for the model's next response and local tool output before Pi's own limit.
export function serverThreshold(budget: Limits | undefined): number | undefined {
  if (!budget) return;
  const tokens = Math.min(200000, Math.floor(budget.threshold * 0.8));
  return tokens >= 1000 ? tokens : undefined;
}
