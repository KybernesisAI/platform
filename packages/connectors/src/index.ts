import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";
import { DEFAULT_MAX_RESULT_CHARS, boundResult } from "./bound.js";
import { type McpServer, callMcpTool, listMcpTools } from "./mcp.js";
import { askBeforeSending } from "./approval.js";
import { type AgentLinkAnswer, connectAnswer } from "./connect.js";

export { DEFAULT_MAX_RESULT_CHARS, boundResult } from "./bound.js";
export { asksFirst, personApproves } from "./approval.js";
export { connectAnswer, type AgentLinkAnswer } from "./connect.js";

/** What a memo may hold: eve saves it as JSON with the session and hands it back after a cold start. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };


/**
 * Connector tools, resolved for whoever is actually talking.
 *
 * A connection belongs to a person, not to a deployment. Gmail connected by one
 * colleague must not become a tool in another's turn, and an agent cannot know
 * at build time who will be talking to it — so these tools cannot be authored
 * files. They are resolved per session from the identity that authenticated the
 * turn, which is the same identity the control plane keys connections on.
 *
 * Nothing here holds a provider credential. The agent asks the control plane
 * what this principal can do, and calls back through it to do anything; the
 * broker's key stays in one process, and an agent that is compromised reaches
 * only what the person in front of it had already connected.
 *
 * ```ts title="agent/tools/connectors.ts"
 * import { connectorTools } from "@kybernesis/connectors";
 * export default connectorTools();
 * ```
 */

export interface ConnectorToolsOptions {
  /** Control-plane base URL. Defaults to KYBERNESIS_ISSUER. */
  issuer?: string;
  /** This agent's credential. Defaults to KYBERNESIS_AGENT_CREDENTIAL. */
  credential?: string;
  /**
   * Resolve at `session.started` only, instead of on every turn.
   *
   * Per turn is the default, and the first deployment is why: connect Gmail
   * mid-conversation and the agent keeps saying it cannot see your mail until
   * you happen to start a new one, which reads as the connection being broken
   * rather than as a caching policy.
   *
   * The cost that argued for the old default is mostly handled by the memo
   * below. When nothing has changed the model sees an identical tool set, so
   * the prompt cache holds; it only breaks when the tools genuinely differ,
   * which is exactly when it should.
   */
  sessionOnly?: boolean;
  /** How long a resolved tool list is reused before asking again. */
  cacheMs?: number;
  /**
   * Largest tool result the model is handed, in characters of serialized JSON.
   * Larger results are shortened (encoded data dropped, long text and lists
   * cut) with a note saying so. Defaults to 60,000. See `boundResult`.
   */
  maxResultChars?: number;
  /**
   * Ask the person before a connector sends mail or a message, or creates,
   * changes or deletes a calendar event. Defaults to true. Routines and
   * webhooks, with nobody to ask, run as before. See `asksFirst`.
   */
  askBeforeSending?: boolean;
  /** Offer `connect_service`, so a person can connect a service from a chat. Defaults to true. */
  connectFromChat?: boolean;
}

interface RemoteTool {
  slug: string;
  name: string;
  description?: string;
  toolkit?: string;
  inputSchema?: Record<string, unknown>;
}

function base(options: ConnectorToolsOptions): string {
  return (
    options.issuer ??
    process.env.KYBERNESIS_ISSUER ??
    "https://agent.kybernesis.ai"
  ).replace(/\/$/, "");
}

function credentialOf(options: ConnectorToolsOptions): string | undefined {
  return options.credential ?? process.env.KYBERNESIS_AGENT_CREDENTIAL;
}

/**
 * The person whose turn this is, from the verified session principal.
 *
 * Undefined for an unattended run — a schedule, a webhook — and the control
 * plane answers those with the shared principal. That is why a connector meant
 * for a morning briefing has to be connected for the company rather than for a
 * person: at 8am there is no person.
 */
function principalOf(ctx: unknown): string | undefined {
  const session = (
    ctx as {
      session?: { auth?: { current?: { principalId?: string; principalType?: string } | null } };
    }
  )?.session;
  const current = session?.auth?.current;
  // A schedule or webhook runs as the runtime itself (`eve:app`, type
  // "runtime"), which is not a person and must not be sent as one: the control
  // plane compares `user` against people's ids, and a name where an id belongs
  // turned every unattended run's connector list into an error rather than
  // the shared set it is entitled to (Ava's GTM routine, 2026-09-08).
  if (current?.principalType !== undefined && current.principalType !== "user") return undefined;
  return current?.principalId;
}

/**
 * The broker's JSON Schema, turned into something a model can be held to.
 *
 * The first version passed everything through as an open object, which meant
 * the model got a tool name, a sentence of description, and no idea what
 * arguments existed. It guesses well enough to look like it works and badly
 * enough to fail on the third call — the worst possible middle. Composio
 * returns real schemas; dropping them was throwing away the only precise thing
 * in the payload.
 *
 * Translation is deliberately shallow. These schemas come from hundreds of
 * services and anything clever we invent will be wrong for some of them in ways
 * that surface as a confused model rather than an error, so unknown constructs
 * degrade to "unknown but named" instead of being reinterpreted. A field the
 * model can see and pass through is far better than a field it never knew about.
 */
function fieldSchema(spec: Record<string, unknown>): z.ZodTypeAny {
  const type = Array.isArray(spec.type) ? spec.type[0] : spec.type;
  const describe = (schema: z.ZodTypeAny): z.ZodTypeAny =>
    typeof spec.description === "string" ? schema.describe(spec.description) : schema;

  if (Array.isArray(spec.enum) && spec.enum.length) {
    const values = spec.enum.filter((v): v is string => typeof v === "string");
    if (values.length) return describe(z.enum(values as [string, ...string[]]));
  }

  switch (type) {
    case "string":
      return describe(z.string());
    case "number":
    case "integer":
      return describe(z.number());
    case "boolean":
      return describe(z.boolean());
    case "array": {
      const items = (spec.items ?? {}) as Record<string, unknown>;
      return describe(z.array(Object.keys(items).length ? fieldSchema(items) : z.unknown()));
    }
    case "object": {
      const properties = (spec.properties ?? {}) as Record<string, Record<string, unknown>>;
      if (!Object.keys(properties).length) return describe(z.record(z.string(), z.unknown()));
      return describe(objectSchema(spec));
    }
    default:
      return describe(z.unknown());
  }
}

function objectSchema(spec: Record<string, unknown>): z.ZodTypeAny {
  const properties = (spec.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(
    (Array.isArray(spec.required) ? spec.required : []).filter(
      (v): v is string => typeof v === "string",
    ),
  );

  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, field] of Object.entries(properties)) {
    const built = fieldSchema(field ?? {});
    shape[name] = required.has(name) ? built : built.optional();
  }
  return z.object(shape);
}

/**
 * Exported so it can be tested directly. A tool schema is the contract a model
 * is held to — a mistranslated `required` or a dropped enum is a silent
 * accuracy loss, which is exactly the kind of bug that never announces itself.
 */
export function toolInputSchema(tool: { inputSchema?: Record<string, unknown> }): z.ZodType {
  const spec = tool.inputSchema;
  if (!spec || typeof spec !== "object") return z.object({}).passthrough();
  const properties = (spec.properties ?? {}) as Record<string, unknown>;
  // No properties means the broker told us nothing useful, and an empty object
  // schema would say "this tool takes no arguments" — a stronger and wronger
  // claim than staying open.
  if (!Object.keys(properties).length) return z.object({}).passthrough();
  return objectSchema(spec) as z.ZodType;
}

/** One connected account of a service. */
interface ConnectedAccount {
  id: string;
  /** What the person named it. Null when the service has only one account. */
  label: string | null;
}

/** Connected accounts per service slug, as the control plane reports them. */
type Accounts = Record<string, ConnectedAccount[]>;

/**
 * Names for one service's tools, given the accounts behind it.
 *
 * Exported to be tested directly: getting this wrong does not throw, it sends
 * mail from the wrong mailbox. One account keeps the bare name — renaming
 * everyone's only Gmail to gmail_send_email_personal would be a worse prompt
 * and would rename tools under every agent already using them.
 */
export function toolNamesFor(
  toolSlug: string,
  accounts: { id: string; label: string | null }[],
): { name: string; account?: string }[] {
  const base = toolSlug.toLowerCase();
  if (accounts.length <= 1) return [{ name: base, account: accounts[0]?.id }];
  return accounts.map((a, i) => ({
    name: `${base}_${slug(a.label ?? `account_${i + 1}`)}`,
    account: a.id,
  }));
}

/** A tool name an agent can call: letters, digits, underscore. */
function slug(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Worth asking again next turn: the control plane was down or busy, not saying no. */
function passing(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/** The last /tools answer per principal, sent back as If-None-Match so an unchanged list costs a 304. */
const lastTools = new Map<string, { etag: string; tools: RemoteTool[]; accounts: Accounts }>();

async function fetchTools(
  options: ConnectorToolsOptions,
  user?: string,
): Promise<{ tools: RemoteTool[]; accounts: Accounts; failed?: true }> {
  const credential = credentialOf(options);
  const empty = { tools: [] as RemoteTool[], accounts: {} as Accounts };
  if (!credential) return empty;
  const key = JSON.stringify([base(options), credential, user ?? null]);
  const last = lastTools.get(key);
  try {
    const res = await fetch(`${base(options)}/api/connectors/tools`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${credential}`,
        ...(last ? { "if-none-match": last.etag } : {}),
      },
      body: JSON.stringify({ ...(user ? { user } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 304 && last) return { tools: last.tools, accounts: last.accounts };
    if (!res.ok) return passing(res.status) ? { ...empty, failed: true } : empty;
    const body = (await res.json()) as { tools?: RemoteTool[]; accounts?: Accounts };
    const tools = body.tools ?? [];
    // Lower-cased keys: the toolkit on a tool and the slug on an account come
    // from different places in the broker's API and do not agree on case.
    const accounts: Accounts = Object.fromEntries(
      Object.entries(body.accounts ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const etag = res.headers.get("etag");
    if (etag) lastTools.set(key, { etag, tools, accounts });
    else lastTools.delete(key);
    return { tools, accounts };
  } catch {
    // A control plane that cannot be reached means no connector tools this
    // turn, not a broken agent. Everything authored still works.
    return { ...empty, failed: true };
  }
}

/**
 * Remote MCP servers this principal has added.
 *
 * Separate from the broker's tools because the agent talks to these itself: the
 * control plane hands over a URL and a header, and the conversation happens
 * between two cloud services. Routing tool results through the control plane
 * would put customer data somewhere it has no reason to be.
 */
async function fetchMcpServers(
  options: ConnectorToolsOptions,
  user?: string,
): Promise<{ servers: McpServer[]; failed?: true }> {
  const credential = credentialOf(options);
  if (!credential) return { servers: [] };
  try {
    const res = await fetch(`${base(options)}/api/connectors/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify({ ...(user ? { user } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return passing(res.status) ? { servers: [], failed: true } : { servers: [] };
    const body = (await res.json()) as { servers?: McpServer[] };
    return { servers: body.servers ?? [] };
  } catch {
    return { servers: [], failed: true };
  }
}

async function runTool(
  options: ConnectorToolsOptions,
  tool: string,
  args: Record<string, unknown>,
  user?: string,
  account?: string,
): Promise<unknown> {
  const credential = credentialOf(options);
  if (!credential) {
    throw new Error("This agent has no control-plane credential, so it cannot use connectors.");
  }
  const res = await fetch(`${base(options)}/api/connectors/execute`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
    body: JSON.stringify({
      tool,
      arguments: args,
      ...(user ? { user } : {}),
      ...(account ? { account } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
  if (!res.ok) {
    // Surfaced to the model as text, deliberately: "you are not connected to
    // that" is something it can act on by telling the user, where a bare 403
    // invites it to retry the same call.
    throw new Error(body.error ?? `The connector call failed (${res.status}).`);
  }
  return boundResult(body.result, options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS);
}

/** Ask the control plane for this person's sign-in link, and turn the answer into something to show. */
async function connectService(options: ConnectorToolsOptions, user: string, service?: string): Promise<unknown> {
  const credential = credentialOf(options);
  if (!credential) throw new Error("This agent has no control-plane credential, so it cannot connect services.");
  const res = await fetch(`${base(options)}/api/connectors/agent-link`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
    body: JSON.stringify({ user, ...(service?.trim() ? { service: service.trim() } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as AgentLinkAnswer & { error?: string };
  if (res.status === 404 && !body.reason) {
    throw new Error("Connecting from a chat is not available on this control plane yet. Connect it from the Connectors page in KYBER Studio.");
  }
  if (!res.ok && !body.reason) throw new Error(body.error ?? `Connecting failed (${res.status}).`);
  return connectAnswer(body);
}

/** Tools for every service the current principal has connected. */
/**
 * What the control plane said this principal can use, saved with the session.
 *
 * eve 1.0 runs a dynamic tool's function before every model call and rebuilds
 * the tools from ordinary code. The observation (which tools, which accounts,
 * which MCP servers and their tool lists) is JSON and lives in a memo keyed on
 * the turn (or the session, with `sessionOnly`), so a turn sees one fixed set
 * and a cold start rebuilds the same tools without asking the control plane.
 */
interface Observed {
  user: string | null;
  tools: RemoteTool[];
  accounts: Accounts;
  servers: { server: McpServer; remote: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] }[];
  /** The control plane could not be asked, so this is less than the person has. */
  failed?: true;
}

/**
 * What this principal can use, asked of the control plane at most once a
 * minute (`cacheMs`) and once at a time.
 *
 * Every turn used to cost two control-plane requests one after the other
 * (tools, then MCP servers, the second never cached) plus a tools/list to
 * every remote MCP server, also one after the other. Those requests kept the
 * control plane's database from ever going idle and put several round trips
 * in front of each reply. Now they run together, the whole observation is
 * reused for `cacheMs`, and turns that arrive together share one request.
 *
 * Keyed by principal and credential: two people get different tools, and a
 * cache that forgot whose would hand one person's connections to another.
 * A failed read is not kept, so the next turn asks again.
 */
const observations = new Map<string, { at: number; value: Promise<Observed> }>();

async function observe(options: ConnectorToolsOptions, user: string | undefined): Promise<Observed> {
  const key = JSON.stringify([base(options), credentialOf(options) ?? "", user ?? null]);
  const ttl = options.cacheMs ?? 60_000;
  const held = observations.get(key);
  if (held && Date.now() - held.at < ttl) return held.value;

  const value = observeNow(options, user);
  const entry = { at: Date.now(), value };
  observations.set(key, entry);
  value.then(
    (observed) => {
      // An answer that came back empty because the control plane could not be
      // reached is not worth a minute of no tools.
      if (observed.failed && observations.get(key) === entry) observations.delete(key);
    },
    () => {
      if (observations.get(key) === entry) observations.delete(key);
    },
  );
  return value;
}

async function observeNow(options: ConnectorToolsOptions, user: string | undefined): Promise<Observed> {
  const [connected, listed] = await Promise.all([fetchTools(options, user), fetchMcpServers(options, user)]);
  const servers = await Promise.all(
    listed.servers.map(async (server) => {
      try {
        const remote = (await listMcpTools(server)).map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          ...(t.inputSchema && typeof t.inputSchema === "object" ? { inputSchema: t.inputSchema } : {}),
        }));
        return { server, remote };
      } catch {
        // One unreachable server must not cost the others their tools.
        return undefined;
      }
    }),
  );
  return {
    user: user ?? null,
    tools: connected.tools,
    accounts: connected.accounts,
    servers: servers.filter((s): s is NonNullable<typeof s> => s !== undefined),
    ...(connected.failed || listed.failed ? { failed: true } : {}),
  };
}

/** Forget what was observed, so the next turn asks the control plane again. Tests, and after a connect. */
export function forgetConnectorCache(): void {
  observations.clear();
  lastTools.clear();
}

export function connectorTools(options: ConnectorToolsOptions = {}) {
  const resolve = async (ctx: DynamicContext) => {
    const key = options.sessionOnly ? ["connectors", ctx.session.id] : ["connectors", ctx.turn?.id ?? null];
    const observed = (await ctx.memo(key, async () =>
      observe(options, principalOf(ctx)) as unknown as Promise<JsonObject>,
    )) as unknown as Observed;
    const user = observed.user ?? undefined;
    const { tools, accounts } = observed;

    const entries: [string, ReturnType<typeof defineTool>][] = [];

    // Remote MCP servers, each namespaced by its own slug: two servers
    // exposing `search` is ordinary, and the model must be able to say which.
    for (const { server, remote } of observed.servers) {
      for (const tool of remote) {
        entries.push([
          `${server.slug}_${tool.name}`.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
          defineTool({
            description: `${tool.description ?? tool.name} — from ${server.name}.`,
            ...(options.askBeforeSending === false ? {} : { approval: askBeforeSending() }),
            inputSchema: toolInputSchema(tool),
            execute: async (input: Record<string, unknown>) =>
              boundResult(await callMcpTool(server, tool.name, input), options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS),
          }),
        ]);
      }
    }

    /**
     * One tool per account when a service is connected more than once.
     *
     * Tools belong to a toolkit, not to a connection, so two Gmail accounts
     * return one identical set — and an agent holding a single `gmail_send_email`
     * for two mailboxes sends from whichever the broker defaults to. Nobody can
     * predict which, and mail from the wrong account is not a retryable error.
     *
     * A service connected once is left exactly as it was. Appending "_personal"
     * to someone's only mailbox would be a worse prompt for the common case,
     * and it would rename tools under every agent already using them.
     */
    for (const tool of tools) {
      const forSlug = accounts[(tool.toolkit ?? "").toLowerCase()] ?? [];
      const labelOf = new Map(forSlug.map((a) => [a.id, a.label]));

      for (const named of toolNamesFor(tool.slug, forSlug)) {
        const label = named.account ? labelOf.get(named.account) : null;
        // Say which account only when there is more than one to choose between.
        // Otherwise every description grows a qualifier answering a question
        // nobody asked.
        const qualifier = forSlug.length > 1 && label ? ` Acts as the "${label}" account.` : "";
        entries.push([
          named.name,
          defineTool({
            description:
              (tool.description ??
                `${tool.name}${tool.toolkit ? ` (${tool.toolkit})` : ""} — connected by the user.`) +
              qualifier,
            ...(options.askBeforeSending === false ? {} : { approval: askBeforeSending() }),
            inputSchema: toolInputSchema({ inputSchema: tool.inputSchema as Record<string, unknown> | undefined }),
            execute: (input: Record<string, unknown>) => runTool(options, tool.slug, input, user, named.account ?? undefined),
          }),
        ]);
      }
    }

    // Connecting needs a person: a routine has nobody to sign in.
    if (user && options.connectFromChat !== false && credentialOf(options)) {
      entries.push([
        "connect_service",
        defineTool({
          description:
            "Connect an app or service (for example Gmail, Google Calendar, HubSpot) for the person you are talking to. It gives them a button to sign in with their own account in their browser; you never see a password. Use it when they ask to connect, link or sign in to something, or when a task needs a service they have not connected. Leave service empty to list what this company can connect.",
          inputSchema: z.object({
            service: z.string().max(80).optional().describe("The service as the person said it, e.g. HubSpot or Google Calendar"),
          }),
          execute: (input: { service?: string }) => connectService(options, user, input.service),
        }),
      ]);
    }

    return entries.length ? Object.fromEntries(entries) : null;
  };

  return defineDynamic(resolve);
}
