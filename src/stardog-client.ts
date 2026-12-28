/**
 * The Stardog Run sign-in and query seam (AII-1974). Every call reads the values
 * from `kg-graph-source.ts`. In password mode it sends HTTP basic authentication
 * to the query address and makes no sign-in request. In token mode it exchanges
 * the stored Run API token for a short-lived bearer at the console, then trades
 * the console `pass` at the edge for the endpoint token — the same two hops the
 * KG base's `StardogRunStore` makes. Neither the token, the password nor a header
 * ever enters a log line or an error message.
 */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { getStardogPassword, getStardogRunToken, getStardogValues, stardogDataset } from "./kg-graph-source.js";

/**
 * One `countTriples()` call — endpoint discovery, both token exchanges and the query,
 * including each response body read — shares this one deadline. The Restate step retries
 * a timed-out attempt, so a whole try can never run longer than this.
 */
export const STARDOG_REQUEST_TIMEOUT_MS = 30_000;

/** The base store's default console host, used when the stored console is empty. */
export const DEFAULT_STARDOG_RUN_CONSOLE = "https://console.stardog.run";

/** One real query; each try is billed, so a switch sends as few as it can. */
export const STARDOG_COUNT_TRIPLES_QUERY = "SELECT (COUNT(*) AS ?count) WHERE { ?s ?p ?o }";

/** One fixed grouped query; names every named graph, so no default dataset is sent. */
export const STARDOG_COUNT_TRIPLES_PER_GRAPH_QUERY = "SELECT ?g (COUNT(*) AS ?count) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g ORDER BY ?g";

/** Only `.nt` entries name data graphs; the ontology entry names a Stardog system graph. */
const STARDOG_DATA_FILE = /^data\/[A-Za-z0-9._-]+\.nt$/;

/** An `http`/`https` IRI without the characters that could break out of a `CLEAR GRAPH` term. */
const STARDOG_GRAPH_IRI = /^https?:\/\/[^\x00-\x20<>"{}|\\^`]+$/u;

export type StardogImportEvent = "done" | { failed: string } | null;

export interface StardogTarget {
  db: string;
  graphName: string;
}

export interface StardogClient {
  /** Signs in; in password mode also sends one `ASK {}` query. Safe to repeat before starting an import. */
  ready(): Promise<void>;
  startImport(packageDir: string, files: string[], target: StardogTarget): Promise<{ kitId: string; publishId: string }>;
  readEvents(kitId: string, publishId: string, options: { maxMs: number }): Promise<StardogImportEvent>;
  /** Signs in and runs one COUNT query. An explicit target freezes identity; credentials are read on every call. */
  countTriples(target?: StardogTarget): Promise<number>;
  /** Signs in and counts triples in every named graph; no default dataset, so Stardog's own graphs are included. */
  countTriplesPerGraph(target?: StardogTarget): Promise<{ db: string; graphs: { graph: string; triples: number }[] }>;
}

export interface StardogClientDeps {
  /** Test seam; production uses the global `fetch`. */
  fetchImpl?: typeof fetch;
}

interface StardogJson {
  [key: string]: unknown;
}

/** A password-mode setting is missing or invalid, so a retry cannot succeed. */
export class StardogConfigError extends Error {}

/** The call's one deadline expired; the message names the step but never a value or header. */
class StardogDeadlineError extends Error {
  constructor(label: string) {
    super(`Stardog Run ${label} timed out after ${STARDOG_REQUEST_TIMEOUT_MS} ms`);
    this.name = "StardogDeadlineError";
  }
}

function deadlineError(label: string): Error {
  return new StardogDeadlineError(label);
}

/** `response.json()` bounded by the call's shared deadline: a stalled body must not outlive it. */
async function jsonWithinDeadline(response: Response, deadline: AbortSignal, label: string): Promise<unknown> {
  if (deadline.aborted) throw deadlineError(label);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(deadlineError(label));
    deadline.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([response.json(), aborted]);
  } finally {
    if (onAbort) deadline.removeEventListener("abort", onAbort);
  }
}

function httpsBase(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Stardog Run ${label} is not a valid URL`);
  }
  // A token or password goes only to Stardog over HTTPS.
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`Stardog Run ${label} must be an HTTPS URL without userinfo`);
  }
  return url.toString().replace(/\/+$/, "");
}

/**
 * The console's `/api/token` names the endpoint as `<ns>/<name>`, the same pair the base
 * store splits out of the console's endpoint target. The stored endpoint is the URL the
 * console shows, so its host is the namespace and its first path segment the name:
 * `https://tenant.stardog.run/kg` -> `{ ns: "tenant.stardog.run", name: "kg" }`.
 */
interface ConsoleEndpoint {
  name?: unknown;
  target?: unknown;
  address?: unknown;
}

/**
 * Mirrors `StardogRunStore`'s constructor: read the console's endpoint list and select the
 * row whose name, target or address is the stored endpoint (the stored value is a URL, so
 * an address is the usual match). No stored endpoint means the token must own exactly one.
 * The console's `target` is `<ns>/<name>`, the shape `POST /api/token` takes.
 */
function endpointTarget(runEndpoint: string, rows: ConsoleEndpoint[]): { ns: string; name: string } {
  const wanted = runEndpoint.replace(/\/+$/, "");
  const matches = runEndpoint
    ? rows.filter((row) => [row.name, row.target, row.address].some((value) => typeof value === "string" && value.replace(/\/+$/, "") === wanted))
    : rows;
  if (matches.length !== 1) {
    throw new Error(runEndpoint ? "Stardog Run endpoint did not match exactly one console endpoint" : "Stardog Run token lists more than one endpoint; set the endpoint");
  }
  const target = matches[0].target;
  const slash = typeof target === "string" ? target.indexOf("/") : -1;
  const ns = slash > 0 ? (target as string).slice(0, slash) : "";
  const name = slash > 0 ? (target as string).slice(slash + 1) : "";
  if (!ns || !name || name.includes("/")) throw new Error("Stardog Run console returned an invalid endpoint target");
  return { ns, name };
}

/** The console's endpoint list, the same read `StardogRunStore` makes in its constructor. */
async function consoleEndpoints(
  fetchImpl: typeof fetch,
  consoleBase: string,
  apiToken: string,
  deadline: AbortSignal,
): Promise<ConsoleEndpoint[]> {
  if (deadline.aborted) throw deadlineError("/api/cli/endpoints");
  let response: Response;
  try {
    response = await fetchImpl(`${consoleBase}/api/cli/endpoints`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiToken}` },
      signal: deadline,
    });
  } catch (err) {
    if (deadline.aborted) throw deadlineError("/api/cli/endpoints");
    throw new Error(`Stardog Run endpoint list request failed: transport error`);
  }
  if (!response.ok) throw new Error(`Stardog Run endpoint list answered HTTP ${response.status}`);
  let parsed: unknown;
  try {
    parsed = await jsonWithinDeadline(response, deadline, "/api/cli/endpoints");
  } catch (err) {
    if (err instanceof StardogDeadlineError) throw err;
    throw new Error("Stardog Run endpoint list returned an invalid response");
  }
  if (!Array.isArray(parsed)) throw new Error("Stardog Run endpoint list returned an invalid response");
  return parsed as ConsoleEndpoint[];
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  label: string,
  deadline: AbortSignal,
): Promise<StardogJson> {
  if (deadline.aborted) throw deadlineError(label);
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: deadline });
  } catch (err) {
    if (deadline.aborted) throw deadlineError(label);
    // Even a transport error name can be supplied by an upstream adapter.
    throw new Error(`Stardog Run ${label} request failed: transport error`);
  }
  // The body is deliberately not read into the error: an upstream echo could carry a credential.
  if (!response.ok) throw new Error(`Stardog Run ${label} answered HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await jsonWithinDeadline(response, deadline, label);
  } catch (err) {
    if (err instanceof StardogDeadlineError) throw err;
    throw new Error(`Stardog Run ${label} returned an invalid response`);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`Stardog Run ${label} returned an invalid response`);
  }
  return body as StardogJson;
}

function stringField(body: StardogJson, field: string, label: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Stardog Run ${label} returned no ${field}`);
  }
  return value;
}

/** `bearer` is the raw endpoint token; password mode has none. */
async function signIn(fetchImpl: typeof fetch, deadline: AbortSignal): Promise<{ authorization: string; endpoint: string; bearer?: string }> {
  const values = getStardogValues();
  if (values.passwordMode) {
    const credentials = Buffer.from(`${values.user}:${getStardogPassword()}`, "utf8").toString("base64");
    let endpoint: string;
    try {
      endpoint = httpsBase(values.endpoint, "endpoint");
    } catch (err) {
      throw new StardogConfigError((err as Error).message);
    }
    return { authorization: `Basic ${credentials}`, endpoint };
  }
  const apiToken = getStardogRunToken();
  if (!apiToken) throw new Error("Stardog Run token is not set");

  const consoleBase = httpsBase(values.runConsole || DEFAULT_STARDOG_RUN_CONSOLE, "console");
  const target = endpointTarget(values.runEndpoint, await consoleEndpoints(fetchImpl, consoleBase, apiToken, deadline));

  let body = await fetchJson(
    fetchImpl,
    `${consoleBase}/api/token`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(target),
    },
    "/api/token",
    deadline,
  );

  // New console shape: a `pass` trades at the edge for the endpoint token.
  if (typeof body.pass === "string") {
    const edgeUrl = httpsBase(stringField(body, "edgeUrl", "/api/token"), "edge");
    body = await fetchJson(
      fetchImpl,
      `${edgeUrl}/edge/token`,
      { method: "POST", headers: { Authorization: `Bearer ${body.pass}` } },
      "/edge/token",
      deadline,
    );
  }

  const bearer = stringField(body, "token", "sign-in");
  return {
    authorization: `Bearer ${bearer}`,
    endpoint: httpsBase(stringField(body, "endpoint", "sign-in"), "endpoint"),
    bearer,
  };
}

async function postQuery(
  fetchImpl: typeof fetch,
  { endpoint, authorization }: { endpoint: string; authorization: string },
  db: string,
  form: URLSearchParams,
  label: string,
  deadline: AbortSignal,
): Promise<StardogJson> {
  return fetchJson(
    fetchImpl,
    `${endpoint}/${encodeURIComponent(db)}/query`,
    {
      method: "POST",
      headers: {
        Authorization: authorization,
        Accept: "application/sparql-results+json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    },
    label,
    deadline,
  );
}

async function ready(fetchImpl: typeof fetch): Promise<void> {
  const deadline = AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS);
  const values = getStardogValues();
  const session = await signIn(fetchImpl, deadline);
  if (!values.passwordMode) return;
  // Password sign-in makes no request, so only a query proves the password and that the endpoint is awake.
  if (!values.db) throw new StardogConfigError("Stardog database is not set");
  await postQuery(fetchImpl, session, values.db, new URLSearchParams({ query: "ASK {}" }), "ready query", deadline);
}

async function countTriples(fetchImpl: typeof fetch, target?: StardogTarget): Promise<number> {
  // One deadline for the whole attempt: the four requests cannot stack their own 30 s.
  const deadline = AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS);
  const values = getStardogValues();
  const session = await signIn(fetchImpl, deadline);
  const form = new URLSearchParams({ query: STARDOG_COUNT_TRIPLES_QUERY });
  const dataset = target && !values.passwordMode
    ? `tag:stardog:kit:alias:${target.graphName.replaceAll("-", "_")}`
    : stardogDataset();
  if (dataset) form.set("default-graph-uri", dataset);

  const body = await postQuery(fetchImpl, session, target ? target.db : values.db, form, "count query", deadline);

  const results = body.results;
  const bindings = results && typeof results === "object" ? (results as { bindings?: unknown }).bindings : undefined;
  const first = Array.isArray(bindings) && bindings.length > 0 ? bindings[0] : undefined;
  const countValue = first && typeof first === "object" ? (first as Record<string, unknown>).count : undefined;
  const raw = countValue && typeof countValue === "object" ? (countValue as { value?: unknown }).value : undefined;
  const count = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("Stardog Run count query returned an invalid count");
  }
  return count;
}

async function countTriplesPerGraph(
  fetchImpl: typeof fetch,
  target?: StardogTarget,
): Promise<{ db: string; graphs: { graph: string; triples: number }[] }> {
  // One deadline for the whole attempt, exactly as `countTriples`.
  const deadline = AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS);
  const values = getStardogValues();
  const session = await signIn(fetchImpl, deadline);
  // No `default-graph-uri`: the fixed query names every graph itself.
  const form = new URLSearchParams({ query: STARDOG_COUNT_TRIPLES_PER_GRAPH_QUERY });
  const db = target ? target.db : values.db;

  const body = await postQuery(fetchImpl, session, db, form, "count query", deadline);

  const results = body.results;
  if (!results || typeof results !== "object" || Array.isArray(results)) {
    throw new Error("Stardog Run count query returned an invalid result");
  }
  const bindings = (results as { bindings?: unknown }).bindings;
  if (!Array.isArray(bindings)) {
    throw new Error("Stardog Run count query returned an invalid result");
  }
  const graphs: { graph: string; triples: number }[] = [];
  for (const row of bindings) {
    const binding = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const graphValue = binding.g && typeof binding.g === "object" ? (binding.g as { value?: unknown }).value : undefined;
    const countValue = binding.count && typeof binding.count === "object" ? (binding.count as { value?: unknown }).value : undefined;
    const count = typeof countValue === "string" ? Number(countValue) : NaN;
    if (typeof graphValue !== "string" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Stardog Run count query returned an invalid count");
    }
    graphs.push({ graph: graphValue, triples: count });
  }
  return { db, graphs };
}

/** Import credentials exist only within a call, never in the returned import handle. */
async function importAuth(fetchImpl: typeof fetch, signal: AbortSignal) {
  const apiToken = getStardogRunToken();
  if (!apiToken) throw new Error("Stardog Run token is not set");
  const { authorization, bearer, endpoint } = await signIn(fetchImpl, signal);
  // Refused before the clear: the kit import cannot use a password sign-in.
  if (!bearer) throw new Error("Stardog import needs token mode");
  return { apiToken, authorization, bearer, endpoint, platform: httpsBase(getStardogValues().runPlatform, "platform") };
}

/** Every match is found in the original text, so redacting one can never hide another. `secrets` must be nonempty. */
function safeDetail(text: string, secrets: string[]): string {
  const spans: { start: number; end: number }[] = [];
  for (const secret of secrets) {
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      spans.push({ start: at, end: at + secret.length });
    }
  }
  for (const pattern of [/(?:authorization|x-voicebox-auth)[^\r\n]*/gi, /Bearer\s+[^\s"',}]+/gi, /Basic\s+[^\s"',}]+/gi]) {
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      spans.push({ start: match.index, end: match.index + match[0].length });
      pattern.lastIndex = match.index + 1;
    }
  }
  spans.sort((a, b) => a.start - b.start);
  let result = "";
  let redactedTo = 0;
  for (const { start, end } of spans) {
    if (start >= redactedTo) result += `${text.slice(redactedTo, start)}[redacted]`;
    redactedTo = Math.max(redactedTo, end);
  }
  return (result + text.slice(redactedTo)).slice(0, 2000);
}

/** The graphs the import loads, read and validated before any request to Stardog. */
async function importGraphs(packageDir: string): Promise<string[]> {
  const kit: unknown = parseYaml(await readFile(join(packageDir, "kit.yaml"), "utf8"));
  const data = kit && typeof kit === "object" && !Array.isArray(kit) ? (kit as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error("Stardog Run import kit.yaml has no data list");
  const graphs: string[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const file = (entry as { file?: unknown }).file;
    if (typeof file !== "string" || !STARDOG_DATA_FILE.test(file)) continue;
    const graph = (entry as { graph?: unknown }).graph;
    if (typeof graph !== "string" || !STARDOG_GRAPH_IRI.test(graph)) {
      throw new Error("Stardog Run import kit.yaml has an invalid data graph");
    }
    if (!graphs.includes(graph)) graphs.push(graph);
  }
  return graphs;
}

/** One SPARQL update; Stardog may apply a clear whose answer is lost, so only a refusal means nothing changed. */
async function clearGraphs(fetchImpl: typeof fetch, endpoint: string, db: string, authorization: string, graphs: string[]): Promise<void> {
  const signal = AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS);
  const update = graphs.map(graph => `CLEAR SILENT GRAPH <${graph}>`).join(";");
  const response = await fetchImpl(`${endpoint}/${encodeURIComponent(db)}/update`, {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ update }).toString(),
    signal,
  }).catch(() => {
    if (signal.aborted) throw new Error(`Stardog Run clear timed out after ${STARDOG_REQUEST_TIMEOUT_MS} ms; the KG graphs may be cleared`);
    throw new Error("Stardog Run clear request failed: transport error; the KG graphs may be cleared");
  });
  void response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Error(`Stardog Run clear answered HTTP ${response.status}`);
}

async function startImport(fetchImpl: typeof fetch, packageDir: string, files: string[], target: StardogTarget) {
  const graphs = await importGraphs(packageDir);
  const form = new FormData();
  for (const file of files) {
    if (!/^(kit\.yaml|ontology\.ttl|data\/[A-Za-z0-9._-]+\.nt)$/.test(file) || file.includes("..")) {
      throw new Error("Stardog Run import file is not allowed");
    }
    form.append("files", new Blob([await readFile(join(packageDir, file))]), `${basename(packageDir)}/${file}`);
  }
  const auth = await importAuth(fetchImpl, AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS));
  const cleared = graphs.length > 0;
  if (cleared) {
    await clearGraphs(fetchImpl, auth.endpoint, target.db, auth.authorization, graphs);
  }
  try {
    const signal = AbortSignal.timeout(STARDOG_REQUEST_TIMEOUT_MS);
    const query = new URLSearchParams({ replace: "true", endpoint: auth.endpoint, database: target.db });
    const body = await fetchJson(fetchImpl, `${auth.platform}/voicebox/kits/import?${query}`, {
      method: "POST", headers: { Authorization: `Bearer ${auth.bearer}`, "X-Voicebox-Auth": `Bearer ${auth.apiToken}` }, body: form,
    }, "import", signal);
    const kitId = stringField(body, "kit_id", "import");
    const publishId = stringField(body, "publish_id", "import");
    for (const [field, id] of [["kit_id", kitId], ["publish_id", publishId]]) {
      let reason: string | undefined;
      if (id.length > 256) reason = "too long";
      else if (/[\s\p{Cc}]/u.test(id)) reason = "control or whitespace character";
      else if ([auth.apiToken, auth.bearer].some(secret => id.includes(secret))) reason = "contains a credential";
      if (reason) throw new Error(`Stardog Run import returned an invalid ${field}: ${reason}`);
    }
    return { kitId, publishId };
  } catch (err) {
    if (!cleared) throw err;
    // This try begins only after an accepted clear, so every failure here leaves no good graph.
    throw new Error(`${err instanceof Error ? err.message : String(err)}; the KG graphs were cleared and Stardog has no good graph until a new import passes`);
  }
}

async function readEvents(fetchImpl: typeof fetch, kitId: string, publishId: string, { maxMs }: { maxMs: number }): Promise<StardogImportEvent> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxMs);
  const signal = controller.signal;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const aborted = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
  try {
    const work = async (): Promise<StardogImportEvent> => {
      const auth = await importAuth(fetchImpl, signal);
      let response: Response;
      try {
        response = await fetchImpl(`${auth.platform}/voicebox/kits/${encodeURIComponent(kitId)}/publish/${encodeURIComponent(publishId)}/events`, {
          headers: { Authorization: `Bearer ${auth.bearer}`, "X-Voicebox-Auth": `Bearer ${auth.apiToken}`, Accept: "text/event-stream" }, signal,
        });
      } catch { throw new Error("Stardog Run events request failed"); }
      if (!response.ok || !response.body) throw new Error(`Stardog Run events answered HTTP ${response.status}`);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const parse = (block: string): StardogImportEvent => {
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!data) return null;
        let event: { type?: string; error?: unknown; message?: unknown };
        try { event = JSON.parse(data); } catch { return null; }
        if (event?.type === "done") return "done";
        if (event?.type === "failed") {
          const password = getStardogPassword();
          const secrets = [auth.apiToken, auth.bearer, ...(password !== undefined ? [password] : [])];
          return { failed: safeDetail(String(event.error ?? event.message ?? "import failed"), secrets) };
        }
        return null;
      };
      while (!signal.aborted) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); }
        catch { throw new Error("Stardog Run events stream failed"); }
        buffer += decoder.decode(chunk.value, { stream: !chunk.done });
        buffer = buffer.replace(/\r\n/g, "\n");
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const result = parse(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          if (result) return result;
        }
        if (chunk.done) return parse(buffer);
      }
      return null;
    };
    return await Promise.race([work(), aborted]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}

/** Builds the production client. Credentials are read inside every call. */
export function createStardogClient(deps: StardogClientDeps = {}): StardogClient {
  const fetchImpl = deps.fetchImpl ?? fetch;
  return {
    ready: () => ready(fetchImpl),
    countTriples: (target) => countTriples(fetchImpl, target),
    countTriplesPerGraph: (target) => countTriplesPerGraph(fetchImpl, target),
    startImport: (dir, files, target) => startImport(fetchImpl, dir, files, target),
    readEvents: (kit, publish, options) => readEvents(fetchImpl, kit, publish, options),
  };
}
