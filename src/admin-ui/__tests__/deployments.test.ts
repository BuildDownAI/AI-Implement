import { describe, expect, it, vi } from "vitest";
import { deploymentsHtml, deploymentsScript } from "../pages/deployments.js";
import { mountAdminPage } from "../../__tests__/helpers/fixtures/admin-ui.js";

describe("deployments page", () => {
  it("declares the expected ids", () => {
    for (const id of [
      "deployments-error",
      "deployments-kpis",
      "kpi-deploy-badge",
      "kpi-deploy-commit",
      "kpi-deploy-checked",
      "kpi-deploy-source",
      "deployments-status-kpi",
      "deployments-outcome-alert",
      "kpi-deploy-status-badge",
      "kpi-deploy-status",
      "kpi-deploy-status-unit",
      "kpi-deploy-dispatch",
      "deployments-last-outcome",
      "kpi-deploy-outcome-badge",
      "kpi-deploy-outcome-commit",
      "kpi-deploy-outcome-when",
      "kpi-deploy-outcome-meta",
      "deployments-cta",
      "deployments-deploy-btn",
      "deployments-not-configured",
      "deployments-watched-source",
      "deployments-watched-repo",
      "deployments-watched-ref",
      "deployments-check-now-btn",
      "deployments-downgrade-warn",
    ]) {
      expect(deploymentsHtml).toContain(`id="${id}"`);
    }
  });

  it("registers route + exposes loadDeployments", () => {
    expect(deploymentsScript).toContain("window.registerPage('deployments'");
    expect(deploymentsScript).toContain("window.loadDeployments = loadDeployments");
  });

  it("exposes triggerDeploy", () => {
    expect(deploymentsScript).toContain("window.triggerDeploy = triggerDeploy");
  });

  it("calls /api/deployment-status", () => {
    expect(deploymentsScript).toContain("/api/deployment-status");
  });

  it("posts to /api/deploy for the deploy trigger", () => {
    // Asserting the bare path would pass on /api/deployment-status alone, which
    // contains it as a substring — the method is what identifies the trigger.
    expect(deploymentsScript).toContain("window.api('/api/deploy', { method: 'POST' })");
  });

  it("compares availability strictly, so unknown never renders as up to date", () => {
    // The regression this guards is a falsy collapse: `!available` makes null
    // indistinguishable from false and shows "Up to date" for an unknown commit.
    expect(deploymentsScript).toContain("available === true");
    expect(deploymentsScript).toContain("available === false");
    expect(deploymentsScript).not.toMatch(/\(\s*!available\s*\)/);
  });

  it("hides the tiles and the deploy control when self-deploy is unconfigured", () => {
    // Availability and status both describe an action this orchestrator cannot take,
    // so the not-configured banner is the whole page.
    expect(deploymentsScript).toContain("getElementById('deployments-kpis').hidden = !configured");
    expect(deploymentsScript).toContain("getElementById('deployments-cta').hidden =");
    expect(deploymentsScript).toContain("!configured || held || (!deployable && !troubled)");
  });

  it("shows the deploy-status tile only while a deploy holds", () => {
    // It has nothing to say otherwise, and a tile that appears and disappears as a
    // second column reads worse than one that owns its own row.
    expect(deploymentsScript).toContain("statusKpi.hidden = !held");
  });

  it("states the dispatch pause once, not per phase", () => {
    // The pause belongs to deploying rather than to draining or building, so the
    // wording is set outside the phase branches. Two copies would drift apart and
    // imply the pause itself differs between phases.
    const matches = deploymentsScript.match(/New dispatches are paused until the deploy completes/g);
    expect(matches).toHaveLength(1);
  });

  it("pluralises the in-flight work kinds", () => {
    // "2 runner-job" was the reading before this; the count and the noun have to agree.
    expect(deploymentsScript).toContain("(count === 1 ? '' : 's')");
    expect(deploymentsScript).toContain("plural(w.count, w.kind)");
  });

  it("labels kg-refresh drain entries as 'KG ingest run'", () => {
    // The raw kind string is 'kg-refresh'; the drain tile must show a human-readable
    // label rather than the internal kind identifier.
    expect(deploymentsScript).toContain("w.kind === 'kg-refresh'");
    expect(deploymentsScript).toContain("plural(w.count, 'KG ingest run')");
  });

  it("confirms before triggering a deploy, and does so before the request", () => {
    // Native confirm is the house gate for consequential actions (destroying a machine,
    // deleting a secret). Ordering is the point: confirming after the POST would gate
    // nothing, and the deploy pauses every dispatch surface the moment it starts.
    const gate = deploymentsScript.indexOf("!confirm('Deploy now?");
    const post = deploymentsScript.indexOf("window.api('/api/deploy'");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(post);
  });

  it("re-enables the deploy button in a finally, not on one branch", () => {
    // The original returned early on success and left the button permanently dead
    // whenever a fast failure cleared the hold before the next poll could hide it.
    const finallyAt = deploymentsScript.indexOf("} finally {");
    const reEnable = deploymentsScript.indexOf("btn.disabled = false");
    expect(finallyAt).toBeGreaterThan(-1);
    expect(reEnable).toBeGreaterThan(finallyAt);
  });

  it("builds commit links with escAttr on the path segments", () => {
    // The scheme is static, so escAttr is the right guard and safeUrl would be
    // validating a scheme we wrote ourselves. Escaping matters because these segments
    // land inside a quoted attribute, where esc() does not escape quotes.
    expect(deploymentsScript).toContain('href="https://github.com/\' + window.escAttr(repo)');
    expect(deploymentsScript).toContain("window.escAttr(sha)");
  });

  it("renders every badge through the shared setStatusBadge, so none loses its dot", () => {
    // `.badge` alone is a dotless pill — the dot is a child span that `.badge .dot`
    // sizes and `.badge.running .dot` animates. Writing a badge with textContent drops
    // it silently: the pill still reads correctly, so nothing looks broken. Asserting
    // the page writes no badge of its own is what makes the omission impossible rather
    // than merely unlikely.
    for (const [kind, label] of [
      ["warn", "Draining"],
      ["running", "Building"],
      ["warn", "Available"],
      ["success", "Up to date"],
      ["neutral", "Unknown"],
      ["success", "Completed"],
      ["warn", "Degraded"],
      ["fail", "Failed"],
    ]) {
      expect(deploymentsScript).toContain(`, '${kind}', '${label}')`);
    }
    // No writer of its own. A call site that set a badge directly is precisely how the
    // dots were lost before.
    expect(deploymentsScript).toContain("window.setStatusBadge(");
    expect(deploymentsScript).not.toMatch(/className\s*=\s*'badge/);
  });

  it("leaves no superseded badge vocabulary behind", () => {
    // A renamed label is added by prepending the new branch and is easy to ship beside the
    // old one: setStatusBadge replaces className and innerHTML outright, so the second block wins
    // and the page looks correct while running both. A toContain assertion cannot see that
    // — it passes on the new labels whether or not the old ones are still there. This
    // shipped once, dead, and was caught in review rather than by the suite.
    for (const gone of ["Deployed OK", "Not serving", "Build failed"]) {
      expect(deploymentsScript).not.toContain(gone);
    }
    // One write per outcome state: the empty state plus the four badge treatments.
    const outcomeWrites = deploymentsScript.match(/setStatusBadge\(outcomeBadge,/g) ?? [];
    expect(outcomeWrites).toHaveLength(5);
  });

  it("keeps the commit links at value size rather than using .mono", () => {
    // .mono sets font-size: 11.5px alongside the family and wins the cascade against
    // .kpi-value, which clamped 28px links down to 11.5px.
    expect(deploymentsScript).not.toMatch(/class="[^"]*\bmono\b[^"]*"/);
    expect(deploymentsScript).toContain("font-family: var(--font-mono)");
  });

  it("keeps Refresh as the only header action, with the deploy control below the tile", () => {
    // Every other page ends its header with Refresh. Scoped to the element on purpose:
    // an unscoped match reaches the deploy button further down the document and passes
    // no matter where the button actually lives.
    const headerActions =
      deploymentsHtml.match(/<div class="page-header-actions">([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(headerActions).toContain("Refresh");
    expect(headerActions).not.toContain("deployments-deploy-btn");

    const cta = deploymentsHtml.match(/id="deployments-cta"([\s\S]*?)<\/div>\s*<\/div>/)?.[1] ?? "";
    expect(cta).toContain("deployments-deploy-btn");
  });

  it("declares the policy card ids", () => {
    for (const id of [
      "deployments-policy",
      "deployments-auto",
      "deployments-notify",
      "deployments-auto-hint",
      "deployments-notify-hint",
    ]) {
      expect(deploymentsHtml).toContain(`id="${id}"`);
    }
  });

  it("groups both switches under one question, using the settings card pattern", () => {
    // They are two answers to "what happens when a deployment becomes available", not
    // independent preferences — the framing is what stops them reading as unrelated.
    expect(deploymentsHtml).toContain('class="card" id="deployments-policy"');
    expect(deploymentsHtml).toContain("When a deployment becomes available");
    expect(deploymentsHtml).toContain('class="checkbox-row"');
  });

  it("hides the policy card when self-deploy is unconfigured", () => {
    expect(deploymentsScript).toContain("getElementById('deployments-policy').hidden = !configured");
  });

  it("saves both flags through the policy endpoint", () => {
    expect(deploymentsScript).toContain("window.api('/api/deploy-policy', { method: 'POST'");
    expect(deploymentsScript).toContain("window.saveDeployPolicy = saveDeployPolicy");
  });

  it("re-renders from the server after saving rather than trusting the checkbox", () => {
    // The flags interact, so an optimistic update can show a hint that is not yet true.
    const save = deploymentsScript.slice(deploymentsScript.indexOf("async function saveDeployPolicy"));
    expect(save.slice(0, save.indexOf("\n  }"))).toContain("loadDeployments()");
  });

  it("explains the combination that does nothing", () => {
    // Automatic deploying makes the announcement inert. Two switches that look
    // independent while one silences the other is the confusion worth pre-empting.
    expect(deploymentsScript).toContain("No effect while automatic deploying is on");
    // Names the way to enable it rather than only reporting that it is off — an
    // unavailable capability the operator cannot discover is worse than a dead switch.
    expect(deploymentsScript).toContain("NOTIFY_WEBHOOK_URL");
  });

  it("does not claim a deploy is deferred while that deploy is running", () => {
    // Observed live: the status tile read "Building" while the hint said the commit
    // "applies from the next push". Both true in isolation, contradictory side by side.
    expect(deploymentsScript).toContain("if (held) return 'On — the deploy in progress above is the current one.';");
    expect(deploymentsScript).toContain("autoHint(data, available, held)");
  });

  it("states the one-attempt rule on the default hint, not only on the edge case", () => {
    // The already-announced branch implies it; an operator who never hits that branch would
    // otherwise never learn that a failed automatic deploy simply stops. It is the fact that
    // decides whether leaving the switch on is safe, so it belongs on the ordinary reading.
    expect(deploymentsScript).toContain("Once per commit: a push to ");
    expect(deploymentsScript).toContain("A failed deploy is not retried.");
  });

  it("offers the manual path when automatic deploying cannot act on the waiting commit", () => {
    // One attempt per commit means enabling the toggle does not reach back for a commit
    // already announced. Saying so, and naming the button, is the whole point.
    expect(deploymentsScript).toContain("applies from the next push");
    expect(deploymentsScript).toContain("Deploy now to release it immediately");
  });

  it("declares every id exactly once", () => {
    // The page is one concatenated string, so a duplicated block is easy to introduce
    // and silent: getElementById returns the first match, leaving the copy rendered but
    // permanently stale. A toContain assertion cannot see it — a count can.
    const ids = [...deploymentsHtml.matchAll(/id="([a-z-]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(new Set(ids).size);
  });

  it("orders the body: tiles, then the policy, then the deploy control", () => {
    const at = (id: string) => deploymentsHtml.indexOf(`id="${id}"`);
    expect(at("deployments-kpis")).toBeLessThan(at("deployments-policy"));
    expect(at("deployments-policy")).toBeLessThan(at("deployments-cta"));
  });

  it("pairs availability with the outcome, and gives deploy status its own full-width row", () => {
    // Two columns, and the status tile spans both. Its DOM position is load-bearing: a
    // spanning element placed between the pair would push the outcome onto a half-width
    // row by itself, so status has to come last even though it renders above nothing.
    expect(deploymentsHtml).toContain('id="deployments-kpis" style="grid-template-columns: 1fr 1fr"');
    expect(deploymentsHtml).toContain('id="deployments-status-kpi" hidden style="grid-column: 1 / -1"');
    const at = (id: string) => deploymentsHtml.indexOf(`id="${id}"`);
    expect(at("kpi-deploy-badge")).toBeLessThan(at("deployments-last-outcome"));
    expect(at("deployments-last-outcome")).toBeLessThan(at("deployments-status-kpi"));
  });

  it("saves on submit rather than on every click", () => {
    // Writing per click makes an accidental tick a live config change, and gives the
    // 30s poll a window to clobber a half-made decision.
    expect(deploymentsHtml).toContain('id="deployments-policy-save"');
    expect(deploymentsHtml).toContain('onchange="window.refreshPolicyDirty()"');
    expect(deploymentsHtml).not.toContain('onchange="window.saveDeployPolicy()"');
  });

  it("does not overwrite unsaved checkboxes on a poll", () => {
    expect(deploymentsScript).toContain("if (!policyDirty()) {");
  });

  it("disables the announcement switch when no webhook exists", () => {
    expect(deploymentsScript).toContain("notifyEl.disabled = !data.notifyConfigured");
  });

  it("keeps an unavailable announcement switch out of the form entirely", () => {
    // Forced unchecked so a greyed-but-ticked box cannot claim something is being sent,
    // excluded from the dirty check so Save is not lit forever against a stored true,
    // and omitted from the patch so saving cannot overwrite the stored preference.
    expect(deploymentsScript).toContain("if (!data.notifyConfigured) notifyEl.checked = false;");
    expect(deploymentsScript).toContain("!notifyEl.disabled && notifyEl.checked !== savedPolicy.notifyAvailable");
    expect(deploymentsScript).toContain("if (!notifyEl.disabled) patch.notifyAvailable = notifyEl.checked;");
  });

  it("keeps the page subtitle static", () => {
    // A state-dependent subtitle duplicates the Availability tile. Dynamic subtitles
    // are this codebase's collection-count convention (issues, pulls, runners); this
    // page describes one object, so it follows sessions/reaper/reports instead.
    expect(deploymentsHtml).toContain('class="page-subtitle"');
    expect(deploymentsScript).not.toContain("subtitle");
  });

  it("uses the window-scoped helpers, not bare globals", () => {
    const stripped = deploymentsScript
      .replace(/window\.api\(/g, "")
      .replace(/window\.escAttr\(/g, "")
      .replace(/window\.esc\(/g, "");
    expect(stripped).not.toMatch(/\bapi\(/);
    expect(stripped).not.toMatch(/\besc\(/);
    expect(stripped).not.toMatch(/\bescAttr\(/);
  });

  it("uses const/let, not var", () => {
    expect(deploymentsScript).not.toMatch(/\bvar\s+\w/);
  });

  it("updates the nav indicator based on availability", () => {
    expect(deploymentsScript).toContain("deploy-available");
    expect(deploymentsScript).toContain("navCount.hidden");
  });

  it("keeps the outcome tile in the layout before any deploy has happened", () => {
    // The tile is never hidden. It fills from absent to present on the poll right after a
    // deploy completes — the one moment somebody is certainly looking — so a grid that
    // reflows then is worse than an empty tile on a first run. The empty state says so
    // rather than rendering a bare dash with no explanation.
    expect(deploymentsHtml).not.toMatch(/id="deployments-last-outcome"[^>]*\shidden/);
    expect(deploymentsScript).toContain("'None yet'");
    expect(deploymentsScript).toContain("No self-deploy has completed on this orchestrator.");
  });

  it("drives the outcome tile from the outcome alone, never from the hold", () => {
    // An outcome has to survive the hold clearing, which is the entire point of recording
    // it. Scoped to the render block by its real first and last statements — an unanchored
    // slice silently matches nothing once the ids move, and passes for the wrong reason.
    const from = deploymentsScript.indexOf("const outcomeBadge = document.getElementById");
    const to = deploymentsScript.indexOf("const outcomeAlert = document.getElementById");
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    expect(deploymentsScript.slice(from, to)).not.toContain("held");
  });

  it("escapes the flyctl detail everywhere it reaches markup", () => {
    // outcome.detail carries flyctl output, and it lands in the alert through innerHTML,
    // so esc() is required — the text-content rule of the three-way escaping convention.
    // Asserting the absence of raw concatenation is the half that catches a regression:
    // adding a second, unescaped write site is the plausible mistake, not removing this one.
    expect(deploymentsScript).toContain("window.esc(outcome.detail)");
    expect(deploymentsScript).not.toMatch(/\+ outcome\.detail/);
    expect(deploymentsScript).not.toMatch(/outcome\.detail \+/);
  });

  it("calls a release with no sidecar degraded, not failed", () => {
    // It released. Every route works except /mcp — the same shape as review_failed in
    // drawer.ts, which is a run that shipped a PR without approval and gets warn, not fail.
    // Red here would have an operator roll back a deployment that is serving traffic.
    expect(deploymentsScript).toContain("window.setStatusBadge(outcomeBadge, 'warn', 'Degraded')");
    expect(deploymentsScript).not.toContain("'fail', 'Degraded'");
    expect(deploymentsScript).toContain("outcomeAlert.className = 'alert ' + (degraded ? 'warn' : 'fail')");
  });

  it("raises a bad outcome to a page-level alert instead of a tile footnote", () => {
    // A dead knowledge graph is not secondary context, and the trend line is where
    // secondary context lives. Clean outcomes raise nothing.
    expect(deploymentsScript).toContain("outcome.kind !== 'deployed-ok'");
    expect(deploymentsScript).toContain("Released, but the knowledge graph is not serving");
    expect(deploymentsScript).toContain("Deploy did not release");
  });

  it("hides the outcome alert when it cannot be the current story", () => {
    // Two suppressions in one condition. Not configured: the tiles are already hidden, so a
    // leftover alert would be the only thing contradicting the banner. Held: the notice
    // describes the previous deploy while a new one runs, which is the same contradiction
    // the auto hint had when it said "applies from the next push" during a live build.
    expect(deploymentsScript).toContain(
      "const troubled = configured && !held && !!outcome && outcome.kind !== 'deployed-ok';",
    );
  });

  it("reveals the existing deploy control for a bad outcome instead of adding a second one", () => {
    // Availability cannot express this: a degraded release shipped the head commit, so the
    // page reads "up to date" while the running version is the broken one, and gating the
    // control on availability alone hid the only thing that fixes it. Widening that one
    // condition beats a button in the alert — the confirm gate, the disable-in-finally and
    // the caption all already live on the existing control and would need duplicating.
    expect(deploymentsScript).toContain("!configured || held || (!deployable && !troubled)");
    expect(deploymentsScript).not.toContain("alert-actions");

    // Exactly one place in the markup starts a deploy.
    const triggers = deploymentsHtml.match(/triggerDeploy\(\)/g) ?? [];
    expect(triggers).toHaveLength(1);
  });

  it("points the degraded notice at the control that fixes it", () => {
    expect(deploymentsScript).toContain("Deploy now, below, rebuilds and releases the same commit.");
  });

  it("points at the logs rather than storing the flyctl tail", () => {
    // runFlyctl keeps 64 KB of output and console.errors it without attaching it to the
    // Error, so detail stays a single line. That is deliberate: the KG token rides in
    // flyctl's argv, and a stored copy would outlive a rotating log and be served on every
    // status poll. The alert says where the output is instead of reproducing it.
    expect(deploymentsScript).toContain("Full output is in the orchestrator logs.");
  });

  it("marks a failed build's commit as one that never ran", () => {
    // This tile's commit usually equals the running one in the tile beside it. For a build
    // failure it is the commit that was attempted, so the difference has to be stated.
    expect(deploymentsScript).toContain("'attempted — never released'");
  });

  it("calls /api/deployment-status to retrieve lastDeployOutcome", () => {
    // The outcome is a field on the existing endpoint — no second request needed.
    expect(deploymentsScript).toContain("lastDeployOutcome");
  });

  it("posts to /api/deploy-check for the check-now button", () => {
    expect(deploymentsScript).toContain("window.api('/api/deploy-check', { method: 'POST' })");
  });

  it("calls /api/deploy-refs to populate the ref selector", () => {
    expect(deploymentsScript).toContain("/api/deploy-refs?repo=");
  });

  it("reads data.defaultBranch from the deploy-refs response", () => {
    expect(deploymentsScript).toContain("data.defaultBranch");
  });

  it("uses savedPolicy.watchedRef to determine the pinned watched ref", () => {
    expect(deploymentsScript).toContain("savedPolicy.watchedRef");
  });

  it("excludes shown refs from the remaining branches list to avoid duplication", () => {
    expect(deploymentsScript).toContain("shownSet");
  });

  it("filters the Tags optgroup against shownSet so a watched tag is not duplicated", () => {
    expect(deploymentsScript).toContain("data.tags.filter(function(t) { return !shownSet.has(t); })");
    expect(deploymentsScript).toContain("remainingTags.length");
  });

  it("renders Current and Default optgroups for the watched and default refs", () => {
    expect(deploymentsScript).toContain('label="Current"');
    expect(deploymentsScript).toContain('label="Default"');
  });

  it("sets the watched-repo placeholder from the effective watched source", () => {
    expect(deploymentsScript).toContain("watchedRepoEl.placeholder = data.watchedRepo || data.repo || 'owner/repo'");
  });

  it("tracks the stamped branch at module scope and updates it on each status poll", () => {
    expect(deploymentsScript).toContain("let stampedBranch = null");
    expect(deploymentsScript).toContain("stampedBranch = data.branch || null");
  });

  it("renders four optgroups in order: Current, Default, Tags, Branches", () => {
    const idxCurrent = deploymentsScript.indexOf('label="Current"');
    const idxDefault = deploymentsScript.indexOf('label="Default"');
    const idxTags = deploymentsScript.indexOf('label="Tags"');
    const idxBranches = deploymentsScript.indexOf('label="Branches"');
    expect(idxCurrent).toBeGreaterThan(-1);
    expect(idxCurrent).toBeLessThan(idxDefault);
    expect(idxDefault).toBeLessThan(idxTags);
    expect(idxTags).toBeLessThan(idxBranches);
  });

  it("omits the Default group when it equals the Current ref", () => {
    expect(deploymentsScript).toContain("!shownSet.has(defaultBranch)");
  });

  it("derives currentRef from savedPolicy.watchedRef or stampedBranch", () => {
    expect(deploymentsScript).toContain("savedPolicy.watchedRef ? savedPolicy.watchedRef : stampedBranch");
  });

  it("dirty check covers watchedRepo and watchedRef", () => {
    expect(deploymentsScript).toContain("watchedRepoChanged");
    expect(deploymentsScript).toContain("watchedRefChanged");
    expect(deploymentsScript).toContain("savedPolicy.watchedRepo");
    expect(deploymentsScript).toContain("savedPolicy.watchedRef");
  });

  it("seeds savedPolicy with watchedRepo and watchedRef from the status response", () => {
    expect(deploymentsScript).toContain("watchedRepo: data.watchedRepo");
    expect(deploymentsScript).toContain("watchedRef: data.watchedRef");
  });

  it("shows the downgrade warning when data.isDowngrade is strictly true", () => {
    expect(deploymentsScript).toContain("data.isDowngrade !== true");
  });

  it("loads refs when the repo field loses focus", () => {
    expect(deploymentsHtml).toContain('onblur="window.loadDeployRefs()"');
    expect(deploymentsScript).toContain("window.loadDeployRefs = loadDeployRefs");
  });

  it("sends watchedRepo and watchedRef in the policy save patch", () => {
    expect(deploymentsScript).toContain("patch.watchedRepo");
    expect(deploymentsScript).toContain("patch.watchedRef");
  });

  it("uses escAttr on ref and branch values in attribute contexts", () => {
    expect(deploymentsScript).toContain("window.escAttr(b)");
    expect(deploymentsScript).toContain("window.escAttr(t)");
  });

  it("uses esc on ref and branch values in text/innerHTML contexts", () => {
    expect(deploymentsScript).toContain("window.esc(b)");
    expect(deploymentsScript).toContain("window.esc(t)");
  });
});

describe("deploy status tile", () => {
  it("reads the start time the status endpoint reports", () => {
    expect(deploymentsScript).toContain("data.deployStartedAt");
    expect(deploymentsScript).toContain("window.fmtDuration(Date.now() - data.deployStartedAt) + ' elapsed'");
  });

  it("puts the activity in the value and elapsed in the unit, matching Draining", () => {
    // Draining already puts its live counts in the value slot. Building previously read
    // "All in-flight work drained" there — a completed fact where the other phase shows a
    // live one — with the activity demoted to the unit. Swapping makes the two consistent
    // and frees the unit for the number that says the deploy is still moving.
    expect(deploymentsScript).toContain("statusEl.textContent = 'Building and releasing the new image';");
    expect(deploymentsScript).toContain("statusUnit.textContent = elapsed;");
    expect(deploymentsScript).not.toContain("All in-flight work drained");
  });

  it("falls back to the old Draining wording when no start time exists", () => {
    // A hold claimed by a process that predates the clock, or set by hand, still renders
    // something rather than an empty unit.
    expect(deploymentsScript).toContain("statusUnit.textContent = elapsed || 'waiting for in-flight work to finish';");
  });

  it("uses fmtAgo for past events and fmtDuration for the running one", () => {
    // fmtAgo bakes "ago" into its output, which is wrong for a duration still accruing.
    expect(deploymentsScript).toContain("'checked ' + window.fmtAgo(data.checkedAt)");
    expect(deploymentsScript).toContain("window.fmtAgo(outcome.timestamp)");
    const durationCalls = deploymentsScript.match(/fmtDuration\(/g) ?? [];
    expect(durationCalls).toHaveLength(1); // its single call site, the elapsed time
  });
});

describe("Retention card", () => {
  let appliesAt = "next deploy or restart";
  const retentionBody = (restate: number, volume: number) => ({
    restate: { days: restate, appliesAt },
    volume: { days: volume, lastApplied: null },
    default: 14,
    min: 1,
    max: 60,
  });

  function mount() {
    const posts: Array<{ url: string; body: unknown }> = [];
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      if (url === "/api/retention" && init?.method === "POST") {
        posts.push({ url, body: JSON.parse(init.body as string) });
        return { ok: true, status: 200, json: async () => retentionBody(10, 20) };
      }
      if (url === "/api/retention") return { ok: true, status: 200, json: async () => retentionBody(14, 20) };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: deploymentsHtml, script: deploymentsScript, route: "deployments", api });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement & HTMLButtonElement;
    return { win, doc, el, posts };
  }

  it("sits after the policy card", () => {
    expect(deploymentsHtml.indexOf('id="deployments-retention"')).toBeGreaterThan(deploymentsHtml.indexOf('id="deployments-policy"'));
  });

  it("renders when the Restate value applies from the API's appliesAt", async () => {
    const { win, doc } = mount();
    await win.loadRetention();
    expect(doc.getElementById("deployments-retention-applies")?.textContent)
      .toBe("Restate retention applies at the next deploy or restart");

    appliesAt = "next registration";
    const second = mount();
    await second.win.loadRetention();
    expect(second.doc.getElementById("deployments-retention-applies")?.textContent)
      .toBe("Restate retention applies at the next registration");
    appliesAt = "next deploy or restart";
  });

  it("renders both values, keeps Save disabled until a change, and posts only the changed field", async () => {
    const { win, el, posts } = mount();
    await win.loadRetention();
    expect(el("deployments-retention-restate").value).toBe("14");
    expect(el("deployments-retention-volume").value).toBe("20");
    expect(el("deployments-retention-save").disabled).toBe(true);

    el("deployments-retention-restate").value = "10";
    win.refreshRetentionDirty();
    expect(el("deployments-retention-save").disabled).toBe(false);

    await win.saveRetention();
    expect(posts).toEqual([{ url: "/api/retention", body: { restate: 10 } }]);
    expect(el("deployments-retention-restate").value).toBe("10");
    expect(el("deployments-retention-save").disabled).toBe(true);
  });
});

describe("held reservations", () => {
  it("releases the clicked row's reservation from a listener, never an id read back from the markup (ADR 002)", async () => {
    const released: unknown[] = [];
    const reservation = (dispatchId: string) => ({
      dispatchId, team: "ENG", issueId: "i", issueIdentifier: "ENG-1", phase: "implement", backend: "fly", lifecycleOwner: "poll", ageMs: 60_000, jobStatus: null, jobConclusion: null,
    });
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      if (url === "/api/dispatch-reservations") return { ok: true, status: 200, json: async () => ({ reservations: [reservation("d-1"), reservation('d-2"><img src=x>')] }) };
      if (url === "/api/tools/release_dispatch_reservation") {
        released.push(JSON.parse(init!.body as string));
        return { ok: true, status: 200, json: async () => ({ content: [{ text: JSON.stringify({ status: "released", dispatchId: "d-2" }) }] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: deploymentsHtml, script: deploymentsScript, route: "deployments", api });
    await win.loadDeployments();
    const buttons = await vi.waitFor(() => {
      const found = [...doc.querySelectorAll("#reservations-list button")] as HTMLButtonElement[];
      expect(found).toHaveLength(2);
      return found;
    });
    expect(buttons.map((b) => [b.getAttribute("onclick"), b.getAttribute("data-dispatch-id")])).toEqual([[null, null], [null, null]]);
    buttons[1].click();
    await vi.waitFor(() => expect(released).toEqual([{ args: { dispatchId: 'd-2"><img src=x>' } }]));
  });
});

describe("self-deploy panel", () => {
  type Deploy = Record<string, unknown> | null;
  const record = (phase: string, extra: Record<string, unknown> = {}) => ({
    deployId: "d1",
    phase,
    target: { branch: "testing", commit: "abcdef1234567890", image: "registry.fly.io/app:deployment-1", source: "published" },
    requestedBy: "ops@example.com",
    startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    finishedAt: null,
    reason: null,
    ...extra,
  });

  function mount(status: { deploy: Deploy; flyAllowed?: boolean; flyToml?: boolean; buildOnFly?: boolean; outcome?: unknown; selfDeployNull?: boolean }, cancelBody: unknown = { cancelled: true }) {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/deployment-status") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            configured: true,
            available: true,
            held: false,
            inFlight: [],
            repo: "o/r",
            branch: "testing",
            autoDeploy: false,
            notifyConfigured: false,
            lastDeployOutcome: status.outcome ?? null,
            selfDeploy: status.selfDeployNull
              ? null
              : { deploy: status.deploy, options: { applyFlyToml: status.flyToml ?? false, buildOnFly: status.buildOnFly ?? false } },
            applyFlyTomlAllowed: status.flyAllowed ?? true,
          }),
        };
      }
      if (url === "/api/deploy-cancel") return { ok: true, status: 200, json: async () => cancelBody };
      if (url === "/api/deploy-policy") return { ok: true, status: 200, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ reservations: [] }) };
    };
    const { win, doc } = mountAdminPage({
      html: deploymentsHtml,
      script: deploymentsScript,
      route: "deployments",
      api,
      before: (w) => { w.confirm = () => true; },
    });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement & HTMLButtonElement;
    return { win, doc, el, calls };
  }

  const rows: Array<{ phase: string | null; deployDisabled: boolean; cancel: boolean; panel: "none" | "active" | "last" }> = [
    { phase: null, deployDisabled: false, cancel: false, panel: "none" },
    { phase: "draining", deployDisabled: true, cancel: true, panel: "active" },
    { phase: "applying", deployDisabled: true, cancel: false, panel: "active" },
    { phase: "verifying", deployDisabled: true, cancel: false, panel: "active" },
    { phase: "succeeded", deployDisabled: false, cancel: false, panel: "last" },
    { phase: "failed", deployDisabled: false, cancel: false, panel: "last" },
    { phase: "cancelled", deployDisabled: false, cancel: false, panel: "last" },
  ];

  for (const row of rows) {
    it(`state table: selfDeploy ${row.phase ?? "null"}`, async () => {
      const finished = row.panel === "last" ? { finishedAt: Date.UTC(2026, 0, 2, 4, 0, 0), reason: row.phase === "failed" ? "drain-timeout" : null } : {};
      const { win, el } = mount({ deploy: row.phase ? record(row.phase, finished) : null });
      await win.loadDeployments();
      expect(el("deployments-deploy-btn").disabled).toBe(row.deployDisabled);
      expect(el("deployments-cancel-btn").hidden).toBe(!row.cancel);
      expect(el("deployments-active").hidden).toBe(row.panel !== "active");
      expect(el("deployments-last-result").hidden).toBe(row.panel !== "last");
    });
  }

  it("active panel shows phase, branch, 7-char commit, image, requester and start time", async () => {
    const { win, doc } = mount({ deploy: record("applying") });
    await win.loadDeployments();
    const text = (doc.getElementById("deployments-active") as HTMLElement).textContent ?? "";
    expect(text).toContain("applying");
    expect(text).toContain("testing");
    expect(text).toContain("abcdef1");
    expect(text).not.toContain("abcdef12");
    expect(text).toContain("registry.fly.io/app:deployment-1");
    expect(text).toContain("ops@example.com");
    expect(text).toContain(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toLocaleString());
  });

  it("last result shows reason and finish time, and never the text null", async () => {
    const finishedAt = Date.UTC(2026, 0, 2, 4, 0, 0);
    const failed = mount({ deploy: record("failed", { finishedAt, reason: "drain-timeout" }) });
    await failed.win.loadDeployments();
    const failedText = failed.el("deployments-last-result").textContent ?? "";
    expect(failedText).toContain("failed");
    expect(failedText).toContain("drain-timeout");
    expect(failedText).toContain(new Date(finishedAt).toLocaleString());

    const ok = mount({ deploy: record("succeeded", { finishedAt }) });
    await ok.win.loadDeployments();
    expect(ok.el("deployments-last-result").textContent).not.toContain("null");
  });

  it("cancel posts, then re-fetches status", async () => {
    const { win, calls } = mount({ deploy: record("draining") });
    await win.loadDeployments();
    calls.length = 0;
    await win.cancelDeploy();
    const urls = calls.map((c) => `${c.method ?? "GET"} ${c.url}`);
    expect(urls.indexOf("POST /api/deploy-cancel")).toBeGreaterThanOrEqual(0);
    expect(urls.indexOf("GET /api/deployment-status")).toBeGreaterThan(urls.indexOf("POST /api/deploy-cancel"));
  });

  it("cancel says so when the deploy is past the drain", async () => {
    const { win, el } = mount({ deploy: record("draining") }, { cancelled: false, reason: "too-late" });
    await win.loadDeployments();
    await win.cancelDeploy();
    expect(el("deployments-error").hidden).toBe(false);
    expect(el("deployments-error").textContent).toBe("The deploy is past the drain and cannot be cancelled.");
  });

  it("fly.toml toggle is enabled and its saved value is sent when allowed", async () => {
    const { win, el, calls } = mount({ deploy: null, flyToml: false });
    await win.loadDeployments();
    expect(el("deployments-fly-toml").disabled).toBe(false);
    expect(el("deployments-fly-toml-hint").textContent).not.toContain("owns its config");
    el("deployments-fly-toml").checked = true;
    win.refreshPolicyDirty();
    expect(el("deployments-policy-save").disabled).toBe(false);
    await win.saveDeployPolicy();
    const post = calls.find((c) => c.url === "/api/deploy-policy");
    expect((post?.body as Record<string, unknown>).applyFlyToml).toBe(true);
  });

  it("fly.toml toggle is disabled with the explanation when the control plane owns the config", async () => {
    const { win, el, calls } = mount({ deploy: null, flyAllowed: false, flyToml: true });
    await win.loadDeployments();
    expect(el("deployments-fly-toml").disabled).toBe(true);
    expect(el("deployments-fly-toml-hint").textContent).toBe("The control plane created this machine and owns its config.");
    expect(el("deployments-policy-save").disabled).toBe(true);
    await win.saveDeployPolicy();
    const post = calls.find((c) => c.url === "/api/deploy-policy");
    expect(post?.body).not.toHaveProperty("applyFlyToml");
  });

  it("a dirty fly.toml toggle survives a poll", async () => {
    const { win, el } = mount({ deploy: null });
    await win.loadDeployments();
    el("deployments-fly-toml").checked = true;
    win.refreshPolicyDirty();
    await win.loadDeployments();
    expect(el("deployments-fly-toml").checked).toBe(true);
    expect(el("deployments-policy-save").disabled).toBe(false);
  });

  it("build-on-fly checkbox shows the stored value", async () => {
    const on = mount({ deploy: null, buildOnFly: true });
    await on.win.loadDeployments();
    expect(on.el("deployments-build-on-fly").checked).toBe(true);
    expect(on.el("deployments-policy-save").disabled).toBe(true);
    const off = mount({ deploy: null, buildOnFly: false });
    await off.win.loadDeployments();
    expect(off.el("deployments-build-on-fly").checked).toBe(false);
  });

  it("build-on-fly change enables Save and is sent, even when fly.toml is not allowed", async () => {
    const { win, el, calls } = mount({ deploy: null, flyAllowed: false });
    await win.loadDeployments();
    expect(el("deployments-build-on-fly").disabled).toBe(false);
    el("deployments-build-on-fly").checked = true;
    win.refreshPolicyDirty();
    expect(el("deployments-policy-save").disabled).toBe(false);
    await win.saveDeployPolicy();
    const post = calls.find((c) => c.url === "/api/deploy-policy");
    expect((post?.body as Record<string, unknown>).buildOnFly).toBe(true);
    expect(post?.body).not.toHaveProperty("applyFlyToml");
  });

  it("does not send buildOnFly when a failed status read showed it unchecked", async () => {
    // selfDeploy null is what a Restate fault renders: the box reads off although the stored
    // option is unknown. Saving another setting must not then store that display as "off".
    const { win, el, calls } = mount({ deploy: null, selfDeployNull: true });
    await win.loadDeployments();
    expect(el("deployments-build-on-fly").checked).toBe(false);
    el("deployments-auto").checked = true;
    win.refreshPolicyDirty();
    expect(el("deployments-policy-save").disabled).toBe(false);
    await win.saveDeployPolicy();
    const post = calls.find((c) => c.url === "/api/deploy-policy");
    expect((post?.body as Record<string, unknown>).autoDeploy).toBe(true);
    expect(post?.body).not.toHaveProperty("buildOnFly");
  });

  it("a dirty build-on-fly checkbox survives a poll", async () => {
    const { win, el } = mount({ deploy: null });
    await win.loadDeployments();
    el("deployments-build-on-fly").checked = true;
    win.refreshPolicyDirty();
    await win.loadDeployments();
    expect(el("deployments-build-on-fly").checked).toBe(true);
    expect(el("deployments-policy-save").disabled).toBe(false);
  });

  it("badge reads building images while building, the phase otherwise, and Cancel shows in both", async () => {
    const building = mount({ deploy: record("draining", { building: true }) });
    await building.win.loadDeployments();
    expect(building.el("deployments-active-badge").textContent).toContain("building images");
    expect(building.el("deployments-cancel-btn").hidden).toBe(false);
    const plain = mount({ deploy: record("draining") });
    await plain.win.loadDeployments();
    expect(plain.el("deployments-active-badge").textContent).toContain("draining");
    expect(plain.el("deployments-active-badge").textContent).not.toContain("building images");
    expect(plain.el("deployments-cancel-btn").hidden).toBe(false);
  });

  it("renders deploy-failed and deploy-cancelled outcomes", async () => {
    const failed = mount({ deploy: null, outcome: { kind: "deploy-failed", commit: "abcdef1234567", timestamp: 1, detail: "apply-failed" } });
    await failed.win.loadDeployments();
    expect(failed.el("deployments-outcome-alert").textContent).toContain("apply-failed");
    expect(failed.el("deployments-outcome-alert").className).toContain("fail");

    const cancelled = mount({ deploy: null, outcome: { kind: "deploy-cancelled", commit: "abcdef1234567", timestamp: 1 } });
    await cancelled.win.loadDeployments();
    expect(cancelled.el("kpi-deploy-outcome-badge").textContent).toContain("Cancelled");
    expect(cancelled.el("deployments-outcome-alert").className).not.toContain("fail");
    expect(cancelled.el("deployments-outcome-alert").textContent).toContain("cancelled");
  });
});

describe("a new commit waits on its image on the published path", () => {
  const RUNNING = "1111111111111111111111111111111111111111";
  const HEAD = "2222222222222222222222222222222222222222";
  // Every field GET /api/deployment-status sends (handleDeploymentStatus), for a new head on testing with no deploy running.
  const status = (imageReadiness: string | null) => ({
    configured: true, available: true, held: false, deployStartedAt: null, inFlight: [],
    checkedAt: 1_700_000_000_000, runningCommit: RUNNING, headCommit: HEAD, isDowngrade: false, imageReadiness,
    repo: "BuildDownAI/AI-Implement", branch: "testing",
    autoDeploy: false, notifyAvailable: true, watchedRepo: null, watchedRef: null,
    notifyConfigured: false, lastActedCommit: null, lastDeployOutcome: null,
    selfDeploy: { deploy: null, options: { applyFlyToml: false } }, applyFlyTomlAllowed: true,
  });
  async function render(imageReadiness: string | null) {
    const api = async (url: string) => ({ ok: true, status: 200, json: async () => (url === "/api/deployment-status" ? status(imageReadiness) : { reservations: [] }) });
    // The sidebar's count for this page, as sidebar.ts renders it.
    const navCount = '<span class="nav-count" data-count="deploy-available" hidden>0</span>';
    const { win, doc } = mountAdminPage({ html: navCount + deploymentsHtml, script: deploymentsScript, route: "deployments", api });
    await win.loadDeployments();
    const el = (id: string) => doc.getElementById(id) as HTMLElement;
    return Object.assign(el, { navCount: () => doc.querySelector('[data-count="deploy-available"]') as HTMLElement });
  }

  it.each([
    ["not-published", "Publishing image"],
    ["not-pullable", "Image not public"],
    ["status-unreadable", "Image status unreadable"],
    ["unchecked", "Checking image"],
  ])("offers no deploy while the image is %s, and names the commit it waits on", async (readiness, label) => {
    const el = await render(readiness);
    expect(el("deployments-cta").hidden).toBe(true);
    expect(el("kpi-deploy-badge").textContent).toBe(label);
    expect(el("kpi-deploy-image").hidden).toBe(false);
    expect(el("kpi-deploy-image").textContent).toContain(HEAD.slice(0, 7));
    expect(el.navCount().hidden).toBe(true);
  });

  it("names the fix when the image cannot be pulled anonymously", async () => {
    const el = await render("not-pullable");
    expect(el("kpi-deploy-image").textContent).toContain("GHCR package public");
  });

  it("names the missing permission when GitHub refuses the publication status read", async () => {
    const el = await render("status-unreadable");
    expect(el("kpi-deploy-image").textContent).toContain("Commit statuses permission");
  });

  it.each([["ready"], [null]])("offers the deploy once the image can be deployed, and on the built path (%s)", async (readiness) => {
    const el = await render(readiness);
    expect(el("deployments-cta").hidden).toBe(false);
    expect(el("kpi-deploy-badge").textContent).toBe("Available");
    expect(el("kpi-deploy-image").hidden).toBe(true);
    expect(el.navCount().hidden).toBe(false);
  });
});
