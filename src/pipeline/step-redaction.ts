import type { Step } from "./types.js";

const CREDENTIAL_KEYS = new Set(["githubToken", "machineNonce"]);
const CREDENTIAL_SUFFIXES = ["Token", "Secret", "Nonce"];

function isCredentialKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key) || CREDENTIAL_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return redactRecord(value as Record<string, unknown>);
  }
  return value;
}

function redactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isCredentialKey(key)) continue;
    out[key] = redactValue(value);
  }
  return out;
}

function limitValue(value: unknown): unknown {
  if (typeof value === "string" && value.length > 64_000) {
    let removed = value.length - 63_900;
    const first = value.charCodeAt(removed);
    const previous = value.charCodeAt(removed - 1);
    if (first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) removed++;
    return `[truncated: ${removed} characters removed]\n${value.slice(removed)}`;
  }
  if (Array.isArray(value)) return value.map(limitValue);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, limitValue(entry)]));
  }
  return value;
}

/** Returns a copy with output strings limited to 64,000 UTF-16 code units, keeping their tails. */
export function limitStepOutputs(step: Step): Step {
  return { ...step, outputs: step.outputs && typeof step.outputs === "object"
    ? limitValue(step.outputs) as Step["outputs"] : step.outputs };
}

/**
 * Returns a copy of `step` whose `inputs` and `outputs` carry no credential: the keys `githubToken` and
 * `machineNonce`, and any key ending in `Token`, `Secret` or `Nonce`, are removed (nested plain objects
 * included). Output strings are also limited to 64,000 UTF-16 code units, with a truncation marker
 * and their tail preserved; inputs are not limited. Runs in the runner's reporter and again in the
 * orchestrator's callback, before the step reaches the Restate ingress, which journals request bodies.
 */
export function redactStepCredentials(step: Step): Step {
  const out = { ...step };
  if (step.inputs && typeof step.inputs === "object") out.inputs = redactRecord(step.inputs);
  if (step.outputs && typeof step.outputs === "object") out.outputs = redactRecord(step.outputs);
  return limitStepOutputs(out);
}
