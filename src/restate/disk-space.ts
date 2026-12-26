/**
 * `DiskSpace` — a Virtual Object, one key (`volume`), that warns an operator while the data volume
 * is low (AII-2438). The poll loop is the tick (`checkDiskSpace`): each cycle, whenever Restate can
 * serve, sends one `check` for every disk state, also during a deploy hold. A full disk can leave
 * Restate stuck after space returns, so 10 checks in a row with no answer, on a disk that is `pass`
 * or `warn`, call `onStuck` (the orchestrator restarts). The exclusive handler reads the volume in a
 * journaled step, compares against `reported`, and sends at most one message per state change or per
 * day. The state lives in Restate, so a restart or deploy never repeats a message.
 */
import * as restate from "@restatedev/restate-sdk";
import type { ObjectContext } from "@restatedev/restate-sdk";
import { readDiskSpace, type DiskSpaceReading } from "../disk-space.js";
import { notifyText } from "../notify.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";
import { restateCanServe } from "./status.js";

export const DISK_SPACE_KEY = "volume";

/** The only state value: the state and time (`ctx.date.now()`) of the last message sent. */
export interface DiskSpaceReport {
  state: "warn" | "fail";
  at: number;
}

/** A `fail` is worse than a `warn`; a same-or-better state stays quiet while its report is recent. */
function isWorse(next: DiskSpaceReport["state"], previous: DiskSpaceReport["state"]): boolean {
  return next === "fail" && previous === "warn";
}

/** How long a report suppresses another message for the same (or a better) state. */
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

const SEND_TIMEOUT_MS = 10_000;

function formatSize(bytes: number | null): string {
  if (bytes === null) return "unknown";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function buildMessage(reading: DiskSpaceReading): string {
  const appName = process.env.FLY_APP_NAME || "orchestrator";
  return `[disk-space] ${appName}: the data volume is ${reading.state} — ${formatSize(reading.freeBytes)} free of ${formatSize(reading.totalBytes)}. Extend the volume; on Fly run \`fly volumes extend\`.`;
}

export interface DiskSpaceDeps {
  /** A plain function (no ctx). Reads the data volume. */
  read(): DiskSpaceReading;
  /** Resolves the webhook to post to; defaults to `NOTIFY_WEBHOOK_URL`. */
  webhookUrl?(): string | null;
  /** Posts one plain-text message; defaults to `notifyText`. */
  notifyText?: (webhookUrl: string, message: string, signal?: AbortSignal) => Promise<void>;
}

function defaultWebhookUrl(): string | null {
  return process.env.NOTIFY_WEBHOOK_URL || null;
}

/** One message: the log line always, the webhook only when one is configured. */
async function deliver(message: string, deps: DiskSpaceDeps): Promise<void> {
  console.log(message);
  const webhookUrl = (deps.webhookUrl ?? defaultWebhookUrl)();
  if (!webhookUrl) return;
  await (deps.notifyText ?? notifyText)(webhookUrl, message, AbortSignal.timeout(SEND_TIMEOUT_MS));
}

export function createDiskSpace(deps: DiskSpaceDeps) {
  return restate.object({
    name: "DiskSpace",
    handlers: {
      check: restate.handlers.object.exclusive(
        async (ctx: ObjectContext): Promise<DiskSpaceReading> => {
          const reading = await ctx.run("read-disk", () => deps.read());
          if (reading.state !== "warn" && reading.state !== "fail") return reading;

          const reported = (await ctx.get<DiskSpaceReport>("reported")) ?? null;
          const now = await ctx.date.now();
          if (reported !== null && now - reported.at < REPORT_WINDOW_MS && !isWorse(reading.state, reported.state)) {
            return reading;
          }

          const message = buildMessage(reading);
          await ctx.run("notify", () => deliver(message, deps), { maxRetryAttempts: 3 });
          // Stored only after the message step succeeds: an exhausted send never plants a report.
          ctx.set<DiskSpaceReport>("reported", { state: reading.state, at: await ctx.date.now() });
          return reading;
        },
      ),
    },
  });
}

export type DiskSpaceDefinition = ReturnType<typeof createDiskSpace>;

/** The object the orchestrator registers through `restateServices()` (`src/restate/endpoint.ts`). */
export const diskSpace = createDiskSpace({ read: readDiskSpace });

// --- the poll-loop caller -------------------------------------------------------------------------

export interface CheckDiskSpaceDeps {
  restateReady?: () => boolean;
  read?: () => DiskSpaceReading;
  fetchImpl?: typeof fetch;
  /** Called when Restate gave no answer to `STUCK_THRESHOLD` checks in a row and the disk has space. */
  onStuck?: () => void;
}

/** Checks in a row with no answer (a timeout or connection error) before the orchestrator restarts. */
const STUCK_THRESHOLD = 10;

/** In memory only: Restate is the part that does not answer, so it cannot hold the count. */
let unansweredChecks = 0;

/** Test seam: clears the count of checks with no answer. */
export function resetDiskSpaceCheckState(): void {
  unansweredChecks = 0;
}

/**
 * While Restate can serve, sends one `DiskSpace.check` for every disk state, also during a deploy hold
 * (one-way: the poll does not wait for the message). Makes no call while Restate is not ready. Counts
 * checks with no answer (the request itself fails); any HTTP answer, or a cycle that sends nothing,
 * resets the count. At 10 or more with a `pass` or `warn` disk it logs an error and calls `onStuck`;
 * on `fail` or `cannot-verify` it does not, because a boot on a full disk fails. Never throws.
 */
export async function checkDiskSpace(deps: CheckDiskSpaceDeps = {}): Promise<void> {
  try {
    if (!(deps.restateReady ?? restateCanServe)()) {
      unansweredChecks = 0;
      return;
    }
    const reading = (deps.read ?? readDiskSpace)();
    try {
      const response = await (deps.fetchImpl ?? fetch)(
        `${RESTATE_INGRESS_BASE_URL}/DiskSpace/${DISK_SPACE_KEY}/check/send`,
        { method: "POST", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
      );
      unansweredChecks = 0;
      if (!response.ok) console.warn(`[disk-space] check answered HTTP ${response.status}`);
    } catch (err) {
      unansweredChecks += 1;
      console.warn(`[disk-space] check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (unansweredChecks >= STUCK_THRESHOLD && (reading.state === "pass" || reading.state === "warn")) {
      console.error(`[disk-space] Restate gave no answer to ${unansweredChecks} checks in a row and the disk has space; restarting the orchestrator`);
      deps.onStuck?.();
    }
  } catch (err) {
    console.warn(`[disk-space] check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
