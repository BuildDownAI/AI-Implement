import { describe, expect, it } from "vitest";
import { kgPipelinesHtml, kgPipelinesScript } from "../pages/kg-pipelines.js";
import { deploymentsHtml, deploymentsScript } from "../pages/deployments.js";
import { mountAdminPage } from "../../__tests__/helpers/fixtures/admin-ui.js";

describe("kg pipelines page", () => {
  it("is a hidden data-page section with its own message box", () => {
    expect(kgPipelinesHtml).toContain('<section data-page="kg-pipelines" hidden>');
    expect(kgPipelinesHtml).toContain('<div id="kg-pipelines-error" hidden></div>');
    expect(kgPipelinesHtml).toContain("Knowledge Graph Pipelines");
  });

  it("carries every card id, and Deployments carries none", () => {
    for (const id of ["kg-refresh-card", "kg-refresh-badge", "kg-refresh-stamp", "kg-refresh-last", "kg-sidecar-status", "kg-refresh-btn", "kg-accept-btn", "kg-cancel-btn", "kg-current-run", "kg-materialize-controls", "btn-kg-materialize-rdflib", "btn-kg-materialize-direct", "kg-materialize-source"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
      expect(deploymentsHtml).not.toContain(id);
    }
  });

  it("showMessage writes into #kg-pipelines-error, never #deployments-error", () => {
    expect(kgPipelinesScript).toContain("document.getElementById('kg-pipelines-error')");
    expect(kgPipelinesScript).not.toContain("deployments-error");
  });

  it("registers the page with both 15s pollers", () => {
    expect(kgPipelinesScript).toContain("setInterval(loadKgStatus, 15000)");
    expect(kgPipelinesScript).toContain("window.registerPage('kg-pipelines'");
  });

  it("leaves no KG card code on Deployments but keeps the deploy-side KG text", () => {
    expect(deploymentsScript).not.toContain("loadKgStatus");
    expect(deploymentsScript).not.toContain("loadKgMaterializeMode");
    expect(deploymentsScript).not.toContain("/api/kg/");
    expect(deploymentsScript).toContain("setInterval(loadDeployments, 30000)");
    expect(deploymentsScript).toContain("plural(w.count, 'KG ingest run')");
  });
});

describe("kg refresh card", () => {
  it("declares the kg-refresh element ids", () => {
    for (const id of ["kg-refresh-card", "kg-refresh-badge", "kg-refresh-stamp", "kg-refresh-last", "kg-refresh-btn", "kg-sidecar-status"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
    }
  });

  it("renders the sidecar liveness state beside the stage badge and hides it before the first probe (AII-650)", () => {
    // The element ships hidden; the script shows the warning with the probe's lastError when the
    // sidecar is unavailable, a one-line "reachable" when a probe has run, and hides it otherwise.
    expect(kgPipelinesHtml).toContain('id="kg-sidecar-status" hidden');
    expect(kgPipelinesScript).toContain("const sidecarEl = document.getElementById('kg-sidecar-status')");
    expect(kgPipelinesScript).toContain("if (data.kgUnavailable) {");
    expect(kgPipelinesScript).toContain("'⚠️ KG sidecar not serving — ' + ((data.sidecar && data.sidecar.lastError) || 'unknown error')");
    expect(kgPipelinesScript).toContain("} else if (data.sidecar && data.sidecar.checkedAt) {");
    expect(kgPipelinesScript).toContain("sidecarEl.textContent = 'KG sidecar: reachable'");
    expect(kgPipelinesScript).toContain("sidecarEl.hidden = true");
  });

  it("calls /api/kg/status for status", () => {
    expect(kgPipelinesScript).toContain("/api/kg/status");
  });

  it("exposes triggerKgRefresh", () => {
    expect(kgPipelinesScript).toContain("window.triggerKgRefresh");
  });

  it("posts to /api/kg/refresh for the refresh trigger", () => {
    expect(kgPipelinesScript).toContain("window.api('/api/kg/refresh', { method: 'POST' })");
  });

  it("maps every stage to a badge via the shared setStatusBadge", () => {
    // Each new stage must pass through setStatusBadge — a textContent write drops the dot span.
    for (const [kind, label] of [
      ["running", "checking"],
      ["running", "running"],   // ingest-running
      ["running", "landing"],   // snapshot-landed
      ["running", "staging"],
      ["success", "serving"],
      ["warn", "awaiting decision"],
      ["warn", "reverted"],
      ["fail", "failed"],
      ["warn", "degraded"],     // kgDegraded fallback
      ["neutral", "stale"],     // ingest-needed fallback
    ] as const) {
      expect(kgPipelinesScript).toContain(`, '${kind}', '${label}')`);
    }
  });

  it("emits stage-specific progress text for each in-progress stage", () => {
    expect(kgPipelinesScript).toContain("Checking KG source repo for a newer snapshot");
    expect(kgPipelinesScript).toContain("Runner job dispatched");
    expect(kgPipelinesScript).toContain("waiting for snapshot commit");
    expect(kgPipelinesScript).toContain("Snapshot commit confirmed");
    expect(kgPipelinesScript).toContain("starting local staging");
    expect(kgPipelinesScript).toContain("Staging new graph overlay");
  });

  it("falls back to running:true for older responses without a stage field", () => {
    // Older orchestrators omit stage; the UI must not crash or show an empty badge.
    expect(kgPipelinesScript).toContain("data.stage || (data.running ? 'checking' : 'idle')");
  });

  it("disables the refresh button while running or deploy-held", () => {
    expect(kgPipelinesScript).toContain("!!data.running || !!data.deployHeld");
  });

  it("shows the 422 callback-unconfigured message as a warning, not an error", () => {
    // The 422 is an expected configuration gap, not a server fault.
    expect(kgPipelinesScript).toContain("res.status === 422 && body.precondition === 'callback-unconfigured'");
    expect(kgPipelinesScript).toContain("RUNNER_CALLBACK_BASE_URL");
    expect(kgPipelinesScript).toContain("RUNNER_TOKEN_SECRET");
  });

  it("shows a 409 deploy-held warning distinct from refresh-in-progress", () => {
    expect(kgPipelinesScript).toContain("body.error === 'deploy-in-progress'");
    expect(kgPipelinesScript).toContain("A deploy is in progress");
    expect(kgPipelinesScript).toContain("A refresh is already in progress.");
  });
});

describe("kg materialize-mode control (AII-602)", () => {
  it("declares the materialize control element ids", () => {
    for (const id of [
      "kg-materialize-controls",
      "btn-kg-materialize-rdflib",
      "btn-kg-materialize-direct",
      "kg-materialize-source",
    ]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
    }
  });

  it("fetches /api/kg/materialize-mode for the current mode", () => {
    expect(kgPipelinesScript).toContain("/api/kg/materialize-mode");
  });

  it("posts direct: true/false to /api/kg/materialize-mode when toggled", () => {
    expect(kgPipelinesScript).toContain("window.setKgMaterializeDirect");
    expect(kgPipelinesScript).toContain("{ method: 'POST', body: JSON.stringify({ direct: direct }) }");
  });

  it("wires the rdflib and direct buttons to setKgMaterializeDirect with the right argument", () => {
    expect(kgPipelinesHtml).toContain("onclick=\"window.setKgMaterializeDirect(false)\"");
    expect(kgPipelinesHtml).toContain("onclick=\"window.setKgMaterializeDirect(true)\"");
  });

  it("has no env-pinned warning or disabled handling (AII-1109)", () => {
    expect(kgPipelinesHtml).not.toContain("kg-materialize-env-warning");
    expect(kgPipelinesScript).not.toContain("kg-materialize-env-warning");
    expect(kgPipelinesScript).not.toContain("envPinned");
  });

  it("registers loadKgMaterializeMode on page load and on a poll interval", () => {
    expect(kgPipelinesScript).toContain("loadKgMaterializeMode();");
    expect(kgPipelinesScript).toContain("setInterval(loadKgMaterializeMode, 15000)");
  });

  it("renders the runs table after the refresh card, filtered to kg-refresh", () => {
    for (const id of ["kglog-body", "kglog-time-type", "kglog-count", "kglog-empty"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
      expect(kgPipelinesHtml.indexOf(`id="${id}"`)).toBeGreaterThan(kgPipelinesHtml.indexOf('id="kg-refresh-card"'));
    }
    expect(kgPipelinesScript).toContain("if (window.createDispatchLog) window.createDispatchLog('kglog'");
    expect(kgPipelinesScript).toContain("e.phase === 'kg-refresh'");
  });
});

describe("kg fly machine profile control (AII-1116)", () => {
  type Reply = { status: number; body: unknown };
  const profile = { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000, source: "profile" };

  function mount(opts: { flyMachine?: unknown; runProfile?: unknown; saveReply?: Reply }) {
    const calls: { url: string; body: unknown }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/tools/get_kg_status") {
        const { source, ...config } = (opts.flyMachine ?? profile) as typeof profile;
        const payload = { runProfile: opts.runProfile ?? { backend: "fly-machines", config, source } };
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: JSON.stringify(payload) }] }) };
      }
      if (url === "/api/tools/set_run_profile") {
        const r = opts.saveReply ?? { status: 200, body: { content: [{ type: "text", text: "{}" }] } };
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: kgPipelinesHtml, script: kgPipelinesScript, route: "kg-pipelines", api });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    return { win, doc, el, calls, settle };
  }

  it("declares the controls", () => {
    for (const id of ["kg-fly-machine-controls", "btn-kg-fly-cpu-shared", "btn-kg-fly-cpu-performance", "kg-fly-cpus", "kg-fly-memory-mb", "kg-fly-idle-hours", "btn-kg-fly-save", "kg-fly-machine-effective"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
    }
  });

  it("renders the effective line and the inputs from get_kg_status", async () => {
    const { win, el, calls, settle } = mount({});
    await win.loadKgRunProfile();
    expect(calls[0]).toEqual({ url: "/api/tools/get_kg_status", body: { args: {} } });
    expect(el("kg-fly-machine-effective").textContent).toBe("next Fly run: performance, 2 CPU / 8192 MB, idle 7 d (profile)");
    expect(el("kg-fly-cpus").value).toBe("2");
    expect(el("kg-fly-memory-mb").value).toBe("8192");
    expect(el("kg-fly-idle-hours").value).toBe("168");
    expect(el("btn-kg-fly-cpu-performance").classList.contains("btn-primary")).toBe(true);
    expect(el("btn-kg-fly-save").disabled).toBe(true);
    await settle();
  });

  it("ends the line in (default) for a default profile", async () => {
    const { win, el } = mount({ flyMachine: { ...profile, source: "default" } });
    await win.loadKgRunProfile();
    expect(el("kg-fly-machine-effective").textContent).toMatch(/\(default\)$/);
  });

  it("enables Save on change, disables it on revert, and posts only the changed field", async () => {
    const { win, el, calls, settle } = mount({});
    await win.loadKgRunProfile();
    el("kg-fly-memory-mb").value = "4096";
    win.refreshKgFlyDirty();
    expect(el("btn-kg-fly-save").disabled).toBe(false);
    el("kg-fly-memory-mb").value = "8192";
    win.refreshKgFlyDirty();
    expect(el("btn-kg-fly-save").disabled).toBe(true);
    el("kg-fly-memory-mb").value = "4096";
    win.refreshKgFlyDirty();
    await win.saveKgFlyMachine();
    await settle();
    const save = calls.find((c) => c.url === "/api/tools/set_run_profile");
    expect(save?.body).toEqual({ args: { pipeline: "kg-refresh", backend: "fly-machines", patch: { memoryMb: 4096 } } });
    expect(calls.filter((c) => c.url === "/api/tools/get_kg_status").length).toBe(2);
  });

  it("posts the idle hours as whole milliseconds and the cpu kind when it changes", async () => {
    const { win, el, calls } = mount({});
    await win.loadKgRunProfile();
    el("kg-fly-idle-hours").value = "1.5";
    win.setKgFlyCpuKind("shared");
    await win.saveKgFlyMachine();
    const save = calls.find((c) => c.url === "/api/tools/set_run_profile");
    expect(save?.body).toEqual({ args: { pipeline: "kg-refresh", backend: "fly-machines", patch: { cpuKind: "shared", idleTimeoutMs: 5400000 } } });
  });

  it("shows a 400 answer's error in #kg-pipelines-error", async () => {
    const wrapped = { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "memoryMb must be at least 2048 per CPU" } }) }] };
    const { win, el } = mount({ saveReply: { status: 200, body: wrapped } });
    await win.loadKgRunProfile();
    el("kg-fly-memory-mb").value = "1024";
    win.refreshKgFlyDirty();
    await win.saveKgFlyMachine();
    expect(el("kg-pipelines-error").textContent).toContain("memoryMb must be at least 2048 per CPU");
    expect(el("kg-pipelines-error").hidden).toBe(false);
  });

  it("shows 'admin only' for a 403 and leaves the inputs alone", async () => {
    for (const reply of [
      { status: 403, body: { error: "forbidden" } },
      { status: 200, body: { isError: true, content: [{ type: "text", text: "forbidden: set_run_profile requires the admin role" }] } },
    ]) {
      const { win, el } = mount({ saveReply: reply });
      await win.loadKgRunProfile();
      el("kg-fly-memory-mb").value = "4096";
      win.refreshKgFlyDirty();
      await win.saveKgFlyMachine();
      expect(el("kg-pipelines-error").textContent).toBe("admin only");
      expect(el("kg-fly-memory-mb").value).toBe("4096");
      expect(el("btn-kg-fly-save").disabled).toBe(false);
    }
  });

  it("shows 'profile unavailable (503)' on a failed read and leaves the inputs alone", async () => {
    const { win, el } = mount({});
    await win.loadKgRunProfile();
    const before = el("kg-fly-memory-mb").value;
    win.api = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await win.loadKgRunProfile();
    expect(el("kg-run-profile-error").textContent).toBe("run profile unavailable (503)");
    expect(el("kg-fly-memory-mb").value).toBe(before);
    expect(el("btn-kg-fly-save").disabled).toBe(true);
  });

  it("hides every run-profile row and shows 'admin only' when the read answers 403", async () => {
    const { win, el } = mount({});
    await win.loadKgRunProfile();
    win.api = async () => ({ ok: false, status: 403, json: async () => ({}) });
    await win.loadKgRunProfile();
    expect(el("kg-run-profile-error").textContent).toBe("run profile unavailable (admin only)");
    expect(el("kg-run-profile-error").hidden).toBe(false);
    for (const id of ["kg-fly-machine-controls", "kg-fly-machine-effective", "kg-gha-controls", "kg-gha-note"]) {
      expect(el(id).hidden).toBe(true);
    }
  });

  it("does not overwrite edited inputs on a poll", async () => {
    const { win, el } = mount({});
    await win.loadKgRunProfile();
    el("kg-fly-memory-mb").value = "4096";
    win.refreshKgFlyDirty();
    await win.loadKgRunProfile();
    expect(el("kg-fly-memory-mb").value).toBe("4096");
  });
});

describe("kg backend control (AII-1218)", () => {
  function mount(executionMode: unknown) {
    const api = async (url: string) => {
      if (url === "/api/tools/get_kg_status") {
        const backend = (executionMode as { effective: string }).effective;
        const runProfile =
          backend === "fly-machines"
            ? { backend, config: { cpuKind: "performance", cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000 }, source: "default" }
            : backend === "github-actions"
              ? { backend, config: { jobTimeoutMinutes: 90 }, source: "default" }
              : undefined;
        const payload = { executionMode, runProfile };
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: JSON.stringify(payload) }] }) };
      }
      if (url === "/api/kg/execution-mode") return { ok: true, status: 200, json: async () => ({ mode: "fly-machines", source: "db" }) };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: kgPipelinesHtml, script: kgPipelinesScript, route: "kg-pipelines", api });
    return { win, text: (id: string) => doc.getElementById(id)!.textContent, hidden: (id: string) => (doc.getElementById(id) as HTMLElement).hidden, doc };
  }

  it("declares the Backend buttons wired to setKgExecutionMode, and fetches the endpoint", () => {
    expect(kgPipelinesHtml).toContain("onclick=\"window.setKgExecutionMode('github-actions')\"");
    expect(kgPipelinesHtml).toContain("onclick=\"window.setKgExecutionMode('fly-machines')\"");
    for (const id of ["btn-kg-backend-gha", "btn-kg-backend-fly", "kg-backend-source", "kg-backend-effective"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
    }
    expect(kgPipelinesScript).toContain("/api/kg/execution-mode");
  });

  it("paints the buttons and source from GET /api/kg/execution-mode", async () => {
    const { win, doc, text } = mount({ effective: "fly-machines", source: "kg-setting", setting: "fly-machines" });
    await win.loadKgExecutionMode();
    expect(doc.getElementById("btn-kg-backend-fly")!.classList.contains("btn-primary")).toBe(true);
    expect(doc.getElementById("btn-kg-backend-gha")!.classList.contains("btn-primary")).toBe(false);
    expect(text("kg-backend-source")).toBe("(db)");
  });

  it("shows the Fly rows when the effective backend is Fly", async () => {
    const { win, text, hidden } = mount({ effective: "fly-machines", source: "kg-setting", setting: "fly-machines" });
    await win.loadKgRunProfile();
    expect(hidden("kg-fly-machine-controls")).toBe(false);
    expect(hidden("kg-fly-machine-effective")).toBe(false);
    expect(text("kg-backend-effective")).toBe("next run: Fly machines (KG setting)");
  });

  it("hides the Fly rows when the effective backend is GitHub Actions", async () => {
    const { win, hidden } = mount({ effective: "github-actions", source: "kg-setting", setting: "github-actions" });
    await win.loadKgRunProfile();
    expect(hidden("kg-fly-machine-controls")).toBe(true);
    expect(hidden("kg-fly-machine-effective")).toBe(true);
  });

  it("shows only the GitHub Actions row when the effective backend is GitHub Actions", async () => {
    const { win, hidden } = mount({ effective: "github-actions", source: "kg-setting", setting: "github-actions" });
    await win.loadKgRunProfile();
    expect(hidden("kg-gha-controls")).toBe(false);
    expect(hidden("kg-gha-note")).toBe(false);
  });

  it("hides every run-profile row for local Docker", async () => {
    const { win, hidden } = mount({ effective: "local-docker", source: "runner-mode", setting: "fly-machines" });
    await win.loadKgRunProfile();
    for (const id of ["kg-fly-machine-controls", "kg-fly-machine-effective", "kg-gha-controls", "kg-gha-note"]) expect(hidden(id)).toBe(true);
  });

  it.each([
    [{ effective: "fly-machines", source: "runner-mode", setting: "fly-machines" }, "next run: Fly machines (runner mode fly)"],
    [{ effective: "github-actions", source: "runner-mode", setting: "fly-machines" }, "next run: GitHub Actions (runner mode gha overrides the KG setting)"],
    [{ effective: "github-actions", source: "fly-unconfigured", setting: "fly-machines" }, "next run: GitHub Actions (Fly not configured)"],
  ])("names the source on the effective line: %j", async (em, line) => {
    const { win, text } = mount(em);
    await win.loadKgRunProfile();
    expect(text("kg-backend-effective")).toBe(line);
  });
});

describe("kg github-actions run profile (AII-1245)", () => {
  const ghaProfile = { backend: "github-actions", config: { jobTimeoutMinutes: 90 }, source: "default" };

  let current: unknown = ghaProfile;

  function mount(saveReply?: { status: number; body: unknown }) {
    current = ghaProfile;
    const calls: { url: string; body: unknown }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/tools/get_kg_status") {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: JSON.stringify({ runProfile: current }) }] }) };
      }
      if (url === "/api/tools/set_run_profile") {
        const r = saveReply ?? { status: 200, body: { content: [{ type: "text", text: "{}" }] } };
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: kgPipelinesHtml, script: kgPipelinesScript, route: "kg-pipelines", api });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement;
    return { win, el, calls };
  }

  it("renders the stored timeout, the note, and no Fly controls", async () => {
    const { win, el } = mount();
    await win.loadKgRunProfile();
    expect(el("kg-gha-job-timeout").value).toBe("90");
    expect(el("kg-gha-controls").hidden).toBe(false);
    expect(el("kg-fly-machine-controls").hidden).toBe(true);
    expect(el("kg-gha-note").textContent).toBe(
      "Runner size comes from the KG repo's `AI_IMPLEMENT_RUNNER_LABEL` Actions variable. GitHub owns the machines, so there is no kept machine or idle time.",
    );
    expect(el("btn-kg-gha-save").disabled).toBe(true);
  });

  it("saves through set_run_profile with the github-actions backend", async () => {
    const { win, el, calls } = mount();
    await win.loadKgRunProfile();
    el("kg-gha-job-timeout").value = "120";
    win.refreshKgGhaDirty();
    expect(el("btn-kg-gha-save").disabled).toBe(false);
    await win.saveKgGhaProfile();
    const save = calls.find((c) => c.url === "/api/tools/set_run_profile");
    expect(save?.body).toEqual({ args: { pipeline: "kg-refresh", backend: "github-actions", patch: { jobTimeoutMinutes: 120 } } });
  });

  it("shows a 400 answer's error in #kg-pipelines-error", async () => {
    const wrapped = { content: [{ type: "text", text: JSON.stringify({ status: 400, body: { error: "jobTimeoutMinutes must be between 10 and 360" } }) }] };
    const { win, el } = mount({ status: 200, body: wrapped });
    await win.loadKgRunProfile();
    el("kg-gha-job-timeout").value = "120";
    win.refreshKgGhaDirty();
    await win.saveKgGhaProfile();
    expect(el("kg-pipelines-error").textContent).toContain("jobTimeoutMinutes must be between 10 and 360");
    expect(el("kg-pipelines-error").hidden).toBe(false);
  });

  it("blocks out-of-range and non-integer timeouts", async () => {
    const { win, el, calls } = mount();
    await win.loadKgRunProfile();
    for (const v of ["5", "400", "90.5", ""]) {
      el("kg-gha-job-timeout").value = v;
      win.refreshKgGhaDirty();
      expect(el("btn-kg-gha-save").disabled).toBe(true);
    }
    await win.saveKgGhaProfile();
    expect(calls.some((c) => c.url === "/api/tools/set_run_profile")).toBe(false);
  });

  it("keeps a dirty value across a poll and after a 403", async () => {
    const { win, el } = mount({ status: 403, body: { error: "forbidden" } });
    await win.loadKgRunProfile();
    el("kg-gha-job-timeout").value = "120";
    win.refreshKgGhaDirty();
    await win.loadKgRunProfile();
    expect(el("kg-gha-job-timeout").value).toBe("120");
    await win.saveKgGhaProfile();
    expect(el("kg-pipelines-error").textContent).toBe("admin only");
    expect(el("kg-gha-job-timeout").value).toBe("120");
  });

  it("drops a half-typed edit when the effective backend flips and flips back", async () => {
    const flyProfile = { backend: "fly-machines", config: { cpuKind: "shared", cpus: 1, memoryMb: 2048, idleTimeoutMs: 3600000 }, source: "default" };
    const { win, el } = mount();
    current = flyProfile;
    await win.loadKgRunProfile();
    el("kg-fly-cpus").value = "4";
    win.refreshKgFlyDirty();
    expect(el("btn-kg-fly-save").disabled).toBe(false);
    current = ghaProfile;
    await win.loadKgRunProfile();
    expect(el("kg-fly-machine-controls").hidden).toBe(true);
    expect(el("kg-gha-job-timeout").value).toBe("90");
    current = flyProfile;
    await win.loadKgRunProfile();
    expect(el("kg-fly-cpus").value).toBe("1");
    expect(el("btn-kg-fly-save").disabled).toBe(true);
  });
});

describe("kg current run card (AII-1260)", () => {
  type Run = { triggerId: string; step: string | null; decisions: string[]; held: unknown };
  const held = {
    snapshotPr: 7,
    snapshotPrUrl: "https://github.com/o/kg/pull/7",
    decideBy: 1760000000000,
    partTable: [{ part: "<img src=x onerror=alert(1)>", prev: "100", new: "40" }],
  };

  function mount(opts: { currentRun: Run | null; stage?: string; statusOk?: boolean; statusError?: number; statusRejects?: boolean; decideReply?: unknown; confirm?: boolean; deployPolls?: number; lastRefresh?: unknown; deployHeld?: boolean }) {
    const calls: { url: string; body: unknown }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/kg/status") {
        if (opts.statusRejects) throw new Error("network down");
        if (opts.deployPolls && opts.deployPolls-- > 0) return { ok: false, status: 409, json: async () => ({ error: "deploy-in-progress" }) };
        if (opts.statusOk === false) return { ok: false, status: opts.statusError ?? 500, json: async () => ({}) };
        const stage = opts.stage ?? (opts.currentRun ? "ingest-running" : "serving");
        return { ok: true, status: 200, json: async () => ({ stage, servedStamp: "abc", lastRefresh: opts.lastRefresh ?? null, currentRun: opts.currentRun, ...(opts.deployHeld !== undefined ? { deployHeld: opts.deployHeld } : {}) }) };
      }
      if (url === "/api/tools/decide_kg_refresh") {
        return { ok: true, status: 200, json: async () => opts.decideReply ?? { content: [{ type: "text", text: "{}" }] } };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({
      html: kgPipelinesHtml,
      script: kgPipelinesScript,
      route: "kg-pipelines",
      api,
      before: (w) => { w.confirm = () => opts.confirm ?? true; },
    });
    const visibleButtons = () =>
      ["kg-refresh-btn", "kg-accept-btn", "kg-cancel-btn"]
        .map((id) => doc.getElementById(id) as HTMLElement)
        .filter((b) => !(b as HTMLElement).hidden)
        .map((b) => (b.textContent ?? "").trim());
    return { win, doc, calls, visibleButtons };
  }

  async function heldMount(extra: Record<string, unknown>) {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held: { ...held, ...extra } }, stage: "awaiting-decision" });
    const prompts: string[] = [];
    m.win.confirm = (t: string) => { prompts.push(t); return true; };
    await m.win.loadKgStatus();
    return { ...m, prompts };
  }
  const SHRINK_PROMPT = "Accept the new baseline? This lands the held snapshot even though a tracked part shrank, overriding the zero-shrink/50% guard for this run. Review the part table first.";

  it("held tracker-missing: names the failed teams as text, creating no element", async () => {
    const m = await heldMount({ cause: "tracker-missing", failedTeams: ["ACME", "<img src=x onerror=alert(1)>"] });
    const why = m.doc.getElementById("kg-current-run")?.children[1] as HTMLElement;
    expect(why.textContent).toBe("Why: tracker data could not be read for ACME, <img src=x onerror=alert(1)>. The tracker parts of this snapshot are missing or reduced.");
    expect(why.querySelector("img")).toBeNull();
    expect(why.children.length).toBe(0);
  });

  it("held tracker-missing with no failed teams: not fetched line", async () => {
    const m = await heldMount({ cause: "tracker-missing", failedTeams: [] });
    expect(m.doc.getElementById("kg-current-run")?.children[1]?.textContent).toBe("Why: tracker data was not fetched this run.");
  });

  it("held shrink and held with no cause: shrink line", async () => {
    const a = await heldMount({ cause: "shrink", failedTeams: [] });
    expect(a.doc.getElementById("kg-current-run")?.children[1]?.textContent).toBe("Why: a snapshot part shrank past the guard.");
    const b = await heldMount({});
    expect(b.doc.getElementById("kg-current-run")?.children[1]?.textContent).toBe("Why: a snapshot part shrank past the guard.");
  });

  it("Accept prompt names failed teams for tracker-missing, unchanged for shrink, with no extra status request", async () => {
    const t = await heldMount({ cause: "tracker-missing", failedTeams: ["ACME", "BETA"] });
    const before = t.calls.length;
    const p = t.win.decideKgRefresh("accept");
    expect(t.calls.slice(before).map((c) => c.url)).toEqual(["/api/tools/decide_kg_refresh"]);
    await p;
    expect(t.prompts[0]).toContain("ACME, BETA");
    expect(t.prompts[0]).toContain("missing or reduced");
    const s = await heldMount({ cause: "shrink" });
    await s.win.decideKgRefresh("accept");
    expect(s.prompts[0]).toBe(SHRINK_PROMPT);
    const n = await heldMount({});
    await n.win.decideKgRefresh("accept");
    expect(n.prompts[0]).toBe(SHRINK_PROMPT);
  });

  it("no current run: stamp, last outcome and Refresh graph now only", async () => {
    const { win, doc, visibleButtons } = mount({ currentRun: null });
    await win.loadKgStatus();
    expect(doc.getElementById("kg-refresh-stamp")?.textContent).toBe("Served graph stamp: abc");
    expect(doc.getElementById("kg-refresh-last")?.textContent).toBe("No refresh has run since boot.");
    expect(visibleButtons()).toEqual(["Refresh graph now"]);
    expect((doc.getElementById("kg-current-run") as HTMLElement).hidden).toBe(true);
  });

  it("links the current run to the Restate UI, and idle has no link", async () => {
    const m = mount({ currentRun: { triggerId: "trg/1", step: "ingest", decisions: [], held: null } });
    await m.win.loadKgStatus();
    const a = m.doc.querySelector("#kg-current-run a") as HTMLAnchorElement;
    expect(a.textContent).toBe("Open in Restate UI");
    expect(a.getAttribute("href")).toBe("/ui/workflows/KgRefresh/trg%2F1");
    const idle = mount({ currentRun: null });
    await idle.win.loadKgStatus();
    expect(idle.doc.querySelector("#kg-current-run a")).toBeNull();
  });

  it("run in flight: the step and Cancel only, never printing null", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "<b>ingest</b>", decisions: [], held: null } });
    await m.win.loadKgStatus();
    expect(m.doc.getElementById("kg-current-run")?.firstChild?.textContent).toBe("Run in flight: <b>ingest</b>");
    expect(m.doc.querySelector("#kg-current-run b")).toBeNull();
    expect(m.visibleButtons()).toEqual(["Cancel"]);
    const n = mount({ currentRun: { triggerId: "t", step: null, decisions: [], held: null } });
    await n.win.loadKgStatus();
    expect(n.doc.getElementById("kg-current-run")?.firstChild?.textContent).toBe("Run in flight");
  });

  it("held run: deadline, part table, PR link, Accept and Cancel", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision" });
    await m.win.loadKgStatus();
    const cur = m.doc.getElementById("kg-current-run") as HTMLElement;
    expect(cur.textContent).toContain("Held for a decision until ");
    expect(Array.from(cur.querySelectorAll("th")).map((t) => t.textContent)).toEqual(["part", "previous", "new", "delta"]);
    expect(Array.from(cur.querySelectorAll("td")).map((t) => t.textContent)).toEqual(["<img src=x onerror=alert(1)>", "100", "40", "-60"]);
    expect(cur.querySelector("img")).toBeNull();
    expect(cur.querySelector("a[href^=\"https\"]")?.getAttribute("href")).toBe("https://github.com/o/kg/pull/7");
    expect(m.visibleButtons()).toEqual(["Accept new baseline & refresh", "Cancel"]);
    expect(m.doc.getElementById("kg-refresh-badge")?.textContent).toContain("awaiting decision");
  });

  it("acceptBlocked held run (decisions: cancel only): held card renders, Accept hidden", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["cancel"], held }, stage: "awaiting-decision" });
    await m.win.loadKgStatus();
    const cur = m.doc.getElementById("kg-current-run") as HTMLElement;
    expect(cur.textContent).toContain("Held for a decision until ");
    expect(cur.querySelector("a[href^=\"https\"]")?.getAttribute("href")).toBe("https://github.com/o/kg/pull/7");
    expect(m.visibleButtons()).toEqual(["Cancel"]);
  });

  it("deployHeld 200 with a held run: Accept and Cancel stay enabled, Refresh disabled, deploy notice shown", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision", deployHeld: true });
    await m.win.loadKgStatus();
    expect((m.doc.getElementById("kg-accept-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((m.doc.getElementById("kg-cancel-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((m.doc.getElementById("kg-refresh-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(m.visibleButtons()).toEqual(["Accept new baseline & refresh", "Cancel"]);
    expect(m.doc.getElementById("kg-refresh-last")?.textContent).toContain("A deploy is in progress");
    const n = mount({ currentRun: null, deployHeld: false });
    await n.win.loadKgStatus();
    expect(n.doc.getElementById("kg-refresh-last")?.textContent).not.toContain("deploy");
  });

  it("re-enables Accept and Cancel after a deploy-in-progress poll", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision", deployPolls: 1 });
    await m.win.loadKgStatus();
    expect((m.doc.getElementById("kg-accept-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((m.doc.getElementById("kg-cancel-btn") as HTMLButtonElement).disabled).toBe(true);
    await m.win.loadKgStatus();
    expect((m.doc.getElementById("kg-accept-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((m.doc.getElementById("kg-cancel-btn") as HTMLButtonElement).disabled).toBe(false);
  });

  describe("AII-1398: last-refresh text", () => {
    const failed = { ok: false, at: 1, gate: "staging", detail: "git push failed (exit 128)", stampBefore: null, stampAfter: null };
    const text = (m: ReturnType<typeof mount>) => m.doc.getElementById("kg-refresh-last")?.textContent ?? "";
    const badge = (m: ReturnType<typeof mount>) => m.doc.getElementById("kg-refresh-badge") as HTMLElement;

    it("a held run shows no text from the older run", async () => {
      const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision", lastRefresh: failed });
      await m.win.loadKgStatus();
      expect(text(m)).toBe("Held for a decision \u2014 see the current run below");
      expect(text(m)).not.toContain("git push failed");
    });

    it("any run in flight hides the older result", async () => {
      const m = mount({ currentRun: { triggerId: "t", step: "ingest", decisions: [], held: null }, lastRefresh: failed });
      await m.win.loadKgStatus();
      expect(text(m)).not.toContain("git push failed");
      expect(text(m)).toContain("waiting for snapshot commit");
    });

    it("operator_cancelled reads cancelled, not a gate failure", async () => {
      const m = mount({ currentRun: null, stage: "failed", lastRefresh: { ...failed, gate: undefined, conclusion: "operator_cancelled", detail: "cancelled by operator" } });
      await m.win.loadKgStatus();
      expect(badge(m).textContent).toContain("cancelled");
      expect(badge(m).className).not.toContain("fail");
      expect(text(m)).toBe("Last refresh: cancelled by operator");
      expect(text(m)).not.toContain('gate "?"');
    });

    it("decision_timeout reads timed out", async () => {
      const m = mount({ currentRun: null, stage: "failed", lastRefresh: { ...failed, gate: undefined, conclusion: "decision_timeout" } });
      await m.win.loadKgStatus();
      expect(badge(m).textContent).toContain("timed out");
      expect(text(m)).toBe("Last refresh: no decision within 24 h \u2014 the held PR was closed");
    });

    it("shows passed, completed with warnings, and failed", async () => {
      const ok = { ok: true, at: 1, detail: "refreshed", stampBefore: null, stampAfter: "x" };
      const p = mount({ currentRun: null, stage: "serving", lastRefresh: ok });
      await p.win.loadKgStatus();
      expect(text(p)).toBe("Last refresh: passed \u2014 refreshed");
      const w = mount({ currentRun: null, stage: "serving", lastRefresh: { ...ok, warnings: ["source x skipped"] } });
      await w.win.loadKgStatus();
      expect(text(w)).toBe("Last refresh: completed with warnings \u2014 refreshed");
      const f = mount({ currentRun: null, stage: "failed", lastRefresh: { ...failed, gate: undefined } });
      await f.win.loadKgStatus();
      expect(text(f)).toBe("Last refresh: failed \u2014 git push failed (exit 128)");
    });

    it("an old record without conclusion renders, omitting an empty gate", async () => {
      const m = mount({ currentRun: null, stage: "failed", lastRefresh: { ...failed, gate: undefined } });
      await m.win.loadKgStatus();
      expect(badge(m).className).toContain("fail");
      expect(text(m)).toBe("Last refresh: failed \u2014 git push failed (exit 128)");
      const g = mount({ currentRun: null, stage: "failed", lastRefresh: failed });
      await g.win.loadKgStatus();
      expect(text(g)).toBe('Last refresh: failed at gate "staging" \u2014 git push failed (exit 128)');
    });

    it.each([
      ["held", true], ["failed", true], ["failed", false],
    ])("renders the answered push status %s when held=%s", async (status, held) => {
      const steps = [{ id: "kg-snapshot-push", status, startedAt: "x", endedAt: null, durationMs: null }];
      const m = mount({ currentRun: null, stage: "failed", lastRefresh: { ...failed, held, steps } });
      await m.win.loadKgStatus();
      expect(m.doc.getElementById("kg-last-steps")?.textContent).toBe("kg-snapshot-push: " + status);
    });
  });

  describe("AII-2203: sources of the last refresh", () => {
    const sources = [
      { source: "BuildDownAI/bd-knowledge-graph", kind: "repo", status: "success", reason: "", counts: { nodes: 10 } },
      { source: "ACME", kind: "tracker", status: "skipped", reason: "no tracker token", counts: {} },
      { source: "docs.builddown.dev", kind: "docs", status: "failed", reason: "timeout", counts: {} },
    ];
    const rows = (m: ReturnType<typeof mount>) => Array.from(m.doc.getElementById("kg-last-sources")?.children ?? []).map((r) => r.textContent);

    it("lists one row per source with name, kind, status, and a skipped or failed reason", async () => {
      const m = mount({ currentRun: null, lastRefresh: { ok: true, at: 1, detail: "refreshed", sources } });
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual([
        "BuildDownAI/bd-knowledge-graph (repo) — success",
        "ACME (tracker) — skipped — no tracker token",
        "docs.builddown.dev (docs) — failed — timeout",
      ]);
    });

    it("labels the last finished sources during a refresh and removes the note after it finishes (AII-2206)", async () => {
      const opts: Parameters<typeof mount>[0] = {
        currentRun: { triggerId: "t", step: "ingest", decisions: [], held: null },
        lastRefresh: { ok: true, at: 1, detail: "refreshed", sources },
      };
      const m = mount(opts);
      await m.win.loadKgStatus();
      const expectedSources = [
        "BuildDownAI/bd-knowledge-graph (repo) — success",
        "ACME (tracker) — skipped — no tracker token",
        "docs.builddown.dev (docs) — failed — timeout",
      ];
      expect(rows(m)).toEqual([
        "A refresh is running. These are the sources of the last finished refresh.",
        ...expectedSources,
      ]);
      const list = m.doc.getElementById("kg-last-sources") as HTMLElement;
      expect(Array.from(list.children).map((row) => row.tagName)).toEqual(["DIV", "DIV", "DIV", "DIV"]);
      await m.win.loadKgStatus();
      expect(list.children).toHaveLength(4);
      opts.currentRun = null;
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual(expectedSources);
    });

    it.each([
      [null, "No refresh has run since boot."],
      [{ ok: true, at: 1, detail: "refreshed" }, "The last refresh recorded no sources."],
      [{ ok: true, at: 1, detail: "refreshed", sources: [] }, "The last refresh recorded no sources."],
    ])("keeps the empty message during a refresh for %j (AII-2206)", async (lastRefresh, message) => {
      const m = mount({ currentRun: { triggerId: "t", step: "ingest", decisions: [], held: null }, lastRefresh });
      await m.win.loadKgStatus();
      const list = m.doc.getElementById("kg-last-sources") as HTMLElement;
      expect(list.textContent).toBe(message);
      expect(list.children).toHaveLength(0);
    });

    it("shows the no-refresh wording when there is no last refresh", async () => {
      const m = mount({ currentRun: null, lastRefresh: null });
      await m.win.loadKgStatus();
      expect(m.doc.getElementById("kg-last-sources")?.textContent).toBe("No refresh has run since boot.");
    });

    it("shows the no-sources wording when the record omits or has an empty sources list", async () => {
      const omitted = mount({ currentRun: null, lastRefresh: { ok: true, at: 1, detail: "refreshed" } });
      await omitted.win.loadKgStatus();
      expect(omitted.doc.getElementById("kg-last-sources")?.textContent).toBe("The last refresh recorded no sources.");
      const empty = mount({ currentRun: null, lastRefresh: { ok: true, at: 1, detail: "refreshed", sources: [] } });
      await empty.win.loadKgStatus();
      expect(empty.doc.getElementById("kg-last-sources")?.textContent).toBe("The last refresh recorded no sources.");
    });

    it("keeps the shown list when a later status answer is a 409, 501, another failure, or a rejection", async () => {
      const opts: Parameters<typeof mount>[0] = { currentRun: null, lastRefresh: { ok: true, at: 1, detail: "refreshed", sources } };
      const m = mount(opts);
      await m.win.loadKgStatus();
      const shown = rows(m);
      expect(shown).toHaveLength(3);
      opts.deployPolls = 1;
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual(shown);
      opts.statusOk = false;
      opts.statusError = 501;
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual(shown);
      opts.statusError = 500;
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual(shown);
      opts.statusRejects = true;
      await m.win.loadKgStatus();
      expect(rows(m)).toEqual(shown);
    });

    it("renders a source name holding < as text, creating no element", async () => {
      const m = mount({ currentRun: null, lastRefresh: { ok: true, at: 1, detail: "refreshed", sources: [{ source: "<img src=x onerror=alert(1)>", kind: "repo", status: "success", reason: "", counts: {} }] } });
      await m.win.loadKgStatus();
      const list = m.doc.getElementById("kg-last-sources") as HTMLElement;
      expect(list.textContent).toBe("<img src=x onerror=alert(1)> (repo) — success");
      expect(list.querySelector("img")).toBeNull();
      expect(list.children[0]?.querySelector("img")).toBeNull();
    });
  });

  it("status failure hides the card", async () => {
    const m = mount({ currentRun: null, statusOk: false });
    await m.win.loadKgStatus();
    expect((m.doc.getElementById("kg-refresh-card") as HTMLElement).hidden).toBe(true);
  });

  it("posts the exact decision bodies, naming the shown hold, and reloads the status", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision" });
    await m.win.loadKgStatus(); // the card shows the hold, so a decision names it
    await m.win.decideKgRefresh("accept");
    await m.win.decideKgRefresh("cancel");
    const posts = m.calls.filter((c) => c.url === "/api/tools/decide_kg_refresh");
    expect(posts.map((c) => c.body)).toEqual([{ args: { action: "accept", triggerId: "t" } }, { args: { action: "cancel", triggerId: "t" } }]);
    expect(m.calls.filter((c) => c.url === "/api/kg/status")).toHaveLength(3);
  });

  it("a Cancel with no hold shown names no hold, so the tool stops the run in flight", async () => {
    const m = mount({ currentRun: { triggerId: "t", step: "await-progress", decisions: [], held: null } });
    await m.win.loadKgStatus();
    await m.win.decideKgRefresh("cancel");
    const posts = m.calls.filter((c) => c.url === "/api/tools/decide_kg_refresh");
    expect(posts.map((c) => c.body)).toEqual([{ args: { action: "cancel" } }]);
  });

  it("a Cancel after the shown hold was decided names no hold", async () => {
    const opts: Parameters<typeof mount>[0] = { currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held }, stage: "awaiting-decision" };
    const m = mount(opts);
    await m.win.loadKgStatus();
    await m.win.decideKgRefresh("accept");
    // The accepted hold resumes as a new run, which the next status read shows in flight.
    opts.currentRun = { triggerId: "t2", step: "resume", decisions: [], held: null };
    opts.stage = "snapshot-landed";
    await m.win.loadKgStatus();
    await m.win.decideKgRefresh("cancel");
    const posts = m.calls.filter((c) => c.url === "/api/tools/decide_kg_refresh");
    expect(posts.map((c) => c.body)).toEqual([{ args: { action: "accept", triggerId: "t" } }, { args: { action: "cancel" } }]);
  });

  it("a declined confirm makes no call", async () => {
    const m = mount({ currentRun: null, confirm: false });
    await m.win.decideKgRefresh("cancel");
    expect(m.calls).toEqual([]);
  });

  it("shows a tool error such as no-decision-open", async () => {
    const m = mount({
      currentRun: { triggerId: "t", step: "decision", decisions: ["accept", "cancel"], held },
      decideReply: { isError: true, content: [{ type: "text", text: "no-decision-open" }] },
    });
    await m.win.decideKgRefresh("accept");
    const err = m.doc.getElementById("kg-pipelines-error") as HTMLElement;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toContain("no-decision-open");
  });

  it("the page source drops the dry-run and trigger-time accept code", () => {
    const src = kgPipelinesHtml + kgPipelinesScript;
    for (const gone of ["kg-dry-run-btn", "kg-accept-baseline-btn", "kg-dry-run-last", "renderKgDryRun", "last" + "DryRun", "triggerKgAcceptBaseline"]) {
      expect(src).not.toContain(gone);
    }
  });
});

describe("kg graph source settings (AII-2077)", () => {
  const settings = {
    kgGraphSource: "sidecar",
    kg_stardog_db: "",
    kg_stardog_run_endpoint: "",
    kg_stardog_run_console: "",
    kg_stardog_run_platform: "https://app.stardog.run",
    kg_namespace: "https://kg.builddown.dev/",
    kg_graph_name: "builddown-kg",
    kg_code_repo: "BuildDownAI/bd-knowledge-graph",
    kg_graph_label: "Builddown KG",
    stardogTokenSet: false,
  };

  function mount(opts: { settings?: Record<string, unknown>; save?: { status: number; body: unknown } } = {}) {
    const calls: { url: string; body: unknown }[] = [];
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url === "/api/settings") {
        if (init?.method === "POST") {
          const r = opts.save ?? { status: 200, body: {} };
          return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
        }
        return { ok: true, status: 200, json: async () => ({ ...settings, ...opts.settings }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { win, doc } = mountAdminPage({ html: kgPipelinesHtml, script: kgPipelinesScript, route: "kg-pipelines", api });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement;
    return { win, el, calls };
  }

  it("declares the card and its four fields with the specified placeholders", () => {
    for (const id of ["kg-namespace", "kg-graph-name", "kg-code-repo", "kg-graph-label", "btn-kg-stardog-save"]) {
      expect(kgPipelinesHtml).toContain(`id="${id}"`);
    }
    expect(kgPipelinesHtml).toContain('placeholder="https://kg.builddown.dev/"');
    expect(kgPipelinesHtml).toContain('placeholder="builddown-kg"');
    expect(kgPipelinesHtml).toContain("The sidecar reads Namespace and Graph name when it starts. Select the graph source again, or restart the orchestrator, to apply a change to them. A change to KG code repo or Graph label needs no restart.");
    expect(kgPipelinesHtml).not.toContain("Graph details");
    const { el } = mount();
    expect(el("kg-graph-details-card")).toBeNull();
    const card = el("kg-graph-source-card");
    for (const id of ["kg-namespace", "kg-graph-name", "kg-code-repo", "kg-graph-label"]) {
      expect(card.contains(el(id))).toBe(true);
    }
    const fields = Array.from(card.querySelectorAll(".field input")).map((input) => input.id);
    expect(fields.slice(0, 3)).toEqual(["kg-stardog-db", "kg-namespace", "kg-graph-name"]);
    expect(el("btn-kg-stardog-save").textContent).toBe("Save");
    for (const id of ["btn-kg-graph-details-save", "kg-graph-details-save-status", "kg-graph-details-error"]) {
      expect(el(id)).toBeNull();
    }
  });

  it("loads the four fields from GET /api/settings", async () => {
    const { win, el, calls } = mount();
    await win.loadKgGraphSettings();
    expect(calls[0].url).toBe("/api/settings");
    expect(el("kg-namespace").value).toBe("https://kg.builddown.dev/");
    expect(el("kg-graph-name").value).toBe("builddown-kg");
    expect(el("kg-code-repo").value).toBe("BuildDownAI/bd-knowledge-graph");
    expect(el("kg-graph-label").value).toBe("Builddown KG");
    expect(el("btn-kg-stardog-save").disabled).toBe(false);
  });

  it("posts one body with all eight values and reloads", async () => {
    const { win, el, calls } = mount();
    await win.loadKgGraphSettings();
    el("kg-namespace").value = "https://new.example/";
    el("kg-graph-name").value = "new-kg";
    el("kg-code-repo").value = "Org/new-repo";
    el("kg-graph-label").value = "New label";
    await win.saveKgStardog();
    const save = calls.find((c) => c.url === "/api/settings" && c.body);
    expect(save?.body).toEqual({
      kg_stardog_db: "",
      kg_stardog_run_endpoint: "",
      kg_stardog_run_console: "",
      kg_stardog_run_platform: "https://app.stardog.run",
      kg_namespace: "https://new.example/",
      kg_graph_name: "new-kg",
      kg_code_repo: "Org/new-repo",
      kg_graph_label: "New label",
    });
    expect(el("kg-stardog-save-status").textContent).toBe("Saved.");
  });

  it("keeps an edited value through a poll and shows a 400's error", async () => {
    const { win, el, calls } = mount({ save: { status: 400, body: { error: "Invalid KG graph name <b>refused</b>" } } });
    await win.loadKgGraphSettings();
    el("kg-namespace").value = "half-typed";
    el("kg-stardog-token").value = "secret";
    await win.loadKgGraphSettings();
    expect(el("kg-namespace").value).toBe("half-typed");
    await win.saveKgStardog();
    expect(el("kg-stardog-error").textContent).toContain("Invalid KG graph name");
    expect(el("kg-stardog-error").hidden).toBe(false);
    expect(el("kg-stardog-error").textContent).toContain("<b>refused</b>");
    expect(el("kg-stardog-error").querySelector("b")).toBeNull();
    expect(el("kg-stardog-token").value).toBe("");
    expect(calls.filter((c) => c.url === "/api/kg/stardog")).toHaveLength(0);
  });

  it("loads Sources as literal text and preserves edits through reloads", async () => {
    const text = 'label: "</textarea><script>window.injected = true</script>"\n';
    const { win, el, calls } = mount({ settings: { kg_sources_yml: text } });
    await win.loadKgSources();
    expect(el("kg-sources-yml").value).toBe(text);
    expect(el("kg-graph-source-card").querySelector("script")).toBeNull();
    el("kg-sources-yml").value = "edited: true\n";
    await win.loadKgSources();
    expect(el("kg-sources-yml").value).toBe("edited: true\n");
    await win.saveKgSources();
    expect(calls.find(c => c.body)?.body).toEqual({ kg_sources_yml: "edited: true\n" });
    expect(el("kg-sources-status").textContent).toBe("Saved.");
  });

  it("shows a Sources validation error as text and keeps the edit", async () => {
    const { win, el } = mount({ save: { status: 400, body: { error: "<b>invalid YAML</b>" } } });
    await win.loadKgSources();
    el("kg-sources-yml").value = "a: [";
    await win.saveKgSources();
    await win.loadKgSources();
    expect(el("kg-sources-yml").value).toBe("a: [");
    expect(el("kg-sources-status").textContent).toBe("<b>invalid YAML</b>");
    expect(el("kg-sources-status").querySelector("b")).toBeNull();
  });

  it("renders a hostile label as input value text, never as markup", async () => {
    const { win, el } = mount({ settings: { kg_graph_label: "<img src=x onerror=alert(1)>" } });
    await win.loadKgGraphSettings();
    const input = el("kg-graph-label");
    expect(input.value).toBe("<img src=x onerror=alert(1)>");
    expect(input.querySelector("img")).toBeNull();
  });
});

describe("kg schedule control (AII-1434)", () => {
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const wrap = (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

  function mount(get: { status: number; body: unknown }, set?: { status: number; body: unknown }) {
    const calls: { url: string; body: unknown }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      const r = url === "/api/tools/get_pipeline_schedule" ? get : url === "/api/tools/set_pipeline_schedule" && set ? set : null;
      if (!r) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
    };
    const { win, doc } = mountAdminPage({ html: kgPipelinesHtml, script: kgPipelinesScript, route: "kg-pipelines", api });
    const el = (id: string) => doc.getElementById(id) as HTMLInputElement;
    return { win, el, calls };
  }

  it("shows off, the browser zone and 'Off' when nothing is stored", async () => {
    const { win, el, calls } = mount({ status: 200, body: wrap({ pipeline: "kg-refresh", schedule: null, nextOccurrence: null }) });
    await win.loadKgSchedule();
    expect(calls[0]).toEqual({ url: "/api/tools/get_pipeline_schedule", body: { args: { pipeline: "kg-refresh" } } });
    expect(el("kg-schedule-enabled").checked).toBe(false);
    expect(el("kg-schedule-zone").value).toBe(browserZone);
    expect(el("kg-schedule-next").textContent).toBe("Next run: Off");
  });

  it("shows a stored schedule and renders a refused detail as text", async () => {
    const next = "2026-10-17T06:30:00.000Z";
    const schedule = {
      enabled: true, time: "06:30", zone: "Europe/Paris", lastFiredOccurrence: "x", lastStartedRunId: null,
      lastResult: { at: "2026-10-16T06:30:00.000Z", occurrence: "x", outcome: "refused", detail: "<b>busy</b>" },
    };
    const { win, el } = mount({ status: 200, body: wrap({ pipeline: "kg-refresh", schedule, nextOccurrence: next }) });
    await win.loadKgSchedule();
    expect(el("kg-schedule-enabled").checked).toBe(true);
    expect(el("kg-schedule-time").value).toBe("06:30");
    expect(el("kg-schedule-zone").value).toBe("Europe/Paris");
    expect(el("kg-schedule-next").textContent).toBe("Next run: " + new Date(next).toLocaleString());
    const last = el("kg-schedule-last");
    expect(last.querySelector("b")).toBeNull();
    expect(last.textContent).toContain("refused");
    expect(last.textContent).toContain(new Date(schedule.lastResult.at).toLocaleString());
    expect(last.textContent).toContain("<b>busy</b>");
  });

  it("shows the run id for a started result", async () => {
    const schedule = { enabled: true, time: "06:30", zone: "UTC", lastResult: { at: "2026-10-16T06:30:00.000Z", occurrence: "x", outcome: "started", runId: "run-42" } };
    const { win, el } = mount({ status: 200, body: wrap({ schedule, nextOccurrence: "2026-10-17T06:30:00.000Z" }) });
    await win.loadKgSchedule();
    expect(el("kg-schedule-last").textContent).toContain("started");
    expect(el("kg-schedule-last").textContent).toContain("run-42");
  });

  it("saves the patch; a 400 shows its message and keeps the typed inputs through a poll", async () => {
    const { win, el, calls } = mount(
      { status: 200, body: wrap({ schedule: null, nextOccurrence: null }) },
      { status: 200, body: wrap({ status: 400, body: { error: "unknown time zone" } }) },
    );
    await win.loadKgSchedule();
    el("kg-schedule-enabled").checked = true;
    el("kg-schedule-time").value = "07:15";
    el("kg-schedule-zone").value = "Mars/Base";
    await win.saveKgSchedule();
    const save = calls.find((c) => c.url === "/api/tools/set_pipeline_schedule");
    expect(save?.body).toEqual({ args: { pipeline: "kg-refresh", patch: { enabled: true, time: "07:15", zone: "Mars/Base" } } });
    expect(el("kg-schedule-error").textContent).toContain("unknown time zone");
    expect(el("kg-schedule-error").hidden).toBe(false);
    await win.loadKgSchedule();
    expect(el("kg-schedule-enabled").checked).toBe(true);
    expect(el("kg-schedule-time").value).toBe("07:15");
    expect(el("kg-schedule-zone").value).toBe("Mars/Base");
  });

  it("disables Save on a 409 deploy-in-progress", async () => {
    const { win, el } = mount(
      { status: 200, body: wrap({ schedule: null, nextOccurrence: null }) },
      { status: 409, body: { error: "deploy-in-progress" } },
    );
    await win.loadKgSchedule();
    expect(el("btn-kg-schedule-save").disabled).toBe(false);
    await win.saveKgSchedule();
    expect(el("btn-kg-schedule-save").disabled).toBe(true);
    expect(el("kg-schedule-error").textContent).toContain("A deploy is in progress");
  });

  it("disables Save when the load answers 409 deploy-in-progress", async () => {
    const { win, el } = mount({ status: 409, body: { error: "deploy-in-progress" } });
    await win.loadKgSchedule();
    expect(el("btn-kg-schedule-save").disabled).toBe(true);
  });

  it("shows 'admin only' when the save answers 403 and keeps the inputs", async () => {
    const { win, el } = mount(
      { status: 200, body: wrap({ schedule: null, nextOccurrence: null }) },
      { status: 403, body: { error: "forbidden" } },
    );
    await win.loadKgSchedule();
    el("kg-schedule-time").value = "07:15";
    await win.saveKgSchedule();
    expect(el("kg-schedule-error").textContent).toBe("admin only");
    expect(el("kg-schedule-time").value).toBe("07:15");
  });

  it("clears a stale load error once a later poll succeeds", async () => {
    const { win, el } = mount({ status: 500, body: {} });
    await win.loadKgSchedule();
    expect(el("kg-schedule-error").textContent).toContain("schedule unavailable");
    win.api = async () => ({ ok: true, status: 200, json: async () => wrap({ schedule: null, nextOccurrence: null }) });
    await win.loadKgSchedule();
    expect(el("kg-schedule-error").textContent).toBe("");
  });
});
