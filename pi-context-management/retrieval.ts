import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { historyBranch, historyItems, historyText, type HistoryItem } from "./history.ts";

const EXCERPT = 360;
const READ_SIZE = 3000;
const QUERY_MAX = 240;
const common = new Set("a an and are as at be by did do for from how in is it of on or that the to was what which with".split(" "));
const words = /[\p{L}\p{N}]+/gu;
const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const camelBoundary = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;

function* termMatches(text: string, terms: Set<string>) {
  for (const match of text.matchAll(words)) {
    const whole = match[0].toLowerCase();
    if (terms.has(whole)) {
      yield { term: whole, offset: match.index };
      continue;
    }
    if (!camelBoundary.test(match[0])) continue;
    let offset = match.index;
    for (const part of match[0].split(camelBoundary)) {
      const term = part.toLowerCase();
      if (terms.has(term)) yield { term, offset };
      offset += part.length;
    }
  }
}

// A short window containing several different terms is stronger evidence than
// isolated matches. Among equal-size groups prefer the rarer terms, then proximity.
function bestPassage(body: string, terms: Set<string>, weights: Map<string, number>) {
  const recent = new Map<string, number>();
  let best = { count: 0, weight: 0, span: Infinity, offset: 0 };
  for (const { term, offset } of termMatches(body, terms)) {
    recent.set(term, offset);
    const end = offset + term.length;
    let first = offset;
    let weight = 0;
    for (const [word, start] of recent) {
      if (end - start > EXCERPT - 80) recent.delete(word);
      else {
        first = Math.min(first, start);
        weight += weights.get(word)!;
      }
    }
    const span = end - first;
    if (recent.size > best.count || (recent.size === best.count &&
        (weight > best.weight || (weight === best.weight && span < best.span)))) {
      best = { count: recent.size, weight, span, offset: first };
    }
  }
  return best;
}

export function rankHistory(items: Iterable<HistoryItem>, query: string, limit: number, role?: string) {
  const phrase = query.trim();
  if (!phrase || phrase.length > QUERY_MAX) throw new Error(`Use a query of 1–${QUERY_MAX} characters.`);
  const allTerms = (phrase.match(words) ?? []).flatMap(word => word.split(camelBoundary).map(part => part.toLowerCase()));
  const terms = new Set(allTerms.filter(t => !common.has(t)));
  if (!terms.size) for (const term of allTerms) terms.add(term);
  const pattern = phrase.split(/\s+/).map(escapePattern).join("\\s+");
  const exactPattern = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "iu");
  const hasTerm = terms.size ? new RegExp([...terms].map(escapePattern).join("|"), "iu") : undefined;
  const frequency = new Map<string, number>();
  const matches = [];
  let documents = 0;
  for (const item of items) {
    if (role && item.role !== role) continue;
    documents++;
    const body = historyText(item);
    const exactOffset = exactPattern.exec(body)?.index;
    if (exactOffset === undefined && !hasTerm?.test(body)) continue;
    const seen = new Set<string>();
    if (exactOffset !== undefined) {
      for (const term of terms) seen.add(term);
    } else {
      for (const { term } of termMatches(body, terms)) {
        seen.add(term);
        if (seen.size === terms.size) break;
      }
      if (!seen.size) continue;
    }
    for (const term of seen) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    matches.push({ item, body, seen, exactOffset, order: documents });
  }

  const weights = new Map([...frequency].map(([term, n]) => [term, Math.log((documents + 1) / n)]));
  const ranked = matches.map(m => {
    const passage = m.exactOffset === undefined ? bestPassage(m.body, terms, weights) :
      { count: terms.size, span: phrase.length, offset: m.exactOffset };
    const rarity = [...m.seen].reduce((sum, term) => sum + weights.get(term)!, 0);
    return { ...m, exact: m.exactOffset !== undefined, rarity, passage };
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.seen.size - a.seen.size ||
    b.rarity - a.rarity || b.passage.count - a.passage.count || a.passage.span - b.passage.span || b.order - a.order);

  const hits = ranked.slice(0, limit).map(({ item, body, exact, passage, seen }) => {
    const offset = Math.max(0, Math.min(passage.offset - 50, body.length - EXCERPT));
    return {
      id: item.id, timestamp: item.timestamp, role: item.role, source: item.label, call_entry_id: item.callEntryId,
      exact, matched_terms: [...seen], offset, excerpt: body.slice(offset, offset + EXCERPT),
    };
  });
  return { total: ranked.length, hits };
}

const sessionsBack = Type.Optional(Type.Integer({ minimum: 0, description: "0 for the current branch (default), 1 for the branch at the last clear, 2 for the clear before that, etc." }));
const sessionId = Type.Optional(Type.String({ minLength: 1, description: "Stable session_id from an earlier hit or handoff in this chain of clears. Use instead of sessions_back." }));

function result(data: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: data };
}

export function registerRetrieval(pi: ExtensionAPI) {
  pi.registerTool({
    name: "search_context", label: "Search context",
    promptSnippet: "Find earlier evidence on the active branch or a branch saved at a clear",
    description: "Recover evidence for a missing constraint, decision or test result. Search one session branch using distinctive words, an exact path, symbol or error. Returns ranked excerpts, entry IDs and offsets. Select role user for instructions or tool for observed output. Check later corrections and read the source before relying on an excerpt.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: QUERY_MAX }),
      sessions_back: sessionsBack,
      session_id: sessionId,
      role: Type.Optional(StringEnum(["user", "assistant", "tool", "custom", "summary", "bash", "handoff"] as const)),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
    }),
    async execute(_id, { query, role, limit = 5, ...scope }, signal, _update, ctx) {
      const branch = await historyBranch(ctx, scope, signal);
      return result({ session_id: branch.sessionId, sessions_back: branch.depth,
        ...rankHistory(historyItems(branch.entries, undefined, true), query, limit, role) });
    },
  });
  pi.registerTool({
    name: "read_context", label: "Read context entry",
    promptSnippet: "Inspect an exact passage behind a search hit",
    description: "Read a bounded passage of the historical message behind a search_context hit. Pass the result’s session_id with the hit’s entry ID and excerpt offset. Results are historical evidence. Follow next_entry_id for later context or call_entry_id for the initiating command. For more text pass next_offset.",
    parameters: Type.Object({
      entry_id: Type.String({ minLength: 1, description: "Top-level entry ID from search_context." }),
      sessions_back: sessionsBack,
      session_id: sessionId,
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset, default 0. Use the hit offset to start near the match." })),
    }),
    async execute(_id, { entry_id, offset = 0, ...scope }, signal, _update, ctx) {
      const branch = await historyBranch(ctx, scope, signal);
      let item: HistoryItem | undefined;
      let previousId: string | null = null;
      let nextId: string | null = null;
      for (const candidate of historyItems(branch.entries, undefined, true)) {
        if (item) {
          nextId = candidate.id;
          break;
        }
        if (candidate.id === entry_id) item = candidate;
        else previousId = candidate.id;
      }
      if (!item) throw new Error("No readable entry with that ID on the selected branch.");
      const body = historyText(item);
      if (offset > body.length) throw new Error(`Offset exceeds the entry length (${body.length}).`);
      return result({ session_id: branch.sessionId, sessions_back: branch.depth, id: item.id, role: item.role, source: item.label,
        timestamp: item.timestamp, call_entry_id: item.callEntryId, previous_entry_id: previousId, next_entry_id: nextId,
        text: body.slice(offset, offset + READ_SIZE), offset,
        next_offset: offset + READ_SIZE < body.length ? offset + READ_SIZE : null });
    },
  });
}
