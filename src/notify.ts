export interface ReaperBurstNotification {
  count: number;
  threshold: number;
}

export interface StuckGiveUpNotification {
  issueIdentifier: string;
  issueTitle: string;
  issueUrl: string;
  repoFullName: string;
  runUrl: string | null;
  /** Omitted for a stopped fix run, which has no attempt count. */
  attempts?: number;
  lastRunStatus: string; // "queued" | "in_progress" | "run_not_found"
  /** A stopped review-fix run: the alert names the fix run and the next step, and shows no attempt count. */
  fixRun?: boolean;
  /** The pull request a stopped fix run belongs to, when known. */
  prUrl?: string;
}

// The run phases that produce a user-facing notification
export type NotificationPhase = "planning" | "implementation" | "dispatch-failed";

export interface Notification {
  issueIdentifier: string;
  issueTitle: string;
  issueUrl: string;
  repoFullName: string;
  phase: NotificationPhase;
  /** Only set for dispatch-failed: the workflow file that was being dispatched. */
  workflowFile?: string;
  /** Only set for dispatch-failed: human-readable hint (e.g. "re-sync required?"). */
  hint?: string;
}

export interface CompletionNotification {
  issueIdentifier: string;
  issueTitle: string;
  issueUrl: string;
  repoFullName: string;
  status: "completed" | "review_failed" | "failed" | "timed_out";
  conclusion: string | null;
  prUrl: string | null;
  runUrl: string | null;
  durationMs?: number | null;
  phase: NotificationPhase;
  summary?: string;
  detail?: string;
  remediation?: string;
  docsUrl?: string;
}

export interface DeployNotification {
  kind: "shutdown" | "deployed" | "restarted" | "available" | "deploy-failed" | "deploy-cancelled";
  appName: string;
  region: string | null;
  imageRef: string | null; // Full FLY_IMAGE_REF, only the deployment-<id> tag is displayed.
  downtimeMs?: number | null; // Gap between the shutdown notice and the boot that answered it, when both were observed.
  detail?: string | null; // Only the "deploy-failed" kind: the reason code.
  commit?: string | null; // The "available", "deploy-failed" and "deploy-cancelled" kinds — there is no image to reference yet.
  kgDegraded?: boolean; // True when embeddings were not built — /mcp serves lexical-only search.
  kgUnavailable?: boolean; // True when the sidecar's health record carries an error: a failed liveness probe, or a remote store that has not answered tool calls for five minutes (AII-648/650, AII-2644).
  sidecarError?: string | null; // The health record's lastError, shown alongside kgUnavailable.
}

// Human label for a run phase, reused across notification kinds (dispatch, completion, …).
// Keyed on NotificationPhase, so widening that union is a compile error here until the new phase gets a label — no silent fallthrough.
const PHASE_LABELS: Record<NotificationPhase, string> = {
  planning: "AI Planning",
  implementation: "AI Implementation",
  "dispatch-failed": "Dispatch Failed",
};

const DEPLOY_EVENTS: Record<DeployNotification["kind"], {
  slackEmoji: string;
  teamsIcon: string;
  title: string;
  summary: string;
  broadcast: boolean
}> = {
  // Only the shutdown notice broadcasts since the boot notices answer it.
  // (broadcasting those too would double-ping the channel per deploy)
  shutdown: {
    slackEmoji: ":warning:",
    teamsIcon: "&#x26A0;",
    title: "Orchestrator restarting",
    summary: "Dispatches are paused until it returns.",
    broadcast: true,
  },
  deployed: {
    slackEmoji: ":rocket:",
    teamsIcon: "&#x2705;",
    title: "Orchestrator redeployed",
    summary: "A new version is live and polling.",
    broadcast: false,
  },
  restarted: {
    slackEmoji: ":white_check_mark:",
    teamsIcon: "&#x21BB;",
    title: "Orchestrator back up",
    summary: "Same version — a restart, not a new deploy.",
    broadcast: false,
  },
  available: {
    slackEmoji: ":arrow_up:",
    teamsIcon: "&#x2B06;",
    title: "Deployment available",
    summary: "Deploy from /admin#deployments when you are ready.",
    broadcast: false,
  },
  // A success is announced by the "deployed" boot notice of the new process, so only the endings that boot never sees post here.
  "deploy-failed": {
    slackEmoji: ":x:",
    teamsIcon: "&#x274C;",
    title: "Orchestrator deploy failed",
    summary: "The previous version keeps running and dispatch resumes.",
    broadcast: true,
  },
  "deploy-cancelled": {
    slackEmoji: ":no_entry_sign:",
    teamsIcon: "&#x1F6AB;",
    title: "Orchestrator deploy cancelled",
    summary: "Dispatch resumes on the running version.",
    broadcast: false,
  },
};

/** `lastRunStatus` of a give-up after a runner-image pull failure. */
export const IMAGE_PULL_FAILED_STATUS = "runner_image_pull_failed";
const IMAGE_PULL_GIVE_UP_TITLE = "AI Implementation could not pull the runner image \u2014 Needs Human";

export async function notifyStuckGiveUp(
  type: string,
  webhookUrl: string,
  n: StuckGiveUpNotification,
): Promise<void> {
  switch (type.toLowerCase()) {
    case "teams":
      return notifyStuckGiveUpTeams(webhookUrl, n);
    case "slack":
    default:
      return notifyStuckGiveUpSlack(webhookUrl, n);
  }
}

export async function notifyReaperBurst(
  type: string,
  webhookUrl: string,
  n: ReaperBurstNotification,
): Promise<void> {
  switch (type.toLowerCase()) {
    case "teams":
      return notifyReaperBurstTeams(webhookUrl, n);
    case "slack":
    default:
      return notifyReaperBurstSlack(webhookUrl, n);
  }
}

export async function notify(type: string, webhookUrl: string, n: Notification): Promise<void> {
  switch (type.toLowerCase()) {
    case "teams":
      return notifyTeams(webhookUrl, n);
    case "slack":
    default:
      return notifySlack(webhookUrl, n);
  }
}

/** `detail` can carry a FailureRecord's evidence excerpt (fenced code block and all) —
 *  capped here, once, before either provider payload is built, rather than in each. */
const COMPLETION_DETAIL_MAX_CHARS = 1500;

/**
 * A plain `slice(0, max)` can land inside the ``` fence that wraps a FailureRecord's
 * evidence excerpt (`classificationForFailure` in completion-classification.ts), leaving
 * an unterminated code block that swallows whatever the caller appends after `detail`
 * (remediation line, docsUrl link). `neutralizeFences` already neutralises any *line-anchored*
 * ``` (`/^\s*```/`) that originates from the evidence text itself, so a line-anchored ```
 * remaining in `detail` is one of the two fence delimiters the caller added — counting only
 * those (the same `/^\s*```/m` test `neutralizeFences` uses, not a bare `/```/g`) tells us
 * whether the cut landed inside the fence, and if so we close it before the trailing ellipsis.
 * A bare `/```/g` count would also catch a mid-line ``` that isn't line-anchored (so
 * `neutralizeFences` left it untouched) and miscount the real delimiters' parity.
 *
 * The cut point is also nudged back one position when it would otherwise land between a
 * UTF-16 surrogate pair — same hazard `capChars` (completion-classification.ts) guards
 * against — so a multi-byte character (emoji, non-Latin evidence text) at the boundary
 * doesn't split into an unpaired surrogate.
 */
function capDetailForWebhook(detail: string, max: number): string {
  if (detail.length <= max) return detail;
  let cut = max;
  if (cut > 0 && detail.charCodeAt(cut - 1) >= 0xd800 && detail.charCodeAt(cut - 1) <= 0xdbff) cut -= 1;
  const truncated = detail.slice(0, cut);
  const openFence = (truncated.match(/^\s*```/gm) || []).length % 2 === 1;
  return openFence ? `${truncated}\n\`\`\`\n…` : `${truncated}…`;
}

export async function notifyCompletion(
  type: string,
  webhookUrl: string,
  n: CompletionNotification,
): Promise<void> {
  const capped: CompletionNotification =
    n.detail && n.detail.length > COMPLETION_DETAIL_MAX_CHARS
      ? { ...n, detail: capDetailForWebhook(n.detail, COMPLETION_DETAIL_MAX_CHARS) }
      : n;
  switch (type.toLowerCase()) {
    case "teams":
      return notifyCompletionTeams(webhookUrl, capped);
    case "slack":
    default:
      return notifyCompletionSlack(webhookUrl, capped);
  }
}

export async function notifyDeploy(
  type: string,
  webhookUrl: string,
  n: DeployNotification,
): Promise<void> {
  switch (type.toLowerCase()) {
    case "teams":
      return notifyDeployTeams(webhookUrl, n);
    case "slack":
    default:
      return notifyDeploySlack(webhookUrl, n);
  }
}

// ---------- Dispatch notifications ----------

async function notifySlack(webhookUrl: string, n: Notification): Promise<void> {
  let text: string;
  if (n.phase === "dispatch-failed") {
    text = `*${PHASE_LABELS[n.phase]}* — \`${n.workflowFile ?? ""}\`\nRepo: \`${n.repoFullName}\``;
    if (n.hint) text += `\n⚠️ Hint: ${n.hint}`;
  } else {
    text = `*${PHASE_LABELS[n.phase]} Dispatched*\n<${n.issueUrl}|${n.issueIdentifier}: ${n.issueTitle}>\nRepo: \`${n.repoFullName}\``;
  }

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text },
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyTeams(webhookUrl: string, n: Notification): Promise<void> {
  let bodyBlocks: unknown[];
  if (n.phase === "dispatch-failed") {
    const facts: Array<{ title: string; value: string }> = [
      { title: "Workflow", value: n.workflowFile ?? "" },
      { title: "Target Repo", value: n.repoFullName },
    ];
    if (n.hint) facts.push({ title: "Hint", value: n.hint });
    bodyBlocks = [
      { type: "TextBlock", text: PHASE_LABELS[n.phase], weight: "Bolder", size: "Medium" },
      { type: "FactSet", facts },
    ];
  } else {
    bodyBlocks = [
      {
        type: "TextBlock",
        text: `${PHASE_LABELS[n.phase]} Dispatched`,
        weight: "Bolder",
        size: "Medium",
      },
      {
        type: "FactSet",
        facts: [
          { title: "Issue", value: `[${n.issueIdentifier}: ${n.issueTitle}](${n.issueUrl})` },
          { title: "Target Repo", value: n.repoFullName },
        ],
      },
    ];
  }

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: bodyBlocks,
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

// ---------- Completion notifications ----------

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  if (seconds === 0) return `${minutes}m`;
  return `${minutes}m ${seconds}s`;
}

function completionEmoji(status: string): string {
  switch (status) {
    case "completed":
      return ":white_check_mark:";
    case "review_failed":
      return ":warning:";
    case "failed":
      return ":x:";
    case "timed_out":
      return ":hourglass:";
    default:
      return ":question:";
  }
}

function completionLabel(status: string, phase: NotificationPhase): string {
  const phaseLabel = PHASE_LABELS[phase]; // "AI Planning" | "AI Implementation"
  switch (status) {
    case "completed":
      return `${phaseLabel} Completed`;
    case "review_failed":
      return `${phaseLabel} Needs Review`;
    case "failed":
      return `${phaseLabel} Failed`;
    case "timed_out":
      return `${phaseLabel} Timed Out`;
    default:
      return `${phaseLabel} Finished`;
  }
}

function completionTeamsIcon(status: string): string {
  switch (status) {
    case "completed":
      return "&#x2705;";
    case "review_failed":
      return "&#x26A0;";
    case "failed":
      return "&#x274C;";
    case "timed_out":
      return "&#x23F3;";
    default:
      return "&#x2753;";
  }
}

async function notifyCompletionSlack(
  webhookUrl: string,
  n: CompletionNotification,
): Promise<void> {
  const emoji = completionEmoji(n.status);
  const label = completionLabel(n.status, n.phase);

  let text = `${emoji} *${label}*\n<${n.issueUrl}|${n.issueIdentifier}: ${n.issueTitle}>\nRepo: \`${n.repoFullName}\``;
  if (n.prUrl) {
    text += `\nPR: <${n.prUrl}|View Pull Request>`;
  }
  if (n.runUrl) {
    text += `\nRun: <${n.runUrl}|View Workflow Run>`;
  }
  if (n.durationMs != null) {
    text += `\nDuration: ${formatDuration(n.durationMs)}`;
  }
  if (n.summary) text += `\n\n${n.summary}`;
  if (n.detail) text += `\n${n.detail}`;
  if (n.remediation) text += `\n*Next step:* ${n.remediation}`;
  if (n.docsUrl) text += `\n<${n.docsUrl}|Troubleshooting guide>`;

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text },
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyCompletionTeams(
  webhookUrl: string,
  n: CompletionNotification,
): Promise<void> {
  const icon = completionTeamsIcon(n.status);
  const label = completionLabel(n.status, n.phase);

  const facts = [
    {
      title: "Issue",
      value: `[${n.issueIdentifier}: ${n.issueTitle}](${n.issueUrl})`,
    },
    {
      title: "Repo",
      value: n.repoFullName,
    },
  ];
  if (n.prUrl) {
    facts.push({ title: "PR", value: `[View Pull Request](${n.prUrl})` });
  }
  if (n.runUrl) {
    facts.push({ title: "Run", value: `[View Workflow Run](${n.runUrl})` });
  }
  if (n.durationMs != null) {
    facts.push({ title: "Duration", value: formatDuration(n.durationMs) });
  }

  const classification: string[] = [];
  if (n.summary) classification.push(n.summary);
  if (n.detail) classification.push(n.detail);
  if (n.remediation) classification.push(`**Next step:** ${n.remediation}`);
  if (n.docsUrl) classification.push(`[Troubleshooting guide](${n.docsUrl})`);

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: `${icon} ${label}`,
              weight: "Bolder",
              size: "Medium",
            },
            {
              type: "FactSet",
              facts,
            },
            ...(classification.length
              ? [{
                  type: "TextBlock",
                  text: classification.join("\n\n"),
                  wrap: true
                }]
              : []),
          ],
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

// ---------- Deploy lifecycle notifications ----------

/** extracts the tag from `registry.fly.io/my-app:deployment-01H9RK…` → `deployment-01H9RK…` */
function imageTag(imageRef: string | null): string | null {
  if (!imageRef) return null;
  return imageRef.slice(imageRef.lastIndexOf(":") + 1) || imageRef;
}

// The shutdown notice runs in the outgoing process, so its ref is the version being replaced:
// printing it would be ambiguous (two differing versions for same deploy, same version twice for a restart)
function displayedVersion(n: DeployNotification): string | null {
  // An availability notice names the commit that is waiting; no image exists yet.
  if (n.kind === "available" || n.kind === "deploy-failed" || n.kind === "deploy-cancelled") return n.commit ? n.commit.slice(0, 7) : null;
  return n.kind === "shutdown" ? null : imageTag(n.imageRef);
}

async function notifyDeploySlack(webhookUrl: string, n: DeployNotification): Promise<void> {
  const event = DEPLOY_EVENTS[n.kind];
  const mention = event.broadcast ? "<!channel> " : "";

  const details = [`App: \`${n.appName}\``];
  if (n.region) details.push(`Region: \`${n.region}\``);
  const version = displayedVersion(n);
  if (version) details.push(`Version: \`${version}\``);
  if (n.downtimeMs != null) details.push(`Down for ${formatDuration(n.downtimeMs)}`);
  if (n.detail) details.push(`Reason: \`${n.detail}\``);

  let text = `${event.slackEmoji} ${mention}*${event.title}* — ${event.summary}\n${details.join(" · ")}`;
  if (n.kgDegraded) text += "\n⚠️ KG embeddings missing — /mcp is lexical-only";
  if (n.kgUnavailable) text += `\n⚠️ KG sidecar not serving — ${n.sidecarError ?? "unknown error"}`;

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text,
          },
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyDeployTeams(webhookUrl: string, n: DeployNotification): Promise<void> {
  const event = DEPLOY_EVENTS[n.kind];

  // No mention syntax: Teams has no incoming-webhook equivalent, and `<!channel>`
  // would render literally in the card.
  const facts = [{ title: "App", value: n.appName }];
  if (n.region) facts.push({ title: "Region", value: n.region });
  const version = displayedVersion(n);
  if (version) facts.push({ title: "Version", value: version });
  if (n.downtimeMs != null) facts.push({ title: "Down for", value: formatDuration(n.downtimeMs) });
  if (n.detail) facts.push({ title: "Reason", value: n.detail });

  const cardBody: unknown[] = [
    { type: "TextBlock", text: `${event.teamsIcon} ${event.title}`, weight: "Bolder", size: "Medium" },
    { type: "TextBlock", text: event.summary, wrap: true },
    { type: "FactSet", facts },
  ];
  if (n.kgDegraded) {
    cardBody.push({ type: "TextBlock", text: "⚠️ KG embeddings missing — /mcp is lexical-only", wrap: true });
  }
  if (n.kgUnavailable) {
    cardBody.push({ type: "TextBlock", text: `⚠️ KG sidecar not serving — ${n.sidecarError ?? "unknown error"}`, wrap: true });
  }

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: cardBody,
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

// ---------- Reaper burst alerts ----------

async function notifyStuckGiveUpSlack(
  webhookUrl: string,
  n: StuckGiveUpNotification,
): Promise<void> {
  let text = n.fixRun
    ? `:rotating_light: *AI Fix Run Stopped — Needs Human*\n<${n.issueUrl}|${n.issueIdentifier}: ${n.issueTitle}>\nRepo: \`${n.repoFullName}\`\nLast status: \`${n.lastRunStatus}\`\nNext step: comment \`/ai-implement\` on the pull request${n.prUrl ? ` (${n.prUrl})` : ""} to start a new fix run.`
    : `:rotating_light: *${n.lastRunStatus === IMAGE_PULL_FAILED_STATUS ? IMAGE_PULL_GIVE_UP_TITLE : "AI Implementation Stuck — Needs Human"}*\n<${n.issueUrl}|${n.issueIdentifier}: ${n.issueTitle}>\nRepo: \`${n.repoFullName}\`${n.attempts != null ? `\nAttempts: ${n.attempts}` : ""}\nLast status: \`${n.lastRunStatus}\``;
  if (n.runUrl) {
    text += `\nRun: <${n.runUrl}|View Workflow Run>`;
  }

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyStuckGiveUpTeams(
  webhookUrl: string,
  n: StuckGiveUpNotification,
): Promise<void> {
  const facts: Array<{ title: string; value: string }> = [
    { title: "Issue", value: `[${n.issueIdentifier}: ${n.issueTitle}](${n.issueUrl})` },
    { title: "Repo", value: n.repoFullName },
    ...(n.attempts != null ? [{ title: "Attempts", value: String(n.attempts) }] : []),
    { title: "Last status", value: n.lastRunStatus },
  ];
  if (n.fixRun) {
    facts.push({
      title: "Next step",
      value: `Comment \`/ai-implement\` on the pull request${n.prUrl ? ` (${n.prUrl})` : ""} to start a new fix run.`,
    });
  }
  if (n.runUrl) {
    facts.push({ title: "Run", value: `[View Workflow Run](${n.runUrl})` });
  }

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: n.fixRun
                ? "&#x1F6A8; AI Fix Run Stopped \u2014 Needs Human"
                : n.lastRunStatus === IMAGE_PULL_FAILED_STATUS
                  ? `&#x1F6A8; ${IMAGE_PULL_GIVE_UP_TITLE}`
                  : "&#x1F6A8; AI Implementation Stuck \u2014 Needs Human",
              weight: "Bolder",
              size: "Medium",
            },
            { type: "FactSet", facts },
          ],
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyReaperBurstSlack(
  webhookUrl: string,
  n: ReaperBurstNotification,
): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `:warning: *Reaper burst alert*: destroyed *${n.count}* machines in a single sweep (threshold: ${n.threshold})`,
          },
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyReaperBurstTeams(
  webhookUrl: string,
  n: ReaperBurstNotification,
): Promise<void> {
  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: "&#x26A0; Reaper Burst Alert",
              weight: "Bolder",
              size: "Medium",
            },
            {
              type: "FactSet",
              facts: [
                { title: "Machines destroyed", value: String(n.count) },
                { title: "Threshold", value: String(n.threshold) },
              ],
            },
          ],
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

// ---------- KG-refresh outcome notifications ----------

export interface KgRefreshOutcomeNotification {
  outcome: "success" | "no-new-data" | "failure";
  /** Human-readable failure summary (from classifyCompletion). */
  summary?: string;
  /** Short failure detail — failure code or reason. */
  detail?: string;
}

export async function notifyKgRefreshOutcome(
  type: string,
  webhookUrl: string,
  n: KgRefreshOutcomeNotification,
): Promise<void> {
  switch (type.toLowerCase()) {
    case "teams":
      return notifyKgRefreshOutcomeTeams(webhookUrl, n);
    case "slack":
    default:
      return notifyKgRefreshOutcomeSlack(webhookUrl, n);
  }
}

function kgRefreshOutcomeLabel(outcome: KgRefreshOutcomeNotification["outcome"]): { emoji: string; teamsIcon: string; label: string } {
  switch (outcome) {
    case "success":
      return { emoji: ":white_check_mark:", teamsIcon: "&#x2705;", label: "KG Refresh succeeded" };
    case "no-new-data":
      return { emoji: ":white_check_mark:", teamsIcon: "&#x2705;", label: "KG Refresh: graph is current" };
    case "failure":
      return { emoji: ":x:", teamsIcon: "&#x274C;", label: "KG Refresh failed" };
  }
}

async function notifyKgRefreshOutcomeSlack(webhookUrl: string, n: KgRefreshOutcomeNotification): Promise<void> {
  const { emoji, label } = kgRefreshOutcomeLabel(n.outcome);
  let text = `${emoji} *${label}*`;
  if (n.outcome === "no-new-data") text += " — no new data to ingest";
  if (n.summary) text += `\n${n.summary}`;
  if (n.detail) text += `\n${n.detail}`;

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed: ${res.status} — ${body}`);
  }
}

async function notifyKgRefreshOutcomeTeams(webhookUrl: string, n: KgRefreshOutcomeNotification): Promise<void> {
  const { teamsIcon, label } = kgRefreshOutcomeLabel(n.outcome);

  const bodyBlocks: unknown[] = [
    { type: "TextBlock", text: `${teamsIcon} ${label}`, weight: "Bolder", size: "Medium" },
  ];
  if (n.outcome === "no-new-data") {
    bodyBlocks.push({ type: "TextBlock", text: "No new data to ingest — graph is already current.", wrap: true });
  }
  if (n.summary || n.detail) {
    const parts: string[] = [];
    if (n.summary) parts.push(n.summary);
    if (n.detail) parts.push(n.detail);
    bodyBlocks.push({ type: "TextBlock", text: parts.join("\n\n"), wrap: true });
  }

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: bodyBlocks,
        },
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(card),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Teams webhook failed: ${res.status} — ${body}`);
  }
}

// ---------- Plain-text notification (best-effort; used where no issue context is available) ----------

/** Posts a plain { text } payload — supported by both Slack and Teams incoming webhooks. */
export async function notifyText(webhookUrl: string, message: string, signal?: AbortSignal): Promise<void> {
  const res = await fetch(webhookUrl, {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Webhook notification failed: ${res.status} — ${body}`);
  }
}

/** A recovery pairs only with a successfully posted sidecar warning. */
export async function notifyKgRecovery(webhookUrl: string, signal?: AbortSignal): Promise<void> {
  await notifyText(webhookUrl, "✅ KG sidecar serving again", signal);
}
