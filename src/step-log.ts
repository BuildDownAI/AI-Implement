import { getDb } from "./dedup.js";
import { limitStepOutputs, redactStepCredentials } from "./pipeline/step-redaction.js";
import type { Step } from "./pipeline/types.js";

export interface StepRecord {
  id: number;
  jobId: number;
  stepId: string;
  stepType: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  parentStepId: string | null;
  inputsJson: string;
  outputsJson: string;
  logsUrl: string | null;
}

export function initStepLogTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS step_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id        INTEGER NOT NULL,
      step_id       TEXT    NOT NULL,
      step_type     TEXT    NOT NULL,
      status        TEXT    NOT NULL,
      started_at    TEXT    NOT NULL,
      ended_at      TEXT,
      parent_step_id TEXT,
      inputs_json   TEXT    NOT NULL DEFAULT '{}',
      outputs_json  TEXT    NOT NULL DEFAULT '{}',
      logs_url      TEXT,
      UNIQUE (job_id, step_id)
    )
  `);
}

export function upsertStepRecord(jobId: number, step: Step): void {
  const db = getDb();
  // Shared Restate handlers may deliver a start after completion; guard in the
  // write itself so concurrent deliveries cannot erase terminal progress.
  db.prepare(`
    INSERT INTO step_log
      (job_id, step_id, step_type, status, started_at, ended_at, parent_step_id, inputs_json, outputs_json, logs_url)
    VALUES
      (@jobId, @stepId, @stepType, @status, @startedAt, @endedAt, @parentStepId, @inputsJson, @outputsJson, @logsUrl)
    ON CONFLICT (job_id, step_id) DO UPDATE SET
      status         = excluded.status,
      ended_at       = excluded.ended_at,
      outputs_json   = excluded.outputs_json,
      logs_url       = excluded.logs_url
    WHERE step_log.status = 'running' OR excluded.status <> 'running'
  `).run({
    jobId,
    stepId: step.id,
    stepType: step.type,
    status: step.status,
    startedAt: step.started_at,
    endedAt: step.ended_at,
    parentStepId: step.parent_step_id,
    inputsJson: JSON.stringify(step.inputs),
    outputsJson: JSON.stringify(limitStepOutputs(step).outputs),
    logsUrl: step.logs_url,
  });
}

export function cancelRunningSteps(jobId: number): void {
  getDb().prepare(`
    UPDATE step_log SET status = 'cancelled', ended_at = ?
    WHERE job_id = ? AND status = 'running'
  `).run(new Date().toISOString(), jobId);
}

export function getStepsByJobId(jobId: number): StepRecord[] {
  const db = getDb();
  return (db
    .prepare(
      `SELECT id, job_id as jobId, step_id as stepId, step_type as stepType,
              status, started_at as startedAt, ended_at as endedAt,
              parent_step_id as parentStepId, inputs_json as inputsJson,
              outputs_json as outputsJson, logs_url as logsUrl
       FROM step_log WHERE job_id = ? ORDER BY id ASC`,
    )
    .all(jobId) as StepRecord[]).map(redactRead);
}

export function getStepRecord(jobId: number, stepId: string): StepRecord | undefined {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, job_id as jobId, step_id as stepId, step_type as stepType,
              status, started_at as startedAt, ended_at as endedAt,
              parent_step_id as parentStepId, inputs_json as inputsJson,
              outputs_json as outputsJson, logs_url as logsUrl
       FROM step_log WHERE job_id = ? AND step_id = ?`,
    )
    .get(jobId, stepId) as StepRecord | undefined;
  return row ? redactRead(row) : undefined;
}

function parseRecord(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

function redactRead(row: StepRecord): StepRecord {
  const redacted = redactStepCredentials({ inputs: parseRecord(row.inputsJson), outputs: parseRecord(row.outputsJson) } as Step);
  return { ...row, inputsJson: JSON.stringify(redacted.inputs), outputsJson: JSON.stringify(redacted.outputs) };
}
