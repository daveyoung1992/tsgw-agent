import type { StreamFn } from "@earendil-works/pi-agent-core";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { inheritRuntimeStreamAuth } from "../agent-tracing/sdk-runtime";

export type BindAttempts = (permit: () => boolean) => () => void;

/** Only called for an SDK session just wrapped by AgentTracer, before session_start. */
export function attemptBinding(session: AgentSession) {
  const { agent, modelRuntime, sessionId } = session;
  const original = agent.streamFunction;
  // SDK reload rebuilds the compat registry. Capture before session_start and
  // refresh only at the wrapper's next SDK beforeSessionStart boundary.
  let responses = getApiProvider("openai-responses");
  let release: (() => void) | undefined;

  function supported() {
    const model = session.model;
    return model?.api === "openai-responses" && agent.transport === "sse" && agent.sessionId === sessionId
      && modelRuntime.getPhysicalModel(model.provider, model.id)?.api === model.api
      && modelRuntime.streamSimple === ModelRuntime.prototype.streamSimple
      && !modelRuntime.getRegisteredNativeProvider(model.provider)
      && !modelRuntime.getRegisteredProviderConfig(model.provider)?.streamSimple
      && responses !== undefined && getApiProvider(model.api) === responses;
  }

  const bind: BindAttempts = (permit) => {
    if (release || agent.streamFunction !== original || session.isStreaming || typeof permit !== "function" || !supported()) {
      throw new Error("Goal attempt control unavailable");
    }
    const { provider, id } = session.model!;
    const current = () => release === unbind && agent.streamFunction === guarded && supported()
      && session.model?.provider === provider && session.model.id === id;
    const deny = () => new DOMException("Goal request denied", "AbortError");
    const guarded: StreamFn = function (this: unknown, model, context, options) {
      if (!current()) throw deny();
      // Compaction, branch summaries and naming have their own routing IDs.
      if (options?.sessionId && options.sessionId !== sessionId) return original.call(this, model, context, options);
      if (options?.sessionId !== sessionId || options.transport !== "sse" || model.api !== "openai-responses"
        || model.provider !== provider || model.id !== id) throw deny();
      const send = options.fetch ?? globalThis.fetch;
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      return original.call(this, model, context, {
        ...options,
        signal,
        fetch: async (input, init) => {
          signal.throwIfAborted();
          init?.signal?.throwIfAborted();
          // No await between authorization and dispatch. Even a synchronous permit
          // may revoke this very binding. Stop provider retry on a local refusal.
          try {
            if (!current() || permit() !== true || !current()) throw deny();
          } catch {
            controller.abort();
            throw deny();
          }
          signal.throwIfAborted();
          init?.signal?.throwIfAborted();
          return send(input, { ...init, redirect: "error" });
        },
      });
    };
    function unbind() {
      if (release !== unbind) return;
      release = undefined;
      if (agent.streamFunction === guarded) agent.streamFunction = original;
    }
    inheritRuntimeStreamAuth(original, guarded);
    agent.streamFunction = guarded;
    release = unbind;
    return unbind;
  };

  return {
    available: () => !release && agent.streamFunction === original && !session.isStreaming && supported(),
    bind,
    revoke: () => release?.(),
    reloaded() { responses = getApiProvider("openai-responses"); },
  };
}
