export const reportsHtml = `
<section data-page="reports" hidden>
  <header class="page-header">
    <div class="page-header-left">
      <h1 class="page-title">Reports</h1>
      <div class="page-subtitle">What the pipeline did in the period: jobs, results and cost, for each repo and each model.</div>
      <div class="page-subtitle" id="reports-total-cost">&mdash;</div>
      <div class="page-subtitle" id="reports-data-start"></div>
    </div>
    <div class="page-header-actions">
      <select id="reports-days" class="input" onchange="loadReports()">
        <option value="7">Last 7 days</option>
        <option value="30" selected>Last 30 days</option>
        <option value="90">Last 90 days</option>
      </select>
      <button class="btn btn-sm" onclick="loadReports()">&#8635; Refresh</button>
    </div>
  </header>
  <div class="page-body">
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Fleet by repo</h2>
          <div class="card-subtitle"><span id="reports-repo-count">&mdash;</span> &middot; One row for each repo of this orchestrator</div>
        </div>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr>
            <th>Repo</th><th>Jobs</th><th>Issues</th><th>Completed</th><th>Failed</th><th>Merged</th><th>Avg passes</th><th>Cost (USD)</th>
          </tr></thead>
          <tbody id="reports-fleet-body"></tbody>
        </table>
        <div id="reports-fleet-empty" class="hidden text-tertiary" style="padding:12px">No data for this period</div>
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Fleet by model</h2>
          <div class="card-subtitle">One row for each stage and model. The result columns have a value only for the implementation stage.</div>
        </div>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr><th>Stage</th><th>Agent</th><th>Provider</th><th>Model</th><th>Calls</th><th>Failed calls</th><th>Timed out calls</th><th>Tokens in</th><th>Tokens out</th><th>Cost (USD)</th><th>Jobs</th><th>One-shot</th><th>Approved jobs</th><th>Approved</th><th>Avg passes</th><th>Avg duration</th><th>Stopped jobs</th></tr></thead>
          <tbody id="reports-model-body"></tbody>
        </table>
        <div id="reports-model-empty" class="hidden text-tertiary" style="padding:12px">No model data for this period</div>
      </div>
    </div>
    <div class="card hidden" id="reports-ab-test">
      <div class="card-header">
        <div>
          <h2 class="card-title">A/B test</h2>
          <div class="card-subtitle">Each project sends its issues by turn to the first or the second row of models of a stage, with the share that the project sets. A moved issue did not run on the model of its group. It stays in the Issues count and is not in the other figures.</div>
        </div>
      </div>
      <div class="card-body tight"><table class="tbl">
        <tbody id="reports-ab-test-body"></tbody>
      </table></div>
    </div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Outcomes</h2>
          <div class="card-subtitle">Results of the jobs that write code</div>
        </div>
      </div>
      <div class="card-body">
        <div class="kpi-grid">
          <div class="kpi" id="reports-kpi-oneshot">
            <div class="kpi-label">One-shot</div>
            <div class="kpi-value"><span id="reports-oneshot">&mdash;</span></div>
            <span class="kpi-trend">Jobs approved at the first review</span>
          </div>
          <div class="kpi" id="reports-kpi-eventual">
            <div class="kpi-label">Eventual</div>
            <div class="kpi-value"><span id="reports-eventual">&mdash;</span></div>
            <span class="kpi-trend">Issues with at least one approved job</span>
          </div>
          <div class="kpi" id="reports-kpi-escape">
            <div class="kpi-label">Escape rate</div>
            <div class="kpi-value"><span id="reports-escape">&mdash;</span></div>
            <span class="kpi-trend">Merged pull requests that needed a human change after approval</span>
          </div>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Planning A/B</h2>
          <div class="card-subtitle">Jobs of issues that had a planning job before, compared with jobs that had none</div>
        </div>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr>
            <th>Cohort</th><th>Jobs</th><th>One-shot</th><th>Avg passes</th><th>Avg cost</th><th>Merged</th>
          </tr></thead>
          <tbody id="reports-planning-body"></tbody>
        </table>
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Runaways</h2>
          <div class="card-subtitle">Issues that are not merged and have 3 or more jobs, or 3 or more failures in a row</div>
        </div>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr>
            <th>Issue</th><th>Repo</th><th>Dispatches</th><th>Consecutive failures</th>
          </tr></thead>
          <tbody id="reports-runaways-body"></tbody>
        </table>
        <div id="reports-runaways-empty" class="hidden text-tertiary" style="padding:12px">No runaways</div>
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Agent attribution</h2>
          <div class="card-subtitle">The last agent call of each job &middot; <span id="reports-attr-count">&mdash;</span></div>
        </div>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr>
            <th>Issue</th><th>Stage</th><th>Agent / provider / model</th><th>Profile / auth</th><th>Outcome</th><th>Limit</th><th>Usage</th><th>Cost</th>
          </tr></thead>
          <tbody id="reports-attr-body"></tbody>
        </table>
        <button id="reports-attr-more" class="btn btn-sm hidden" style="margin:12px"></button>
        <div id="reports-attr-empty" class="hidden text-tertiary" style="padding:12px">No jobs in this period</div>
        <div id="reports-attr-note" class="hidden text-tertiary" style="padding:12px"></div>
      </div>
    </div>
    <div class="card" id="reports-glossary">
      <div class="card-header">
        <h2 class="card-title">Words on this page</h2>
      </div>
      <div class="card-body tight">
        <table class="tbl">
          <thead><tr><th>Word</th><th>Meaning</th></tr></thead>
          <tbody>
            <tr><td>Job</td><td>One run that the orchestrator started: a plan, a build, a review fix, or a knowledge graph refresh.</td></tr>
            <tr><td>Completed, Failed</td><td>Completed: the job finished its work. Failed: the job failed, or its pull request was not approved. A job that timed out or did not start is in neither column.</td></tr>
            <tr><td>Merged</td><td>Issues whose pull request was merged and that the orchestrator then set to Done.</td></tr>
            <tr><td>Stage</td><td>Planning writes the plan. Implementation writes the code. Review checks the code.</td></tr>
            <tr><td>Call</td><td>One start of the AI agent for one task. One call can contain many model requests.</td></tr>
            <tr><td>Tokens in</td><td>The tokens sent to the model, cache tokens included.</td></tr>
            <tr><td>Tokens out</td><td>The tokens that the model wrote.</td></tr>
            <tr><td>Estimate</td><td>A cost calculated from the price list, for calls that reported no cost. A cost cell shows the total, then the estimate part of it.</td></tr>
            <tr><td>Pass</td><td>One cycle of implement and review inside a job.</td></tr>
            <tr><td>One-shot</td><td>The share of jobs that the review approved at the first pass. A job with no known first result is not counted.</td></tr>
            <tr><td>Approved</td><td>The share of jobs whose last review in the run approved the change. It is not a GitHub approval and not a merge.</td></tr>
            <tr><td>Eventual</td><td>The share of issues with at least one approved job.</td></tr>
            <tr><td>Stopped jobs</td><td>Jobs that ended with no result: timed out, cancelled, or no report.</td></tr>
            <tr><td>Avg duration</td><td>The average time from the start of a job to its end. It includes the wait for a machine.</td></tr>
            <tr><td>Escape rate</td><td>The share of merged pull requests that needed a human commit or a blocking review finding after the AI review approved them.</td></tr>
            <tr><td>Group (first, second)</td><td>The first or the second row of models of a stage in the project settings. Issues go to the two groups by turn, with the share that the project sets.</td></tr>
            <tr><td>Moved issues</td><td>Issues that did not run on the model of their group. Their jobs are not in the figures of the group.</td></tr>
            <tr><td>Planned, Unplanned</td><td>A job is planned when its issue had a planning job before it.</td></tr>
            <tr><td>Runaway</td><td>An issue that is not merged and has 3 or more jobs, or whose last 3 or more jobs failed or timed out.</td></tr>
            <tr><td>Usage</td><td>Complete: both token counts are known. Partial: one is known. Unavailable: none is known.</td></tr>
            <tr><td>Period</td><td>The orchestrator keeps each job for 30 days, and at least the newest 500 jobs. A period longer than 30 days can have less data than its name says. The line at the top shows where the data starts.</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</section>
`;

export const reportsScript = `
(function () {
  const AB_COLUMN_LABELS = ['Project', 'Group', 'Provider', 'Model', 'Issues', 'Moved issues', 'Jobs',
    'One-shot', 'Approved jobs', 'Approved', 'Avg passes', 'Avg duration', 'Stopped jobs', 'Cost (USD)',
    'Tokens in', 'Tokens out'];
  function pct(v) {
    return v == null ? '\u2014' : (v * 100).toFixed(1) + '%';
  }
  function fmtCost(v) {
    return v == null ? '\u2014' : '$' + v.toFixed(2);
  }
  // The reported cost plus the estimate of calls that report none. An older report
  // has no estimate field, so undefined means null.
  function fmtCostWithEstimate(costUsd, estimatedCostUsd) {
    const reported = costUsd == null ? null : Number(costUsd);
    const estimate = estimatedCostUsd == null ? null : Number(estimatedCostUsd);
    const hasEstimate = estimate != null && estimate > 0;
    if (!hasEstimate) return reported == null ? '\u2014' : '$' + reported.toFixed(2);
    if (reported == null || reported === 0) return '$' + estimate.toFixed(2) + ' estimate';
    return '$' + (reported + estimate).toFixed(2) + ' ($' + estimate.toFixed(2) + ' estimate)';
  }
  function fmtPasses(v) {
    return v == null ? '\u2014' : v.toFixed(1);
  }
  // A duration as time text, the same way the Deployments page shows one. A value the
  // report leaves out stays the em dash, since the helper would print NaN.
  function fmtDur(v) {
    return v == null ? '\u2014' : window.fmtDuration(v);
  }
  // A token count as a short number: 850, 150.3K, 668.8M, 1.2B. A count that rounds up
  // to 1000.0 of a unit moves to the next one, so 999999 reads 1.0M and not 1000.0K.
  function fmtTokens(v) {
    if (v == null) return '\u2014';
    const n = Number(v);
    if (n < 1000) return String(Math.round(n));
    const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (let i = 0; i < units.length; i++) {
      const div = units[i][0];
      if (n >= div) {
        const text = (n / div).toFixed(1);
        if (text === '1000.0' && i > 0) {
          return (n / units[i - 1][0]).toFixed(1) + units[i - 1][1];
        }
        return text + units[i][1];
      }
    }
    return String(Math.round(n));
  }

  // A count and its noun, singular at 1 and plural otherwise, so a label never reads
  // "1 jobs". An ordinary space, as the labels around it use.
  function plural(count, noun) {
    return count + ' ' + noun + (count === 1 ? '' : 's');
  }

  function fmtLimit(l) {
    if (!l) return '\u2014';
    if (l.kind === 'timeout_ms') return window.esc(window.fmtDuration(Number(l.value)) + ' timeout');
    if (l.kind === 'max_turns') return window.esc(l.value + ' max turns');
    return window.esc(String(l.kind) + ' ' + String(l.value));
  }
  function fmtAttrUsage(u) {
    if (!u) return 'usage unavailable';
    return window.esc(String(u.availability));
  }
  function fmtAttrCost(u) {
    if (!u || u.costStatus !== 'reported' || u.costUsd == null) return 'unavailable';
    const c = '$' + Number(u.costUsd).toFixed(2);
    return u.availability === 'complete' ? c : window.esc(c) + ' (partial cost)';
  }
  // The attribution card shows this many rows first; the rest wait behind its button.
  const ATTR_FIRST_ROWS = 20;
  function appendAttrRow(body, j) {
    const a = j.attribution;
    const tr = document.createElement('tr');
    const issue = '<td><span class="mono">' + window.esc(j.issueIdentifier || j.issueId || '') + '</span></td>';
    if (!a) {
      tr.innerHTML = issue + '<td colspan="7" class="text-tertiary">No attribution (legacy)</td>';
    } else {
      const u = a.usage;
      const cost = fmtAttrCost(u);
      tr.innerHTML = issue
        + '<td>' + window.esc(a.stage) + '</td>'
        + '<td><span class="mono">' + window.esc(a.agent + '/' + a.provider + '/' + a.model) + '</span></td>'
        + '<td>' + window.esc((a.profileId || 'no profile') + ' \u00b7 ' + a.authMode) + '</td>'
        + '<td>' + window.esc(a.outcome) + '</td>'
        + '<td>' + fmtLimit(a.limit) + '</td>'
        + '<td>' + fmtAttrUsage(u) + '</td>'
        + '<td>' + (cost === 'unavailable' ? 'unavailable' : cost) + '</td>';
    }
    body.appendChild(tr);
  }
  function renderAttribution(jobs, note) {
    const body = document.getElementById('reports-attr-body');
    const empty = document.getElementById('reports-attr-empty');
    const noteEl = document.getElementById('reports-attr-note');
    const countEl = document.getElementById('reports-attr-count');
    const moreBtn = document.getElementById('reports-attr-more');
    body.innerHTML = '';
    noteEl.classList.add('hidden');
    empty.classList.add('hidden');
    // A new read starts with the first rows only. Assigning the handler replaces the
    // one that holds the older list, so a click can never append rows twice.
    if (moreBtn) {
      moreBtn.classList.add('hidden');
      moreBtn.onclick = null;
    }
    if (note) {
      noteEl.textContent = note;
      noteEl.classList.remove('hidden');
    }
    if (!jobs || jobs.length === 0) {
      if (!note) empty.classList.remove('hidden');
      if (countEl) countEl.textContent = '(0 jobs)';
      return;
    }
    empty.classList.add('hidden');
    if (countEl) countEl.textContent = '(' + plural(jobs.length, 'job') + ')';
    for (const j of jobs.slice(0, ATTR_FIRST_ROWS)) appendAttrRow(body, j);
    if (moreBtn && jobs.length > ATTR_FIRST_ROWS) {
      moreBtn.textContent = 'Show all ' + jobs.length + ' jobs';
      moreBtn.classList.remove('hidden');
      moreBtn.onclick = function () {
        for (const j of jobs.slice(ATTR_FIRST_ROWS)) appendAttrRow(body, j);
        moreBtn.classList.add('hidden');
      };
    }
  }
  async function loadAttribution(days) {
    try {
      const since = Date.now() - Number(days) * 86400000;
      const res = await window.api('/api/log?since=' + encodeURIComponent(String(since)));
      if (!res.ok) { renderAttribution([], 'Attribution unavailable (' + res.status + ')'); return; }
      renderAttribution(await res.json(), '');
    } catch (err) {
      console.error('loadAttribution failed:', err);
      renderAttribution([], 'Attribution unavailable');
    }
  }

  async function loadReports() {
    const daysEl = document.getElementById('reports-days');
    const days = daysEl ? daysEl.value : '30';
    const totalEl = document.getElementById('reports-total-cost');
    // A failed read leaves the em dash, so an old total never stays on screen.
    if (totalEl) totalEl.textContent = '\u2014';
    const dataStartEl = document.getElementById('reports-data-start');
    // A failed read, or a report without the field, leaves the line empty.
    if (dataStartEl) dataStartEl.textContent = '';
    await loadAttribution(days);
    try {
      const res = await window.api('/api/tools/get_fleet_report', {
        method: 'POST',
        body: JSON.stringify({ args: { days: Number(days) } }),
      });
      if (!res.ok) { console.error('loadReports failed:', res.status); return; }
      const body = await res.json();
      if (body.isError) { console.error('loadReports failed:', body); return; }
      const data = JSON.parse(body.content[0].text);

      if (dataStartEl && typeof data.dataStartsAt === 'number') {
        dataStartEl.textContent = 'Data in this period starts on '
          + new Date(data.dataStartsAt).toISOString().slice(0, 10) + ' (UTC).';
      }

      const byModel = data.byModel || [];
      let reportedTotal = 0;
      let estimateTotal = 0;
      let hasCost = false;
      for (const m of byModel) {
        if (typeof m.costUsd === 'number') { reportedTotal += m.costUsd; hasCost = true; }
        if (typeof m.estimatedCostUsd === 'number') { estimateTotal += m.estimatedCostUsd; hasCost = true; }
      }
      if (totalEl) {
        if (!hasCost) {
          totalEl.textContent = 'Total cost, last ' + Number(days) + ' days: \u2014';
        } else {
          let text = 'Total cost, last ' + Number(days) + ' days: $' + (reportedTotal + estimateTotal).toFixed(2);
          if (estimateTotal > 0) text += ' (includes $' + estimateTotal.toFixed(2) + ' estimate)';
          totalEl.textContent = text;
        }
      }

      const fleetBody = document.getElementById('reports-fleet-body');
      const fleetEmpty = document.getElementById('reports-fleet-empty');
      const countEl = document.getElementById('reports-repo-count');
      fleetBody.innerHTML = '';
      if (!data.byRepo || data.byRepo.length === 0) {
        fleetEmpty.classList.remove('hidden');
        if (countEl) countEl.textContent = '(0 repos)';
      } else {
        fleetEmpty.classList.add('hidden');
        if (countEl) countEl.textContent = '(' + plural(data.byRepo.length, 'repo') + ')';
        for (const r of data.byRepo) {
          const tr = document.createElement('tr');
          tr.innerHTML = '<td><span class="mono">' + window.esc(r.repo) + '</span></td>'
            + '<td>' + r.jobs + '</td>'
            + '<td>' + r.issues + '</td>'
            + '<td>' + r.completed + '</td>'
            + '<td>' + r.failed + '</td>'
            + '<td>' + r.merged + '</td>'
            + '<td>' + fmtPasses(r.avgPasses) + '</td>'
            + '<td>' + fmtCostWithEstimate(r.costUsd, r.estimatedCostUsd) + '</td>';
          fleetBody.appendChild(tr);
        }
      }

      const modelBody = document.getElementById('reports-model-body');
      modelBody.innerHTML = '';
      const models = data.byModel || [];
      document.getElementById('reports-model-empty').classList.toggle('hidden', models.length > 0);
      for (const m of models) {
        const tr = document.createElement('tr');
        const values = [m.stage, m.agent, m.provider, m.model, m.calls, m.failedCalls,
          m.timedOutCalls, fmtTokens(m.tokensIn), fmtTokens(m.tokensOut), fmtCostWithEstimate(m.costUsd, m.estimatedCostUsd), m.jobs,
          pct(m.oneShotPct), m.approvedJobs, pct(m.approvedPct), fmtPasses(m.avgPasses), fmtDur(m.avgDurationMs), m.stoppedJobs];
        tr.innerHTML = values.map(v => '<td>' + window.esc(v == null ? '\u2014' : String(v)) + '</td>').join('');
        modelBody.appendChild(tr);
      }

      const abBody = document.getElementById('reports-ab-test-body');
      abBody.innerHTML = '';
      const abTest = data.abTest || [];
      document.getElementById('reports-ab-test').classList.toggle('hidden', abTest.length === 0);
      for (const project of abTest) {
        const stageName = String(project.stage);
        const stageLabel = stageName.charAt(0).toUpperCase() + stageName.slice(1);
        // A planning entry adds the stage's own run count and duration; an
        // implementation and review entries use only the result columns.
        const hasStageColumns = stageName === 'planning';
        const stageColumns = hasStageColumns ? [stageLabel + ' jobs', stageLabel + ' avg time'] : [];
        const colspan = 16 + stageColumns.length;
        const changedModel = ['first', 'second'].some(group =>
          Array.isArray(project[group].selections) && project[group].selections.length >= 2);
        const heading = document.createElement('tr');
        heading.innerHTML = '<th colspan="' + colspan + '" title="' + window.escAttr(stageName) + '"><h4>' + window.esc(project.projectKey) + ' — ' + window.esc(stageName) + '</h4>' +
          (stageName === 'planning' ? '<p>Result columns are the implementation results of the issues of each group.</p>' : stageName === 'review' ? '<p>Result columns are the implementation results of the issues of each group; usage and cost come from review calls.</p>' : '') +
          (changedModel ? '<p>The model of a group changed in this period. The group row is the total. Each model has its own row below; models of one group ran at different times, so compare them with care.</p>' : '') + '</th>';
        abBody.appendChild(heading);
        const columns = document.createElement('tr');
        columns.innerHTML = stageColumns.concat(AB_COLUMN_LABELS).map(cell => '<th scope="col">' + window.esc(cell) + '</th>').join('');
        abBody.appendChild(columns);
        // A model's results have no movedIssues, so that cell shows the em dash.
        const appendRow = (groupLabel, provider, model, m) => {
          const stageValues = hasStageColumns ? [m.stageJobs, fmtDur(m.stageAvgDurationMs)] : [];
          const values = stageValues.concat([project.projectKey, groupLabel, provider, model, m.issues, m.movedIssues,
            m.jobs, pct(m.oneShotPct), m.approvedJobs, pct(m.approvedPct), fmtPasses(m.avgPasses),
            fmtDur(m.avgDurationMs), m.stoppedJobs, fmtCostWithEstimate(m.costUsd, m.estimatedCostUsd), fmtTokens(m.tokensIn), fmtTokens(m.tokensOut)]);
          const tr = document.createElement('tr');
          tr.innerHTML = values.map(v => '<td>' + window.esc(v == null ? '—' : String(v)) + '</td>').join('');
          abBody.appendChild(tr);
        };
        for (const group of ['first', 'second']) {
          const m = project[group];
          // An older report has no selections field; fall back to the legacy labels.
          const selections = Array.isArray(m.selections) ? m.selections : [];
          // Each cell is replaced only when its own label is null: provider and model
          // are computed independently, so one can be known while the other is not.
          let providerValue = m.provider;
          let modelValue = m.model;
          if (m.model == null && selections.length > 0) {
            const models = [];
            for (const s of selections) {
              const model = String(s.model);
              const entry = models.find(candidate => candidate.model === model);
              if (entry) entry.jobs += s.jobs;
              else models.push({ model, jobs: s.jobs });
            }
            modelValue = models.map(entry => entry.model + ' (' + plural(entry.jobs, 'job') + ')').join(', ');
          }
          if (m.provider == null && selections.length > 0) {
            const providers = [];
            // Each selection lists its providers once. An older report has no such list,
            // so its provider text names one provider and is used as it is.
            for (const s of selections) {
              for (const provider of Array.isArray(s.providers) ? s.providers : [String(s.provider)]) {
                if (!providers.includes(provider)) providers.push(provider);
              }
            }
            providerValue = providers.join(', ');
          }
          appendRow(group, providerValue, modelValue, m);
          if (selections.length >= 2 && selections.every(s => s.results)) {
            for (const s of selections) appendRow(group + ' \u00b7 ' + s.model, s.provider, s.model, s.results);
          }
        }
      }

      const oneShotEl = document.getElementById('reports-oneshot');
      const eventualEl = document.getElementById('reports-eventual');
      const escapeEl = document.getElementById('reports-escape');
      if (oneShotEl) oneShotEl.textContent = pct(data.oneShotPct);
      if (eventualEl) eventualEl.textContent = pct(data.eventualPct);
      if (escapeEl) escapeEl.textContent = pct(data.escapeRate);

      const planningBody = document.getElementById('reports-planning-body');
      planningBody.innerHTML = '';
      const cohorts = [['Planned', data.planning && data.planning.planned], ['Unplanned', data.planning && data.planning.unplanned]];
      for (let i = 0; i < cohorts.length; i++) {
        const label = cohorts[i][0];
        const cohort = cohorts[i][1];
        if (!cohort) continue;
        const tr = document.createElement('tr');
        tr.innerHTML = '<td>' + window.esc(label) + '</td>'
          + '<td>' + cohort.jobs + '</td>'
          + '<td>' + pct(cohort.oneShotPct) + '</td>'
          + '<td>' + fmtPasses(cohort.avgPasses) + '</td>'
          + '<td>' + fmtCost(cohort.avgCostUsd) + '</td>'
          + '<td>' + pct(cohort.mergedPct) + '</td>';
        planningBody.appendChild(tr);
      }

      const runaBody = document.getElementById('reports-runaways-body');
      const runaEmpty = document.getElementById('reports-runaways-empty');
      runaBody.innerHTML = '';
      if (!data.runaways || data.runaways.length === 0) {
        runaEmpty.classList.remove('hidden');
      } else {
        runaEmpty.classList.add('hidden');
        for (const r of data.runaways) {
          const tr = document.createElement('tr');
          tr.innerHTML = '<td><a href="#runners" class="text-accent mono">' + window.esc(r.issueIdentifier) + '</a></td>'
            + '<td><span class="mono">' + window.esc(r.repo) + '</span></td>'
            + '<td>' + r.dispatches + '</td>'
            + '<td>' + r.consecutiveFailures + '</td>';
          runaBody.appendChild(tr);
        }
      }
    } catch (err) {
      console.error('loadReports failed:', err);
    }
  }

  window.loadReports = loadReports;

  window.registerPage('reports', function () {
    loadReports();
  });
})();
`;
