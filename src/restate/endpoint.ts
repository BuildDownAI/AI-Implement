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

// `Operator` (AII-709) is the first bound object, `orchestratorTools` (AII-710) the first
// bound service; a run kind's workflow module joins them here once one migrates (ADR 018
// case 1: kg-refresh); the `PlanningRun` and `ImplementationRun` workflows are passed in by `src/index.ts`. `ChatGptPlanAccount` (AII-1200) refreshes hosted ChatGPT plan tokens.
export const RESTATE_SERVICES: RestateService[] = [keyBinding, operatorObject, orchestratorTools, runnerBackend, chatGptPlanAccount, accessBinding, modelPrices, setupChecks, diskSpace, modelAbTest, modelSettings];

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

export function createRestateEndpointHandler(
  services: RestateService[] = RESTATE_SERVICES,
  identityKeys?: string[],
) {
  return createEndpointHandler(identityKeys ? { services, identityKeys } : { services });
}

// Starts the SDK endpoint as an HTTP/2 server. Called from orchestrator boot
// (src/index.ts) once the RestateSidecar reports readiness, then followed by register() from ./admin-api.ts.
export function startRestateEndpoint(
  services: RestateService[] = RESTATE_SERVICES,
  sidecarIdentityKey?: string,
): Promise<http2.Http2Server> {
  const { host, port } = restateBindAddress();
  const server = http2.createServer(
    createRestateEndpointHandler(services, resolveIdentityKeys(sidecarIdentityKey)),
  );
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
