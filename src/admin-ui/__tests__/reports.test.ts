import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { helpersJs } from "../helpers.js";
import { reportsHtml, reportsScript } from "../pages/reports.js";
import type { FleetReport } from "../../report-card.js";
import { makeJob } from "../../__tests__/helpers/builders.js";

describe("reports page", () => {
  it("declares expected element ids", () => {
    expect(reportsHtml).toContain('<span id="reports-repo-count">');
    for (const id of [
      "reports-days",
      "reports-data-start",
      "reports-repo-count",
      "reports-fleet-body",
      "reports-fleet-empty",
      "reports-oneshot",
      "reports-eventual",
      "reports-escape",
      "reports-planning-body",
      "reports-runaways-body",
      "reports-runaways-empty",
      "reports-attr-body",
      "reports-attr-more",
      "reports-attr-count",
      "reports-attr-empty",
      "reports-attr-note",
    ]) {
      expect(reportsHtml).toContain(`id="${id}"`);
    }
  });

  it("shows the data start line below the total cost line, empty at first", () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>${reportsHtml}</body>`);
    const total = dom.window.document.getElementById("reports-total-cost")!;
    const start = dom.window.document.getElementById("reports-data-start")!;
    expect(start.previousElementSibling).toBe(total);
    expect(start.className).toBe("page-subtitle");
    expect(start.textContent).toBe("");
  });

  it("includes all five sections", () => {
    expect(reportsHtml).toContain("Fleet by repo");
    expect(reportsHtml).toContain("Outcomes");
    expect(reportsHtml).toContain("Planning A/B");
    expect(reportsHtml).toContain("Runaways");
  });

  it("names the outcome KPIs plainly and drops the two wrong texts", () => {
    expect(reportsHtml).toContain("Jobs approved at the first review");
    expect(reportsHtml).toContain("Merged pull requests that needed a human change after approval");
    expect(reportsHtml).not.toContain("Approved on first dispatch");
    expect(reportsHtml).not.toContain("Human edits after merge");
  });

  it("gives each card a plain subtitle", () => {
    for (const text of [
      "What the pipeline did in the period: jobs, results and cost, for each repo and each model.",
      "Each project sends its issues by turn to the first or the second row of models of a stage, with the share that the project sets. A moved issue did not run on the model of its group. It stays in the Issues count and is not in the other figures.",
      "Results of the jobs that write code",
      "Issues with at least one approved job",
      "Jobs of issues that had a planning job before, compared with jobs that had none",
      "Issues that are not merged and have 3 or more jobs, or 3 or more failures in a row",
      "The last agent call of each job",
      "&middot; One row for each repo of this orchestrator",
      "One row for each stage and model. The result columns have a value only for the implementation stage.",
    ]) {
      expect(reportsHtml).toContain(text);
    }
  });

  it("ends with a glossary card naming every word as the first cell of its row", () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>${reportsHtml}</body>`);
    const card = dom.window.document.getElementById("reports-glossary");
    expect(card).not.toBeNull();
    expect(card!.querySelector(".card-title")!.textContent).toBe("Words on this page");
    expect(Array.from(card!.querySelectorAll("thead th"), cell => cell.textContent)).toEqual(["Word", "Meaning"]);
    expect(card!.querySelectorAll("tbody tr")).toHaveLength(21);
    expect(Array.from(card!.querySelectorAll("tbody tr"), row => row.querySelector("td")!.textContent)).toEqual([
      "Job",
      "Completed, Failed",
      "Merged",
      "Stage",
      "Call",
      "Tokens in",
      "Tokens out",
      "Estimate",
      "Pass",
      "One-shot",
      "Approved",
      "Eventual",
      "Stopped jobs",
      "Avg duration",
      "Escape rate",
      "Group (first, second)",
      "Moved issues",
      "Planned, Unplanned",
      "Runaway",
      "Usage",
      "Period",
    ]);
    expect(Array.from(card!.querySelectorAll("tbody tr"), row => row.querySelectorAll("td")[1]!.textContent)).toEqual([
      "One run that the orchestrator started: a plan, a build, a review fix, or a knowledge graph refresh.",
      "Completed: the job finished its work. Failed: the job failed, or its pull request was not approved. A job that timed out or did not start is in neither column.",
      "Issues whose pull request was merged and that the orchestrator then set to Done.",
      "Planning writes the plan. Implementation writes the code. Review checks the code.",
      "One start of the AI agent for one task. One call can contain many model requests.",
      "The tokens sent to the model, cache tokens included.",
      "The tokens that the model wrote.",
      "A cost calculated from the price list, for calls that reported no cost. A cost cell shows the total, then the estimate part of it.",
      "One cycle of implement and review inside a job.",
      "The share of jobs that the review approved at the first pass. A job with no known first result is not counted.",
      "The share of jobs whose last review in the run approved the change. It is not a GitHub approval and not a merge.",
      "The share of issues with at least one approved job.",
      "Jobs that ended with no result: timed out, cancelled, or no report.",
      "The average time from the start of a job to its end. It includes the wait for a machine.",
      "The share of merged pull requests that needed a human commit or a blocking review finding after the AI review approved them.",
      "The first or the second row of models of a stage in the project settings. Issues go to the two groups by turn, with the share that the project sets.",
      "Issues that did not run on the model of their group. Their jobs are not in the figures of the group.",
      "A job is planned when its issue had a planning job before it.",
      "An issue that is not merged and has 3 or more jobs, or whose last 3 or more jobs failed or timed out.",
      "Complete: both token counts are known. Partial: one is known. Unavailable: none is known.",
      "The orchestrator keeps each job for 30 days, and at least the newest 500 jobs. A period longer than 30 days can have less data than its name says. The line at the top shows where the data starts.",
    ]);
    const body = dom.window.document.querySelector(".page-body")!;
    expect(body.lastElementChild!.id).toBe("reports-glossary");
  });

  it("puts each card subtitle below its title in one wrapper", () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>${reportsHtml}</body>`);
    const headers = Array.from(dom.window.document.querySelectorAll(".card-header")).filter(h =>
      h.querySelector(".card-subtitle"),
    );
    expect(headers).toHaveLength(7);
    for (const header of headers) {
      expect(header.children).toHaveLength(1);
      const wrapper = header.firstElementChild!;
      expect(wrapper.tagName).toBe("DIV");
      expect(wrapper.hasAttribute("class")).toBe(false);
      expect(wrapper.querySelector(":scope > .card-title")).not.toBeNull();
      expect(wrapper.querySelector(":scope > .card-subtitle")).not.toBeNull();
    }
  });

  it("has a days selector with 7, 30, and 90 options", () => {
    expect(reportsHtml).toContain('value="7"');
    expect(reportsHtml).toContain('value="30"');
    expect(reportsHtml).toContain('value="90"');
  });

  it("registers the 'reports' route and exposes loadReports on window", () => {
    expect(reportsScript).toContain("window.registerPage('reports'");
    expect(reportsScript).toContain("window.loadReports = loadReports");
  });

  it("reads the fleet report through the get_fleet_report tool", () => {
    expect(reportsScript).toContain("/api/tools/get_fleet_report");
    expect(reportsScript).not.toContain("/api/report");
  });

  it("runaways link to the runners page", () => {
    expect(reportsScript).toContain('href="#runners"');
  });

  it("uses window.api/window.esc only (no bare api/esc calls)", () => {
    const stripped = reportsScript
      .replace(/window\.api\(/g, "")
      .replace(/window\.esc\(/g, "");
    expect(stripped).not.toMatch(/\bapi\(/);
    expect(stripped).not.toMatch(/\besc\(/);
  });

  it("uses const/let, not var", () => {
    expect(reportsScript).not.toMatch(/\bvar\s+\w/);
  });
});

// ---- Render tests ----

const emptySizePart = {
  issues: 0, jobs: 0, approvedJobs: 0, approvedPct: null, oneShotPct: null,
  avgPasses: null, costUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0,
  tierUnknownCalls: 0,
};
const emptyBySize = {
  small: emptySizePart, medium: emptySizePart, large: emptySizePart, unknown: emptySizePart,
};
type SelectionResults = FleetReport["abTest"][number]["first"]["selections"][number]["results"];

// A selection's own figures, shown in its model row.
function selectionResults(overrides: Partial<SelectionResults> = {}): SelectionResults {
  return {
    issues: 0, stageJobs: 0, stageAvgDurationMs: null, jobs: 0, oneShotPct: null,
    approvedJobs: 0, approvedPct: null, avgPasses: null, avgDurationMs: null,
    stoppedJobs: 0, costUsd: null, estimatedCostUsd: null, tokensIn: null, tokensOut: null,
    ...overrides,
  };
}

const baseReport: FleetReport = {
  byModel: [],
  byProvider: [],
  abTest: [],
  byRepo: [
    { repo: "org/repo-a", jobs: 10, issues: 8, completed: 7, failed: 2, merged: 5, avgPasses: 1.5, costUsd: 12.34, estimatedCostUsd: null },
  ],
  oneShotPct: 0.6,
  eventualPct: 0.8,
  planning: {
    planned: { jobs: 4, oneShotPct: 0.75, avgPasses: 1.25, avgCostUsd: 2.5, mergedPct: 0.5 },
    unplanned: { jobs: 6, oneShotPct: 0.5, avgPasses: 1.67, avgCostUsd: 3.1, mergedPct: 0.33 },
  },
  escapeRate: 0.05,
  runaways: [{ issueIdentifier: "AII-99", repo: "org/repo-a", dispatches: 4, consecutiveFailures: 3 }],
  dataStartsAt: null,
};

function mountPage(report: FleetReport, jobs: unknown[] = []): { win: Record<string, unknown> & { loadReports: () => Promise<void> }; doc: Document } {
  const dom = new JSDOM(`<!DOCTYPE html><body>${reportsHtml}</body>`, { runScripts: "dangerously" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win = dom.window as any as Record<string, unknown> & { loadReports: () => Promise<void> };
  // The tool route answers the MCP envelope; build it at call time so a test that
  // changes `report` after mounting still sees its own data.
  win["api"] = async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => (url.startsWith("/api/log") ? jobs : { content: [{ type: "text", text: JSON.stringify(report) }], isError: false }),
  });
  win["registerPage"] = () => {};
  // The page formats durations with the shared helper, so mount the real helpers script
  // ahead of the page, as the admin page does, rather than stubbing esc/escAttr.
  const helpers = dom.window.document.createElement("script");
  helpers.textContent = helpersJs;
  dom.window.document.head.appendChild(helpers);
  const script = dom.window.document.createElement("script");
  script.textContent = reportsScript;
  dom.window.document.head.appendChild(script);
  return { win, doc: dom.window.document };
}

describe("reports page render", () => {
  it("populates the fleet table with repo rows", async () => {
    const { win, doc } = mountPage(baseReport);
    await win.loadReports();
    const fleetBody = doc.getElementById("reports-fleet-body")!;
    expect(fleetBody.children.length).toBe(1);
    expect(fleetBody.textContent).toContain("org/repo-a");
    expect(fleetBody.textContent).toContain("1.5");
    expect(fleetBody.textContent).toContain("$12.34");
    expect(doc.getElementById("reports-fleet-empty")!.classList.contains("hidden")).toBe(true);
    expect(doc.getElementById("reports-repo-count")!.textContent).toBe("(1 repo)");
  });

  it("keeps the repo count plural for two repos", async () => {
    const report: FleetReport = {
      ...baseReport,
      byRepo: [
        baseReport.byRepo[0]!,
        { repo: "org/repo-b", jobs: 2, issues: 2, completed: 1, failed: 1, merged: 1, avgPasses: 1, costUsd: 1.5, estimatedCostUsd: null },
      ],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    expect(doc.getElementById("reports-repo-count")!.textContent).toBe("(2 repos)");
  });

  it("fills the outcome KPI spans", async () => {
    const { win, doc } = mountPage(baseReport);
    await win.loadReports();
    expect(doc.getElementById("reports-oneshot")!.textContent).toBe("60.0%");
    expect(doc.getElementById("reports-eventual")!.textContent).toBe("80.0%");
    expect(doc.getElementById("reports-escape")!.textContent).toBe("5.0%");
  });

  it("renders both planning cohort rows", async () => {
    const { win, doc } = mountPage(baseReport);
    await win.loadReports();
    const planningBody = doc.getElementById("reports-planning-body")!;
    expect(planningBody.children.length).toBe(2);
    expect(planningBody.textContent).toContain("Planned");
    expect(planningBody.textContent).toContain("Unplanned");
  });

  it("populates the runaways table and hides the empty notice", async () => {
    const { win, doc } = mountPage(baseReport);
    await win.loadReports();
    const runaBody = doc.getElementById("reports-runaways-body")!;
    expect(runaBody.children.length).toBe(1);
    expect(runaBody.textContent).toContain("AII-99");
    expect(doc.getElementById("reports-runaways-empty")!.classList.contains("hidden")).toBe(true);
  });

  it("shows em dash for null escapeRate", async () => {
    const { win, doc } = mountPage({ ...baseReport, escapeRate: null });
    await win.loadReports();
    expect(doc.getElementById("reports-escape")!.textContent).toBe("\u2014");
  });

  it("shows the fleet empty notice when byRepo is empty", async () => {
    const { win, doc } = mountPage({ ...baseReport, byRepo: [] });
    await win.loadReports();
    expect(doc.getElementById("reports-fleet-body")!.innerHTML).toBe("");
    expect(doc.getElementById("reports-fleet-empty")!.classList.contains("hidden")).toBe(false);
    expect(doc.getElementById("reports-repo-count")!.textContent).toBe("(0 repos)");
  });

  it("shows the runaways empty notice when runaways is empty", async () => {
    const { win, doc } = mountPage({ ...baseReport, runaways: [] });
    await win.loadReports();
    expect(doc.getElementById("reports-runaways-body")!.innerHTML).toBe("");
    expect(doc.getElementById("reports-runaways-empty")!.classList.contains("hidden")).toBe(false);
  });

  describe("agent attribution", () => {
    const usage = { availability: "complete", tokensIn: 1, tokensOut: 2, costUsd: 0, costStatus: "reported" };
    const attr = (o: Record<string, unknown>) => ({
      version: 1, invocationId: "i", snapshotId: "s", stage: "implementation", agent: "codex", provider: "openai",
      model: "m1", profileId: "p1", authMode: "openai-api-key", limit: null, outcome: "success", usage, ...o,
    });
    // A row as GET /api/log sends it (listLog's Job), carrying the attribution under test as the wire's JSON. mapRows
    // (src/log.ts) reads the attribution by the row's dispatch id and always sets the key, null for a legacy row.
    const job = (id: string, attribution: unknown, dispatchId: string | null = attribution === null ? null : `dispatch-${id}`) =>
      ({ ...makeJob({ issueId: id, issueIdentifier: id, teamKey: "A", dispatchId }), attribution });
    const render = async (jobs: unknown[]) => {
      const { win, doc } = mountPage(baseReport, jobs);
      await win.loadReports();
      return doc.getElementById("reports-attr-body")!;
    };

    it("keeps mixed stages and profiles distinguishable", async () => {
      const body = await render([
        job("A-1", attr({ stage: "planning", agent: "claude", provider: "anthropic", model: "mA", profileId: "pA", authMode: "anthropic-api-key" })),
        job("A-2", attr({ stage: "review", model: "mB", profileId: "pB", authMode: "codex-subscription", usage: { ...usage, availability: "unavailable", costUsd: null, costStatus: "unavailable" } })),
      ]);
      expect(body.children.length).toBe(2);
      expect(body.children[0].textContent).toContain("planning");
      expect(body.children[0].textContent).toContain("claude/anthropic/mA");
      expect(body.children[0].textContent).toContain("pA");
      expect(body.children[1].textContent).toContain("review");
      expect(body.children[1].textContent).toContain("codex/openai/mB");
      expect(body.children[1].textContent).toContain("codex-subscription");
    });

    it("never shows unavailable cost as zero, and labels partial cost", async () => {
      const body = await render([
        job("A-1", attr({ usage: { ...usage, availability: "unavailable", costUsd: null, costStatus: "unavailable" } })),
        job("A-2", attr({ usage: { ...usage, availability: "partial", costUsd: 1.5 } })),
        job("A-3", attr({ usage: null })),
        job("A-4", attr({})),
      ]);
      expect(body.children[0].textContent).toContain("unavailable");
      expect(body.children[0].textContent).not.toContain("$0.00");
      expect(body.children[1].textContent).toContain("partial cost");
      expect(body.children[2].textContent).toContain("usage unavailable");
      expect(body.children[3].textContent).toContain("$0.00");
    });

    it("shows outcome and actual limit for failures", async () => {
      const body = await render([
        job("A-1", attr({ outcome: "error", limit: { kind: "timeout_ms", value: 5000 } })),
        job("A-2", attr({ outcome: "max_turns", limit: { kind: "max_turns", value: 7 } })),
      ]);
      expect(body.children[0].textContent).toContain("error");
      expect(body.children[0].textContent).toContain("5s timeout");
      expect(body.children[1].textContent).toContain("7 max turns");
    });

    it("renders legacy rows with an explicit marker", async () => {
      // Both legacy shapes: a row from before dispatch ids, and a dispatch with no attribution recorded.
      const body = await render([job("A-1", null), job("A-2", null, "dispatch-A-2")]);
      expect(body.children.length).toBe(2);
      expect(body.children[0].textContent).toContain("No attribution (legacy)");
      expect(body.children[1].textContent).toContain("No attribution (legacy)");
      expect(body.children[0].textContent).not.toContain("$");
    });

    it("escapes external labels", async () => {
      const body = await render([job("A-1", attr({ model: "<img src=x onerror=alert(1)>", profileId: "<b>x</b>" }))]);
      expect(body.querySelector("img")).toBeNull();
      expect(body.querySelector("b")).toBeNull();
      expect(body.textContent).toContain("<img src=x onerror=alert(1)>");
    });

    it("shows a note when the job read is refused", async () => {
      const { win, doc } = mountPage(baseReport);
      const api = win["api"] as (u: string) => Promise<unknown>;
      win["api"] = async (u: string) => (u.startsWith("/api/log") ? { ok: false, status: 403, json: async () => ({}) } : api(u));
      await win.loadReports();
      expect(doc.getElementById("reports-attr-note")!.textContent).toContain("403");
    });

    it("shows the job count and hides the empty notice once a refused read follows an empty one", async () => {
      const { win, doc } = mountPage(baseReport, []);
      await win.loadReports();
      const empty = doc.getElementById("reports-attr-empty")!;
      expect(empty.classList.contains("hidden")).toBe(false);
      expect(doc.getElementById("reports-attr-count")!.textContent).toBe("(0 jobs)");
      const api = win["api"] as (u: string) => Promise<unknown>;
      win["api"] = async (u: string) => (u.startsWith("/api/log") ? { ok: false, status: 403, json: async () => ({}) } : api(u));
      await win.loadReports();
      expect(empty.classList.contains("hidden")).toBe(true);
      expect(doc.getElementById("reports-attr-note")!.classList.contains("hidden")).toBe(false);
    });

    it("shows the job count for a populated read", async () => {
      const { win, doc } = mountPage(baseReport, [job("A-1", attr({})), job("A-2", attr({}))]);
      await win.loadReports();
      expect(doc.getElementById("reports-attr-count")!.textContent).toBe("(2 jobs)");
    });

    it("writes a singular noun for a single job", async () => {
      const { win, doc } = mountPage(baseReport, [job("A-1", attr({}))]);
      await win.loadReports();
      expect(doc.getElementById("reports-attr-count")!.textContent).toBe("(1 job)");
    });

    // Jobs arrive newest first from GET /api/log; A-1 is the first, A-25 the last.
    const jobsById = (count: number) => Array.from({ length: count }, (_, i) => job("A-" + (i + 1), attr({})));
    const firstCells = (body: Element) => Array.from(body.children, row => row.querySelector("td")!.textContent);

    it("puts the show-all button below the attribution table, hidden at first", () => {
      const dom = new JSDOM(`<!DOCTYPE html><body>${reportsHtml}</body>`);
      const more = dom.window.document.getElementById("reports-attr-more")!;
      expect(more.tagName).toBe("BUTTON");
      expect(more.className).toBe("btn btn-sm hidden");
      expect(more.getAttribute("style")).toBe("margin:12px");
      expect(more.previousElementSibling!.tagName).toBe("TABLE");
      expect(more.nextElementSibling!.id).toBe("reports-attr-empty");
    });

    it("shows the newest 20 jobs and a button that adds the rest", async () => {
      const jobs = jobsById(25);
      const { win, doc } = mountPage(baseReport, jobs);
      await win.loadReports();
      const body = doc.getElementById("reports-attr-body")!;
      const more = doc.getElementById("reports-attr-more")!;
      expect(body.children.length).toBe(20);
      expect(firstCells(body)).toEqual(jobs.slice(0, 20).map(j => j.issueIdentifier));
      expect(more.classList.contains("hidden")).toBe(false);
      expect(more.textContent).toBe("Show all 25 jobs");
      expect(doc.getElementById("reports-attr-count")!.textContent).toBe("(25 jobs)");

      more.click();
      expect(body.children.length).toBe(25);
      expect(firstCells(body)).toEqual(jobs.map(j => j.issueIdentifier));
      expect(more.classList.contains("hidden")).toBe(true);
    });

    it("keeps the button hidden at exactly 20 jobs", async () => {
      const { win, doc } = mountPage(baseReport, jobsById(20));
      await win.loadReports();
      expect(doc.getElementById("reports-attr-body")!.children.length).toBe(20);
      expect(doc.getElementById("reports-attr-more")!.classList.contains("hidden")).toBe(true);
      expect(doc.getElementById("reports-attr-count")!.textContent).toBe("(20 jobs)");
    });

    it("shows the first rows again on a new read and does not stack the click handler", async () => {
      const jobs = jobsById(25);
      const { win, doc } = mountPage(baseReport, jobs);
      await win.loadReports();
      const body = doc.getElementById("reports-attr-body")!;
      const more = doc.getElementById("reports-attr-more")!;
      more.click();
      expect(body.children.length).toBe(25);

      await win.loadReports();
      expect(body.children.length).toBe(20);
      expect(firstCells(body)).toEqual(jobs.slice(0, 20).map(j => j.issueIdentifier));
      expect(more.classList.contains("hidden")).toBe(false);
      expect(more.textContent).toBe("Show all 25 jobs");

      more.click();
      expect(body.children.length).toBe(25);
      expect(more.classList.contains("hidden")).toBe(true);
    });

    it("hides the button when a read fails after a good one", async () => {
      const jobs = jobsById(25);
      const refused = mountPage(baseReport, jobs);
      await refused.win.loadReports();
      const refusedMore = refused.doc.getElementById("reports-attr-more")!;
      expect(refusedMore.classList.contains("hidden")).toBe(false);
      const api = refused.win["api"] as (u: string) => Promise<unknown>;
      refused.win["api"] = async (u: string) =>
        (u.startsWith("/api/log") ? { ok: false, status: 403, json: async () => ({}) } : api(u));
      await refused.win.loadReports();
      expect(refusedMore.classList.contains("hidden")).toBe(true);
      expect(refused.doc.getElementById("reports-attr-body")!.children.length).toBe(0);

      const thrown = mountPage(baseReport, jobs);
      await thrown.win.loadReports();
      const thrownMore = thrown.doc.getElementById("reports-attr-more")!;
      expect(thrownMore.classList.contains("hidden")).toBe(false);
      const thrownApi = thrown.win["api"] as (u: string) => Promise<unknown>;
      thrown.win["api"] = async (u: string) => {
        if (u.startsWith("/api/log")) throw new Error("network down");
        return thrownApi(u);
      };
      await thrown.win.loadReports();
      expect(thrownMore.classList.contains("hidden")).toBe(true);
      expect(thrown.doc.getElementById("reports-attr-body")!.children.length).toBe(0);
    });
  });

  it("renders model columns safely and tolerates older reports", async () => {
    const report = { ...baseReport, byModel: [{ stage: "implementation", agent: "codex", provider: "<provider>", model: "model<x>", calls: 2, failedCalls: 1, timedOutCalls: 0, tokensIn: 10, tokensOut: null, costUsd: 0, estimatedCostUsd: 99, listPriceCostUsd: 1, listPriceMissingCalls: 0, tierUnknownCalls: 0, jobs: 1, oneShotPct: 1, approvedJobs: 1, approvedPct: 0.5, avgPasses: 1, avgDurationMs: 50, stoppedJobs: 0 }] };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const row = doc.querySelector("#reports-model-body tr")!;
    expect(row.querySelectorAll("td").length).toBe(17);
    expect(Array.from(doc.querySelectorAll("#reports-model-body")[0]!.previousElementSibling!.querySelectorAll("th")).slice(11, 15).map(cell => cell.textContent)).toEqual(["One-shot", "Approved jobs", "Approved", "Avg passes"]);
    expect(Array.from(row.querySelectorAll("td")).slice(11, 15).map(cell => cell.textContent)).toEqual(["100.0%", "1", "50.0%", "1.0"]);
    expect(row.textContent).toContain("<provider>model<x>");
    expect(row.querySelector("provider")).toBeNull();
    expect(row.textContent).toContain("$99.00 estimate");
    const nullableReport: FleetReport = { ...report, byModel: [{ ...report.byModel[0]!, approvedJobs: null, approvedPct: null }] };
    const nullable = mountPage(nullableReport);
    await nullable.win.loadReports();
    expect(Array.from(nullable.doc.querySelectorAll("#reports-model-body td")).slice(12, 14).map(cell => cell.textContent)).toEqual(["—", "—"]);
    delete (report as Partial<FleetReport>).byModel;
    await win.loadReports();
    expect(doc.querySelectorAll("#reports-model-body tr").length).toBe(0);
  });

  const model = (over: Partial<FleetReport["byModel"][number]>): FleetReport["byModel"][number] => ({
    stage: "implementation", agent: "codex", provider: "openai", model: "m", calls: 1,
    failedCalls: 0, timedOutCalls: 0, tokensIn: null, tokensOut: null, costUsd: null,
    estimatedCostUsd: null, listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0,
    jobs: 0, oneShotPct: null, approvedJobs: null, approvedPct: null, avgPasses: null,
    avgDurationMs: null, stoppedJobs: null, ...over,
  });

  it("shows one total cost and formats each cost with its estimate", async () => {
    const report: FleetReport = {
      ...baseReport,
      byModel: [
        model({ costUsd: null, estimatedCostUsd: null }),
        model({ costUsd: 12.34, estimatedCostUsd: null }),
        model({ costUsd: 0, estimatedCostUsd: null }),
        model({ costUsd: null, estimatedCostUsd: 4.5 }),
        model({ costUsd: 12.34, estimatedCostUsd: 4.5 }),
      ],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const cells = Array.from(
      doc.querySelectorAll("#reports-model-body tr"),
      (row) => row.querySelectorAll("td")[9]!.textContent,
    );
    expect(cells).toEqual(["—", "$12.34", "$0.00", "$4.50 estimate", "$16.84 ($4.50 estimate)"]);
    expect(doc.getElementById("reports-total-cost")!.textContent).toBe("Total cost, last 30 days: $33.68 (includes $9.00 estimate)");
  });

  it("shows model durations as time text and token counts as short numbers", async () => {
    const report: FleetReport = {
      ...baseReport,
      byModel: [model({ avgDurationMs: 750000, tokensIn: 668791907, tokensOut: 150288 })],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const cells = Array.from(doc.querySelectorAll("#reports-model-body td"), cell => cell.textContent);
    expect(cells[7]).toBe("668.8M");
    expect(cells[8]).toBe("150.3K");
    expect(cells[15]).toBe("12m 30s");
    const row = doc.querySelector("#reports-model-body tr")!;
    expect(row.textContent).not.toContain("750000");
    expect(row.textContent).not.toContain("668791907");
  });

  it("shortens token counts and rolls a rounded unit up to the next one", async () => {
    const counts: Array<number | null> = [null, 850, 10, 999949, 999999, 999999999, 1200000000];
    const report: FleetReport = { ...baseReport, byModel: counts.map(tokensIn => model({ tokensIn })) };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const cells = Array.from(
      doc.querySelectorAll("#reports-model-body tr"),
      row => row.querySelectorAll("td")[7]!.textContent,
    );
    expect(cells).toEqual(["—", "850", "10", "999.9K", "1.0M", "1.0B", "1.2B"]);
  });

  it("shows A/B stage durations as time text and keeps absent ones as the em dash", async () => {
    const report: FleetReport = {
      ...baseReport,
      abTest: [
        { projectKey: "p", stage: "planning",
          first: abGroup({ stageAvgDurationMs: 90000 }),
          second: abGroup({ stageAvgDurationMs: null }) },
      ],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const rows = doc.querySelectorAll("#reports-ab-test-body tr:has(td)");
    const stageCells = (row: Element) =>
      Array.from(row.querySelectorAll("td"), cell => cell.textContent).slice(0, 2);
    expect(stageCells(rows[0]!)).toEqual(["0", "1m 30s"]);
    expect(stageCells(rows[1]!)).toEqual(["0", "—"]);
    expect(rows[1]!.textContent).not.toContain("NaN");
  });

  it("shows A/B result durations as time text and token counts as short numbers", async () => {
    const report: FleetReport = {
      ...baseReport,
      abTest: [
        { projectKey: "p", stage: "implementation",
          first: abGroup({ avgDurationMs: 750000, tokensIn: 668791907, tokensOut: 150288 }),
          second: abGroup({ avgDurationMs: null }) },
      ],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const rows = doc.querySelectorAll("#reports-ab-test-body tr:has(td)");
    const cells = (row: Element) => Array.from(row.querySelectorAll("td"), cell => cell.textContent);
    expect(cells(rows[0]!)[11]).toBe("12m 30s");
    expect(cells(rows[0]!)[14]).toBe("668.8M");
    expect(cells(rows[0]!)[15]).toBe("150.3K");
    expect(cells(rows[1]!)[11]).toBe("—");
    expect(rows[0]!.textContent).not.toContain("750000");
    expect(rows[0]!.textContent).not.toContain("668791907");
  });

  it("labels the duration columns without a unit", async () => {
    const report: FleetReport = {
      ...baseReport,
      abTest: [{ projectKey: "p", stage: "implementation", first: abGroup(), second: abGroup() }],
    };
    const { win, doc } = mountPage(report);
    await win.loadReports();
    const modelHeaders = Array.from(
      doc.querySelectorAll("#reports-model-body")[0]!.previousElementSibling!.querySelectorAll("th"),
      cell => cell.textContent,
    );
    expect(modelHeaders).toContain("Avg duration");
    expect(modelHeaders.some(header => header.includes("(ms)"))).toBe(false);
    const abHeaders = Array.from(
      doc.querySelectorAll("#reports-ab-test-body th[scope=\"col\"]"),
      cell => cell.textContent,
    );
    expect(abHeaders).toContain("Avg duration");
    expect(abHeaders.some(header => header.includes("(ms)"))).toBe(false);
  });

  it("starts and stays at the em dash when the read fails or the report has no cost", async () => {
    const fresh = mountPage(baseReport);
    expect(fresh.doc.getElementById("reports-total-cost")!.textContent).toBe("—");

    const noData = mountPage({ ...baseReport, byModel: [] });
    await noData.win.loadReports();
    expect(noData.doc.getElementById("reports-total-cost")!.textContent).toBe("Total cost, last 30 days: —");

    const withCost: FleetReport = { ...baseReport, byModel: [model({ costUsd: 1 })] };
    const answers = [
      { ok: false, status: 503, json: async () => ({}) },
      { ok: true, status: 200, json: async () => ({ isError: true, content: [] }) },
      { ok: true, status: 200, json: async () => ({ isError: false, content: [{ type: "text", text: "not json" }] }) },
    ];
    for (const answer of answers) {
      const { win, doc } = mountPage(withCost);
      await win.loadReports();
      expect(doc.getElementById("reports-total-cost")!.textContent).toBe("Total cost, last 30 days: $1.00");
      win["api"] = async (url: string) => (url.startsWith("/api/log") ? { ok: true, status: 200, json: async () => [] } : answer);
      await win.loadReports();
      expect(doc.getElementById("reports-total-cost")!.textContent).toBe("—");
    }
  });

  describe("data start line", () => {
    it("shows the date where the data of the period starts", async () => {
      const { win, doc } = mountPage({ ...baseReport, dataStartsAt: Date.UTC(2026, 11, 12, 15, 0, 0) });
      await win.loadReports();
      expect(doc.getElementById("reports-data-start")!.textContent).toBe("Data in this period starts on 2026-12-12 (UTC).");
    });

    it("stays empty for a null start and for a report without the field", async () => {
      const nullStart = mountPage({ ...baseReport, dataStartsAt: null });
      await nullStart.win.loadReports();
      expect(nullStart.doc.getElementById("reports-data-start")!.textContent).toBe("");

      const withoutField = { ...baseReport } as Partial<FleetReport>;
      delete withoutField.dataStartsAt;
      const legacy = mountPage(withoutField as FleetReport);
      await legacy.win.loadReports();
      expect(legacy.doc.getElementById("reports-data-start")!.textContent).toBe("");
    });

    it("clears the line when a failed read follows a good one", async () => {
      const withStart: FleetReport = { ...baseReport, dataStartsAt: Date.UTC(2026, 11, 12, 15, 0, 0) };
      const answers = [
        { ok: false, status: 503, json: async () => ({}) },
        { ok: true, status: 200, json: async () => ({ isError: true, content: [] }) },
        { ok: true, status: 200, json: async () => ({ isError: false, content: [{ type: "text", text: "not json" }] }) },
      ];
      for (const answer of answers) {
        const { win, doc } = mountPage(withStart);
        await win.loadReports();
        expect(doc.getElementById("reports-data-start")!.textContent).toBe("Data in this period starts on 2026-12-12 (UTC).");
        win["api"] = async (url: string) => (url.startsWith("/api/log") ? { ok: true, status: 200, json: async () => [] } : answer);
        await win.loadReports();
        expect(doc.getElementById("reports-data-start")!.textContent).toBe("");
      }
    });
  });
});


it("renders adjacent escaped A/B groups and clears the section on refresh", async () => {
  const group = { provider: "<provider>", model: "<model>", selections: [], issues: 4, movedIssues: 1,
    byKind: [], bySize: emptyBySize, cacheReadTokens: null, cacheCreationTokens: null, stageJobs: 7, stageAvgDurationMs: 42, jobs: 3, oneShotPct: 1, approvedJobs: 3, approvedPct: 1, avgPasses: 1,
    avgDurationMs: 100, stoppedJobs: 0, costUsd: 2, estimatedCostUsd: null,
    listPriceCostUsd: 2, listPriceMissingCalls: 0, tierUnknownCalls: 0, tokensIn: 10, tokensOut: 2 };
  const report: FleetReport = { ...baseReport, abTest: [{ projectKey: "<project>", stage: "planning", first: group, second: group }] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = doc.querySelectorAll('#reports-ab-test-body tr:has(td)');
  expect(rows).toHaveLength(2);
  expect(doc.querySelector("#reports-ab-test-body h4")!.textContent).toBe("<project> — planning");
  expect(doc.querySelector("#reports-ab-test-body p")!.textContent).toContain("implementation results of the issues of each group");
  const heading = doc.querySelector('#reports-ab-test-body th')!;
  expect(heading.getAttribute('colspan')).toBe('18');
  const columns = Array.from(doc.querySelectorAll('#reports-ab-test-body th[scope="col"]'), cell => cell.textContent);
  expect(columns).toHaveLength(18);
  expect(columns.slice(0, 2)).toEqual(['Planning jobs', 'Planning avg time']);
  expect(columns).not.toContain('Estimated cost (USD)');
  for (const row of rows) {
    const cells = row.querySelectorAll('td');
    expect(cells).toHaveLength(18);
    expect(Array.from(cells).slice(0, 2).map(cell => cell.textContent)).toEqual(['7', '0s']);
    expect(Array.from(cells).slice(15).map(cell => cell.textContent)).toEqual(['$2.00', '10', '2']);
  }
  expect(rows[0]!.textContent).toContain('<project>first<provider><model>41');
  expect(rows[1]!.textContent).toContain('<project>second');
  expect(rows[0]!.querySelector('provider')).toBeNull();
  expect(doc.getElementById('reports-ab-test')!.classList.contains('hidden')).toBe(false);
  report.abTest[0]!.stage = "implementation";
  await win.loadReports();
  expect(doc.querySelector("#reports-ab-test-body h4")!.textContent).toContain("implementation");
  expect(doc.querySelector("#reports-ab-test-body p")).toBeNull();
  const implColumns = Array.from(doc.querySelectorAll('#reports-ab-test-body th[scope="col"]'), cell => cell.textContent);
  expect(implColumns).toHaveLength(16);
  expect(implColumns).not.toContain('Stage jobs');
  expect(implColumns).not.toContain('Stage avg duration (ms)');
  expect(implColumns.slice(0, 2)).toEqual(['Project', 'Group']);
  const implRow = doc.querySelector('#reports-ab-test-body tr:has(td)')!;
  // An implementation entry keeps its earlier presentation: no stage-named cells.
  expect(implRow.querySelectorAll('td')).toHaveLength(16);
  report.abTest[0]!.stage = "review";
  await win.loadReports();
  expect(doc.querySelector("#reports-ab-test-body h4")!.textContent).toBe("<project> — review");
  expect(doc.querySelector("#reports-ab-test-body p")!.textContent).toBe("Result columns are the implementation results of the issues of each group; usage and cost come from review calls.");
  expect(doc.querySelector("#reports-ab-test-body th")!.getAttribute("colspan")).toBe("16");
  const reviewColumns = Array.from(doc.querySelectorAll('#reports-ab-test-body th[scope="col"]'), cell => cell.textContent);
  expect(reviewColumns).toHaveLength(16);
  expect(reviewColumns).not.toContain("Review jobs");
  expect(reviewColumns).not.toContain("Review avg time");
  for (const row of doc.querySelectorAll('#reports-ab-test-body tr:has(td)')) expect(row.querySelectorAll('td')).toHaveLength(16);
  report.abTest = [];
  await win.loadReports();
  expect(doc.querySelectorAll('#reports-ab-test-body tr')).toHaveLength(0);
  expect(doc.getElementById('reports-ab-test')!.classList.contains('hidden')).toBe(true);
});

it("names the stage in planning values and shows absent ones as em dashes", async () => {
  const group = { provider: null, model: null, selections: [], issues: 0, movedIssues: 0,
    byKind: [], bySize: emptyBySize, cacheReadTokens: null, cacheCreationTokens: null, stageJobs: 0, stageAvgDurationMs: null, jobs: 0, oneShotPct: null, approvedJobs: 0, approvedPct: null,
    avgPasses: null, avgDurationMs: null, stoppedJobs: 0, costUsd: null, estimatedCostUsd: null,
    listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0, tokensIn: null, tokensOut: null };
  const odd = { projectKey: "<p>", stage: "planning" as FleetReport["abTest"][number]["stage"],
    first: { ...group, stageJobs: 3, stageAvgDurationMs: 0 },
    // An older or partial report may omit the values; the page shows its absent marker.
    second: { ...group, stageJobs: null as unknown as number } };
  const impl = { projectKey: "p", stage: "implementation" as const, first: { ...group, stageJobs: 1 }, second: group };
  const report: FleetReport = { ...baseReport, abTest: [odd, impl] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const columnRows = doc.querySelectorAll('#reports-ab-test-body tr:has(th[scope="col"])');
  expect(columnRows).toHaveLength(2);
  const oddColumns = Array.from(columnRows[0]!.querySelectorAll("th"), cell => cell.textContent);
  expect(oddColumns.slice(0, 2)).toEqual(["Planning jobs", "Planning avg time"]);
  expect(columnRows[0]!.querySelector("plan")).toBeNull();
  const oddRows = doc.querySelectorAll('#reports-ab-test-body tr:has(td)');
  expect(Array.from(oddRows[0]!.querySelectorAll("td")).slice(0, 2).map(cell => cell.textContent)).toEqual(["3", "0s"]);
  expect(Array.from(oddRows[1]!.querySelectorAll("td")).slice(0, 2).map(cell => cell.textContent)).toEqual(["\u2014", "\u2014"]);
  // The implementation entry keeps its earlier labels, and its rows stay aligned with them.
  const implColumns = Array.from(columnRows[1]!.querySelectorAll("th"), cell => cell.textContent);
  expect(implColumns).toHaveLength(16);
  expect(implColumns.slice(0, 2)).toEqual(["Project", "Group"]);
  expect(Array.from(oddRows[2]!.querySelectorAll("td")).slice(0, 2).map(cell => cell.textContent)).toEqual(["p", "first"]);
  // Each entry's rows align with its own header: planning has 18 columns, implementation 16.
  for (const row of Array.from(oddRows).slice(0, 2)) expect(row.querySelectorAll("td")).toHaveLength(18);
  for (const row of Array.from(oddRows).slice(2)) expect(row.querySelectorAll("td")).toHaveLength(16);
  expect(columnRows[0]!.querySelectorAll("th")).toHaveLength(18);
  expect(columnRows[1]!.querySelectorAll("th")).toHaveLength(16);
  // The implementation heading spans its 16 columns.
  expect(columnRows[1]!.previousElementSibling!.querySelector("th")!.getAttribute("colspan")).toBe("16");
});

it("names each model of a changed group with its job count and notices it once", async () => {
  const empty = { provider: null, model: null, selections: [] as FleetReport["abTest"][number]["first"]["selections"],
    issues: 0, movedIssues: 0, byKind: [], bySize: emptyBySize, cacheReadTokens: null, cacheCreationTokens: null,
    stageJobs: 0, stageAvgDurationMs: null, jobs: 0, oneShotPct: null, approvedJobs: 0, approvedPct: null,
    avgPasses: null, avgDurationMs: null, stoppedJobs: 0, costUsd: null, estimatedCostUsd: null,
    listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0, tokensIn: null, tokensOut: null };
  const changed = { ...empty, selections: [
    { provider: "openai", providers: ["openai"], model: "<model-a>", jobs: 2, results: selectionResults() },
    { provider: "anthropic", providers: ["anthropic"], model: "model-b", jobs: 1, results: selectionResults() },
  ], issues: 3, stageJobs: 3, jobs: 3 };
  const single = { ...empty, selections: [{ provider: "openai", providers: ["openai"], model: "only-model", jobs: 3, results: selectionResults() }],
    issues: 3, stageJobs: 3, jobs: 3 };
  const repeated = { ...empty, selections: [
    { provider: "openai", providers: ["openai"], model: "a", jobs: 2, results: selectionResults() },
    { provider: "anthropic", providers: ["anthropic"], model: "b", jobs: 1, results: selectionResults() },
    { provider: "openai", providers: ["openai"], model: "c", jobs: 1, results: selectionResults() },
  ], issues: 4, stageJobs: 4, jobs: 4 };
  const labelled = { ...empty, provider: "kept-provider", model: "kept-model", selections: [
    { provider: "openai", providers: ["openai"], model: "x", jobs: 1, results: selectionResults() },
    { provider: "anthropic", providers: ["anthropic"], model: "y", jobs: 1, results: selectionResults() },
  ], issues: 2, stageJobs: 2, jobs: 2 };
  const { selections: _omitted, ...legacy } = single;
  const legacyGroup = legacy as unknown as FleetReport["abTest"][number]["first"];
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "changed", stage: "planning", first: changed, second: single },
    { projectKey: "repeated", stage: "implementation", first: repeated, second: labelled },
    { projectKey: "legacy", stage: "implementation", first: legacyGroup, second: legacyGroup },
    { projectKey: "only-one", stage: "implementation", first: single, second: empty },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = doc.querySelectorAll('#reports-ab-test-body tr:has(td)');
  expect(rows).toHaveLength(15);
  const cells = (row: Element) => Array.from(row.querySelectorAll("td"), cell => cell.textContent);
  // Planning rows put the stage columns first: provider and model are cells 4 and 5.
  expect(cells(rows[0]!).slice(4, 6)).toEqual(["openai, anthropic", "<model-a> (2 jobs), model-b (1 job)"]);
  expect(rows[0]!.querySelector("model-a")).toBeNull();
  expect(cells(rows[3]!).slice(4, 6)).toEqual(["openai", "only-model (3 jobs)"]);
  // Implementation rows: provider and model are cells 2 and 3.
  expect(cells(rows[4]!).slice(2, 4)).toEqual(["openai, anthropic", "a (2 jobs), b (1 job), c (1 job)"]);
  // Non-null labels keep their cells even when selections differ.
  expect(cells(rows[8]!).slice(2, 4)).toEqual(["kept-provider", "kept-model"]);
  // An older report without selections renders as before.
  expect(cells(rows[11]!).slice(2, 4)).toEqual(["—", "—"]);
  expect(cells(rows[12]!).slice(2, 4)).toEqual(["—", "—"]);
  // One selection shows that entry; an empty group keeps its em dashes.
  expect(cells(rows[13]!).slice(2, 4)).toEqual(["openai", "only-model (3 jobs)"]);
  expect(cells(rows[14]!).slice(2, 4)).toEqual(["—", "—"]);
  const headingCells = doc.querySelectorAll('#reports-ab-test-body th[colspan]');
  expect(headingCells).toHaveLength(4);
  const notice = "The model of a group changed in this period. The group row is the total. Each model has its own row below; models of one group ran at different times, so compare them with care.";
  // One notice per project and stage, after the stage paragraph.
  expect(Array.from(headingCells[0]!.querySelectorAll("p"), p => p.textContent)).toEqual([
    "Result columns are the implementation results of the issues of each group.", notice,
  ]);
  // Both groups qualify, yet the notice appears once.
  expect(Array.from(headingCells[1]!.querySelectorAll("p"), p => p.textContent)).toEqual([notice]);
  expect(headingCells[2]!.querySelector("p")).toBeNull();
  // One or zero selections add no notice.
  expect(headingCells[3]!.querySelector("p")).toBeNull();
});

function abGroup(overrides: Partial<FleetReport["abTest"][number]["first"]> = {}): FleetReport["abTest"][number]["first"] {
  return {
    provider: null, model: null, selections: [], issues: 0, movedIssues: 0,
    byKind: [], bySize: emptyBySize, cacheReadTokens: null, cacheCreationTokens: null,
    stageJobs: 0, stageAvgDurationMs: null, jobs: 0, oneShotPct: null, approvedJobs: 0, approvedPct: null,
    avgPasses: null, avgDurationMs: null, stoppedJobs: 0, costUsd: null, estimatedCostUsd: null,
    listPriceCostUsd: null, listPriceMissingCalls: 0, tierUnknownCalls: 0, tokensIn: null, tokensOut: null,
    ...overrides,
  };
}

// Implementation rows put the Project, Group, Provider and Model cells first;
// provider and model are cells 2 and 3.
function abCells(doc: Document, index: number): string[] {
  const row = doc.querySelectorAll('#reports-ab-test-body tr:has(td)')[index]!;
  return Array.from(row.querySelectorAll("td"), cell => cell.textContent).slice(2, 4);
}

it("names both providers once for one model that ran on two providers", async () => {
  // The report serves one selection per model; its provider label names both providers.
  const group = abGroup({
    provider: null,
    model: "shared-model",
    selections: [
      { provider: "anthropic, openai", providers: ["anthropic", "openai"], model: "shared-model", jobs: 3, results: selectionResults() },
    ],
    issues: 3, stageJobs: 3, jobs: 3,
  });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation", first: group, second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  expect(abCells(doc, 0)).toEqual(["anthropic, openai", "shared-model"]);
  // One model adds no model row: only the first and second group rows render.
  expect(abRows(doc).map(row => row[1])).toEqual(["first", "second"]);
  expect(doc.querySelector("#reports-ab-test-body th[colspan] p")).toBeNull();
});

it("keeps a non-null provider while naming each model of a changed group", async () => {
  // Two models on one provider: the provider label is known and stays as it is.
  const group = abGroup({
    provider: "openai",
    model: null,
    selections: [
      { provider: "openai", providers: ["openai"], model: "model-a", jobs: 2, results: selectionResults() },
      { provider: "openai", providers: ["openai"], model: "model-b", jobs: 1, results: selectionResults() },
    ],
    issues: 3, stageJobs: 3, jobs: 3,
  });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation", first: group, second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  expect(abCells(doc, 0)).toEqual(["openai", "model-a (2 jobs), model-b (1 job)"]);
});

it("names one model once with the sum of its jobs across providers", async () => {
  // One row of the group had no stored selection, so the count sums to fewer than stageJobs.
  const group = abGroup({
    provider: null,
    model: null,
    selections: [
      { provider: "anthropic, openai", providers: ["anthropic", "openai"], model: "only-model", jobs: 3, results: selectionResults() },
    ],
    issues: 4, stageJobs: 4, jobs: 4,
  });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation", first: group, second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  expect(abCells(doc, 0)).toEqual(["anthropic, openai", "only-model (3 jobs)"]);
  // One model adds no model row: only the first and second group rows render.
  expect(abRows(doc).map(row => row[1])).toEqual(["first", "second"]);
});

function abRows(doc: Document): (string | null)[][] {
  return Array.from(doc.querySelectorAll('#reports-ab-test-body tr:has(td)'),
    row => Array.from(row.querySelectorAll("td"), cell => cell.textContent));
}

it("adds one row for each model below its group row in an implementation entry", async () => {
  const selections = (first: string, second: string) => [
    { provider: "openai", providers: ["openai"], model: first, jobs: 2, results: selectionResults({
      issues: 2, jobs: 2, oneShotPct: 0.5, approvedJobs: 1, approvedPct: 0.5, avgPasses: 1.5,
      avgDurationMs: 750000, stoppedJobs: 1, costUsd: 3, estimatedCostUsd: 1, tokensIn: 668800000, tokensOut: 1500,
    }) },
    { provider: "anthropic", providers: ["anthropic"], model: second, jobs: 1, results: selectionResults() },
  ];
  const report: FleetReport = { ...baseReport, abTest: [{
    projectKey: "p", stage: "implementation",
    first: abGroup({ selections: selections("<model-a>", "model-b"), movedIssues: 1 }),
    second: abGroup({ selections: selections("model-c", "model-d") }),
  }] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = abRows(doc);
  expect(rows.map(row => row[1])).toEqual([
    "first", "first \u00b7 <model-a>", "first \u00b7 model-b",
    "second", "second \u00b7 model-c", "second \u00b7 model-d",
  ]);
  expect(rows[4]).toEqual([
    "p", "second \u00b7 model-c", "openai", "model-c", "2", "\u2014", "2", "50.0%", "1", "50.0%", "1.5",
    "12m 30s", "1", "$4.00 ($1.00 estimate)", "668.8M", "1.5K",
  ]);
  // Zero stays zero; only absent figures and Moved issues show the em dash.
  expect(rows[5]).toEqual([
    "p", "second \u00b7 model-d", "anthropic", "model-d", "0", "\u2014", "0", "\u2014", "0", "\u2014", "\u2014",
    "\u2014", "0", "\u2014", "\u2014", "\u2014",
  ]);
  expect(rows[1]![3]).toBe("<model-a>");
  expect(doc.querySelector("#reports-ab-test-body model-a")).toBeNull();
});

it("names each provider once and adds one row for each model of a mixed group", async () => {
  // One model ran on two providers; another ran on one. The group row is the total.
  const shared = selectionResults({
    issues: 2, stageJobs: 3, stageAvgDurationMs: 200, jobs: 3, oneShotPct: 2 / 3,
    approvedJobs: 2, approvedPct: 2 / 3, avgPasses: 5 / 3, avgDurationMs: 200, stoppedJobs: 0,
    costUsd: 14, tokensIn: 60, tokensOut: 12,
  });
  const other = selectionResults({
    issues: 1, stageJobs: 1, stageAvgDurationMs: 400, jobs: 1, oneShotPct: 1,
    approvedJobs: 1, approvedPct: 1, avgPasses: 1, avgDurationMs: 400, stoppedJobs: 0,
    costUsd: 11, tokensIn: 40, tokensOut: 8,
  });
  const group = abGroup({
    provider: null, model: null,
    selections: [
      { provider: "anthropic, openai", providers: ["anthropic", "openai"], model: "shared", jobs: 3, results: shared },
      { provider: "openai", providers: ["openai"], model: "other", jobs: 1, results: other },
    ],
    issues: 4, stageJobs: 4, jobs: 4,
  });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation", first: group, second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = abRows(doc);
  expect(rows.map(row => row[1])).toEqual(["first", "first · shared", "first · other", "second"]);
  // The combined selection label must not repeat a provider in the group row.
  expect(rows[0]!.slice(2, 4)).toEqual(["anthropic, openai", "shared (3 jobs), other (1 job)"]);
  // Exactly one row per model, each with its own figures.
  expect(rows[1]!.slice(2, 4)).toEqual(["anthropic, openai", "shared"]);
  expect(rows[1]!.slice(4, 6)).toEqual(["2", "—"]);
  expect(rows[2]!.slice(2, 4)).toEqual(["openai", "other"]);
  expect(rows[2]!.slice(4, 6)).toEqual(["1", "—"]);
});

it("uses an older report's provider text as one name each, with no split", async () => {
  // A report served before `providers` existed has only the joined display text. With no
  // list to read, each entry's text is one name — the split is gone, so overlapping texts
  // repeat. The old split would have produced "anthropic, openai" here.
  type Selection = FleetReport["abTest"][number]["first"]["selections"][number];
  const older = (provider: string, model: string) =>
    ({ provider, model, jobs: 1, results: selectionResults() }) as unknown as Selection;
  const group = abGroup({
    provider: null,
    model: null,
    selections: [older("anthropic, openai", "shared"), older("openai", "other")],
    issues: 2, stageJobs: 2, jobs: 2,
  });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation", first: group, second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = abRows(doc);
  expect(rows[0]!.slice(2, 4)).toEqual(["anthropic, openai, openai", "shared (1 job), other (1 job)"]);
});

it("starts each model row of a planning entry with its own stage figures", async () => {
  // selection.jobs counts planning runs; the Jobs column shows results.jobs.
  const group = abGroup({ selections: [
    { provider: "openai", providers: ["openai"], model: "model-a", jobs: 7, results: selectionResults({ stageJobs: 7, stageAvgDurationMs: 90000, jobs: 4, issues: 3 }) },
    { provider: "anthropic", providers: ["anthropic"], model: "model-b", jobs: 5, results: selectionResults({ stageJobs: 5, stageAvgDurationMs: 0, jobs: 2, issues: 1 }) },
  ] });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "planning", first: abGroup(), second: group },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  const rows = abRows(doc);
  expect(rows).toHaveLength(4);
  expect(rows[2]).toEqual([
    "7", "1m 30s", "p", "second \u00b7 model-a", "openai", "model-a", "3", "\u2014", "4", "\u2014", "0", "\u2014", "\u2014",
    "\u2014", "0", "\u2014", "\u2014", "\u2014",
  ]);
  expect(rows[3]).toEqual([
    "5", "0s", "p", "second \u00b7 model-b", "anthropic", "model-b", "1", "\u2014", "2", "\u2014", "0", "\u2014", "\u2014",
    "\u2014", "0", "\u2014", "\u2014", "\u2014",
  ]);
});

it("adds no model rows for one selection or for selections without results", async () => {
  // An older report has selections with no results field.
  const bare = (model: string) => ({ provider: "openai", model, jobs: 1 }) as FleetReport["abTest"][number]["first"]["selections"][number];
  const withResults = (model: string) => ({ ...bare(model), results: selectionResults() });
  const report: FleetReport = { ...baseReport, abTest: [
    { projectKey: "p", stage: "implementation",
      first: abGroup({ selections: [withResults("only")] }),
      second: abGroup({ selections: [bare("a"), bare("b")] }) },
    { projectKey: "q", stage: "implementation",
      first: abGroup({ selections: [withResults("c"), bare("d")] }),
      second: abGroup() },
  ] };
  const { win, doc } = mountPage(report);
  await win.loadReports();
  expect(abRows(doc).map(row => row[1])).toEqual(["first", "second", "first", "second"]);
});
