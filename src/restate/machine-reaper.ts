/**
 * `MachineReaper` — a Virtual Object, one key (`fly`), that destroys the session machines no run still owns (AII-2029).
 * The poll loop is the tick (`sweepMachines`): each cycle sends one `sweep`,
 * and a sweep sent before the last one ended returns at once.
 * The exclusive handler lists the sessions app's machines, reads each one's facts,
 * and carries out what `decideReaperAction` decides, every read and side effect a journaled step,
 * so a retry decides from the facts the first attempt read and skips each record and destroy already journaled.
 */
import * as restate from "@restatedev/restate-sdk";
import type { ObjectContext } from "@restatedev/restate-sdk";
import {
  alertReaperBurst,
  decideReaperAction,
  destroyForReaperDecision,
  listReaperMachines,
  markSweepEnded,
  readReaperFacts,
  recordReaperDecision,
  type ReaperConfig,
  type ReaperDestroy,
  type ReaperDestroyOutcome,
  type ReaperFacts,
  type ReaperListing,
  type ReaperMachine,
} from "../reaper.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";
import { restateCanStartWork } from "./status.js";

export const MACHINE_REAPER_KEY = "fly";

/** Attempts for every step, so a failing read or send never holds the exclusive queue. */
const STEP_ATTEMPTS = 3;

/** The only state value: when the last sweep that judged every machine ended (`ctx.date.now()`). */
const ENDED_AT = "endedAt";

/** What the poll sends: when it sent the sweep, epoch milliseconds. */
export interface SweepRequest {
  sentAt?: number;
}

/** Plain functions (no ctx); the handler runs each in a journaled step, apart from `sweepEnded`. */
export interface MachineReaperDeps {
  /** The sessions app and its machines; null when no Fly sessions app is configured. */
  list(): Promise<ReaperListing | null>;
  readFacts(machine: ReaperMachine): ReaperFacts;
  /** Writes the destroy's `reaper_actions` row at `recordedAt`, once per `actionKey`. */
  record(machineId: string, decision: ReaperDestroy, recordedAt: number, actionKey: string): void;
  /** Destroys the machine in `app`, the app its sweep listed, reading a durable runner again first. */
  destroy(app: string, machineId: string, decision: ReaperDestroy): Promise<ReaperDestroyOutcome>;
  /** Sends the burst alert when the count calls for one. */
  alertBurst(destroyCount: number): Promise<void>;
  /** Sets this process's in-memory `lastSweepAt` to `at`, the sweep's journaled end, so a replay sets the same time again. */
  sweepEnded(at: number): void;
}

/** A suspension and an invocation cancel are never swallowed by a best-effort catch: the owned-run kit's rule (`owned-run-lifecycle.ts`). */
function mustPropagate(err: unknown): boolean {
  return restate.internal.isSuspendedError(err) || (err instanceof restate.TerminalError && err.code === 409);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createMachineReaper(deps: MachineReaperDeps) {
  return restate.object({
    name: "MachineReaper",
    handlers: {
      sweep: restate.handlers.object.exclusive(async (ctx: ObjectContext, request?: SweepRequest): Promise<void> => {
        // Sent before the last sweep ended, so it waited behind that sweep, which has just judged every machine.
        const endedAt = (await ctx.get<number>(ENDED_AT)) ?? null;
        if (request?.sentAt !== undefined && endedAt !== null && request.sentAt <= endedAt) return;

        let listing: ReaperListing | null;
        try {
          listing = await ctx.run("list", () => deps.list(), { maxRetryAttempts: STEP_ATTEMPTS });
        } catch (err) {
          if (mustPropagate(err)) throw err;
          ctx.console.error(`[sweep] Failed to list machines: ${describeError(err)}`);
          return;
        }
        if (listing === null) return;
        const { app, machines } = listing;

        let destroyCount = 0;
        for (const machine of machines) {
          const facts = await ctx.run(`facts-${machine.id}`, () => deps.readFacts(machine), { maxRetryAttempts: STEP_ATTEMPTS });
          const decision = decideReaperAction(machine, facts);
          if (decision.action === "keep") continue;
          // The record follows the destroy and writes only a confirmed one,
          // so a row names a machine the reaper removed (or, under dry run, would have).
          const outcome = await ctx.run(`destroy-${machine.id}`, () => deps.destroy(app, machine.id, decision),
            { maxRetryAttempts: STEP_ATTEMPTS });
          if (outcome !== "destroyed") continue;
          // Keyed by this sweep and machine, and timed by the journaled facts,
          // so a record step that runs again after its write adds no second row.
          const actionKey = `${ctx.request().id}/${machine.id}`;
          await ctx.run(`record-${machine.id}`, () => deps.record(machine.id, decision, facts.now, actionKey),
            { maxRetryAttempts: STEP_ATTEMPTS });
          destroyCount++;
        }
        const finishedAt = await ctx.date.now();
        deps.sweepEnded(finishedAt);
        ctx.set<number>(ENDED_AT, finishedAt);
        if (destroyCount === 0) return;

        try {
          await ctx.run("burst", () => deps.alertBurst(destroyCount), { maxRetryAttempts: STEP_ATTEMPTS });
        } catch (err) {
          if (mustPropagate(err)) throw err;
          ctx.console.error(`[reaper] Failed to send burst alert: ${describeError(err)}`);
        }
      }),
    },
  });
}

export type MachineReaperDefinition = ReturnType<typeof createMachineReaper>;

/**
 * The object `main()` binds. Each function reads the config when it runs:
 * the sessions app comes from the runner-backend cache,
 * which fills only after the object is bound and changes when an operator saves another app.
 * A destroy goes to the app its sweep listed, so one app's machine ids never reach another.
 */
export function machineReaperFor(currentConfig: () => ReaperConfig): MachineReaperDefinition {
  return createMachineReaper({
    list: () => listReaperMachines(currentConfig()),
    readFacts: (machine) => readReaperFacts(currentConfig(), machine),
    record: (machineId, decision, recordedAt, actionKey) =>
      recordReaperDecision(currentConfig(), machineId, decision, recordedAt, actionKey),
    destroy: (app, machineId, decision) =>
      destroyForReaperDecision({ ...currentConfig(), flySessionsApp: app }, machineId, decision),
    alertBurst: (destroyCount) => alertReaperBurst(currentConfig(), destroyCount),
    sweepEnded: markSweepEnded,
  });
}

// --- the poll-loop caller -------------------------------------------------------------------------

export interface SweepMachinesDeps {
  canStartWork?: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const SEND_TIMEOUT_MS = 10_000;

/**
 * Sends one `MachineReaper.sweep` carrying when it was sent (one-way: the poll does not wait for the sweep).
 * Makes no call without a Fly sessions app, or while Restate cannot start work (`restateCanStartWork`: not serving, or a deploy hold).
 * Never throws; a failed call logs one warning.
 */
export async function sweepMachines(config: ReaperConfig, deps: SweepMachinesDeps = {}): Promise<void> {
  try {
    if (!config.flySessionsToken || !config.flySessionsApp) return;
    if (!(deps.canStartWork ?? restateCanStartWork)()) return;
    const request: SweepRequest = { sentAt: (deps.now ?? Date.now)() };
    const response = await (deps.fetchImpl ?? fetch)(
      `${RESTATE_INGRESS_BASE_URL}/MachineReaper/${MACHINE_REAPER_KEY}/sweep/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
    );
    if (!response.ok) console.warn(`[reaper] sweep answered HTTP ${response.status}`);
  } catch (err) {
    console.warn(`[reaper] sweep send failed: ${describeError(err)}`);
  }
}
