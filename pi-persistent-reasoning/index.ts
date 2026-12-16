import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CHECK, CHECKPOINT, CLOCK, isControlTool } from "./src/tools.ts";
import { contextControl } from "./src/context.ts";
import { decide } from "./src/decision.ts";
import { checkDescription, checkParameters, checkResult, Evidence } from "./src/check.ts";
import { limits, PI_INPUT_MARGIN, serverThreshold } from "./src/limits.ts";
import { NativeHistory } from "./src/history.ts";
import { MAX_WAIT_SECONDS, readClock, reminder } from "./src/local.ts";
import { isAstraResponses, isItem, persistentRequest } from "./src/responses.ts";
import { transition, type Event, type Route, type State } from "./src/state.ts";

const NAME = "persistent";

function routeFor(ctx: ExtensionContext): Route {
  // Pi's openai adapter serves both billing paths. ChatGPT rejects the
  // hosted clock required by the beta, even on the public Responses URL.
  const model = ctx.model;
  return model && isAstraResponses(model) && ctx.modelRegistry.isUsingOAuth?.(model) === false
    ? "native" : "local";
}

function nativeScope(ctx: ExtensionContext) {
  const model = ctx.model;
  if (!model) return;
  return JSON.stringify([ctx.sessionManager.getSessionId(), model.provider, model.api, model.id, model.baseUrl]);
}

function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" = "info") {
  if (ctx.hasUI) ctx.ui.notify(text, level);
  else console.error(`[persistent] ${text}`);
}

export default function persistentReasoning(pi: ExtensionAPI) {
  register(pi, Date.now);
}

export function register(pi: ExtensionAPI, now: () => number) {
  let state: State = { phase: "off" };
  let history: NativeHistory | undefined;
  let scope: string | undefined;
  let previous: { scope: string; history: NativeHistory } | undefined;
  let checking: AbortController | undefined;
  let evidence: Evidence | undefined;
  let waits: AbortController | undefined;
  const addedTools = new Set<string>();
  let firstResponse = false;
  let owner: string | undefined;
  let releasePolicy: (() => void) | undefined;
  const context = contextControl(pi, now, ctx =>
    state.phase === "running" && state.route === "local" && owner === ctx.model?.provider &&
    routeFor(ctx) === "local" ? state.deadline : undefined);

  function step(event: Event): State {
    state = transition(state, event, now());
    return state;
  }

  function status(ctx: ExtensionContext) {
    switch (state.phase) {
      case "off": return "off";
      case "ready": return `${routeFor(ctx)} ready`;
      case "stopped": return state.reason;
      case "running": {
        const stage = state.route === "local" && state.gate === "pending" ? "checking" : state.route;
        const summary = state.route === "local" && context.phase() !== "idle" ? ` · summary ${context.phase()}` : "";
        return `${stage} until ${new Date(state.deadline).toISOString()}${summary}`;
      }
    }
  }

  function render(ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.setStatus(NAME, state.phase === "off" ? undefined : `persistent · ${status(ctx)}`);
  }

  function clearTurn(ctx: ExtensionContext, type: "disable" | "settle") {
    step({ type });
    owner = undefined;
    history = undefined;
    scope = undefined;
    previous = undefined;
    waits?.abort();
    waits = undefined;
    checking = undefined;
    evidence = undefined;
    context.reset();
    if (addedTools.size) {
      const active = pi.getActiveTools();
      if (active.some(name => addedTools.has(name))) pi.setActiveTools(active.filter(name => !addedTools.has(name)));
      addedTools.clear();
    }
    render(ctx);
  }

  function stop(ctx: ExtensionContext, reason: "expired" | "incompatible", message: string) {
    step({ type: "stop", reason });
    waits?.abort();
    context.reset();
    ctx.abort();
    render(ctx);
    notify(ctx, message, "warning");
  }

  function admit(ctx: ExtensionContext) {
    if (state.phase === "stopped") {
      ctx.abort();
      return;
    }
    if (state.phase !== "running") return;
    const next = step({ type: "check" });
    if (next.phase !== "running") {
      stop(ctx, "expired", "Persistent deadline reached. Submit a new prompt to start another turn.");
      return;
    }
    if (owner !== ctx.model?.provider || next.route !== routeFor(ctx) ||
        (next.route === "native" && nativeScope(ctx) !== scope)) {
      stop(ctx, "incompatible", "Provider, login method or session changed. Start a new turn with the selected model.");
      return;
    }
    return next;
  }

  pi.registerFlag(NAME, { type: "boolean", description: "Enable persistent reasoning for this session" });
  pi.registerCommand(NAME, {
    description: "Toggle persistent reasoning for this session (on, off, status)",
    async handler(args, ctx) {
      const action = args.trim().toLowerCase() || (state.phase === "off" ? "on" : "off");
      if (action === "on") {
        step({ type: "enable" });
        render(ctx);
      } else if (action === "off") {
        const running = state.phase === "running";
        clearTurn(ctx, "disable");
        if (running) ctx.abort();
      } else if (action !== "status") {
        notify(ctx, "Usage: /persistent [on|off|status]", "warning");
        return;
      }
      notify(ctx, `Persistent reasoning · ${status(ctx)}`);
    },
  });

  pi.registerTool({
    name: CLOCK,
    label: "Persistent clock",
    description: "Read UTC and the task deadline. Optionally wait for an external result, then recheck it. Queued input interrupts the wait.",
    defaultActive: false,
    parameters: Type.Object({
      waitSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_SECONDS })),
    }),
    async execute(_id, { waitSeconds = 0 }, signal, _update, ctx) {
      if (state.phase !== "running" || state.route !== "local" || !waits) {
        throw new Error("No portable persistent task is active.");
      }
      const cancel = signal ? AbortSignal.any([signal, waits.signal]) : waits.signal;
      const details = await readClock(state.deadline, waitSeconds, cancel, () => ctx.hasPendingMessages(), now);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });

  pi.registerTool({
    name: CHECK,
    label: "Persistent check",
    description: checkDescription,
    parameters: checkParameters,
    defaultActive: false,
    exposure: "model-only",
    prepareLoadout: () => state.phase === "running" && state.route === "local" && state.gate !== "open"
      ? { hiddenDeclarations: [CHECK] } : undefined,
    async execute(_id, input, signal, _update, ctx) {
      signal?.throwIfAborted();
      const turn = admit(ctx);
      if (turn?.route !== "local" || turn.gate !== "open" || !waits || ctx.hasPendingMessages()) {
        throw new Error("No check is due. Use the current evidence or finish.");
      }
      if (![input.criterion, input.evidence, input.nextCheck].every(value => value.trim())) {
        throw new Error("Specify a criterion, evidence and a concrete next check.");
      }
      const pending = step({ type: "claim" });
      if (pending.phase !== "running") throw new Error("Persistent deadline reached.");
      const controller = new AbortController();
      checking = controller;
      const cancel = AbortSignal.any([waits.signal, controller.signal, ...(signal ? [signal] : []),
        ...(ctx.signal ? [ctx.signal] : [])]);
      render(ctx);
      try {
        const advice = await decide(ctx.modelRegistry, pi.getSettings(), input, cancel, pending.deadline, now);
        cancel.throwIfAborted();
        if (state !== pending || !admit(ctx) || ctx.hasPendingMessages()) {
          return checkResult({ decision: "self", usage: advice.usage });
        }
        return checkResult(advice);
      } finally {
        if (checking === controller) checking = undefined;
        if (state === pending) {
          step({ type: "resolve" });
          render(ctx);
        }
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    clearTurn(ctx, "disable");
    if (pi.getFlag(NAME) === true) step({ type: "enable" });
    releasePolicy?.();
    // Answer synchronously so either extension can be loaded first. The
    // optional companion retains retrieval and explicit session replacement.
    releasePolicy = pi.events.on("pi-context-management:policy", query => {
      if (!isItem(query) || query.sessionId !== ctx.sessionManager.getSessionId()) return;
      const active = state.phase === "running" || (state.phase === "ready" && query.startingUser === true);
      if (active && context.budget(ctx)) query.sameSession = true;
    });
    render(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    releasePolicy?.();
    releasePolicy = undefined;
    clearTurn(ctx, "disable");
  });
  pi.on("session_tree", (_event, ctx) => clearTurn(ctx, "settle"));
  // Steering can arrive while Pi is still resolving credentials. Do not send
  // or adopt an assessment of a prompt the user has superseded.
  pi.on("input", () => { checking?.abort(); });
  pi.on("model_select", (_event, ctx) => {
    checking?.abort();
    previous = undefined;
    context.reset();
    render(ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    const carry = !event.aborted && state.phase === "running" && scope && history?.seal()
      ? { scope, history } : undefined;
    clearTurn(ctx, "settle");
    previous = carry;
  });

  pi.on("before_agent_start", (event, ctx) => {
    const route = routeFor(ctx);
    const tools = event.systemPromptOptions.selectedTools;
    const begin = state.phase === "ready" && event.messageType === "user";
    if (state.phase === "running") return;
    // Reconcile restored declarations even when the previous process is gone.
    const local = begin && route === "local";
    const wanted = local ? [CLOCK, CHECK, ...(context.budget(ctx) ? [CHECKPOINT] : [])] : [];
    const retained = tools.filter(name => !isControlTool(name) || wanted.includes(name));
    if (retained.length !== tools.length) event.systemPromptOptions.selectedTools = retained;
    const saved = previous;
    previous = undefined;
    if (!begin) return;
    owner = ctx.model?.provider;
    step({ type: "begin", route });
    if (ctx.model && ctx.model.api !== "pi-virtual" &&
        ctx.model.contextWindow > 0 && ctx.model.contextWindow <= PI_INPUT_MARGIN) {
      notify(ctx, "Pi's 4,096-token margin can limit output to one token. Use a larger model window for persistent work.", "warning");
    }
    if (route === "native") {
      scope = nativeScope(ctx);
      history = saved && saved.scope === scope ? saved.history : new NativeHistory();
      firstResponse = true;
    } else {
      waits = new AbortController();
      evidence = new Evidence();
      const registered = pi.getAllTools();
      for (const name of wanted) {
        const selected = event.systemPromptOptions.selectedTools;
        if (selected.length && !selected.includes(name) && registered.some(tool => tool.name === name)) {
          selected.push(name);
          addedTools.add(name);
        }
      }
    }
    render(ctx);
    if (!ctx.hasUI) notify(ctx, status(ctx));
  });

  pi.on("context_with_system", (event, ctx) => {
    const turn = admit(ctx);
    if (turn?.route === "local") {
      const message = reminder(turn, now());
      const hint = context.hint(ctx);
      if (hint) message.content += "\n" + hint;
      return { messages: [...event.messages, message] };
    }
  });

  // Warming can reuse the same provider callbacks outside the main stream.
  pi.on("cache_warming_decision", () => {
    if (previous || state.phase === "running" || state.phase === "stopped") return { action: "stop" };
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (admit(ctx)?.route !== "native" || !history) return;
    try {
      const request = persistentRequest(event.payload, serverThreshold(limits(pi.getSettings(), ctx.model)));
      return { ...request, input: history.prepare(request.input) };
    } catch (error) {
      // Pi logs handler exceptions and would proceed with the unmodified body.
      stop(ctx, "incompatible", error instanceof Error ? error.message : "Unsupported Responses request.");
    }
  });

  pi.on("turn_end", (event, ctx) => {
    if (state.phase !== "running" || state.route !== "local") return;
    // A whole tool batch shares one opportunity. Never rearm from a sibling
    // of a check, a receipt, an error, a repeated result or the passage of time.
    let fresh = false;
    for (const result of event.toolResults) {
      if (result.isError || isControlTool(result.toolName) || result.toolName === "clear_context") continue;
      if (evidence?.record(result.toolName, result.content)) fresh = true;
    }
    if (fresh && !event.toolResults.some(result => result.toolName === CHECK)) step({ type: "evidence" });
    const result = context.boundary(event, ctx);
    render(ctx);
    return result;
  });
  pi.on("session_before_compact", (event, ctx) => {
    // The usage that made Pi cross its threshold can include the very prefix
    // the server just compacted. Never suppress an actual overflow or /compact.
    if (event.reason === "threshold" && (history?.justCompacted || previous?.history.justCompacted)) return { cancel: true };
    if (state.phase === "running" && state.route === "local") return context.atLimit(event, ctx);
  });
  pi.on("session_compact", () => {
    previous = undefined;
    history?.invalidate();
    context.reset();
  });

  pi.on("provider_stream_event", (event) => {
    if (history && event.provider === owner &&
        isAstraResponses({ provider: event.provider, api: event.api, id: event.model })) {
      history.observe(event.data);
    }
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "user" && evidence?.record("user", message.content)) {
      checking?.abort();
      step({ type: "evidence" });
    }
    if (!history || message.role !== "assistant" || message.provider !== owner) return;
    const success = message.stopReason === "toolUse" || message.stopReason === "stop";
    const cutoff = history.finish(message.responseId, success);
    if (success && firstResponse) {
      firstResponse = false;
      if (cutoff === undefined) notify(ctx, "No reasoning_deadline in the first response. Native activation is unconfirmed.", "warning");
    }
    if (cutoff === "expired") {
      step({ type: "stop", reason: "expired" });
      notify(ctx, "OpenAI reported reasoning_deadline_exceeded.", "warning");
    } else if (cutoff !== undefined) {
      step({ type: "deadline", cutoff });
    }
    render(ctx);
  });
}
