import { keyBinding } from "./key-binding.js";
// The SDK endpoint for the run lifecycle's durable-execution engine (ADR 017, ADR 018),
// the `Operator` Virtual Object (AII-709), and the `orchestratorTools` service /mcp
// discovers and calls tools through (AII-710). kg-refresh is migrated: `src/index.ts`
// composes the `KgRepo` / `KgRefresh` services and registers them here. The Restate server
// (RestateSidecar, ../restate/server.ts, AII-627) reaches this endpoint by push, over
// HTTP/2 — nothing else calls it, which is why the bind address defaults to loopback and
// never leaves it (ADR 023; `restateBindAddress`, ./admin-api.ts).
import * as http2 from "node:http2";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import type {
  ServiceDefinition,
  VirtualObjectDefinition,
  WorkflowDefinition,
} from "@restatedev/restate-sdk";
import { restateBindAddress } from "./admin-api.js";
import { operatorObject } from "./operator-object.js";
import { orchestratorTools } from "./tools.js";
import { runnerBackend } from "./runner-backend.js";
import { chatGptPlanAccount } from "./chatgpt-plan-account.js";
import { modelPrices } from "./model-prices.js";
import { accessBinding } from "./access-binding.js";
import { modelSettings } from "./model-settings.js";
import { modelAbTest } from "./model-ab-test.js";
import { setupChecks } from "./setup-checks.js";
import { diskSpace } from "./disk-space.js";

export type RestateService =
  | ServiceDefinition<string, unknown>
  | VirtualObjectDefinition<string, unknown>
  | WorkflowDefinition<string, unknown>;

/**
 * The services every orchestrator registers, with `tools` as the tool service.
 * `src/index.ts` registers the run workflows and the other services it composes beside these.
 */
export function restateServices(tools: RestateService = orchestratorTools): RestateService[] {
  return [keyBinding, operatorObject, tools, runnerBackend, chatGptPlanAccount, accessBinding, modelPrices, setupChecks, diskSpace, modelAbTest, modelSettings];
}

let warnedUnsigned = false;

/**
 * Request-identity keys for the endpoint (AII-976): the sidecar's own key, else
 * RESTATE_IDENTITY_KEY for an external server. With neither, the SDK accepts unsigned
 * requests and the warning is logged once.
 */
export function resolveIdentityKeys(sidecarKey?: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const key = sidecarKey || env.RESTATE_IDENTITY_KEY?.trim();
  if (key) return [key];
  if (!warnedUnsigned) {
    warnedUnsigned = true;
    console.error("[restate] no request identity key — the endpoint accepts unsigned requests (loopback binding is the only control)");
  }
  return undefined;
}

/** Refuses two services with one name, which the SDK would otherwise take by keeping the last and dropping the other unseen. */
export function createRestateEndpointHandler(
  services: RestateService[] = restateServices(),
  identityKeys?: string[],
) {
  const names = new Set<string>();
  for (const { name } of services) {
    if (names.has(name)) throw new Error(`two services are named ${name}, and an endpoint serves one service per name`);
    names.add(name);
  }
  return createEndpointHandler(identityKeys ? { services, identityKeys } : { services });
}

export type RestateEndpointHandler = ReturnType<typeof createRestateEndpointHandler>;

/**
 * Endpoints served beside the main one on its server, each under `<prefix>/<key>`, so each registers as a deployment of its own.
 * A request under `<prefix>/` that no endpoint claims answers 404: the main endpoint would answer it with its own services, so registering a leftover address would hand them to that deployment.
 * The handlers are read on every request, so whoever owns the map can withdraw an endpoint by deleting its key.
 */
export interface MountedRestateEndpoints {
  prefix: string;
  handlers: ReadonlyMap<string, RestateEndpointHandler>;
}

/** Where a request path goes: a mounted endpoint under its key, `unclaimed` for any other path under the prefix, and the main endpoint otherwise. */
export function routeRestateRequest(path: string, mountedEndpoints?: MountedRestateEndpoints): RestateEndpointHandler | "main" | "unclaimed" {
  if (mountedEndpoints === undefined || !path.startsWith(`${mountedEndpoints.prefix}/`)) return "main";
  const key = path.slice(mountedEndpoints.prefix.length + 1).split(/[/?]/, 1)[0];
  return mountedEndpoints.handlers.get(key) ?? "unclaimed";
}

/** The endpoint server once it listens. Its root answers 503 until `serveMain` gives it the main endpoint's services, so the mounted endpoints can register first. */
export interface RestateEndpointServer {
  server: http2.Http2Server;
  serveMain(services: RestateService[]): void;
}

// Starts the endpoint server with any mounted endpoints, its main endpoint served once serveMain is called. Called from
// orchestrator boot (src/index.ts) once the RestateSidecar reports readiness, then followed by register() from ./admin-api.ts for each.
export function startRestateEndpoints(sidecarIdentityKey?: string, mountedEndpoints?: MountedRestateEndpoints): Promise<RestateEndpointServer> {
  const { host, port } = restateBindAddress();
  const identityKeys = resolveIdentityKeys(sidecarIdentityKey);
  let main: RestateEndpointHandler | null = null;
  const server = http2.createServer((request, response) => {
    const target = routeRestateRequest(request.url, mountedEndpoints);
    if (target === "unclaimed") {
      response.writeHead(404).end();
    } else if (target === "main") {
      if (main === null) response.writeHead(503).end();
      else main(request, response);
    } else {
      target(request, response);
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve({
      server,
      serveMain(services: RestateService[]): void {
        main = createRestateEndpointHandler(services, identityKeys);
      },
    }));
  });
}

/** Starts the endpoint server with its main endpoint served at once. */
export async function startRestateEndpoint(
  services: RestateService[] = restateServices(),
  sidecarIdentityKey?: string,
  mountedEndpoints?: MountedRestateEndpoints,
): Promise<http2.Http2Server> {
  const endpoints = await startRestateEndpoints(sidecarIdentityKey, mountedEndpoints);
  try {
    endpoints.serveMain(services);
  } catch (err) {
    // A main endpoint that cannot be built, such as two services with one name, leaves no server listening.
    endpoints.server.close();
    throw err;
  }
  return endpoints.server;
}
