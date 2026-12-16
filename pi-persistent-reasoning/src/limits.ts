import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isItem } from "./responses.ts";

export type Limits = { threshold: number; keep: number };

export function limits(settings: ReturnType<ExtensionAPI["getSettings"]>, model: ExtensionContext["model"]): Limits | undefined {
  const value = (settings as { persistentReasoning?: unknown }).persistentReasoning;
  const config = settings.compaction;
  if (!model || !model.contextWindow || config?.enabled === false ||
      (isItem(value) && value.compaction === false)) return;
  const override = config?.modelOverrides?.[`${model.provider}/${model.id}`];
  const reserve = override?.reserveTokens ?? config?.reserveTokens ?? 16384;
  const keep = override?.keepRecentTokens ?? config?.keepRecentTokens ?? 20000;
  const threshold = model.contextWindow - reserve;
  if (threshold > 0) return { threshold, keep };
}

// Leave room for the model's next response and local tool output before Pi's own limit.
export function serverThreshold(budget: Limits | undefined): number | undefined {
  if (!budget) return;
  const tokens = Math.min(200000, Math.floor(budget.threshold * 0.8));
  return tokens >= 1024 ? tokens : undefined;
}
