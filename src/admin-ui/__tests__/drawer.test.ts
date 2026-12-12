import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { drawerHtml, drawerScript } from "../drawer.js";
import { componentsCss } from "../components.js";

describe("job drawer", () => {
  it("declares the expected drawer ids", () => {
    for (const id of [
      "job-drawer-wrap",
      "drawer-issue-row",
      "drawer-title",
      "drawer-meta",
      "drawer-failure-alert",
      "drawer-elapsed",
      "drawer-timeline",
      "drawer-steps",
      "drawer-context",
      "drawer-logs-link",
      "drawer-step-count",
    ]) {
      expect(drawerHtml).toContain(`id="${id}"`);
    }
  });

  it("exposes openJobDrawer and closeJobDrawer on window", () => {
    expect(drawerScript).toContain("window.openJobDrawer = openJobDrawer");
    expect(drawerScript).toContain("window.closeJobDrawer = closeJobDrawer");
  });

  it("fetches /api/jobs/:id/steps", () => {
    expect(drawerScript).toMatch(/\/api\/jobs\//);
    expect(drawerScript).toContain("/steps");
  });

  it("uses window.api/window.esc only", () => {
    const stripped = drawerScript.replace(/window\.api\(/g, "").replace(/window\.esc\(/g, "");
    expect(stripped).not.toMatch(/\bapi\(/);
    expect(stripped).not.toMatch(/\besc\(/);
  });

  it("uses const/let, not var", () => {
    expect(drawerScript).not.toMatch(/\bvar\s+\w/);
  });

  it("registers an ESC handler to close the drawer", () => {
    expect(drawerScript).toMatch(/keydown/);
    expect(drawerScript).toMatch(/Escape/);
  });

  it("auto-refreshes the open drawer and stops refreshing on close", () => {
    expect(drawerScript).toContain("const DRAWER_REFRESH_MS = 5000");
    expect(drawerScript).toContain("function startDrawerAutoRefresh");
    expect(drawerScript).toContain("setInterval(function ()");
    expect(drawerScript).toContain("refreshJobDrawer(id, { background: true })");
    expect(drawerScript).toContain("function stopDrawerAutoRefresh");
    expect(drawerScript).toContain("clearInterval(drawerRefreshTimer)");
  });

  it("maps local-docker jobs into the implementation/review timeline", () => {
    expect(drawerScript).toContain("mode === 'local-docker'");
    expect(drawerScript).toContain("second review running");
  });

  it("shows review_failed jobs as review attention instead of completed", () => {
    expect(drawerScript).toContain("s === 'review_failed'");
    expect(drawerScript).toContain("Review failed");
    expect(drawerScript).toContain("Review incomplete");
    expect(drawerScript).toContain("second review needs attention");
  });

  it("renders passed step records as success badges", () => {
    expect(drawerScript).toContain("step.status === 'completed' || step.status === 'passed'");
  });

  it("hides unavailable workflow logs links without leaving an empty href", () => {
    expect(drawerScript).toContain("hasWorkflowLogs");
    expect(drawerScript).toContain("logsLink.removeAttribute('href')");
  });

  it("normalizes logged owner/repo values before building GitHub URLs", () => {
    expect(drawerScript).toContain("function repoPartsForJob");
    expect(drawerScript).toContain("job.repo.includes('/')");
  });

  it("links the issue through the server-resolved issueUrl instead of guessing the tracker host", () => {
    expect(drawerScript).toContain("window.safeUrl(job.issueUrl)");
    expect(drawerScript).not.toContain("linear.app");
    expect(drawerScript).not.toContain("jiraSiteUrl");
  });

  it("has a global hidden rule that wins over button display styles", () => {
    expect(componentsCss).toContain("[hidden] { display: none !important; }");
  });
});

// ---- Failure evidence render tests (BAC-27112) ----

const BASE_JOB = {
  id: 1,
  issueId: "i-1",
  issueIdentifier: "ENG-1",
  issueTitle: "Test issue",
  teamKey: "ENG",
  repo: "org/repo",
  dispatchedAt: Date.now() - 60000,
  dispatchNumber: 1,
  status: "failed",
  conclusion: "exit_1",
  prUrl: null,
  completedAt: Date.now(),
  executionMode: "github-actions",
  machineId: null,
  runnerMode: null,
  runId: 555,
  failure: null,
};

const FAILED_STEP = {
  id: 1,
  jobId: 1,
  stepId: "feedback-loop",
  stepType: "feedback-loop",
  status: "failed",
  startedAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  parentStepId: null,
  inputsJson: "{}",
  outputsJson: JSON.stringify({
    error: "boom",
    failure: {
      category: "transient",
      code: "PROVIDER_OVERLOADED",
      stage: "feedback-loop/review-1",
      attempt: 2,
      retryable: true,
      exitCode: 1,
      signal: null,
      message: "overloaded_error",
      evidence: {
        stderrTail: "<script>alert(1)</script>",
        stdoutTail: "plain stdout",
        truncated: true,
      },
    },
  }),
  logsUrl: null,
};

const PASSED_STEP = {
  id: 2,
  jobId: 1,
  stepId: "clone",
  stepType: "clone",
  status: "completed",
  startedAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  parentStepId: null,
  inputsJson: "{}",
  outputsJson: "{}",
  logsUrl: null,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mountDrawer(job: unknown, steps: unknown[]): { win: any; doc: Document } {
  const dom = new JSDOM(`<!DOCTYPE html><body>${drawerHtml}</body>`, {
    runScripts: "dangerously",
    url: "http://localhost",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win = dom.window as any;
  win.api = async (url: string) => {
    if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ job, steps }) };
  };
  win.esc = (s: unknown) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  win.escAttr = (s: unknown) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  win.safeUrl = (s: unknown) => (s == null ? "#" : String(s));
  win.isAdmin = () => true;
  win.confirm = () => true;
  const script = dom.window.document.createElement("script");
  script.textContent = drawerScript;
  dom.window.document.head.appendChild(script);
  return { win, doc: dom.window.document as Document };
}

describe("job drawer failure evidence", () => {
  it("opens local logs using the selected job and keeps the drawer open under a modal", async () => {
    const { win, doc } = mountDrawer({ ...BASE_JOB, executionMode: "local-docker", machineId: "a".repeat(64), runId: null }, []);
    win.openLocalJobLogs = vi.fn();
    await win.openJobDrawer(1);
    const button = doc.getElementById("drawer-local-logs")!;
    expect(button.hidden).toBe(false);
    button.click();
    expect(win.openLocalJobLogs).toHaveBeenCalledWith(1, "ENG-1");
    expect(doc.getElementById("drawer-logs-link")!.hidden).toBe(true);
    const modal = doc.createElement("dialog");
    modal.setAttribute("open", "");
    doc.body.appendChild(modal);
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
    expect(doc.getElementById("job-drawer-wrap")!.hidden).toBe(false);
    win.closeJobDrawer();
    win.close();
  });

  it("shows a Failure evidence details block for a failed step with a record, and none for a passed step", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);
    const details = doc.querySelectorAll("#drawer-steps details.failure-evidence");
    expect(details.length).toBe(1);
    const summary = details[0].querySelector("summary")!.textContent || "";
    expect(summary).toContain("Failure evidence");
    expect(summary).toContain("transient/PROVIDER_OVERLOADED");
    expect(summary).toContain("attempt 2");
    expect(details[0].textContent).toContain("evidence truncated");
    win.closeJobDrawer();
  });

  it("shows reviewer-turn exhaustion as review incomplete with reviewer cause, limit, and step evidence", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "REVIEWER_TURNS_EXHAUSTED",
      prUrl: "https://github.com/org/repo/pull/42",
      failure: {
        category: "invalid_output",
        code: "REVIEWER_TURNS_EXHAUSTED",
        stage: "post-push-review.1.reviewer.0.trusted.code-review",
        attempt: 1,
        retryable: false,
        reviewMaxTurns: 45,
        message: "code-review ran out of turns",
        evidence: { truncated: true },
      },
    };
    const reviewStep = {
      ...FAILED_STEP,
      stepId: "post-push-review.1.reviewer.0.trusted.code-review",
      stepType: "custom",
      inputsJson: JSON.stringify({ reviewerId: "code-review", gates: true }),
      outputsJson: JSON.stringify({ failure: reviewJob.failure, partial: { summary: "Checked API validation before interruption." } }),
    };
    const { win, doc } = mountDrawer(reviewJob, [reviewStep, PASSED_STEP]);
    await win.openJobDrawer(1);

    expect(doc.getElementById("drawer-issue-row")!.textContent).toContain("review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("Review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("Cause: reviewer turn limit");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("The second review (on the pull request) did not finish.");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).not.toMatch(/post-push/i);
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("Limit: 45 turns");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("code-review");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("Checked API validation before interruption.");
    expect(doc.getElementById("drawer-timeline")!.textContent).toContain("second review incomplete");
    expect(doc.getElementById("drawer-timeline")!.textContent).not.toContain("in-loop review incomplete");
    const details = doc.querySelector("#drawer-steps details.failure-evidence")!;
    expect(details.textContent).toContain("Review status: incomplete");
    expect(details.textContent).toContain("limit 45 turns");
    win.closeJobDrawer();
  });

  it("shows an in-loop reviewer turn-limit stop as in-loop review incomplete, not the second review", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "REVIEWER_TURNS_EXHAUSTED",
      prUrl: null,
      failure: {
        category: "invalid_output",
        code: "REVIEWER_TURNS_EXHAUSTED",
        stage: "feedback-loop/review-2",
        attempt: 1,
        retryable: false,
        reviewMaxTurns: 40,
        message: "in-loop review ran out of turns",
        evidence: { truncated: true },
      },
    };
    const reviewStep = {
      ...FAILED_STEP,
      stepId: "feedback-loop/review-2.reviewer.0.trusted.code-review",
      stepType: "custom",
      inputsJson: JSON.stringify({ reviewerId: "code-review", gates: true }),
      outputsJson: JSON.stringify({ failure: reviewJob.failure }),
    };
    const { win, doc } = mountDrawer(reviewJob, [reviewStep, PASSED_STEP]);
    await win.openJobDrawer(1);

    const timeline = doc.getElementById("drawer-timeline")!.textContent || "";
    expect(timeline).toContain("in-loop review incomplete");
    expect(timeline).not.toContain("second review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("The first review (before the pull request) did not finish.");
    win.closeJobDrawer();
  });

  it("shows an in-loop provider-unavailable review stop as in-loop review incomplete, not the second review", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "PROVIDER_UNAVAILABLE",
      prUrl: null,
      failure: {
        category: "transient",
        code: "PROVIDER_UNAVAILABLE",
        stage: "review",
        attempt: 1,
        retryable: false,
        message: "The AI service was not available",
        evidence: { truncated: true },
      },
    };
    const { win, doc } = mountDrawer(reviewJob, []);
    await win.openJobDrawer(1);

    const timeline = doc.getElementById("drawer-timeline")!.textContent || "";
    expect(timeline).toContain("in-loop review incomplete");
    expect(timeline).not.toContain("second review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("The AI service was not available during the review.");
    win.closeJobDrawer();
  });

  it("shows a post-push provider-unavailable review stop as the second review", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "PROVIDER_UNAVAILABLE",
      prUrl: "https://github.com/org/repo/pull/44",
      failure: {
        category: "transient",
        code: "PROVIDER_UNAVAILABLE",
        stage: "post-push-review",
        attempt: 1,
        retryable: false,
        message: "The AI service was not available",
        evidence: { truncated: true },
      },
    };
    const { win, doc } = mountDrawer(reviewJob, []);
    await win.openJobDrawer(1);

    const timeline = doc.getElementById("drawer-timeline")!.textContent || "";
    expect(timeline).toContain("second review incomplete");
    expect(timeline).not.toContain("in-loop review incomplete");
    win.closeJobDrawer();
  });

  it("shows a post-push invalid review output as the second review, not an in-loop stop", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "invalid_review",
      prUrl: "https://github.com/org/repo/pull/45",
      failure: null,
    };
    const invalidReviewStep = {
      ...FAILED_STEP,
      stepId: "post-push-review.1.reviewer.0.trusted.code-review",
      stepType: "custom",
      inputsJson: JSON.stringify({ reviewerId: "code-review", gates: true }),
      outputsJson: JSON.stringify({
        terminationReason: "invalid_review",
        feedback: "The reviewer returned no verdict.",
      }),
    };
    const { win, doc } = mountDrawer(reviewJob, [invalidReviewStep, PASSED_STEP]);
    await win.openJobDrawer(1);

    const timeline = doc.getElementById("drawer-timeline")!.textContent || "";
    expect(timeline).toContain("second review incomplete");
    expect(timeline).not.toContain("in-loop review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain(
      "Automated review returned invalid output before reaching a verdict.",
    );
    win.closeJobDrawer();
  });

  it("falls back to second review attention when a review_failed job has no failure or stage", async () => {
    const { win, doc } = mountDrawer({ ...BASE_JOB, status: "review_failed", failure: null }, []);
    await win.openJobDrawer(1);
    const timeline = doc.getElementById("drawer-timeline")!.textContent || "";
    expect(timeline).toContain("second review needs attention");
    expect(timeline).not.toContain("in-loop review incomplete");
    win.closeJobDrawer();
  });

  it("words the provider-unavailable review detail as \"AI service\"", () => {
    expect(drawerScript).toContain("The AI service was not available during the review.");
    expect(drawerScript).not.toContain("The model provider was unavailable");
  });

  it("keeps ordinary code rejection labeled review failed", async () => {
    const reviewJob = {
      ...BASE_JOB,
      status: "review_failed",
      conclusion: "REVIEW_UNAPPROVED",
      prUrl: "https://github.com/org/repo/pull/43",
      failure: {
        category: "invalid_output",
        code: "REVIEW_UNAPPROVED",
        stage: "post-push-review",
        attempt: 1,
        retryable: false,
        message: "blocking issue found",
        evidence: { truncated: true },
      },
    };
    const advisoryFailure = {
      ...FAILED_STEP,
      stepId: "post-push-review.1.reviewer.0.branch.preview",
      inputsJson: JSON.stringify({ reviewerId: "preview", gates: false, reviewerProvenance: "branch" }),
      outputsJson: JSON.stringify({ failure: { code: "REVIEWER_TURNS_EXHAUSTED", reviewMaxTurns: 30, stage: "post-push-review" } }),
    };
    const { win, doc } = mountDrawer(reviewJob, [advisoryFailure, PASSED_STEP]);
    await win.openJobDrawer(1);
    expect(doc.getElementById("drawer-issue-row")!.textContent).toContain("review failed");
    expect(doc.getElementById("drawer-issue-row")!.textContent).not.toContain("review incomplete");
    expect(doc.getElementById("drawer-failure-alert")!.textContent).toContain("Review failed");
    win.closeJobDrawer();
  });

  it("omits the code and attempt segments from the summary when they aren't present (BAC-27112 follow-up)", async () => {
    const stepWithoutCodeOrAttempt = {
      ...FAILED_STEP,
      outputsJson: JSON.stringify({
        error: "boom",
        failure: {
          category: "transient",
          message: "overloaded_error",
          evidence: { truncated: false },
        },
      }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [stepWithoutCodeOrAttempt, PASSED_STEP]);
    await win.openJobDrawer(1);
    const summary = doc.querySelector("#drawer-steps details.failure-evidence summary")!.textContent || "";
    expect(summary).toContain("transient");
    expect(summary).not.toContain("/");
    expect(summary).not.toContain("attempt");
    win.closeJobDrawer();
  });

  it("renders a stderrTail containing <script> as literal text, not markup", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);
    const pre = doc.querySelector("#drawer-steps pre");
    expect(pre).toBeTruthy();
    expect(pre!.textContent).toContain("<script>alert(1)</script>");
    expect(pre!.querySelector("script")).toBeNull();
    win.closeJobDrawer();
  });

  it("gives the evidence panel a stable id keyed on the step id", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);
    const details = doc.querySelector("#drawer-steps details.failure-evidence");
    expect(details?.id).toBe("failure-evidence-feedback-loop");
    win.closeJobDrawer();
  });

  it("does not render evidence for a step outputs still carry a failure record for, once the step itself is no longer failed", async () => {
    const staleFailureOnPassedStep = { ...FAILED_STEP, status: "completed" };
    const { win, doc } = mountDrawer(BASE_JOB, [staleFailureOnPassedStep, PASSED_STEP]);
    await win.openJobDrawer(1);
    expect(doc.querySelectorAll("#drawer-steps details.failure-evidence").length).toBe(0);
    win.closeJobDrawer();
  });

  it("does not render evidence when failure.category isn't a string", async () => {
    const badFailure = {
      ...FAILED_STEP,
      outputsJson: JSON.stringify({ error: "boom", failure: { code: "X" } }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [badFailure, PASSED_STEP]);
    await win.openJobDrawer(1);
    expect(doc.querySelectorAll("#drawer-steps details.failure-evidence").length).toBe(0);
    win.closeJobDrawer();
  });

  it("keeps an open failure-evidence panel open across a background re-render (BAC-27112 follow-up)", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);
    const details = doc.querySelector("#drawer-steps details.failure-evidence") as unknown as { open: boolean };
    expect(details).toBeTruthy();
    details.open = true;

    await win.refreshJobDrawer(1, { background: true });

    const detailsAfter = doc.querySelector("#drawer-steps details.failure-evidence") as unknown as { open: boolean };
    expect(detailsAfter).toBeTruthy();
    expect(detailsAfter.open).toBe(true);
    win.closeJobDrawer();
  });

  it("does not start the auto-refresh timer once the job is already terminal", async () => {
    const { win } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]); // BASE_JOB.status === 'failed'
    const setIntervalSpy = vi.spyOn(win, "setInterval");
    await win.openJobDrawer(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    win.closeJobDrawer();
  });

  it("starts the auto-refresh timer for a non-terminal job", async () => {
    const runningJob = { ...BASE_JOB, status: "running" };
    const { win } = mountDrawer(runningJob, [PASSED_STEP]);
    const setIntervalSpy = vi.spyOn(win, "setInterval");
    await win.openJobDrawer(1);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    win.closeJobDrawer();
  });

  it("treats dispatch-failed as terminal, matching log.ts's own terminal set", async () => {
    const job = { ...BASE_JOB, status: "dispatch-failed" };
    const { win } = mountDrawer(job, [PASSED_STEP]);
    const setIntervalSpy = vi.spyOn(win, "setInterval");
    await win.openJobDrawer(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    win.closeJobDrawer();
  });

  it("resets currentJobTerminal on open, so a running job isn't stuck with auto-refresh disabled by a stale terminal flag from a previously opened terminal job (BAC-27112 follow-up)", async () => {
    const { win } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]); // BASE_JOB.status === 'failed' -> terminal
    await win.openJobDrawer(1);
    win.closeJobDrawer();

    // The next job's own fetch fails, so refreshJobDrawer's success path (which
    // would otherwise update the flag) never runs — only openJobDrawer's own
    // reset can prevent the stale `true` from a prior terminal job leaking in.
    win.api = async (url: string) => {
      if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
      return { ok: false, status: 500, json: async () => ({}) };
    };
    const setIntervalSpy = vi.spyOn(win, "setInterval");
    await win.openJobDrawer(2);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    win.closeJobDrawer();
  });

  it("restores each <pre>'s scrollTop alongside the open state on a background re-render (BAC-27112 follow-up)", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);
    const pre = doc.querySelector("#drawer-steps pre") as unknown as { scrollTop: number };
    expect(pre).toBeTruthy();
    pre.scrollTop = 42;

    await win.refreshJobDrawer(1, { background: true });

    const preAfter = doc.querySelector("#drawer-steps pre") as unknown as { scrollTop: number };
    expect(preAfter).toBeTruthy();
    expect(preAfter.scrollTop).toBe(42);
    win.closeJobDrawer();
  });

  it("keys the evidence <pre> ids on step.stepId, not the loop index, so scroll restore survives a re-ordered step list (BAC-27112 follow-up)", async () => {
    const secondFailedStep = {
      ...FAILED_STEP,
      id: 3,
      stepId: "implement",
      outputsJson: JSON.stringify({
        error: "boom",
        failure: {
          category: "transient",
          code: "PROVIDER_OVERLOADED",
          stage: "implement",
          attempt: 1,
          retryable: true,
          message: "overloaded_error",
          evidence: { stderrTail: "second step stderr", truncated: false },
        },
      }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, secondFailedStep]);
    await win.openJobDrawer(1);
    const pre = doc.getElementById("failure-stderr-implement") as unknown as { scrollTop: number } | null;
    expect(pre).toBeTruthy();
    pre!.scrollTop = 77;

    // Re-render with the same two steps in the opposite order — the second step's
    // pre element must keep the id (and therefore the restored scroll position)
    // it had before, rather than trading ids with whatever now sits at its old index.
    win.api = async (url: string) => {
      if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ job: BASE_JOB, steps: [secondFailedStep, FAILED_STEP] }) };
    };
    await win.refreshJobDrawer(1, { background: true });

    const preAfter = doc.getElementById("failure-stderr-implement") as unknown as { scrollTop: number } | null;
    expect(preAfter).toBeTruthy();
    expect(preAfter!.scrollTop).toBe(77);
    win.closeJobDrawer();
  });
});

// ---- Prompt and result section (AII-2265) ----
//
// Each step may carry inputsJson/outputsJson, but until now the drawer used them only
// for failure evidence. These tests pin the closed "Prompt and result" section: the
// prompt as plain text (never markup), the remaining inputs and the outputs as
// two-space JSON, and both its open state and scroll across the 5s re-render.

const IMPLEMENT_STEP = {
  ...PASSED_STEP,
  id: 30,
  stepId: "implement.1",
  stepType: "implement",
  logsUrl: null,
};

describe("job drawer prompt and result section", () => {
  it("adds one closed section with the prompt, the other inputs and the result", async () => {
    const prompt = "Implement the issue.\nKeep line breaks.\n<not markup>";
    const step = {
      ...IMPLEMENT_STEP,
      inputsJson: JSON.stringify({ prompt, model: "claude-sonnet-5-5" }),
      outputsJson: JSON.stringify({ summary: "done", turns: 3 }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);

    const sections = doc.querySelectorAll("#drawer-steps details.step-data");
    expect(sections.length).toBe(1);
    const section = sections[0] as HTMLDetailsElement;
    expect(section.id).toBe("step-data-implement.1");
    expect(section.classList.contains("failure-evidence")).toBe(false);
    expect(section.open).toBe(false);
    expect(section.querySelector("summary")!.textContent).toBe("Prompt and result");

    const headings = Array.from(section.querySelectorAll(".text-tertiary"), (el) => el.textContent);
    expect(headings).toEqual(["Prompt", "Inputs", "Result"]);

    const promptPre = doc.getElementById("step-prompt-implement.1")!;
    expect(promptPre.textContent).toBe(prompt);
    expect(promptPre.tagName).toBe("PRE");
    expect(promptPre.getAttribute("style")).toContain("white-space:pre-wrap");
    expect(promptPre.getAttribute("style")).toContain("max-height:240px");
    expect(promptPre.getAttribute("style")).toContain("overflow:auto");

    const inputsPre = doc.getElementById("step-inputs-implement.1")!;
    expect(inputsPre.textContent).toBe(JSON.stringify({ model: "claude-sonnet-5-5" }, null, 2));
    expect(inputsPre.textContent).not.toContain('"prompt"');

    const resultPre = doc.getElementById("step-result-implement.1")!;
    expect(resultPre.textContent).toBe(JSON.stringify({ summary: "done", turns: 3 }, null, 2));

    win.closeJobDrawer();
  });

  it("renders an injected prompt and JSON values as literal text, never as elements", async () => {
    const injected = "<img src=x onerror=alert(1)>";
    const step = {
      ...IMPLEMENT_STEP,
      inputsJson: JSON.stringify({ prompt: "before " + injected + " after", note: injected }),
      outputsJson: JSON.stringify({ detail: injected }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);

    expect(doc.querySelector("#drawer-steps img")).toBeNull();
    expect(doc.getElementById("step-prompt-implement.1")!.textContent).toContain(injected);
    expect(doc.getElementById("step-inputs-implement.1")!.textContent).toContain(injected);
    expect(doc.getElementById("step-result-implement.1")!.textContent).toContain(injected);

    win.closeJobDrawer();
  });

  it.each([
    ["empty objects", "{}", "{}"],
    ["JSON null", "null", "null"],
    ["malformed JSON", "{oops", "also-not-json"],
  ])("adds no section for %s", async (_label, inputsJson, outputsJson) => {
    const step = { ...IMPLEMENT_STEP, inputsJson, outputsJson };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);
    expect(doc.querySelectorAll("#drawer-steps details.step-data").length).toBe(0);
    win.closeJobDrawer();
  });

  it("omits the Inputs part for a prompt-only step and the Prompt part for an outputs-only step", async () => {
    const promptOnly = {
      ...IMPLEMENT_STEP,
      id: 31,
      stepId: "prompt-only",
      inputsJson: JSON.stringify({ prompt: "just the prompt" }),
      outputsJson: "{}",
    };
    const outputsOnly = {
      ...IMPLEMENT_STEP,
      id: 32,
      stepId: "outputs-only",
      inputsJson: "{}",
      outputsJson: JSON.stringify({ ok: true }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [promptOnly, outputsOnly]);
    await win.openJobDrawer(1);

    expect(doc.getElementById("step-prompt-prompt-only")!.textContent).toBe("just the prompt");
    expect(doc.getElementById("step-inputs-prompt-only")).toBeNull();
    expect(doc.getElementById("step-result-prompt-only")).toBeNull();

    expect(doc.getElementById("step-prompt-outputs-only")).toBeNull();
    expect(doc.getElementById("step-inputs-outputs-only")).toBeNull();
    expect(doc.getElementById("step-result-outputs-only")!.textContent).toBe(JSON.stringify({ ok: true }, null, 2));

    win.closeJobDrawer();
  });

  it("shows no Prompt part for a blank prompt and keeps its value in Inputs", async () => {
    const step = {
      ...IMPLEMENT_STEP,
      inputsJson: JSON.stringify({ prompt: "   \n  ", model: "m" }),
      outputsJson: "{}",
    };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);

    expect(doc.querySelectorAll("#drawer-steps details.step-data").length).toBe(1);
    expect(doc.getElementById("step-prompt-implement.1")).toBeNull();
    expect(doc.getElementById("step-result-implement.1")).toBeNull();
    const inputsText = doc.getElementById("step-inputs-implement.1")!.textContent || "";
    expect(inputsText).toContain('"prompt"');
    expect(inputsText).toContain('"model"');

    win.closeJobDrawer();
  });

  it("shows no Prompt part for a non-string prompt and keeps its value in Inputs", async () => {
    const step = {
      ...IMPLEMENT_STEP,
      inputsJson: JSON.stringify({ prompt: 42, model: "m" }),
      outputsJson: "{}",
    };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);

    expect(doc.querySelectorAll("#drawer-steps details.step-data").length).toBe(1);
    expect(doc.getElementById("step-prompt-implement.1")).toBeNull();
    expect(doc.getElementById("step-result-implement.1")).toBeNull();
    const inputsText = doc.getElementById("step-inputs-implement.1")!.textContent || "";
    expect(inputsText).toContain('"prompt": 42');
    expect(inputsText).toContain('"model": "m"');

    win.closeJobDrawer();
  });

  it("places the section after the failure evidence and keeps the failure-evidence count", async () => {
    const { win, doc } = mountDrawer(BASE_JOB, [FAILED_STEP, PASSED_STEP]);
    await win.openJobDrawer(1);

    const details = Array.from(doc.querySelectorAll("#drawer-steps details"));
    expect(details.length).toBe(2);
    expect(details[0].classList.contains("failure-evidence")).toBe(true);
    expect(details[1].classList.contains("step-data")).toBe(true);
    expect(details[1].id).toBe("step-data-feedback-loop");
    expect(doc.querySelectorAll("#drawer-steps details.failure-evidence").length).toBe(1);

    win.closeJobDrawer();
  });

  it("keeps an open section open and its scroll position across a background re-render", async () => {
    const step = {
      ...IMPLEMENT_STEP,
      inputsJson: JSON.stringify({ prompt: "long prompt", model: "m" }),
      outputsJson: JSON.stringify({ ok: true }),
    };
    const { win, doc } = mountDrawer(BASE_JOB, [step]);
    await win.openJobDrawer(1);

    (doc.getElementById("step-data-implement.1") as unknown as { open: boolean }).open = true;
    (doc.getElementById("step-prompt-implement.1") as unknown as { scrollTop: number }).scrollTop = 57;

    await win.refreshJobDrawer(1, { background: true });

    const sectionAfter = doc.getElementById("step-data-implement.1") as unknown as { open: boolean } | null;
    expect(sectionAfter).toBeTruthy();
    expect(sectionAfter!.open).toBe(true);
    expect((doc.getElementById("step-prompt-implement.1") as unknown as { scrollTop: number }).scrollTop).toBe(57);

    win.closeJobDrawer();
  });
});

// ---- Restate review-fix attempt section (AII-808) ----

//
// AII-806's `/api/review-fix/attempts/:id` and `/:id/activity` contract landed in this
// tree (see ReviewFixAttemptDetail/ReviewFixActivityPage in src/admin.ts), but nothing
// in the job-steps response yet marks *which* job owns which attempt. The attempt store
// keys `review_fix_attempts.attempt_id` on the admission `dispatchId` (already present
// on every Job — src/review-fix-attempt-store.ts's `lifecycleOwner: { kind: "restate",
// attemptId: dispatchId }`), so the drawer probes `GET /api/review-fix/attempts/:dispatchId`
// itself: a 404/501 (no such attempt, or the facade isn't configured) renders the job
// exactly as Legacy, and a 200 renders the pilot section alongside it. This scoped
// assumption is called out here because wiring a dedicated field onto the job response
// is out of this issue's file list (src/admin-ui/drawer.ts and its test only).

const PILOT_JOB = {
  id: 10,
  issueId: "i-10",
  issueIdentifier: "AII-808",
  issueTitle: "Pilot job",
  teamKey: "AII",
  repo: "org/repo",
  dispatchedAt: Date.now() - 120000,
  dispatchNumber: 1,
  dispatchId: "attempt-10",
  status: "running",
  conclusion: null,
  prUrl: null,
  completedAt: null,
  executionMode: "github-actions",
  machineId: null,
  runnerMode: null,
  runId: null,
  failure: null,
};

function pilotAttemptFixture(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: "attempt-10",
    owner: { kind: "unknown" },
    execution: null,
    deadlineAt: Date.now() + 5 * 60000,
    pendingFeedback: true,
    snapshot: {
      taskText: "Fix the flaky test <script>alert(1)</script>",
      findings: [{ findingKey: "flaky-test", version: 2 }],
    },
    state: "running",
    evidenceComplete: false,
    terminationConfirmed: false,
    cycles: [
      {
        cycle: 1,
        inputCommit: "abc123def456",
        outputCommit: null,
        dispositions: [{ key: "lint", disposition: "fixed" }],
        tests: [{ name: "unit", status: "passed" }],
        verdict: { approved: null, reason: "awaiting next cycle" },
        usage: { tokensIn: 100, tokensOut: 200, costUsd: 0.5 },
        completedAt: Date.now() - 60000,
      },
    ],
    ...overrides,
  };
}

const ACTIVITY_PAGE_1 = {
  events: [
    { producerId: "p1", sequence: 1, cycle: 1, kind: "tool_call", occurredAt: Date.now() - 30000, payload: "<script>alert(1)</script>", truncated: false, byteCount: 30 },
    { producerId: "p1", sequence: 2, cycle: 1, kind: "tool_result", occurredAt: Date.now() - 20000, payload: null, truncated: true, byteCount: 0 },
  ],
  nextCursor: { producerId: "p1", sequence: 2 },
  truncated: true,
};

const ACTIVITY_PAGE_2 = {
  events: [
    { producerId: "p1", sequence: 3, cycle: 1, kind: "tool_call", occurredAt: Date.now() - 10000, payload: "second page payload", truncated: false, byteCount: 20 },
  ],
  nextCursor: null,
  truncated: false,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mountPilotDrawer(opts: {
  job: unknown;
  attemptStatus: number;
  attempt?: unknown;
  activityPages?: unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onAction?: (action: string, body: any) => { status: number; body: Record<string, unknown> };
}): { win: any; doc: Document; calls: string[] } {
  const { win, doc } = mountDrawer(opts.job, []);
  const activityQueue = (opts.activityPages || [ACTIVITY_PAGE_1]).slice();
  const calls: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  win.api = async (url: string, reqOpts?: any) => {
    calls.push(url);
    if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
    if (url === "/api/jobs/" + (opts.job as { id: number }).id + "/steps") {
      return { ok: true, status: 200, json: async () => ({ job: opts.job, steps: [] }) };
    }
    if (url.includes("/activity")) {
      const page = activityQueue.shift() || { events: [], nextCursor: null, truncated: false };
      return { ok: true, status: 200, json: async () => page };
    }
    const actionMatch = url.match(/\/api\/review-fix\/attempts\/[^/]+\/(reconcile|adopt|cancel)$/);
    if (actionMatch && reqOpts && reqOpts.method === "POST") {
      const action = actionMatch[1];
      const body = reqOpts.body ? JSON.parse(reqOpts.body) : undefined;
      const outcome = opts.onAction
        ? opts.onAction(action, body)
        : { status: 202, body: { status: "accepted" } };
      return { ok: outcome.status < 300, status: outcome.status, json: async () => outcome.body };
    }
    if (/\/api\/review-fix\/attempts\/[^/]+$/.test(url)) {
      return { ok: opts.attemptStatus < 300, status: opts.attemptStatus, json: async () => opts.attempt ?? {} };
    }
    throw new Error("mountPilotDrawer: unexpected url " + url);
  };
  return { win, doc, calls };
}

describe("job drawer restate attempt section", () => {
  it("escapes legacy issue, PR, and step-log link attributes", async () => {
    const injected = 'https://example.test/123" onmouseover="alert(1)';
    const { win, doc } = mountDrawer({ ...BASE_JOB, issueUrl: injected, prUrl: injected }, [{ ...PASSED_STEP, logsUrl: injected }]);
    await win.openJobDrawer(1);
    const links = doc.querySelectorAll("#drawer-context a, #drawer-steps a");
    expect(links).toHaveLength(3);
    for (const link of links) expect(link.getAttribute("onmouseover")).toBeNull();
    win.closeJobDrawer();
  });
  it("retries page one after an initial attempt read failure", async () => {
    const { win, doc, calls } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 503, attempt: pilotAttemptFixture() });
    const api = win.api;
    let first = true;
    win.api = async (url: string, options?: unknown) => {
      if (url === "/api/review-fix/attempts/attempt-10" && first) {
        first = false;
        return { ok: false, status: 503 };
      }
      if (url === "/api/review-fix/attempts/attempt-10") {
        return { ok: true, status: 200, json: async () => pilotAttemptFixture() };
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    expect(doc.getElementById("drawer-pilot-unavailable")!.textContent).toContain("unavailable");
    await win.refreshJobDrawer(10, { background: true });
    expect(calls.filter((url) => url.includes("/activity"))).toHaveLength(1);
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("tool_call");
    win.closeJobDrawer();
  });

  it("keeps a known truncation warning after a clean later page", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture(), activityPages: [ACTIVITY_PAGE_1, ACTIVITY_PAGE_2] });
    await win.openJobDrawer(10);
    await (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    expect(doc.getElementById("drawer-pilot-activity-count")!.textContent).toContain("stream truncated");
    win.closeJobDrawer();
  });

  it.each([["fly-machines", "Fly machine"], ["local-docker", "Container"]])("shows the escaped %s execution reference without a workflow link", async (backend, label) => {
    const runRef = 'machine-<img src=x onerror="alert(1)">&container';
    const attempt = pilotAttemptFixture({ execution: { backend, runRef } });
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt });
    await win.openJobDrawer(10);
    const links = doc.getElementById("drawer-pilot-links")!;
    expect(links.querySelector(".field-label")!.textContent).toBe(label);
    expect(links.textContent).toContain(runRef);
    expect(links.querySelector("img")).toBeNull();
    expect(links.querySelector("a")).toBeNull();
    expect(links.textContent).not.toContain("undefined");
    win.closeJobDrawer();
  });

  it.each([
    { name: "no execution", execution: null, label: "Execution", text: "launch state unknown — no execution recorded yet", hrefs: [] },
    { name: "legacy GitHub", execution: { githubRunId: "12345", githubRunAttempt: 2 }, label: "Workflow run", text: "Run #12345", hrefs: ["https://github.com/org/repo/actions/runs/12345", "https://github.com/org/repo/actions/runs/12345/attempts/2"] },
    { name: "GitHub", execution: { backend: "github-actions", githubRunId: "12345", githubRunAttempt: 1 }, label: "Workflow run", text: "Run #12345", hrefs: ["https://github.com/org/repo/actions/runs/12345"] },
    { name: "Fly", execution: { backend: "fly-machines", runRef: "<img src=x onerror=alert(1)>" }, label: "Fly machine", text: "<img src=x onerror=alert(1)>", hrefs: [] },
    { name: "Docker", execution: { backend: "local-docker", runRef: "container-123" }, label: "Container", text: "container-123", hrefs: [] },
    { name: "unknown backend", execution: { backend: "future-<img src=x onerror=alert(1)>", runRef: "ref-<img src=x onerror=alert(1)>&" }, label: "Execution", text: "future-<img src=x onerror=alert(1)> ref-<img src=x onerror=alert(1)>&", hrefs: [] },
  ])("renders the $name execution state", async ({ execution, label, text, hrefs }) => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture({ execution }) });
    await win.openJobDrawer(10);
    const links = doc.getElementById("drawer-pilot-links")!;
    expect(links.querySelector(".field-label")!.textContent).toBe(label);
    expect(links.textContent).toContain(text);
    if (execution && "runRef" in execution) {
      expect(links.querySelector(".mono")!.textContent).toBe(text);
    }
    expect(links.querySelector("img")).toBeNull();
    expect(Array.from(links.querySelectorAll("a"), (link) => link.getAttribute("href"))).toEqual(hrefs);
    for (const link of doc.querySelectorAll("a[href]")) {
      expect(link.getAttribute("href")).not.toContain("undefined");
    }
    win.closeJobDrawer();
  });

  it.each([1, 2])("preserves GitHub run links for attempt %s", async (githubRunAttempt) => {
    const attempt = pilotAttemptFixture({ execution: { backend: "github-actions", githubRunId: "12345", githubRunAttempt } });
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt });
    await win.openJobDrawer(10);
    const links = doc.querySelectorAll("#drawer-pilot-links a");
    expect(links).toHaveLength(githubRunAttempt > 1 ? 2 : 1);
    expect(links[0].textContent).toContain("Run #12345");
    expect(links[0].getAttribute("href")).toBe("https://github.com/org/repo/actions/runs/12345");
    if (githubRunAttempt > 1) expect(links[1].getAttribute("href")).toBe("https://github.com/org/repo/actions/runs/12345/attempts/2");
    win.closeJobDrawer();
  });

  it("shows GitHub execution identity without a repository", async () => {
    const attempt = pilotAttemptFixture({ execution: { backend: "github-actions", githubRunId: "12345", githubRunAttempt: 2 } });
    const { win, doc } = mountPilotDrawer({ job: { ...PILOT_JOB, repo: null }, attemptStatus: 200, attempt });
    await win.openJobDrawer(10);
    expect(doc.getElementById("drawer-pilot-links")!.textContent).toContain("run 12345 · attempt 2");
    expect(doc.querySelector("#drawer-pilot-links a")).toBeNull();
    win.closeJobDrawer();
  });

  it("escapes the final workflow URL attribute", async () => {
    const attempt = pilotAttemptFixture({ execution: { backend: 'github-actions', githubRunId: '12" onmouseover="alert(1)', githubRunAttempt: 1 } });
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt });
    await win.openJobDrawer(10);
    const link = doc.querySelector("#drawer-pilot-links a")!;
    expect(link.getAttribute("onmouseover")).toBeNull();
    expect(link.getAttribute("href")).toContain("onmouseover=");
    win.closeJobDrawer();
  });

  it("shows unavailable activity and retries a failed first page", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    const api = win.api;
    let failed = false;
    win.api = async (url: string, options?: unknown) => {
      if (url.includes("/activity") && !failed) {
        failed = true;
        return { ok: false, status: 503 };
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("Activity unavailable");
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).not.toContain("No tool activity recorded");
    await (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("tool_call");
    win.closeJobDrawer();
  });

  it("shows unavailable activity and retries a failed later page", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture(), activityPages: [ACTIVITY_PAGE_1, ACTIVITY_PAGE_2] });
    const api = win.api;
    let failed = false;
    win.api = async (url: string, options?: unknown) => {
      if (url.includes("cursorProducerId") && !failed) {
        failed = true;
        return { ok: false, status: 503 };
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    await (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("Activity unavailable");
    expect(doc.getElementById("drawer-pilot-activity-count")!.textContent).toContain("stream truncated");
    await (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("second page payload");
    win.closeJobDrawer();
  });

  it("does not apply a late activity page after closing the drawer", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    const api = win.api;
    let finish!: (page: unknown) => void;
    win.api = async (url: string, options?: unknown) => {
      if (url.includes("/activity") && url.includes("cursorProducerId")) {
        return new Promise((resolve) => { finish = (page) => resolve({ ok: true, status: 200, json: async () => page }); });
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    const pending = (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    win.closeJobDrawer();
    finish(ACTIVITY_PAGE_2);
    await pending;
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).not.toContain("second page payload");
  });

  it("discards an old page after closing and reopening the same job", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    const api = win.api;
    let finish!: (page: unknown) => void;
    win.api = async (url: string, options?: unknown) => {
      if (url.includes("/activity") && url.includes("cursorProducerId")) {
        return new Promise((resolve) => { finish = (page) => resolve({ ok: true, status: 200, json: async () => page }); });
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    const pending = (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    win.closeJobDrawer();
    await win.openJobDrawer(10);
    finish(ACTIVITY_PAGE_2);
    await pending;
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).not.toContain("second page payload");
    win.closeJobDrawer();
  });

  it("does not mix an old job's late activity page into a new job", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    const api = win.api;
    let finish!: (page: unknown) => void;
    win.api = async (url: string, options?: unknown) => {
      if (url.includes("/activity") && url.includes("cursorProducerId")) {
        return new Promise((resolve) => { finish = (page) => resolve({ ok: true, status: 200, json: async () => page }); });
      }
      if (url === "/api/jobs/11/steps") return { ok: true, status: 200, json: async () => ({ job: { ...PILOT_JOB, id: 11, dispatchId: "attempt-11" }, steps: [] }) };
      if (url === "/api/review-fix/attempts/attempt-11") return { ok: true, status: 200, json: async () => pilotAttemptFixture({ attemptId: "attempt-11" }) };
      if (url.includes("/attempt-11/activity")) return { ok: true, status: 200, json: async () => ({ events: [], nextCursor: null, truncated: false }) };
      return api(url, options);
    };
    await win.openJobDrawer(10);
    const pending = (doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> }).onclick();
    await win.openJobDrawer(11);
    finish(ACTIVITY_PAGE_2);
    await pending;
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).not.toContain("second page payload");
    win.closeJobDrawer();
  });

  it("keeps action feedback and Adopt inputs across same-attempt refresh", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    await win.openJobDrawer(10);
    (doc.getElementById("drawer-pilot-adopt-run-id") as HTMLInputElement).value = "12345";
    (doc.getElementById("drawer-pilot-adopt-run-attempt") as HTMLInputElement).value = "2";
    await (doc.getElementById("drawer-pilot-reconcile") as unknown as { onclick: () => Promise<void> }).onclick();
    await win.refreshJobDrawer(10, { background: true });
    expect(doc.getElementById("drawer-pilot-action-status")!.textContent).toContain("accepted");
    expect((doc.getElementById("drawer-pilot-adopt-run-id") as HTMLInputElement).value).toBe("12345");
    expect((doc.getElementById("drawer-pilot-adopt-run-attempt") as HTMLInputElement).value).toBe("2");
    win.closeJobDrawer();
  });

  it("discards an old action response after reopening the same job", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    const api = win.api;
    let finish!: () => void;
    win.api = async (url: string, options?: { method?: string }) => {
      if (url.endsWith("/reconcile") && options?.method === "POST") {
        return new Promise((resolve) => { finish = () => resolve({ ok: true, status: 202, json: async () => ({ status: "accepted" }) }); });
      }
      return api(url, options);
    };
    await win.openJobDrawer(10);
    const pending = (doc.getElementById("drawer-pilot-reconcile") as unknown as { onclick: () => Promise<void> }).onclick();
    win.closeJobDrawer();
    await win.openJobDrawer(10);
    finish();
    await pending;
    expect(doc.getElementById("drawer-pilot-action-status")!.textContent).toBe("");
    win.closeJobDrawer();
  });

  it("does not show a verified green badge for completed attempts with missing evidence", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture({ state: "completed" }) });
    await win.openJobDrawer(10);
    expect(doc.querySelector("#drawer-pilot-state-badge .badge.success")).toBeNull();
    expect(doc.getElementById("drawer-pilot-state-badge")!.textContent).toContain("verification incomplete");
    win.closeJobDrawer();
  });
  it("keeps the pilot section hidden for a legacy job with no dispatchId", async () => {
    const { win, doc } = mountDrawer({ ...PILOT_JOB, dispatchId: null }, []);
    win.api = async (url: string) => {
      if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ job: { ...PILOT_JOB, dispatchId: null }, steps: [] }) };
    };
    await win.openJobDrawer(10);
    expect(doc.getElementById("drawer-pilot-heading")!.hidden).toBe(true);
    expect(doc.getElementById("drawer-pilot")!.hidden).toBe(true);
    win.closeJobDrawer();
  });

  it("renders lifecycle owner, state/deadline, snapshot, cycles, and activity for a pilot fixture without throwing", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    await win.openJobDrawer(10);

    expect(doc.getElementById("drawer-pilot")!.hidden).toBe(false);
    expect(doc.getElementById("drawer-pilot-heading")!.hidden).toBe(false);
    expect(doc.getElementById("drawer-pilot-state-badge")!.textContent).toContain("running");
    expect(doc.getElementById("drawer-pilot-state-badge")!.textContent).toContain("pending feedback");
    expect(doc.getElementById("drawer-pilot-snapshot-text")!.textContent).toBe("Fix the flaky test <script>alert(1)</script>");
    expect(doc.getElementById("drawer-pilot-cycles")!.textContent).toContain("cycle 1");
    expect(doc.getElementById("drawer-pilot-cycle-count")!.textContent).toBe("1 cycle");
    win.closeJobDrawer();
  });

  it("never shows a pending verdict, missing evidence, or a truncated activity page as success", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    await win.openJobDrawer(10);

    // Verdict is explicitly null on the fixture — must read as pending, never approved.
    const cycleHtml = doc.getElementById("drawer-pilot-cycles")!.innerHTML;
    expect(cycleHtml).toContain("verdict pending");
    expect(cycleHtml).not.toContain("approved");
    expect(cycleHtml).toContain("no output commit");

    // evidenceComplete/terminationConfirmed are both false on the fixture.
    const flagsText = doc.getElementById("drawer-pilot-evidence-flags")!.textContent || "";
    expect(flagsText).toContain("evidence incomplete");
    expect(flagsText).toContain("termination unconfirmed");

    // The activity page is marked truncated and has an event with no payload.
    const activityText = doc.getElementById("drawer-pilot-activity")!.textContent || "";
    expect(activityText).toContain("no payload recorded");
    expect(doc.getElementById("drawer-pilot-activity-count")!.textContent).toContain("stream truncated");
    win.closeJobDrawer();
  });

  it("shows an explicit unavailable banner instead of silent success when Restate cannot be reached", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 503 });
    await win.openJobDrawer(10);

    expect(doc.getElementById("drawer-pilot")!.hidden).toBe(false);
    expect(doc.getElementById("drawer-pilot-unavailable")!.textContent).toContain("Attempt data unavailable");
    expect(doc.getElementById("drawer-pilot-cycles")!.innerHTML).toBe("");
    // Recovery actions remain available even though the read side is degraded.
    expect(doc.getElementById("drawer-pilot-reconcile")).toBeTruthy();
    win.closeJobDrawer();
  });

  it("renders nothing pilot-specific for a dispatchId with no attempt record (404) or an unconfigured facade (501)", async () => {
    for (const status of [404, 501]) {
      const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: status });
      await win.openJobDrawer(10);
      expect(doc.getElementById("drawer-pilot")!.hidden).toBe(true);
      expect(doc.getElementById("drawer-pilot-heading")!.hidden).toBe(true);
      win.closeJobDrawer();
    }
  });

  it("shows recovery controls for an unknown launch state without any force-release action", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture({ execution: null, owner: { kind: "unknown" } }),
    });
    await win.openJobDrawer(10);

    expect(doc.getElementById("drawer-pilot-links")!.textContent).toContain("launch state unknown");
    expect(doc.querySelector("#drawer-pilot-links a")).toBeNull();
    const actionsHtml = doc.getElementById("drawer-pilot-actions")!.innerHTML;
    expect(actionsHtml).toContain("Reconcile");
    expect(actionsHtml).toContain("Adopt");
    expect(actionsHtml).toContain("Cancel attempt");
    expect(actionsHtml.toLowerCase()).not.toContain("force");
    win.closeJobDrawer();
  });

  it("cannot be injected via a tool activity payload containing markup", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    await win.openJobDrawer(10);

    const pres = doc.querySelectorAll("#drawer-pilot-activity pre");
    expect(pres.length).toBeGreaterThan(0);
    let found = false;
    pres.forEach((pre) => {
      if (pre.textContent && pre.textContent.includes("<script>alert(1)</script>")) found = true;
      expect(pre.querySelector("script")).toBeNull();
    });
    expect(found).toBe(true);
    win.closeJobDrawer();
  });

  it("caps the activity fetch at the fixed page size and only loads another page on demand", async () => {
    const { win, doc, calls } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      activityPages: [ACTIVITY_PAGE_1, ACTIVITY_PAGE_2],
    });
    await win.openJobDrawer(10);

    const activityCalls = calls.filter((u) => u.includes("/activity"));
    expect(activityCalls.length).toBe(1);
    expect(activityCalls[0]).toContain("pageSize=50");
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).not.toContain("second page payload");

    const moreBtn = doc.getElementById("drawer-pilot-activity-more") as unknown as { hidden: boolean; onclick: () => Promise<void> };
    expect(moreBtn.hidden).toBe(false);
    await moreBtn.onclick();

    expect(calls.filter((u) => u.includes("/activity")).length).toBe(2);
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("second page payload");
    expect((doc.getElementById("drawer-pilot-activity-more") as unknown as { hidden: boolean }).hidden).toBe(true);
    win.closeJobDrawer();
  });

  it("keeps the Load more control reachable when a page returns zero events but a valid next cursor", async () => {
    const EMPTY_PAGE_WITH_CURSOR = {
      events: [],
      nextCursor: { producerId: "p1", sequence: 5 },
      truncated: true,
    };
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      activityPages: [EMPTY_PAGE_WITH_CURSOR],
    });
    await win.openJobDrawer(10);

    const activityText = doc.getElementById("drawer-pilot-activity")!.textContent || "";
    expect(activityText).not.toContain("No tool activity recorded");
    expect(activityText).not.toContain("Activity truncated — no events available");
    const moreBtn = doc.getElementById("drawer-pilot-activity-more") as unknown as { hidden: boolean };
    expect(moreBtn.hidden).toBe(false);
    win.closeJobDrawer();
  });

  it("keeps loaded activity in place across a background refresh of the same attempt", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      activityPages: [ACTIVITY_PAGE_1, ACTIVITY_PAGE_2],
    });
    await win.openJobDrawer(10);
    const moreBtn = doc.getElementById("drawer-pilot-activity-more") as unknown as { onclick: () => Promise<void> };
    await moreBtn.onclick();
    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("second page payload");

    await win.refreshJobDrawer(10, { background: true });

    expect(doc.getElementById("drawer-pilot-activity")!.textContent).toContain("second page payload");
    win.closeJobDrawer();
  });

  it("gates reconcile/adopt/cancel on window.isAdmin(), the same permission check the Pipelines cancel button already uses", async () => {
    const { win, doc } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    win.isAdmin = () => false;
    await win.openJobDrawer(10);

    expect(doc.getElementById("drawer-pilot-reconcile")).toBeNull();
    expect(doc.getElementById("drawer-pilot-actions")!.textContent).toContain("require admin access");
    win.closeJobDrawer();
  });

  it("labels a queued action as accepted, distinct from the attempt's own completed state", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture({ state: "completed" }),
      onAction: () => ({ status: 202, body: { status: "accepted" } }),
    });
    await win.openJobDrawer(10);

    expect(doc.getElementById("drawer-pilot-state-badge")!.textContent).toContain("completed");

    const reconcileBtn = doc.getElementById("drawer-pilot-reconcile") as unknown as { onclick: () => Promise<void> };
    await reconcileBtn.onclick();

    const statusText = doc.getElementById("drawer-pilot-action-status")!.textContent || "";
    expect(statusText).toContain("accepted");
    expect(statusText).not.toContain("completed");
    win.closeJobDrawer();
  });

  it("reports a durably-queued action distinctly when Restate is unavailable", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      onAction: () => ({ status: 202, body: { status: "durable-accepted", detail: "queued" } }),
    });
    await win.openJobDrawer(10);
    const cancelBtn = doc.getElementById("drawer-pilot-cancel") as unknown as { onclick: () => Promise<void> };
    await cancelBtn.onclick();
    const statusText = doc.getElementById("drawer-pilot-action-status")!.textContent || "";
    expect(statusText).toContain("accepted");
    expect(statusText).toContain("Restate temporarily unavailable");
    win.closeJobDrawer();
  });

  it("surfaces a partial cancel where authority revocation could not be confirmed, distinct from an outright failure", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      onAction: () => ({
        status: 503,
        body: {
          status: "partial",
          authorityRevocation: "accepted",
          cancellation: "unconfirmed",
          detail: "Reconcile before retrying cancellation.",
        },
      }),
    });
    await win.openJobDrawer(10);
    const cancelBtn = doc.getElementById("drawer-pilot-cancel") as unknown as { onclick: () => Promise<void> };
    await cancelBtn.onclick();
    const statusText = doc.getElementById("drawer-pilot-action-status")!.textContent || "";
    expect(statusText).not.toContain("failed");
    expect(statusText).toContain("authority revoked");
    expect(statusText).toContain("termination unconfirmed");
    expect(statusText).toContain("reconcile");
    win.closeJobDrawer();
  });

  it("surfaces a partial cancel where authority revocation itself is only durably queued", async () => {
    const { win, doc } = mountPilotDrawer({
      job: PILOT_JOB,
      attemptStatus: 200,
      attempt: pilotAttemptFixture(),
      onAction: () => ({
        status: 503,
        body: {
          status: "partial",
          authorityRevocation: "durable-accepted",
          cancellation: "not-requested",
          detail: "Authority revocation is queued, but termination has not been requested.",
        },
      }),
    });
    await win.openJobDrawer(10);
    const cancelBtn = doc.getElementById("drawer-pilot-cancel") as unknown as { onclick: () => Promise<void> };
    await cancelBtn.onclick();
    const statusText = doc.getElementById("drawer-pilot-action-status")!.textContent || "";
    expect(statusText).not.toContain("failed");
    expect(statusText).toContain("queued");
    expect(statusText).toContain("durably accepted");
    expect(statusText).toContain("not yet requested");
    win.closeJobDrawer();
  });

  it("requires a valid run id and attempt number before submitting adopt", async () => {
    const { win, doc, calls } = mountPilotDrawer({ job: PILOT_JOB, attemptStatus: 200, attempt: pilotAttemptFixture() });
    await win.openJobDrawer(10);
    const callsBefore = calls.length;

    const adoptBtn = doc.getElementById("drawer-pilot-adopt") as unknown as { onclick: () => void };
    (doc.getElementById("drawer-pilot-adopt-run-id") as HTMLInputElement).value = "";
    adoptBtn.onclick();

    expect(calls.length).toBe(callsBefore);
    expect(doc.getElementById("drawer-pilot-action-status")!.textContent).toContain("Enter a valid run id");
    win.closeJobDrawer();
  });
});

describe("job drawer Open in Restate UI link", () => {
  const KG_JOB = { ...PILOT_JOB, id: 20, phase: "kg-refresh", dispatchId: "kg-20" };

  function mountLink(job: Record<string, unknown>) {
    const { win, doc } = mountDrawer(job, []);
    const calls: string[] = [];
    win.api = async (url: string) => {
      calls.push(url);
      if (url === "/api/mappings") return { ok: true, status: 200, json: async () => ({}) };
      if (url === "/api/jobs/" + job.id + "/steps") return { ok: true, status: 200, json: async () => ({ job, steps: [] }) };
      if (url === "/api/review-fix/attempts/" + job.dispatchId && job.phase === "review-fix" && job.dispatchId === "attempt-23") {
        return { ok: true, status: 200, json: async () => pilotAttemptFixture() };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const link = () => doc.querySelector("#drawer-restate-link a") as HTMLAnchorElement | null;
    const noJournal = () => expect(calls.some((u) => u.startsWith("/api/restate/"))).toBe(false);
    return { win, doc, link, noJournal };
  }

  it("links a kg-refresh job", async () => {
    const { win, link, noJournal } = mountLink(KG_JOB);
    await win.openJobDrawer(20);
    expect(link()?.textContent).toBe("Open in Restate UI");
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/KgRefresh/kg-20");
    noJournal();
    win.closeJobDrawer();
  });

  it("links a planning job", async () => {
    const { win, link } = mountLink({ ...KG_JOB, phase: "planning", dispatchId: "plan-20" });
    await win.openJobDrawer(20);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/PlanningRun/plan-20");
    win.closeJobDrawer();
  });

  it("links a pilot review-fix job once the attempt read confirms Restate", async () => {
    const { win, link, noJournal } = mountLink({ ...PILOT_JOB, id: 23, phase: "review-fix", dispatchId: "attempt-23" });
    await win.openJobDrawer(23);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/ReviewFixAttempt/attempt-23");
    noJournal();
    win.closeJobDrawer();
  });

  it("renders no link for a legacy review-fix job, a legacy implementation job, or a job without a dispatch id", async () => {
    for (const job of [
      { ...PILOT_JOB, id: 22, phase: "review-fix", dispatchId: "legacy-22" },
      { ...KG_JOB, phase: "implementation" },
      { ...KG_JOB, dispatchId: null },
    ]) {
      const { win, link } = mountLink(job);
      await win.openJobDrawer(job.id as number);
      expect(link()).toBeNull();
      win.closeJobDrawer();
    }
  });

  it("links a Restate-owned implementation using the supplied reference", async () => {
    const { win, link } = mountLink({
      ...KG_JOB, phase: "implementation", dispatchId: "impl-20",
      restate: { service: "ImplementationRun", key: "impl-20" },
    });
    await win.openJobDrawer(20);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/ImplementationRun/impl-20");
    win.closeJobDrawer();
  });

  it("links a gap-fill to its owning ImplementationRun using the supplied key", async () => {
    const { win, link } = mountLink({
      ...KG_JOB, phase: "gap-analysis",
      restate: { service: "ImplementationRun", key: "owner-19" },
    });
    await win.openJobDrawer(20);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/ImplementationRun/owner-19");
    win.closeJobDrawer();
  });

  it("suppresses legacy fallbacks when the Restate reference is explicitly null", async () => {
    for (const phase of ["planning", "kg-refresh"]) {
      const { win, link } = mountLink({ ...KG_JOB, phase, restate: null });
      await win.openJobDrawer(20);
      expect(link()).toBeNull();
      win.closeJobDrawer();
    }
  });

  it("encodes and attribute-escapes both supplied reference segments", async () => {
    const { win, doc, link } = mountLink({
      ...KG_JOB,
      restate: { service: 'Service"/<>', key: "key' onclick='bad\"/<" },
    });
    const markup = vi.spyOn(doc.getElementById("drawer-restate-link")!, "innerHTML", "set");
    await win.openJobDrawer(20);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/Service%22%2F%3C%3E/key'%20onclick%3D'bad%22%2F%3C");
    expect(markup.mock.calls.some(([html]) => String(html).includes("key&#39;%20onclick%3D&#39;bad%22%2F%3C"))).toBe(true);
    expect(link()?.hasAttribute("onclick")).toBe(false);
    win.closeJobDrawer();
  });

  it("escapes each segment of the href", async () => {
    const { win, link } = mountLink({ ...KG_JOB, dispatchId: 'a"/<b' });
    await win.openJobDrawer(20);
    expect(link()?.getAttribute("href")).toBe("/ui/workflows/KgRefresh/a%22%2F%3Cb");
    win.closeJobDrawer();
  });

  it("hides the link from a non-admin session", async () => {
    const { win, link } = mountLink({
      ...KG_JOB, restate: { service: "ImplementationRun", key: "impl-20" },
    });
    win.isAdmin = () => false;
    await win.openJobDrawer(20);
    expect(link()).toBeNull();
    win.closeJobDrawer();
  });
});

describe("job drawer row parity", () => {
  it("shows the table's issue ID fallback when the identifier is unavailable", async () => {
    const issueId = 'issue-<img src=x>"quoted"';
    const { win, doc } = mountDrawer({ ...BASE_JOB, issueIdentifier: "", issueId }, []);
    try {
      await win.openJobDrawer(1);
      const issue = Array.from(doc.querySelectorAll("#drawer-context .field"))
        .find(field => field.querySelector(".field-label")?.textContent === "Issue");
      expect(issue?.lastElementChild?.textContent).toBe(issueId);
      expect(issue?.querySelector("img")).toBeNull();
    } finally { win.closeJobDrawer(); win.close(); }
  });

  it.each(["planning", "implementation", "kg-refresh"])("shows exact dispatch metadata for %s", async phase => {
    const job = {
      ...BASE_JOB, phase, issueState: 'Ready <img src=x> "quoted"',
      sessionImage: 'registry.example/team/full/image:tag<test>',
      runnerMode: "fly", prUrl: "https://github.com/org/repo/pull/42",
    };
    const { win, doc } = mountDrawer(job, []);
    try {
      await win.openJobDrawer(1);
      expect(doc.getElementById("drawer-meta")?.textContent).toContain(new Date(job.dispatchedAt).toLocaleString());
      expect(doc.getElementById("drawer-meta")?.textContent).toContain("started ");
      const fields = new Map(Array.from(doc.querySelectorAll("#drawer-context .field")).map(field => [
        field.querySelector(".field-label")?.textContent,
        field.lastElementChild?.textContent,
      ]));
      expect(fields.get("Dispatch #")).toBe("1");
      expect(fields.get("Phase")).toBe(phase);
      expect(fields.get("Issue state")).toBe(job.issueState);
      expect(fields.get("Image")).toBe(job.sessionImage);
      expect(doc.querySelector("#drawer-context img")).toBeNull();
      expect(doc.querySelector("#drawer-context .mono")?.textContent).toBe(job.sessionImage);
      expect(fields.get("Issue")).toContain("ENG-1");
      expect(fields.get("Project")).toBe("ENG");
      expect(fields.get("Repository")).toBe("org/repo");
      expect(fields.get("Runner")).toContain("fly");
      expect(fields.get("Pull request")).toContain("#42");
    } finally { win.closeJobDrawer(); win.close(); }
  });

  it("retains grouped planning status on refresh, opens its dispatch and clears the association", async () => {
    const { win, doc } = mountDrawer({ ...BASE_JOB, dispatchNumber: 3 }, []);
    try {
      await win.openJobDrawer(1, 9, 'completed <img src=x> "quoted"');
      expect(doc.getElementById("drawer-context")?.textContent).toContain("Dispatch #3");
      expect(doc.getElementById("drawer-planning-job")?.textContent).toContain('completed <img src=x> "quoted"');
      expect(doc.querySelector("#drawer-context img")).toBeNull();
      await win.refreshJobDrawer(1, { background: true });
      expect(doc.getElementById("drawer-planning-job")).not.toBeNull();
      const api = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ job: { ...BASE_JOB, id: 9, phase: "planning" }, steps: [] }) }));
      win.api = api;
      (doc.getElementById("drawer-planning-job") as HTMLElement).click();
      await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/jobs/9/steps"));
      await vi.waitFor(() => expect(doc.getElementById("drawer-planning-job")).toBeNull());
      await win.openJobDrawer(1);
      expect(doc.getElementById("drawer-planning-job")).toBeNull();
      expect(doc.getElementById("drawer-context")?.textContent).not.toContain("undefined");
      expect(doc.getElementById("drawer-context")?.textContent).not.toContain("Issue state");
    } finally { win.closeJobDrawer(); win.close(); }
  });
});
