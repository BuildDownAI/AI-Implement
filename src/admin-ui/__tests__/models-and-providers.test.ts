import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { ADMIN_STEP_HINT } from "../../chatgpt-plan-login.js";
import { modelsAndProvidersHtml, modelsAndProvidersScript } from "../pages/models-and-providers.js";

describe("models-and-providers page", () => {
  it("declares the expected ids", () => {
    for (const id of ["mp-subtitle", "mp-error", "mp-kpis", "mp-rows", "mp-empty", "kpi-mp-projects", "kpi-mp-anthropic", "kpi-mp-bedrock", "kpi-mp-regions"]) {
      expect(modelsAndProvidersHtml).toContain(`id="${id}"`);
    }
  });
  it("points review turn cap guidance to model settings", () => {
    const dom = new JSDOM(modelsAndProvidersHtml);
    const hint = dom.window.document.querySelector("#mp-stage-card .text-tertiary")!.textContent;
    expect(hint).toContain("review model’s turnLimits.review in the Model settings card above (default 30)");
    expect(hint).toContain("Max Turns per project remains an override");
    expect(hint).not.toContain("Retry Policy");
    expect(hint).not.toContain("Settings page");
    dom.window.close();
  });
  it("registers the 'models' route and exposes loadModelsAndProviders", () => {
    expect(modelsAndProvidersScript).toContain("window.registerPage('models'");
    expect(modelsAndProvidersScript).toContain("window.loadModelsAndProviders = loadModelsAndProviders");
  });
  it("calls /api/mappings and only the AII-962 stage endpoints", () => {
    expect(modelsAndProvidersScript).toContain("/api/mappings");
    expect(modelsAndProvidersScript).not.toMatch(/\/api\/(models|providers|model-providers)\b/);
    expect(modelsAndProvidersScript).toContain("/api/agent-defaults");
    expect(modelsAndProvidersScript).toContain("/api/model-accounts");
  });
  it("drops the blanket repo-front-matter claim and explains project modes", () => {
    expect(modelsAndProvidersHtml).not.toContain("Edit the model itself in the target repo");
    expect(modelsAndProvidersHtml).not.toContain("not in the orchestrator");
    expect(modelsAndProvidersHtml).toContain("New projects start configured when defaults are on; existing projects keep their mode");
    expect(modelsAndProvidersHtml).toContain("next run");
  });
  it("offers write-only key entry and an add-profile form, without the old read-only subtitle", () => {
    expect(modelsAndProvidersHtml).not.toContain("No credential values are shown or entered here");
    expect(modelsAndProvidersHtml).toContain("Add account profile");
    expect(modelsAndProvidersScript).toContain('type="password"');
    expect(modelsAndProvidersScript).toContain("Set key");
    expect(modelsAndProvidersScript).toContain("Remove key");
    expect(modelsAndProvidersScript).toContain("/credential");
    expect(modelsAndProvidersScript).toContain("input.value = ''");
    expect(modelsAndProvidersScript).not.toMatch(/credentialRef/);
  });
  it("labels each add-form control and keeps its id", () => {
    const labels: Record<string, string> = {
      "mp-new-name": "Name",
      "mp-new-agent": "Agent",
      "mp-new-provider": "Provider",
      "mp-new-authMode": "Authentication",
    };
    for (const [id, text] of Object.entries(labels)) {
      expect(modelsAndProvidersHtml).toContain(`<label for="${id}">${text}</label>`);
      expect(modelsAndProvidersHtml).toContain(`id="${id}"`);
    }
  });
  it("wraps the account and stage tables in an overflow-x container", () => {
    expect(modelsAndProvidersHtml).toMatch(/<div style="overflow-x:auto">\s*<table class="tbl">\s*<thead>\s*<tr><th>Name<\/th><th>Agent/);
    expect(modelsAndProvidersHtml).toMatch(/<div style="overflow-x:auto">\s*<table class="tbl">\s*<thead>\s*<tr><th>Stage<\/th>/);
  });
  it("uses window.api/window.esc only", () => {
    const stripped = modelsAndProvidersScript.replace(/window\.api\(/g, "").replace(/window\.esc\(/g, "");
    expect(stripped).not.toMatch(/\bapi\(/);
    expect(stripped).not.toMatch(/\besc\(/);
  });
  it("uses const/let, not var", () => {
    expect(modelsAndProvidersScript).not.toMatch(/\bvar\s+\w/);
  });
  it("offers Connect ChatGPT plan for codex-subscription rows, holding the code in memory only", () => {
    expect(modelsAndProvidersScript).toContain("Connect ChatGPT plan");
    expect(modelsAndProvidersScript).toContain("/chatgpt-pairing");
    expect(modelsAndProvidersScript).toMatch(/a\.authMode === 'codex-subscription' && a\.profileStatus === 'active' && mpCanEdit\(\)/);
    expect(modelsAndProvidersHtml).toContain('id="mp-pairing"');
    // The command is an npx one that needs only Node, so the old checkout instruction is gone.
    expect(modelsAndProvidersScript).toContain("Run on a computer that has Node:");
    expect(modelsAndProvidersScript).not.toContain("Run on the laptop, from a repo checkout after npm run build:");
    // The admin step appears after the "Shown once." line and before the pairing code.
    expect(modelsAndProvidersScript).toContain(ADMIN_STEP_HINT);
    const shownOnce = modelsAndProvidersScript.indexOf("Shown once.");
    const adminHint = modelsAndProvidersScript.indexOf(ADMIN_STEP_HINT);
    const code = modelsAndProvidersScript.indexOf("add('div', mpPairing.code, 'mono')");
    expect(adminHint).toBeGreaterThan(shownOnce);
    expect(adminHint).toBeLessThan(code);
    // The code renders as text content into its own element, never into the account rows or storage.
    expect(modelsAndProvidersScript).toContain("let mpPairing = null");
    expect(modelsAndProvidersScript).not.toMatch(/(localStorage|sessionStorage)/);
    const rows = modelsAndProvidersScript.slice(modelsAndProvidersScript.indexOf("function mpRenderAccounts"), modelsAndProvidersScript.indexOf("function mpAccountError"));
    expect(rows).not.toContain("mpPairing");
  });
  it("carries typed key values and focus across the account row rebuild, in the inputs only", () => {
    const fn = modelsAndProvidersScript.slice(modelsAndProvidersScript.indexOf("function mpRenderAccounts"), modelsAndProvidersScript.indexOf("function mpAccountError"));
    const read = fn.indexOf("input[data-key-for]");
    const rebuild = fn.indexOf("rowsEl.innerHTML = html");
    const restore = fn.indexOf("input[data-key-for]", rebuild);
    expect(read).toBeGreaterThan(-1);
    expect(read).toBeLessThan(rebuild);
    expect(restore).toBeGreaterThan(rebuild);
    expect(fn).toContain("inp.value = typed[id]");
    expect(fn).toContain(".focus()");
    expect(modelsAndProvidersScript).not.toMatch(/(localStorage|sessionStorage)/);
  });
});


describe.each(["claude-subscription", "openrouter-api-key"])("%s credentials", (authMode) => {
  it.each([true, false])("renders credential badges and readiness (admin=%s)", async (admin) => {
    const dom = new JSDOM(modelsAndProvidersHtml, { runScripts: "outside-only" });
    const win = dom.window;
    const profileId = `claude"'<img src=x>&`;
    const accounts = [true, false].map((credentialSet, i) => ({
      profileId: i === 0 ? profileId : "claude-empty",
      identity: "Claude subscription",
      agent: "claude",
      provider: authMode === "openrouter-api-key" ? "openrouter" : "anthropic",
      authMode,
      profileStatus: "active",
      credentialSet,
      account: {
        readiness: i === 0 ? "ready" : undefined,
        sessionRecovery: { state: "legacy-recovery-state", recoveryRequired: true },
      },
    }));
    win.isAdmin = () => admin;
    win.registerPage = () => {};
    win.esc = win.escAttr = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    const api = vi.fn(async (path: string, options?: { method?: string; body?: string }) => {
      if (path === `/api/model-accounts/${encodeURIComponent(profileId)}/credential`) {
        accounts[0].credentialSet = options?.method === "PUT";
        accounts[0].account.readiness = options?.method === "PUT" ? "ready" : "missing";
      }
      return {
        ok: true,
        json: async () => path === "/api/model-accounts" ? { accounts }
          : path === "/api/agent-defaults" ? { mode: "legacy", stages: {} } : {},
      };
    });
    win.api = api;
    try {
      // Attach the real delegated click handlers without starting the polling timer.
      let activate = () => {};
      win.registerPage = (_route: string, callback: () => void) => { activate = callback; };
      win.setInterval = (() => 0) as typeof win.setInterval;
      win.eval(modelsAndProvidersScript);
      activate();
      await win.loadModelsAndProviders();
      await vi.waitFor(() => expect(win.document.querySelectorAll("#mp-account-rows tr")).toHaveLength(2));
      expect(Array.from(win.document.querySelectorAll<HTMLSelectElement>('#mp-stage-rows select[data-field="accountProfileId"]')).every(select =>
        Array.from(select.options).some(option => option.value === profileId))).toBe(true);
      const rows = win.document.querySelectorAll<HTMLTableRowElement>("#mp-account-rows tr");
      const headers = rows[0].closest("table")!.querySelectorAll("th");
      expect(Array.from(headers, h => h.textContent)).not.toContain("Busy / recovery");
      for (const [i, row] of Array.from(rows).entries()) {
        expect(row.cells).toHaveLength(headers.length);
        expect(row.cells[5].textContent).toBe(i === 0 ? "ready" : "unknown");
        expect(row.cells[6].querySelector(".badge")?.textContent).toBe(i === 0 ? "set" : "not set");
        expect(row.textContent).not.toMatch(/legacy-recovery-state|recovery required|idle/);
        expect(row.querySelectorAll("input[type=password]")).toHaveLength(admin ? 1 : 0);
        expect(row.querySelectorAll("button[data-act]")).toHaveLength(admin ? 3 : 0);
      }
      expect(rows[0].cells[0].textContent).toBe("Claude subscription" + profileId + (admin ? "Edit" : ""));
      expect(rows[0].querySelector("img")).toBeNull();
      if (admin) {
        const input = rows[0].querySelector<HTMLInputElement>("input")!;
        expect(input.value).toBe("");
        expect(input.placeholder).toBe(authMode === "claude-subscription" ? "setup-token" : "API key");
        expect(input.getAttribute("data-key-for")).toBe(profileId);
        expect(rows[0].querySelector('[data-act="set-key"]')?.getAttribute("data-profile")).toBe(profileId);
        expect(rows[0].querySelector('[data-act="remove-key"]')?.textContent).toBe("Remove key");
        input.value = "unsubmitted-token";
        input.focus();
        await win.loadModelsAndProviders();
        await vi.waitFor(() => expect(win.document.querySelector("#mp-account-rows input")).not.toBe(input));
        expect(win.document.querySelector<HTMLInputElement>("#mp-account-rows input")?.value).toBe("unsubmitted-token");
        expect(win.document.activeElement?.getAttribute("data-key-for")).toBe(profileId);

        const credentialUrl = `/api/model-accounts/${encodeURIComponent(profileId)}/credential`;
        win.document.querySelector<HTMLButtonElement>('[data-act="set-key"]')!.click();
        await vi.waitFor(() => {
          expect(api).toHaveBeenCalledWith(credentialUrl, {
            method: "PUT", body: JSON.stringify({ apiKey: "unsubmitted-token" }),
          });
          expect(win.document.querySelector<HTMLInputElement>("#mp-account-rows input")?.value).toBe("");
        });
        win.document.querySelector<HTMLButtonElement>('[data-act="remove-key"]')!.click();
        await vi.waitFor(() => {
          expect(api).toHaveBeenCalledWith(credentialUrl, { method: "DELETE" });
          expect(win.document.querySelector("#mp-account-rows tr td:last-child .badge")?.textContent).toBe("not set");
          expect(win.document.querySelectorAll("#mp-account-rows tr td")[5].textContent).toBe("missing");
        });
        expect(win.document.body.innerHTML).not.toContain("unsubmitted-token");
      }
    } finally {
      win.close();
    }
  });
});

describe("adopted account credentials", () => {
  it("offers Set key but no Remove key for a key that comes from the environment", async () => {
    const dom = new JSDOM(modelsAndProvidersHtml, { runScripts: "outside-only" });
    const win = dom.window;
    const accounts = [true, false].map((credentialFromEnvironment) => ({
      profileId: credentialFromEnvironment ? "from-environment" : "by-hand",
      identity: "OpenRouter",
      agent: "claude",
      provider: "openrouter",
      authMode: "openrouter-api-key",
      profileStatus: "active",
      credentialSet: true,
      credentialFromEnvironment,
      account: { readiness: "ready" },
    }));
    win.isAdmin = () => true;
    win.esc = win.escAttr = (value: unknown) => String(value ?? "");
    win.api = vi.fn(async (path: string) => ({
      ok: true,
      json: async () => path === "/api/model-accounts" ? { accounts }
        : path === "/api/agent-defaults" ? { mode: "legacy", stages: {} } : {},
    }));
    try {
      let activate = () => {};
      win.registerPage = (_route: string, callback: () => void) => { activate = callback; };
      win.setInterval = (() => 0) as typeof win.setInterval;
      win.eval(modelsAndProvidersScript);
      activate();
      await win.loadModelsAndProviders();
      await vi.waitFor(() => expect(win.document.querySelectorAll("#mp-account-rows tr")).toHaveLength(2));
      const buttons = (id: string) => Array.from(win.document.querySelectorAll(`#mp-account-rows button[data-profile="${id}"]`), b => b.textContent);
      expect(buttons("from-environment")).toEqual(["Edit", "Set key"]);
      expect(buttons("by-hand")).toEqual(["Edit", "Set key", "Remove key"]);
      expect(modelsAndProvidersScript).not.toContain("adopted-env-openrouter");
    } finally {
      win.close();
    }
  });
});

describe("account profile names and editing", () => {
  async function setup(admin = true) {
    const dom = new JSDOM(modelsAndProvidersHtml, { runScripts: "outside-only" });
    const win = dom.window;
    const account = { profileId: 'team"/<id>', identity: 'Team "<img src=x>"', profileStatus: "active", agent: "codex", provider: "openai", authMode: "openai-api-key" };
    let conflict = false;
    win.isAdmin = () => admin;
    win.esc = win.escAttr = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    let activate = () => {};
    win.registerPage = (_route: string, callback: () => void) => { activate = callback; };
    win.setInterval = (() => 0) as typeof win.setInterval;
    const api = vi.fn(async (path: string, options?: { method?: string; body?: string }) => {
      if (options?.method === "PATCH") {
        const { status, ...fields } = JSON.parse(options.body!);
        Object.assign(account, fields, status ? { profileStatus: status } : {});
      }
      return { ok: !(conflict && options?.method === "POST"), status: 409, json: async () => conflict && options?.method === "POST" ? { error: "Profile already exists" } : path === "/api/model-accounts" ? { accounts: [account] } : { mode: "legacy", stages: {} } };
    });
    win.api = api;
    win.eval(modelsAndProvidersScript);
    activate();
    await vi.waitFor(() => expect(win.document.querySelectorAll("#mp-stage-rows tr")).toHaveLength(3));
    const click = (action: string) => win.document.querySelector<HTMLButtonElement>(`[data-act="${action}"]`)!.click();
    const change = (selector: string, value: string) => {
      const input = win.document.querySelector<HTMLInputElement>(selector)!;
      input.value = value;
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    return { win, account, api, click, change, setConflict: () => { conflict = true; } };
  }

  it("generates valid, bounded unique ids from names", async () => {
    const { win } = await setup();
    try {
      const generate = win.mpProfileIdFromName as (name: string, ids: string[]) => string;
      for (const [name, ids, expected] of [
        ["Team ChatGPT Plan", [], "team-chatgpt-plan"],
        ["Team ChatGPT Plan", ["team-chatgpt-plan"], "team-chatgpt-plan-2"],
        ["Team ChatGPT Plan", ["team-chatgpt-plan", "team-chatgpt-plan-2"], "team-chatgpt-plan-3"],
        ["!!!", [], "account"], ["._Name", [], "name"], ["._", [], "account"],
        ["A".repeat(100), [], "a".repeat(64)],
        ["A".repeat(100), ["a".repeat(64)], "a".repeat(62) + "-2"],
      ] as [string, string[], string][]) {
        const id = generate(name, ids);
        expect(id).toBe(expected);
        expect(id).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
        expect(id.length).toBeLessThanOrEqual(64);
      }
    } finally { win.close(); }
  });

  it("posts the Name with its generated id and displays a conflict message", async () => {
    const { win, api, change, setConflict } = await setup();
    try {
      expect(win.document.querySelectorAll('#mp-account-form input')).toHaveLength(1);
      change("#mp-new-name", "Team ChatGPT Plan");
      await win.mpAddAccount();
      expect(api).toHaveBeenCalledWith("/api/model-accounts", { method: "POST", body: JSON.stringify({ profileId: "team-chatgpt-plan", identity: "Team ChatGPT Plan", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" }) });
      setConflict();
      change("#mp-new-name", "Team");
      await win.mpAddAccount();
      expect(win.document.querySelector("#mp-account-error")?.textContent).toContain("Profile already exists");
    } finally { win.close(); }
  });

  it.each(["claude", "codex"])("creates an OpenRouter profile for %s and preserves rejected combinations", async (agent) => {
    const { win, api, change, setConflict } = await setup();
    try {
      change("#mp-new-name", "Router");
      change("#mp-new-agent", agent);
      const provider = win.document.querySelector<HTMLSelectElement>("#mp-new-provider")!;
      const auth = win.document.querySelector<HTMLSelectElement>("#mp-new-authMode")!;
      const button = win.document.getElementById("mp-import-credential")!;
      expect(button.hidden).toBe(false);
      const select = (el: HTMLSelectElement, value: string) => {
        el.value = value;
        expect(el.value).toBe(value);
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
      };
      select(provider, "openrouter");
      expect(button.hidden).toBe(true);
      select(provider, "anthropic");
      expect(button.hidden).toBe(false);
      select(auth, "openrouter-api-key");
      expect(button.hidden).toBe(true);
      select(provider, "openrouter");
      await win.mpAddAccount();
      expect(api).toHaveBeenCalledWith("/api/model-accounts", {
        method: "POST", body: JSON.stringify({ profileId: "router", identity: "Router", agent, provider: "openrouter", authMode: "openrouter-api-key" }),
      });
      change("#mp-new-name", "Invalid");
      select(auth, "openai-api-key");
      setConflict();
      const originalApi = win.api;
      win.api = async (path: string, options?: { method?: string; body?: string }) =>
        options?.method === "POST" ? { ok: false, status: 400, json: async () => ({ error: "<b>Unsupported combination</b>" }) } : originalApi(path, options);
      await win.mpAddAccount();
      expect(win.document.getElementById("mp-account-error")!.textContent).toContain("<b>Unsupported combination</b>");
      expect(win.document.querySelector("#mp-account-error b")).toBeNull();
      expect(win.document.querySelector<HTMLInputElement>("#mp-new-name")!.value).toBe("Invalid");
      expect(win.document.querySelector<HTMLSelectElement>("#mp-new-agent")!.value).toBe(agent);
      expect(provider.value).toBe("openrouter");
      expect(auth.value).toBe("openai-api-key");
    } finally { win.close(); }
  });

  describe("deleting an account", () => {
    const button = '[data-act="delete-profile"]';

    async function archived(admin = true) {
      const page = await setup(admin);
      page.account.profileStatus = "archived";
      await page.win.loadModelsAndProviders();
      return page;
    }

    it.each(["active", "disabled"])("shows no Delete button on an %s row, also with an unsaved archived status", async (status) => {
      const { win, account, click, change } = await setup();
      try {
        account.profileStatus = status;
        await win.loadModelsAndProviders();
        expect(win.document.querySelector(button)).toBeNull();
        click("edit-profile");
        change("[data-edit-status]", "archived");
        await win.loadModelsAndProviders();
        expect(win.document.querySelector(button)).toBeNull();
      } finally { win.close(); }
    });

    it("shows the button on an archived row for an admin only", async () => {
      const admin = await archived();
      const reader = await archived(false);
      try {
        expect(admin.win.document.querySelector(button)?.textContent).toBe("Delete");
        expect(reader.win.document.querySelector(button)).toBeNull();
      } finally { admin.win.close(); reader.win.close(); }
    });

    it("sends nothing when the confirmation is refused", async () => {
      const { win, account, api, click } = await archived();
      try {
        const confirm = vi.fn(() => false);
        win.confirm = confirm;
        const calls = api.mock.calls.length;
        click("delete-profile");
        expect(confirm).toHaveBeenCalledWith(`Delete the account ${account.profileId}? This cannot be undone.`);
        expect(api.mock.calls).toHaveLength(calls);
      } finally { win.close(); }
    });

    it("sends DELETE to the encoded id after a confirmation and drops the row", async () => {
      const { win, account, api, click } = await archived();
      try {
        let deleted = false;
        const original = api.getMockImplementation()!;
        api.mockImplementation(async (path, options) => {
          if (options?.method === "DELETE") deleted = true;
          if (deleted && path === "/api/model-accounts") return { ok: true, status: 200, json: async () => ({ accounts: [] }) };
          return original(path, options);
        });
        win.confirm = () => true;
        click("delete-profile");
        await vi.waitFor(() => expect(win.document.querySelectorAll("#mp-account-rows tr")).toHaveLength(0));
        expect(api).toHaveBeenCalledWith(`/api/model-accounts/${encodeURIComponent(account.profileId)}`, { method: "DELETE" });
        expect(win.document.getElementById("mp-account-error")!.classList.contains("hidden")).toBe(true);
      } finally { win.close(); }
    });

    it.each([
      ["refusal", "Failed to delete the account: remove the stored key first"],
      ["network error", "Failed to delete the account"],
    ])("still shows the %s after the table has loaded again", async (outcome, message) => {
      const { win, api, click } = await archived();
      try {
        let reloaded = false;
        let sent = false;
        const original = api.getMockImplementation()!;
        api.mockImplementation(async (path, options) => {
          if (options?.method === "DELETE") {
            sent = true;
            if (outcome === "network error") throw new Error("Connection lost");
            return { ok: false, status: 409, json: async () => ({ error: "remove the stored key first" }) };
          }
          if (sent && path === "/api/agent-defaults") reloaded = true;
          return original(path, options);
        });
        win.confirm = () => true;
        click("delete-profile");
        await vi.waitFor(() => {
          expect(reloaded).toBe(true);
          const error = win.document.getElementById("mp-account-error")!;
          expect(error.textContent).toBe(message);
          expect(error.classList.contains("hidden")).toBe(false);
        });
      } finally { win.close(); }
    });
  });

  it("edits only changed fields, preserves drafts and stage edits, and cancels", async () => {
    const { win, api, account, click, change } = await setup();
    try {
      const table = win.document.querySelector("#mp-account-rows")!.closest("table")!;
      expect(Array.from(table.querySelectorAll("th"), h => h.textContent)).toEqual(["Name", "Agent", "Provider", "Authentication", "Status", "Readiness", "API key"]);
      expect(table.querySelector("td .mono")?.textContent).toBe(account.profileId);
      expect(table.querySelector("img")).toBeNull();
      click("edit-profile");
      expect(win.document.querySelector<HTMLInputElement>("[data-edit-name]")?.value).toBe(account.identity);
      expect(table.querySelector("img")).toBeNull();
      change("[data-edit-name]", "Renamed");
      await win.loadModelsAndProviders();
      await vi.waitFor(() => expect(win.document.querySelector<HTMLInputElement>("[data-edit-name]")?.value).toBe("Renamed"));
      change('[data-stage="planning"][data-field="model"]', "unsaved-model");
      click("save-profile");
      const url = `/api/model-accounts/${encodeURIComponent(account.profileId)}`;
      await vi.waitFor(() => {
        expect(api).toHaveBeenCalledWith(url, { method: "PATCH", body: JSON.stringify({ identity: "Renamed" }) });
        expect(table.querySelector("td")?.textContent).toContain("Renamed");
        expect(table.querySelector("[data-edit-name]")).toBeNull();
      });
      expect(win.document.querySelector<HTMLInputElement>('[data-stage="planning"][data-field="model"]')?.value).toBe("unsaved-model");
      click("edit-profile");
      change("[data-edit-status]", "disabled");
      click("save-profile");
      await vi.waitFor(() => {
        expect(api).toHaveBeenCalledWith(url, { method: "PATCH", body: JSON.stringify({ status: "disabled" }) });
        expect(table.querySelector("td:nth-child(5) .badge")?.textContent).toBe("disabled");
      });
      const calls = api.mock.calls.length;
      click("edit-profile");
      change("[data-edit-name]", "Discard");
      click("cancel-profile");
      expect(api.mock.calls).toHaveLength(calls);
      expect(table.querySelector("td")?.textContent).toContain("Renamed");
    } finally { win.close(); }
  });

  it.each(["success", "server error", "network error"])("locks profile editing during a pending PATCH (%s)", async (outcome) => {
    const { win, api, click, change } = await setup();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const original = api.getMockImplementation()!;
    let patchCompleted = false;
    const refreshControls: boolean[] = [];
    api.mockImplementation(async (path, options) => {
      if (options?.method === "PATCH") {
        await pending;
        if (outcome === "network error") throw new Error("Connection lost");
        if (outcome === "server error") return { ok: false, status: 500, json: async () => ({ error: "Save failed" }) };
      }
      if (path === "/api/model-accounts" && patchCompleted) {
        win.document.querySelectorAll<HTMLInputElement>('[data-edit-name], [data-edit-status], [data-act="save-profile"], [data-act="cancel-profile"]').forEach(control => refreshControls.push(control.disabled));
      }
      const response = await original(path, options);
      if (options?.method === "PATCH") patchCompleted = true;
      return response;
    });
    try {
      click("edit-profile");
      change("[data-edit-name]", "Submitted name");
      change("[data-edit-status]", "disabled");
      click("save-profile");
      const assertLocked = () => {
        for (const selector of ["[data-edit-name]", "[data-edit-status]", '[data-act="save-profile"]', '[data-act="cancel-profile"]']) {
          expect(win.document.querySelector<HTMLInputElement>(selector)?.disabled).toBe(true);
        }
      };
      assertLocked();
      click("cancel-profile");
      click("save-profile");
      await win.loadModelsAndProviders();
      assertLocked();
      expect(api.mock.calls.filter(([, options]) => options?.method === "PATCH")).toHaveLength(1);
      release();
      await vi.waitFor(() => {
        if (outcome === "success") {
          expect(refreshControls).toEqual([true, true, true, true]);
          expect(win.document.querySelector("[data-edit-name]")).toBeNull();
          expect(win.document.querySelector("#mp-account-rows td")?.textContent).toContain("Submitted name");
          expect(win.document.querySelector("#mp-account-rows td:nth-child(5) .badge")?.textContent).toBe("disabled");
        } else {
          const name = win.document.querySelector<HTMLInputElement>("[data-edit-name]")!;
          expect(name.disabled).toBe(false);
          expect(name.value).toBe("Submitted name");
          expect(win.document.querySelector<HTMLSelectElement>("[data-edit-status]")?.value).toBe("disabled");
          expect(win.document.querySelector<HTMLButtonElement>('[data-act="save-profile"]')?.disabled).toBe(false);
          expect(win.document.querySelector<HTMLSelectElement>("[data-edit-status]")?.disabled).toBe(false);
          expect(win.document.querySelector<HTMLButtonElement>('[data-act="cancel-profile"]')?.disabled).toBe(false);
          expect(win.document.querySelector("#mp-account-error")?.textContent).toContain(outcome === "server error" ? "Save failed" : "Failed to update account profile");
        }
      });
    } finally { release(); win.close(); }
  });

  it("preserves profile edit focus and Name selection across account refreshes", async () => {
    const { win, click, change } = await setup();
    try {
      click("edit-profile");
      change("[data-edit-name]", "Unsaved name");
      const name = win.document.querySelector<HTMLInputElement>("[data-edit-name]")!;
      name.focus();
      name.setSelectionRange(2, 7, "backward");
      await win.loadModelsAndProviders();
      const refreshed = win.document.querySelector<HTMLInputElement>("[data-edit-name]")!;
      expect(refreshed).not.toBe(name);
      expect(win.document.activeElement).toBe(refreshed);
      expect(refreshed.value).toBe("Unsaved name");
      expect([refreshed.selectionStart, refreshed.selectionEnd, refreshed.selectionDirection]).toEqual([2, 7, "backward"]);
      win.document.querySelector<HTMLSelectElement>("[data-edit-status]")!.focus();
      await win.loadModelsAndProviders();
      expect(win.document.activeElement).toBe(win.document.querySelector("[data-edit-status]"));
    } finally { win.close(); }
  });

  it("hides editing and the add form for non-admins", async () => {
    const { win } = await setup(false);
    try {
      expect(win.document.querySelector('[data-act="edit-profile"]')).toBeNull();
      expect(win.document.querySelector("#mp-account-form")?.classList.contains("hidden")).toBe(true);
    } finally { win.close(); }
  });
});

describe("Import orchestrator credential", () => {
  const profileId = `environment"'<img src=x>&`;
  const wrapped = (status: number, body: object) => ({ content: [{ type: "text", text: JSON.stringify({ status, body }) }] });

  async function fixture(admin: boolean, reply: object, ok = true, mode = "legacy") {
    const dom = new JSDOM(modelsAndProvidersHtml, { runScripts: "outside-only" });
    const win = dom.window;
    win.isAdmin = () => admin;
    win.esc = win.escAttr = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    let activate = () => {};
    win.registerPage = (_route: string, callback: () => void) => { activate = callback; };
    win.setInterval = (() => 0) as typeof win.setInterval;
    let imported = false;
    const account = { profileId, identity: "Environment", agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", profileStatus: "active" };
    const api = vi.fn(async (path: string, _options?: { method?: string; body?: string }) => {
      if (path === "/api/tools/import_environment_credential") {
        imported = true;
        return { ok, status: ok ? 200 : 503, json: async () => reply };
      }
      return { ok: true, json: async () => path === "/api/model-accounts" ? { accounts: imported ? [account] : [] }
        : path === "/api/agent-defaults" ? { mode, stages: {} } : {} };
    });
    win.api = api;
    win.eval(modelsAndProvidersScript);
    activate();
    await vi.waitFor(() => expect(win.document.querySelectorAll("#mp-stage-rows tr")).toHaveLength(3));
    api.mockClear();
    // outside-only scripts do not execute inline onclick attributes.
    const invoke = () => win.eval("mpImportCredential()");
    win.document.getElementById("mp-import-credential")!.addEventListener("click", invoke);
    return { win, api, invoke };
  }

  it("renders defaults active for configured and new projects without opt-in copy", async () => {
    const { win } = await fixture(true, {}, true, "configured");
    try {
      expect(win.document.body.textContent).toContain("Defaults are active for configured projects and for new projects");
      expect(win.document.body.textContent).not.toMatch(/opt in|opt-in|opts in|opted-in/i);
    } finally { win.close(); }
  });

  it.each([true, false])("shows the action only to admins and guards invocation (admin=%s)", async admin => {
    const { win, api, invoke } = await fixture(admin, wrapped(404, { error: "missing" }));
    try {
      const button = win.document.getElementById("mp-import-credential")!;
      expect(button.textContent).toBe("Import orchestrator credential");
      expect(button.closest("#mp-account-form")!.classList.contains("hidden")).toBe(!admin);
      expect(button.previousElementSibling?.textContent).toBe("Add account profile");
      expect(win.document.getElementById("mp-account-form")!.textContent).toContain("Legacy projects keep reading the environment variable until an admin changes their mode with set_project_agent_mode");
      if (!admin) { await invoke(); expect(api).not.toHaveBeenCalled(); }
    } finally { win.close(); }
  });

  it.each([201, 200])("refreshes accounts and preserves stage edits for inner status %s", async status => {
    const { win, api } = await fixture(true, wrapped(status, { profileId }));
    try {
      const input = win.document.querySelector<HTMLInputElement>('[data-stage="planning"][data-field="model"]')!;
      input.value = "unsaved-model";
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      win.document.getElementById("mp-import-credential")!.click();
      await vi.waitFor(() => expect(win.document.getElementById("mp-account-notice")!.textContent).toBe(`${profileId}: ${status === 201 ? "created" : "already imported"}`));
      expect(api.mock.calls.filter(([path]) => path === "/api/tools/import_environment_credential")).toEqual([
        ["/api/tools/import_environment_credential", { method: "POST", body: JSON.stringify({ args: {} }) }],
      ]);
      expect(api.mock.calls.filter(([path]) => path === "/api/model-accounts")).toHaveLength(1);
      expect(win.document.querySelector("#mp-account-rows td .mono")!.textContent).toBe(profileId);
      expect(win.document.querySelector<HTMLInputElement>('[data-stage="planning"][data-field="model"]')!.value).toBe("unsaved-model");
      expect(win.document.querySelector("img")).toBeNull();
      expect(win.document.getElementById("mp-account-notice")!.classList.contains("hidden")).toBe(false);
      expect(win.document.getElementById("mp-account-notice")!.classList.contains("text-tertiary")).toBe(true);
      expect(win.document.getElementById("mp-account-notice")!.classList.contains("error")).toBe(false);
      expect(win.document.getElementById("mp-account-error")!.textContent).toBe("");
    } finally { win.close(); }
  });

  it.each([
    [wrapped(404, { error: "no model credential in the environment" }), true, "no model credential in the environment"],
    [wrapped(409, { error: "conflict <img src=x>" }), true, "conflict <img src=x>"],
    [wrapped(503, { error: "unavailable" }), true, "unavailable"],
    [{ content: [{ type: "text", text: "forbidden: admin required" }] }, true, "forbidden: admin required"],
    [{ error: "HTTP failure <img src=x>" }, false, "HTTP failure <img src=x>"],
  ] as const)("shows failures without refreshing accounts (%j)", async (reply, ok, message) => {
    const { win, api, invoke } = await fixture(true, reply, ok);
    try {
      const before = win.document.getElementById("mp-account-rows")!.innerHTML;
      await invoke();
      expect(win.document.getElementById("mp-account-notice")!.textContent).toBe("");
      expect(win.document.getElementById("mp-account-error")!.textContent).toBe(message);
      expect(win.document.getElementById("mp-account-error")!.classList.contains("hidden")).toBe(false);
      expect(win.document.getElementById("mp-account-rows")!.innerHTML).toBe(before);
      expect(api).toHaveBeenCalledTimes(1);
      expect(win.document.querySelector("img")).toBeNull();
    } finally { win.close(); }
  });
});

describe("Model settings card", () => {
  const answer = (value: unknown, metadata?: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }, ...(metadata === undefined ? [] : [{ type: "text", text: JSON.stringify(metadata) }])] });
  async function boot(admin = true) {
    const win = new JSDOM(modelsAndProvidersHtml, { runScripts: "outside-only" }).window;
    win.isAdmin = () => admin;
    win.esc = win.escAttr = (value: unknown) => String(value ?? "");
    let activate!: () => void;
    let poll!: () => Promise<void>;
    win.registerPage = (_route: string, callback: () => void) => { activate = callback; };
    win.setInterval = ((callback: () => Promise<void>, delay: number) => {
      expect(delay).toBe(60000);
      poll = callback;
      return 0;
    }) as typeof win.setInterval;
    const tool = vi.fn(async (_path: string, _args: unknown): Promise<unknown> => answer({ initial: {} }));
    const api = vi.fn(async (path: string, options?: { method?: string; body?: string }) => ({
      ok: true,
      json: async () => path.includes('/api/tools/') ? tool(path, JSON.parse(options!.body!).args)
        : path === '/api/model-accounts' ? { accounts: [] }
        : path === '/api/agent-defaults' ? { mode: 'legacy', stages: {} } : {},
    }));
    win.api = api;
    win.eval(modelsAndProvidersScript);
    activate();
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/api/mappings'));
    const doc = win.document;
    const selector = doc.querySelector<HTMLSelectElement>('#mp-settings-backend')!;
    const change = async (backend: string) => {
      selector.value = backend;
      await (selector.onchange as Function)();
    };
    const click = async (action: string) => {
      const button = doc.querySelector<HTMLButtonElement>('#mp-settings-' + action)!;
      await (button.onclick as Function)();
    };
    return { win, doc, api, tool, selector, change, click, poll: () => poll(),
      view: () => doc.querySelector('#mp-settings-view')!.textContent,
      status: () => doc.querySelector('#mp-settings-status')!.textContent };
  }

  it('lists every allowed key as literal text below the map and retains the general hint', async () => {
    const h = await boot();
    try {
      const keys = [
        { name: 'body', harness: 'both', description: 'Request parameters' },
        { name: '<img src=x>', harness: '<script>future</script>', description: '<svg onload="boom()"> & future' },
      ];
      h.tool.mockResolvedValueOnce(answer({ model: {} }, { allowedKeys: keys }));
      await h.change('github-actions');
      const list = h.doc.querySelector<HTMLElement>('#mp-settings-allowed-keys')!;
      expect(list.hidden).toBe(false);
      expect(Array.from(list.children, el => el.textContent)).toEqual(keys.map(k => k.name + ' (' + k.harness + '): ' + k.description));
      expect(h.doc.querySelector('#mp-settings-view')!.nextElementSibling).toBe(list);
      expect(list.querySelector('img, script, svg')).toBeNull();
      expect(h.doc.querySelector('#mp-settings-card .card-body > div.field-hint')!.textContent).toBe('Settings apply to every project on the selected runner. The key is the exact model id.');
    } finally { h.win.close(); }
  });

  it.each([
    [{ unknown: { status: 'unsupported', reason: 'unknown key' } }, 'Saved. Not applied: unknown (unknown key)'],
    [{ applied: { status: 'applied' }, 'codexConfig.future': { status: 'unsupported', reason: 'unknown option' }, '<img src=x>': { status: 'unsupported', reason: '<svg>reason</svg>' } }, 'Saved. Not applied: codexConfig.future (unknown option), <img src=x> (<svg>reason</svg>)'],
    [{ unknown: { status: 'unsupported' } }, 'Saved. Not applied: unknown'],
    [{}, 'Saved.'],
    [{ body: { status: 'applied' } }, 'Saved.'],
  ])('reports unsupported save results as literal text (%j)', async (results, expected) => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{}';
      h.tool.mockResolvedValueOnce(answer({ model: {} }, { results }));
      await h.click('save');
      expect(h.status()).toBe(expected);
      expect(h.doc.querySelector('#mp-settings-status img, #mp-settings-status svg')).toBeNull();
      await h.poll();
      expect(h.status()).toBe(expected);
      h.tool.mockResolvedValueOnce(answer({}, { results }));
      await h.click('remove');
      expect(h.status()).toBe('Removed.');
    } finally { h.win.close(); }
  });

  it.each([undefined, '{'])('ignores missing or invalid optional metadata (%s)', async text => {
    const h = await boot();
    try {
      h.tool.mockResolvedValueOnce(answer({}, { allowedKeys: [{ name: 'old', harness: 'both', description: 'old' }] }));
      await h.change('github-actions');
      const response = { content: [{ text: JSON.stringify({ model: {} }) }, ...(text === undefined ? [] : [{ text }])] };
      h.tool.mockResolvedValueOnce(response);
      await h.change('local-docker');
      expect(JSON.parse(h.view()!)).toEqual({ model: {} });
      expect(h.doc.querySelector('#mp-settings-allowed-keys')!.textContent).toBe('');
      expect(h.status()).toBe('');
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{}';
      h.tool.mockResolvedValueOnce(response);
      await h.click('save');
      expect(JSON.parse(h.view()!)).toEqual({ model: {} });
      expect(h.status()).toBe('Saved.');
    } finally { h.win.close(); }
  });

  it('loads ordered runners and ignores out-of-order reads', async () => {
    const h = await boot();
    try {
      expect(Array.from(h.selector.options, o => o.value)).toEqual(['fly-machines', 'github-actions', 'local-docker']);
      expect(h.api).toHaveBeenCalledWith('/api/tools/get_model_settings', { method: 'POST', body: JSON.stringify({ args: { backend: 'fly-machines' } }) });
      expect(JSON.parse(h.view()!)).toEqual({ initial: {} });
      let first!: (value: unknown) => void;
      let last!: (value: unknown) => void;
      h.tool.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
      h.tool.mockImplementationOnce(() => new Promise(resolve => { last = resolve; }));
      const a = h.change('github-actions');
      const b = h.change('local-docker');
      await vi.waitFor(() => expect(h.tool).toHaveBeenCalledTimes(3));
      expect(h.tool).toHaveBeenNthCalledWith(2, '/api/tools/get_model_settings', { backend: 'github-actions' });
      last(answer({ last: {} }, { allowedKeys: [{ name: 'current', harness: 'both', description: 'current description' }] })); await b;
      first(answer({ stale: {} }, { allowedKeys: [{ name: 'stale', harness: 'both', description: 'stale description' }] })); await a;
      expect(h.doc.querySelector('#mp-settings-allowed-keys')!.textContent).toBe('current (both): current description');
      expect(h.status()).toBe('');
      expect(JSON.parse(h.view()!)).toEqual({ last: {} });
    } finally { h.win.close(); }
  });

  it('saves and removes one exact model, rendering returned maps as text', async () => {
    const h = await boot();
    try {
      await h.change('github-actions');
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'vendor/exact-model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{"body":{"temperature":0.2},"contextTokens":1000000}';
      const map = { 'vendor/exact-model': { contextTokens: 1000000 }, '<img src=x onerror="boom()">': { body: { text: '<script>boom()</script>' } } };
      h.tool.mockResolvedValueOnce(answer(map));
      await h.click('save');
      expect(h.tool).toHaveBeenLastCalledWith('/api/tools/set_model_settings', { backend: 'github-actions', model: 'vendor/exact-model', entry: { body: { temperature: 0.2 }, contextTokens: 1000000 } });
      expect(JSON.parse(h.view()!)).toEqual(map);
      expect(h.doc.querySelector('#mp-settings-view img, #mp-settings-view script')).toBeNull();
      h.tool.mockResolvedValueOnce(answer({ remaining: {} }));
      await h.click('remove');
      expect(h.tool).toHaveBeenLastCalledWith('/api/tools/set_model_settings', { backend: 'github-actions', model: 'vendor/exact-model', entry: null });
      expect(JSON.parse(h.view()!)).toEqual({ remaining: {} });
    } finally { h.win.close(); }
  });

  it.each(['save', 'remove'])('preserves a pending %s result or error during polling', async (action) => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      if (action === 'save') {
        h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{"contextTokens":1000}';
      } else {
        // Seed the shown map so the removal names a model that is present.
        h.tool.mockResolvedValueOnce(answer({ model: {} }));
        await h.change('github-actions');
      }
      const success = action === 'remove' ? 'Removed.' : 'Saved.';
      // The removal reply keeps the model present so the second iteration can remove it again.
      const updated = action === 'remove' ? { model: {}, updated: {} } : { updated: {} };
      for (const failed of [false, true]) {
        let finish!: (value: unknown) => void;
        h.tool.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const callsBefore = h.tool.mock.calls.length;
        const mutation = h.click(action);
        await vi.waitFor(() => expect(h.tool).toHaveBeenCalledTimes(callsBefore + 1));

        // Exercise the actual registered interval callback.
        await h.poll();
        expect(h.tool).toHaveBeenCalledTimes(callsBefore + 1);
        expect(h.status()).toBe('Loading…');
        finish(failed
          ? { isError: true, content: [{ text: 'save failed' }] }
          : answer(updated));
        await mutation;
        expect(JSON.parse(h.view()!)).toEqual(updated);
        expect(h.status()).toBe(failed ? 'save failed' : success);
        await h.poll();
        expect(h.tool).toHaveBeenCalledTimes(callsBefore + 1);
        expect(JSON.parse(h.view()!)).toEqual(updated);
        expect(h.status()).toBe(failed ? 'save failed' : success);
      }
      // An explicit Refresh can still reload the selected runner.
      h.tool.mockResolvedValueOnce(answer({ refreshed: {} }));
      await h.win.loadModelsAndProviders();
      expect(JSON.parse(h.view()!)).toEqual({ refreshed: {} });
    } finally { h.win.close(); }
  });

  it('rejects empty model ids and malformed JSON without a mutation', async () => {
    const h = await boot();
    try {
      for (const action of ['save', 'remove']) {
        await h.click(action);
        expect(h.status()).toContain('Model id is required');
        await h.poll();
        expect(h.status()).toContain('Model id is required');
      }
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{';
      await h.click('save');
      expect(h.status()).toContain('valid JSON');
      await h.poll();
      expect(h.status()).toContain('valid JSON');
      expect(JSON.parse(h.view()!)).toEqual({ initial: {} });
      expect(h.tool).toHaveBeenCalledTimes(1);
    } finally { h.win.close(); }
  });

  it('starts with an empty entry, shows its shape, and never saves an untouched field', async () => {
    const h = await boot();
    try {
      const entry = h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!;
      expect(entry.value).toBe('');
      expect(entry.placeholder).toBe('{ "contextTokens": 1000000 }');
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'stored-model';
      await h.click('save');
      expect(h.status()).toBe('Entry must be valid JSON.');
      expect(h.tool.mock.calls.filter(([path]) => path === '/api/tools/set_model_settings')).toHaveLength(0);
    } finally { h.win.close(); }
  });

  it.each([null, [], 1, 'x'])('refuses a %j entry because Save needs a JSON object', async (value) => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'vendor/model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = JSON.stringify(value);
      await h.click('save');
      expect(h.status()).toBe('Entry must be a JSON object.');
      expect(h.tool.mock.calls.filter(([path]) => path === '/api/tools/set_model_settings')).toHaveLength(0);
    } finally { h.win.close(); }
  });

  it('trims the model id for Save and Remove', async () => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = ' vendor/model ';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{"contextTokens":1000}';
      h.tool.mockResolvedValueOnce(answer({ 'vendor/model': { contextTokens: 1000 } }));
      await h.click('save');
      expect(h.tool).toHaveBeenLastCalledWith('/api/tools/set_model_settings', { backend: 'fly-machines', model: 'vendor/model', entry: { contextTokens: 1000 } });
      await h.click('remove');
      expect(h.tool).toHaveBeenLastCalledWith('/api/tools/set_model_settings', { backend: 'fly-machines', model: 'vendor/model', entry: null });
      expect(h.tool.mock.calls.filter(([path]) => path === '/api/tools/set_model_settings')).toHaveLength(2);
    } finally { h.win.close(); }
  });

  it('refuses to remove a model that the shown map lacks, as literal text', async () => {
    const h = await boot();
    try {
      const model = '<img src=x onerror="boom()">';
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = model;
      await h.click('remove');
      expect(h.status()).toBe('Model ' + model + ' is not in the map.');
      expect(h.doc.querySelector('#mp-settings-status img')).toBeNull();
      expect(h.tool.mock.calls.filter(([path]) => path === '/api/tools/set_model_settings')).toHaveLength(0);
    } finally { h.win.close(); }
  });

  it('reports Saved. after a save and Removed. after a removal', async () => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'vendor/model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{}';
      h.tool.mockResolvedValueOnce(answer({ 'vendor/model': {} }));
      await h.click('save');
      expect(h.status()).toBe('Saved.');
      await h.click('remove');
      expect(h.status()).toBe('Removed.');
    } finally { h.win.close(); }
  });

  it.each([
    [answer({ status: 400, body: { error: 'invalid entry' } }), 'invalid entry'],
    [{ isError: true, content: [{ type: 'text', text: 'permission denied' }] }, 'permission denied'],
    [{}, 'Invalid model settings response'],
    [{ content: [] }, 'Invalid model settings response'],
    [{ content: [{ text: '{' }] }, 'Invalid model settings response'],
  ])('shows tool failures and keeps other page flows working (%j)', async (response, message) => {
    const h = await boot();
    try {
      h.tool.mockResolvedValue(response);
      await h.win.loadModelsAndProviders();
      expect(h.status()).toBe(message);
      expect(h.api).toHaveBeenCalledWith('/api/model-accounts');
      expect(h.api).toHaveBeenCalledWith('/api/agent-defaults');
      expect(h.api).toHaveBeenCalledWith('/api/mappings');
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{"contextTokens":1000}';
      await h.click('save');
      expect(h.status()).toBe(message);
    } finally { h.win.close(); }
  });

  it('ignores a save completed after switching runners', async () => {
    const h = await boot();
    try {
      h.doc.querySelector<HTMLInputElement>('#mp-settings-model')!.value = 'model';
      h.doc.querySelector<HTMLTextAreaElement>('#mp-settings-entry')!.value = '{"contextTokens":1000}';
      let finish!: (value: unknown) => void;
      h.tool.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const saving = h.click('save');
      await vi.waitFor(() => expect(h.tool).toHaveBeenCalledTimes(2));
      h.tool.mockResolvedValueOnce(answer({ other: {} }, { allowedKeys: [{ name: 'current', harness: 'codex', description: 'current description' }] }));
      await h.change('local-docker');
      finish(answer({ stale: {} }, { results: { stale: { status: 'unsupported', reason: 'stale reason' } } })); await saving;
      expect(h.status()).toBe('');
      expect(h.doc.querySelector('#mp-settings-allowed-keys')!.textContent).toBe('current (codex): current description');
      expect(JSON.parse(h.view()!)).toEqual({ other: {} });
    } finally { h.win.close(); }
  });

  it('offers only runner selection and the map to a read-only user', async () => {
    const h = await boot(false);
    try {
      expect(h.selector).toBeTruthy();
      expect(JSON.parse(h.view()!)).toEqual({ initial: {} });
      expect(h.doc.querySelector('#mp-settings-card input, #mp-settings-card textarea, #mp-settings-card button')).toBeNull();
      await h.change('local-docker');
      expect(h.tool.mock.calls.every(([path]) => path === '/api/tools/get_model_settings')).toBe(true);
    } finally { h.win.close(); }
  });
});
