/**
 * Model access through an exe.dev LLM integration.
 *
 * exe.dev holds the provider credential server-side (its managed gateway, your
 * API key, or a connected ChatGPT subscription) and exposes it to attached VMs
 * at `https://<integration>.int.exe.xyz`. Nothing authenticates from the VM, so
 * no provider key ever lands on the host.
 */

/**
 * Options for {@link exeModel}.
 *
 * The three model types are separate because newer AI SDK providers type each
 * surface's model by its own provider options (chat, responses and Messages
 * differ), so one shared type no longer unifies and every caller failed tsc.
 */
export interface ExeModelOptions<TChat, TResponses = TChat, TAnthropic = never> {
  /**
   * Model id served by the integration (e.g. `"gpt-5.6-sol"`). Must be a model
   * the integration's OpenAI provider actually exposes — check with
   * `curl https://<integration>.int.exe.xyz/v1/models`.
   */
  model: string;
  /**
   * Integration hostname. Defaults to `EXE_LLM_URL`, then the default personal
   * integration `https://llm.int.exe.xyz/v1`. Team integrations use
   * `<name>.team.exe.xyz`.
   */
  baseURL?: string;
  /**
   * The `createOpenAI` factory from `@ai-sdk/openai`. Passed in rather than
   * imported so this package doesn't pin a provider version — use the one your
   * agent already depends on.
   */
  createOpenAI: (config: { baseURL: string; apiKey: string }) => {
    chat: (model: string) => TChat;
    responses: (model: string) => TResponses;
  };
  /**
   * Which OpenAI surface to call.
   *
   * Defaults to "responses", which is what subscription-backed models require:
   * models.json reports `"apis": ["openai_responses"]` for them, and
   * chat-completions answers `Model … is not in this integration's model list`
   * for a model that plainly is.
   *
   * Pass "chat" for gateway-backed models that expect chat-completions.
   *
   * A warning about the errors here, because they cost hours: an UNKNOWN model
   * id on the responses surface comes back as
   * `404 unsupported endpoint: /v1/responses` — an error about the endpoint,
   * for a problem with the model. The endpoint is fine. Check that EXE_MODEL
   * carries its provider prefix (`openai/gpt-5.6-sol`, not `gpt-5.6-sol`)
   * before believing anything that 404 says.
   */
  api?: "chat" | "responses";
  /**
   * The `createAnthropic` factory from `@ai-sdk/anthropic`, for `anthropic/*`
   * ids.
   *
   * The gateway serves Claude on the Messages API only — models.json lists
   * every `anthropic/*` id with `"apis": ["anthropic_messages"]` — so the same
   * id sent through the OpenAI client answers `404 Not Found` on
   * `/v1/responses`. That was the default scaffold for a while: a freshly built
   * agent that was healthy, passed doctor, and could not answer a single turn.
   * With this passed, an `anthropic/*` EXE_MODEL goes to Messages with the
   * provider prefix dropped (the gateway takes the bare id there).
   */
  createAnthropic?: (config: { baseURL: string; apiKey: string }) => (model: string) => TAnthropic;
}

type CallOptions = {
  providerOptions?: { openai?: Record<string, unknown> } & Record<string, unknown>;
};

/**
 * A language model served by an exe.dev LLM integration, safe to hand to
 * `defineAgent({ model })`.
 *
 * ```ts title="agent/agent.ts"
 * import { defineAgent } from "eve";
 * import { createOpenAI } from "@ai-sdk/openai";
 * import { exeModel } from "@kybernesis/exe";
 *
 * export default defineAgent({
 *   model: exeModel({ model: "gpt-5.6-sol", createOpenAI }),
 *   modelContextWindowTokens: 200_000,
 * });
 * ```
 *
 * **Why the wrapper exists.** When the integration's OpenAI provider is backed
 * by a **ChatGPT subscription**, requests are served by the Codex backend,
 * which is stricter than the plain OpenAI API and rejects stored responses
 * outright (`{"detail":"Store must be set to false"}` → HTTP 400, surfacing in
 * eve as `MODEL_CALL_FAILED`). The AI SDK sends `store` by default, so every
 * turn fails. This forces `store: false` on each call — the same normalization
 * eve applies internally in `experimental_chatgpt()` for local Codex logins.
 * It is harmless when the integration is gateway- or API-key-backed, so the
 * same agent file works against any provider source.
 */
export function exeModel<TChat, TResponses = TChat, TAnthropic = never>(
  options: ExeModelOptions<TChat, TResponses, TAnthropic>,
): TChat | TResponses | TAnthropic {
  /**
   * Refuse an empty model id at construction.
   *
   * `exeModel({ model: process.env.EXE_MODEL })` with the variable unset sends
   * `model: ""`, and the integration answers HTTP 400 `missing required "model"
   * field in request body`. eve reports that as MODEL_CALL_FAILED on every
   * turn, so a whole eval suite fails with thirteen red gates and a page of
   * provider stack traces, none of which say "the model id is empty" — the one
   * sentence that resolves it.
   *
   * Failing here names the variable, before anything sends a request.
   */
  if (!options.model || !String(options.model).trim()) {
    throw new Error(
      "exeModel: no model id. EXE_MODEL is empty or unset in this process. " +
        "Set it to an id the integration serves, WITH its provider prefix (e.g. openai/gpt-5.6-sol) — " +
        "list them with: curl -s https://llm.int.exe.xyz/models.json. " +
        "On a deployed host, set it in the HOST's .env.local and restart; a laptop-only edit never reaches the server.",
    );
  }

  const baseURL =
    options.baseURL ?? process.env.EXE_LLM_URL ?? "https://llm.int.exe.xyz/v1";

  // Claude on the gateway is a Messages endpoint, not an OpenAI one. Without
  // the Anthropic factory there is no route that works, so say so here rather
  // than let every turn fail with a 404 that blames the endpoint.
  const anthropicId = /^anthropic\//.exec(options.model) ? options.model.slice("anthropic/".length) : undefined;
  if (anthropicId) {
    if (!options.createAnthropic) {
      throw new Error(
        `exeModel: ${options.model} is served on the gateway's Anthropic Messages API, not the OpenAI one. ` +
          "Pass createAnthropic (from @ai-sdk/anthropic) to exeModel, or set EXE_MODEL to a non-Anthropic id.",
      );
    }
    // apiKey is required by the SDK but unused: exe injects the real credential.
    return options.createAnthropic({ baseURL, apiKey: "exe-integration" })(anthropicId);
  }

  // apiKey is required by the SDK but unused: exe injects the real credential.
  const provider = options.createOpenAI({ baseURL, apiKey: "exe-integration" });
  const api = options.api ?? "responses";
  const base = (api === "responses"
    ? provider.responses(options.model)
    : provider.chat(options.model)) as Record<string, unknown> & {
    doGenerate: (o: CallOptions) => unknown;
    doStream: (o: CallOptions) => unknown;
  };

  /**
   * Shape every call for the gateway, whatever the harness asked for.
   *
   * `store: false` — the gateway is not OpenAI's stateful Responses store.
   *
   * No `safetyIdentifier` — eve (0.45+) fills OpenAI's end-user safety
   * identifier on every call whose provider looks like OpenAI, and the
   * `@ai-sdk/openai` client forwards it as `safety_identifier`. The exe
   * gateway rejects the parameter outright (HTTP 400 "Unsupported parameter:
   * safety_identifier"), which failed every turn of every eval the first
   * time eve 0.47.7 ran here. The identifier is a fingerprint eve computes for
   * OpenAI's abuse monitoring; the gateway does its own accounting per
   * integration, so nothing is lost by leaving it out.
   */
  const forceStoreFalse = (o: CallOptions): CallOptions => {
    const { safetyIdentifier: _dropped, ...openai } = o.providerOptions?.openai ?? {};
    return {
      ...o,
      providerOptions: {
        ...o.providerOptions,
        openai: { ...openai, store: false },
      },
    };
  };

  /**
   * Answer a non-streaming call by streaming and collecting the result.
   *
   * The Codex backend behind a ChatGPT subscription refuses non-streaming
   * requests outright (`{"detail":"Stream must be set to true"}` → HTTP 400).
   * Streaming is how an agent turn runs, so this stays invisible until
   * something asks for a whole answer at once — a judge scoring an eval, a
   * structured extraction, a generated title — and then it fails with an error
   * about `stream` for a call whose author never chose its streaming-ness.
   *
   * Collecting the stream is the honest fix: the backend gets the only shape it
   * accepts, and the caller gets the shape it asked for.
   */
  async function generateViaStream(o: CallOptions): Promise<unknown> {
    const result = (await base.doStream(forceStoreFalse(o))) as {
      stream: ReadableStream<Record<string, unknown>>;
      request?: unknown;
      response?: unknown;
    };

    const content: Array<Record<string, unknown>> = [];
    const text = new Map<string, string>();
    const reasoning = new Map<string, string>();
    let finishReason: unknown = "unknown";
    let usage: unknown = {};
    let providerMetadata: unknown;
    let warnings: unknown[] = [];
    let responseMetadata: Record<string, unknown> = {};

    const reader = result.stream.getReader();
    for (;;) {
      const { done, value: part } = await reader.read();
      if (done) break;
      if (!part) continue;
      switch (part.type) {
        case "stream-start":
          warnings = (part.warnings as unknown[]) ?? [];
          break;
        case "response-metadata": {
          const { type: _drop, ...rest } = part;
          responseMetadata = { ...responseMetadata, ...rest };
          break;
        }
        case "text-delta":
          text.set(String(part.id), (text.get(String(part.id)) ?? "") + String(part.delta ?? ""));
          break;
        case "reasoning-delta":
          reasoning.set(String(part.id), (reasoning.get(String(part.id)) ?? "") + String(part.delta ?? ""));
          break;
        // Tool calls, sources and files arrive whole; only text and reasoning
        // are split into deltas that have to be rejoined.
        case "tool-call":
        case "tool-result":
        case "source":
        case "file": {
          content.push({ ...part });
          break;
        }
        case "finish":
          finishReason = part.finishReason ?? "unknown";
          usage = part.usage ?? usage;
          providerMetadata = part.providerMetadata;
          break;
        case "error":
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        default:
          break;
      }
    }

    // Reasoning before text, matching the provider's own generate ordering.
    for (const [, value] of reasoning) if (value) content.unshift({ type: "reasoning", text: value });
    for (const [, value] of text) if (value) content.push({ type: "text", text: value });

    return {
      content,
      finishReason,
      usage,
      warnings,
      providerMetadata,
      request: result.request ?? {},
      response: { ...responseMetadata, ...((result.response as Record<string, unknown>) ?? {}) },
    };
  }

  const wrapped = {
    specificationVersion: base.specificationVersion,
    provider: base.provider,
    modelId: base.modelId,
    get supportedUrls() {
      return base.supportedUrls;
    },
    doGenerate: async (o: CallOptions) => {
      try {
        return await base.doGenerate(forceStoreFalse(o));
      } catch (error) {
        // Only the backend's own "must stream" refusal is retried. Every other
        // failure is the caller's to see, unchanged.
        if (!/stream must be set to true/i.test(String((error as Error)?.message ?? error))) throw error;
        return generateViaStream(o);
      }
    },
    doStream: (o: CallOptions) => base.doStream(forceStoreFalse(o)),
  };
  // The wrapper is call-compatible with the provider's model; hand back the
  // provider's own type so callers need no cast at the defineAgent() call site.
  return wrapped as TChat | TResponses;
}
