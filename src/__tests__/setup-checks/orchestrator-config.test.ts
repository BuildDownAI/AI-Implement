import { countFailingCore, runSetupChecks } from "../../setup-checks/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as SeedOnceSettingsModule from "../../seed-once-settings.js";
import type * as SetupChecksModule from "../../setup-checks/index.js";
import type { SetupCheckContext, SetupCheckId, SetupCheckOutcome } from "../../setup-checks/index.js";
import { isAdminPathConfigured, ORCHESTRATOR_CONFIG_CHECKS } from "../../setup-checks/orchestrator-config.js";
import { DEPLOY_OUTCOME_KEY } from "../../deploy-policy.js";
import { makeAccessEntry, makeAppPrivateKey, makeMapping } from "../helpers/builders.js";
import { makeSetupCheckContext } from "../helpers/fixtures/setup-checks.js";
import { testDb } from "../helpers/test-db.js";

// The image marker now decides the graph source; this suites drives that identity directly.
const kgImage = vi.hoisted(() => ({ remote: false }));
vi.mock("../../kg-sidecar.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../kg-sidecar.js")>(),
  isRemoteKgStore: () => kgImage.remote,
}));

const pkcs1Key = makeAppPrivateKey("pkcs1");

async function run(id: SetupCheckId, overrides: Partial<SetupCheckContext> = {}): Promise<SetupCheckOutcome[]> {
  const check = ORCHESTRATOR_CONFIG_CHECKS.find((c) => c.id === id);
  if (!check) throw new Error(`no check ${id}`);
  return check.run(makeSetupCheckContext(overrides));
}

const rows = (values: Record<string, string>) => (key: string) => values[key] ?? null;

const GOOGLE = { GOOGLE_OAUTH_CLIENT_ID: "gid", GOOGLE_OAUTH_CLIENT_SECRET: "gsecret" };

describe("the .env.example this issue started from", () => {
  // Its values as `npm run dev` loads them (blank assignments load as empty strings).
  const ENV_EXAMPLE = {
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----",
    RUNNER_MODE: "fly",
    FLY_SESSIONS_APP: "",
    FLY_SESSIONS_REGION: "iad",
    FLY_SESSIONS_TOKEN: "",
    FLY_PROCESS_LEVEL_SECRETS: "",
    RUNNER_CALLBACK_BASE_URL: "",
    RUNNER_TOKEN_SECRET: "",
    ADMIN_ACCESS_CODE: "your-secret-access-code",
    OAUTH_REDIRECT_BASE_URL: "",
    OAUTH_ALLOWED_DOMAINS: "your-company.com",
    OAUTH_ALLOWED_EMAILS: "you@your-company.com",
    POLL_INTERVAL_MS: "60000",
    DEDUP_DB_PATH: "./dedup.sqlite",
    DISPATCH_BREAKER_THRESHOLD: "3",
  };

  it("names the placeholder App key, the placeholder access code and the RUNNER_MODE override", async () => {
    // An operator who saved a runner mode on /admin#runners, as the override then hides.
    const ctx = { env: ENV_EXAMPLE, readSetting: rows({ runner_mode: "default" }) };
    expect(await run("env.github-app", ctx)).toMatchObject([{ state: "fail", detail: "GITHUB_APP_PRIVATE_KEY does not parse as a private key" }]);
    expect(await run("env.admin-access-code", ctx)).toMatchObject([{ state: "fail" }]);
    expect(await run("settings.env-override", ctx)).toMatchObject([{ state: "warn", detail: expect.stringContaining("RUNNER_MODE=fly overrides") }]);
  });
});

describe("env.github-app", () => {
  it.each([
    [{}, "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY not set"],
    [{ GITHUB_APP_ID: "123456" }, "GITHUB_APP_PRIVATE_KEY not set"],
    [{ GITHUB_APP_PRIVATE_KEY: pkcs1Key }, "GITHUB_APP_ID not set"],
  ])("fails naming each unset variable (%j)", async (env, detail) => {
    expect(await run("env.github-app", { env })).toMatchObject([{ state: "fail", detail }]);
  });

  it("fails when the key does not parse", async () => {
    expect(await run("env.github-app", { env: { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "not a key" } })).toMatchObject([
      { state: "fail", detail: "GITHUB_APP_PRIVATE_KEY does not parse as a private key" },
    ]);
  });

  it("passes a PKCS#1 key written on one line with escaped newlines, as the mint reads it", async () => {
    const oneLine = pkcs1Key.replace(/\n/g, "\\n");
    expect(await run("env.github-app", { env: { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: oneLine } })).toMatchObject([{ state: "pass" }]);
  });
});

describe("env.admin-access-code", () => {
  it.each([{}, { ADMIN_ACCESS_CODE: "" }])("does not apply when the code is unset (%j)", async (env) => {
    expect(await run("env.admin-access-code", { env })).toMatchObject([{ state: "not-applicable" }]);
  });

  it("fails on the published placeholder", async () => {
    expect(await run("env.admin-access-code", { env: { ADMIN_ACCESS_CODE: "your-secret-access-code" } })).toMatchObject([
      { state: "fail", fix: "Set a real access code, or unset ADMIN_ACCESS_CODE and sign in with SSO." },
    ]);
  });

  it("passes any other code", async () => {
    expect(await run("env.admin-access-code", { env: { ADMIN_ACCESS_CODE: "a-real-code" } })).toMatchObject([{ state: "pass" }]);
  });
});

describe("env.runner-mode", () => {
  it.each([{}, { RUNNER_MODE: "fly" }, { RUNNER_MODE: "default" }])("passes when unset or a runner mode (%j)", async (env) => {
    expect(await run("env.runner-mode", { env })).toMatchObject([{ state: "pass" }]);
  });

  it("warns that the removed shadow value works as gha", async () => {
    expect(await run("env.runner-mode", { env: { RUNNER_MODE: "shadow" } })).toEqual([{
      state: "warn",
      detail: "RUNNER_MODE=shadow was removed and works as gha",
      fix: "Set RUNNER_MODE to one of default, gha, fly, local, or unset it.",
    }]);
  });

  it.each(["Fly", "github", " fly"])("warns that %j is ignored, naming the valid modes", async (mode) => {
    expect(await run("env.runner-mode", { env: { RUNNER_MODE: mode } })).toMatchObject([
      { state: "warn", fix: "Set RUNNER_MODE to one of default, gha, fly, local, or unset it." },
    ]);
  });
});


describe("kg.remote-store", () => {
  async function storedCheck() {
    vi.stubEnv("RUNNER_TOKEN_SECRET", "test-key");
    const f = await testDb({ modules: {
      kg: () => import("../../kg-graph-source.js"),
      checks: () => import("../../setup-checks/orchestrator-config.js"),
    } });
    const check = f.modules.checks.ORCHESTRATOR_CONFIG_CHECKS.find((c) => c.id === "kg.remote-store")!;
    return { ...f.modules, check };
  }

  afterEach(() => {
    kgImage.remote = false;
    vi.unstubAllEnvs();
  });

  function stubPasswordMode(endpoint = "https://stardog.example") {
    vi.stubEnv("KG_STARDOG_ENDPOINT", endpoint);
    vi.stubEnv("KG_STARDOG_USER", "kg-user");
    vi.stubEnv("KG_STARDOG_PASSWORD", "password-sentinel");
  }

  it("fails in password mode when the endpoint is not https, naming no part of it", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode("http://stardog.example");
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "" });
    const result = await check.run(makeSetupCheckContext({ env: {} }));
    expect(result).toEqual([{
      state: "fail",
      detail: "KG_STARDOG_ENDPOINT is not valid: Stardog Run endpoint must be an HTTPS URL without userinfo",
      fix: "Set the KG_STARDOG_ENDPOINT secret to an https:// address with no credentials.",
    }]);
    expect(JSON.stringify(result)).not.toContain("stardog.example");
  });

  it("reports the endpoint failure before missing values", async () => {
    const { check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode("http://stardog.example");
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toMatchObject([{ state: "fail", detail: "KG_STARDOG_ENDPOINT is not valid: Stardog Run endpoint must be an HTTPS URL without userinfo" }]);
  });

  it("fails on a bad endpoint even with a stored token, so it never falls back to the token", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode("http://stardog.example");
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "token-sentinel" });
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toMatchObject([{ state: "fail", detail: expect.stringContaining("KG_STARDOG_ENDPOINT is not valid") }]);
  });

  it("fails on an endpoint that is not a URL without repeating it", async () => {
    const { check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode("not-a-url-sentinel");
    const result = await check.run(makeSetupCheckContext({ env: {} }));
    expect(result).toMatchObject([{ state: "fail", detail: "KG_STARDOG_ENDPOINT is not valid: Stardog Run endpoint is not a valid URL" }]);
    expect(JSON.stringify(result)).not.toContain("not-a-url-sentinel");
  });

  it("is not applicable on a local-graph image even with a bad password-mode endpoint", async () => {
    const { check } = await storedCheck();
    kgImage.remote = false;
    stubPasswordMode("http://stardog.example");
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toMatchObject([{ state: "not-applicable", detail: "The knowledge graph is served from the local sidecar store" }]);
  });

  it("passes in password mode with a database and a namespace and no token", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode();
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "" });
    const result = await check.run(makeSetupCheckContext({ env: {} }));
    expect(result).toEqual([{ state: "pass", detail: "The Stardog store values are set" }]);
    expect(JSON.stringify(result)).not.toContain("password-sentinel");
  });

  it("passes in password mode with a database and no stored namespace", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode();
    kg.setStardogValues({ db: "bd-kg-7" });
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toEqual([{ state: "pass", detail: "The Stardog store values are set" }]);
  });

  it("names only the token when a database and a namespace have no credential", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "" });
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toMatchObject([{ state: "fail", detail: "Missing: KG_STARDOG_RUN_TOKEN" }]);
  });

  it("names only the database and namespace in password mode", async () => {
    const { check } = await storedCheck();
    kgImage.remote = true;
    stubPasswordMode();
    expect(await check.run(makeSetupCheckContext({ env: {} })))
      .toMatchObject([{ state: "fail", detail: "Missing: KG_STARDOG_DB, KG_NAMESPACE" }]);
  });

  it("is not applicable on a local-graph image, whatever the row or KG_BACKEND says", async () => {
    const { kg, check } = await storedCheck();
    kg.setKgGraphSource("stardog_run");
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "token-sentinel" });
    kgImage.remote = false;
    expect(await check.run(makeSetupCheckContext({ env: { KG_BACKEND: "stardog_run" } })))
      .toMatchObject([{ state: "not-applicable", detail: "The knowledge graph is served from the local sidecar store" }]);
  });

  it("reads stored values on the Stardog image without ambient credentials and never exposes the token", async () => {
    const { kg, check } = await storedCheck();
    kgImage.remote = true;
    kg.setStardogValues({ db: "graph", namespace: "https://kg.example/", token: "token-sentinel" });
    const result = await check.run(makeSetupCheckContext({ env: {} }));
    expect(result).toEqual([{ state: "pass", detail: "The Stardog store values are set" }]);
    expect(JSON.stringify(result)).not.toContain("token-sentinel");
  });

  it("ignores ambient credentials on the Stardog image and retains feature-tier classification", async () => {
    const { check } = await storedCheck();
    kgImage.remote = true;
    const result = await runSetupChecks(makeSetupCheckContext({ env: {
      KG_BACKEND: "stardog_run", KG_STARDOG_DB: "ambient", KG_NAMESPACE: "https://ambient/", KG_STARDOG_RUN_TOKEN: "ambient-token",
    } }), [check]);
    expect(result.results).toMatchObject([{ tier: "feature", state: "fail",
      detail: "Missing: KG_STARDOG_RUN_TOKEN, KG_STARDOG_DB, KG_NAMESPACE",
      fix: "Save the Stardog values on the Graph source card of /admin#kg-pipelines." }]);
    expect(countFailingCore(result)).toBe(0);
  });
});

describe("env.poll-interval", () => {
  it.each([
    [{}, "POLL_INTERVAL_MS not set, so the poll runs every 60000 ms"],
    [{ POLL_INTERVAL_MS: "" }, "POLL_INTERVAL_MS not set, so the poll runs every 60000 ms"],
    [{ POLL_INTERVAL_MS: "30000" }, "The poll runs every 30000 ms"],
    [{ POLL_INTERVAL_MS: "2147483647" }, "The poll runs every 2147483647 ms"],
  ])("passes %j", async (env, detail) => {
    expect(await run("env.poll-interval", { env })).toMatchObject([{ state: "pass", detail }]);
  });

  it.each([
    ["60s", "POLL_INTERVAL_MS=60s is read as 60, so the poll runs every 60 ms"],
    ["1e5", "POLL_INTERVAL_MS=1e5 is read as 1, so the poll runs every 1 ms"],
    ["abc", "POLL_INTERVAL_MS=abc is read as NaN, so the poll runs every millisecond"],
    ["0", "POLL_INTERVAL_MS=0 is read as 0, so the poll runs every millisecond"],
    ["-5", "POLL_INTERVAL_MS=-5 is read as -5, so the poll runs every millisecond"],
    ["3000000000", "POLL_INTERVAL_MS=3000000000 is read as 3000000000, so the poll runs every millisecond"],
  ])("fails %j", async (raw, detail) => {
    expect(await run("env.poll-interval", { env: { POLL_INTERVAL_MS: raw } })).toMatchObject([{ state: "fail", detail }]);
  });
});

describe("env.breaker-threshold", () => {
  it.each([
    [{}, "DISPATCH_BREAKER_THRESHOLD not set, so an issue parks after 3 failures"],
    [{ DISPATCH_BREAKER_THRESHOLD: "5" }, "So an issue parks after 5 failures"],
    [{ DISPATCH_BREAKER_THRESHOLD: "3.5" }, "So an issue parks after 4 failures"],
  ])("passes %j", async (env, detail) => {
    expect(await run("env.breaker-threshold", { env })).toMatchObject([{ state: "pass", detail }]);
  });

  it.each([
    ["", "0"],
    ["0", "0"],
    ["-1", "-1"],
    ["abc", "NaN"],
  ])("fails %j, which reads as %s and turns the breaker off", async (raw, read) => {
    expect(await run("env.breaker-threshold", { env: { DISPATCH_BREAKER_THRESHOLD: raw } })).toMatchObject([
      { state: "fail", detail: `DISPATCH_BREAKER_THRESHOLD=${raw} is read as ${read}, which turns the breaker off` },
    ]);
  });
});

describe("settings.seeded", () => {
  it.each([
    ["KG_CODE_REPO", "kg_code_repo", "owner/name", "bad"],
    ["KG_GRAPH_LABEL", "kg_graph_label", "My graph", "bad\n"],
  ])("checks the %s seed and its admin page", async (variable, key, value, invalid) => {
    expect(await run("settings.seeded", { env: { [variable]: value }, readSetting: rows({ [key]: value }) })).toMatchObject([{ state: "pass" }]);
    for (const saved of [undefined, "different"]) {
      const outcomes = await run("settings.seeded", { env: { [variable]: value }, readSetting: rows(saved === undefined ? {} : { [key]: saved }) });
      expect(outcomes).toMatchObject([{ state: "warn", detail: expect.stringContaining(variable) }]);
      if (saved !== undefined) expect(outcomes[0].detail).toContain("/admin#kg-pipelines");
    }
    expect(await run("settings.seeded", { env: { [variable]: invalid } })).toMatchObject([{ state: "warn", detail: expect.stringContaining(variable) }]);
  });

  it("passes with no seed-once variable set, or one the seed would skip", async () => {
    expect(await run("settings.seeded")).toMatchObject([{ state: "pass" }]);
    expect(await run("settings.seeded", { env: { KG_EXECUTION_MODE: "bogus", LINEAR_PICKUP_LABEL: "  " } })).toMatchObject([{ state: "pass" }]);
  });

  it("passes when the saved value matches the variable as the seed stores it", async () => {
    const outcomes = await run("settings.seeded", {
      env: { KG_BASE_REPO: "  Org/repo  ", KG_MATERIALIZE_DIRECT: "yes" },
      readSetting: rows({ kg_base_repo: "Org/repo", kg_materialize_direct: "false" }),
    });
    expect(outcomes).toMatchObject([{ state: "pass" }]);
  });

  it("warns when a variable differs from its saved value, naming the page that changes it", async () => {
    const outcomes = await run("settings.seeded", {
      env: { LINEAR_PICKUP_LABEL: "AI-Implement", KG_EXECUTION_MODE: "fly-machines" },
      readSetting: rows({ linear_pickup_label: "AI Implement - New", kg_execution_mode: "github-actions" }),
    });
    expect(outcomes).toMatchObject([{
      state: "warn",
      detail: "KG_EXECUTION_MODE differs from the value saved on /admin#kg-pipelines, so it has no effect. LINEAR_PICKUP_LABEL differs from the value saved on /admin#settings, so it has no effect.",
      fix: "Change each setting on its admin page, then remove the variable from the environment.",
    }]);
  });

  it("warns when a variable has no saved value, so the next boot seeds it again", async () => {
    expect(await run("settings.seeded", { env: { KG_BASE_REPO: "Org/repo" } })).toMatchObject([
      { state: "warn", detail: "KG_BASE_REPO has no saved value, so the next boot saves it again." },
    ]);
  });

  it("warns when a variable is one the seed refuses", async () => {
    expect(await run("settings.seeded", { env: { RUNNER_IMAGE_ALLOWED_PREFIXES: "ghcr.io" } })).toMatchObject([
      { state: "warn", detail: expect.stringMatching(/^RUNNER_IMAGE_ALLOWED_PREFIXES is invalid \(.+\), so it has no effect\.$/) },
    ]);
  });

  describe("against the rows boot itself seeds", () => {
    let seeds: typeof SeedOnceSettingsModule;
    let checks: typeof SetupChecksModule;

    beforeEach(async () => {
      ({ seeds, checks } = (await testDb({
        modules: { seeds: () => import("../../seed-once-settings.js"), checks: () => import("../../setup-checks/index.js") },
      })).modules);
    });

    it("passes for every variable right after boot seeds it", async () => {
      const env = {
        KG_BASE_REPO: " Org/repo ",
        KG_MATERIALIZE_DIRECT: "true",
        KG_EXECUTION_MODE: " fly-machines ",
        LINEAR_PICKUP_LABEL: " Pick me ",
        RUNNER_IMAGE_ALLOWED_PREFIXES: " ghcr.io/acme/ , ghcr.io/b/ ",
      };
      seeds.seedSettingsFromEnv(env);
      const ctx = checks.createSetupCheckContext({ env, restateStatus: () => ({ sidecar: { state: "ready" }, registration: { state: "registered" } }) });
      const check = checks.SETUP_CHECKS.find((c) => c.id === "settings.seeded")!;
      expect(await check.run(ctx)).toMatchObject([{ state: "pass" }]);
    });
  });
});

describe("settings.env-override", () => {
  it.each([
    ["no variable", {}, { runner_mode: "gha", fly_process_level_secrets: "false" }],
    ["a variable that matches its row", { RUNNER_MODE: "fly", FLY_PROCESS_LEVEL_SECRETS: "yes" }, { runner_mode: "fly", fly_process_level_secrets: "true" }],
    ["a variable with no row to override", { RUNNER_MODE: "fly", FLY_PROCESS_LEVEL_SECRETS: "false" }, {}],
    ["a variable that is not a recognized value", { RUNNER_MODE: "Fly", FLY_PROCESS_LEVEL_SECRETS: "off" }, { runner_mode: "gha", fly_process_level_secrets: "true" }],
  ])("passes with %s", async (_name, env, saved) => {
    expect(await run("settings.env-override", { env, readSetting: rows(saved) })).toMatchObject([{ state: "pass" }]);
  });

  it("warns for each variable that overrides a different saved setting", async () => {
    const outcomes = await run("settings.env-override", {
      env: { RUNNER_MODE: "fly", FLY_PROCESS_LEVEL_SECRETS: "0" },
      readSetting: rows({ runner_mode: "default", fly_process_level_secrets: "true" }),
    });
    expect(outcomes).toMatchObject([{
      state: "warn",
      detail: "RUNNER_MODE=fly overrides the runner mode saved on /admin#runners (default). FLY_PROCESS_LEVEL_SECRETS overrides the setting saved on /admin#runners (on).",
      fix: "Unset the variable and restart, so the saved setting applies.",
    }]);
  });
});

describe("settings.allowlist-env", () => {
  it("passes when the variables admit nobody", async () => {
    expect(await run("settings.allowlist-env", { env: { OAUTH_ALLOWED_DOMAINS: " , " } })).toMatchObject([{ state: "pass" }]);
  });

  it("passes while no list is saved, since the variables are in force", async () => {
    expect(await run("settings.allowlist-env", { env: { OAUTH_ALLOWED_EMAILS: "admin@example.com" } })).toMatchObject([
      { state: "pass", detail: expect.stringContaining("in force") },
    ]);
  });

  it("warns when a saved list makes the variables inert", async () => {
    expect(await run("settings.allowlist-env", {
      env: { OAUTH_ALLOWED_DOMAINS: "example.com" },
      storedAccessEntries: () => [makeAccessEntry()],
    })).toMatchObject([{ state: "warn", fix: "Remove OAUTH_ALLOWED_DOMAINS and OAUTH_ALLOWED_EMAILS from the environment." }]);
  });
});

describe("volume.database", () => {
  it("fails when the database fell back to /tmp", async () => {
    const outcomes = await run("volume.database", {
      databasePath: () => ({ path: "/tmp/ai-implement.sqlite", configured: "/data/dedup.sqlite", fellBack: true }),
    });
    expect(outcomes).toMatchObject([{ state: "fail", detail: "The directory of /data/dedup.sqlite could not be created, so the database fell back to /tmp/ai-implement.sqlite" }]);
  });

  it("passes off Fly without looking for a volume", async () => {
    const onSeparateFilesystem = vi.fn(() => false);
    expect(await run("volume.database", { onSeparateFilesystem })).toMatchObject([{ state: "pass", detail: "The database is /data/dedup.sqlite" }]);
    expect(onSeparateFilesystem).not.toHaveBeenCalled();
  });

  it("on Fly, passes when the database directory is a mounted volume", async () => {
    const onSeparateFilesystem = vi.fn(() => true);
    expect(await run("volume.database", { env: { FLY_APP_NAME: "orchestrator" }, onSeparateFilesystem })).toMatchObject([
      { state: "pass", detail: "The database is /data/dedup.sqlite, on a mounted volume" },
    ]);
    expect(onSeparateFilesystem).toHaveBeenCalledWith("/data");
  });

  it("on Fly, fails when the database directory is on the root filesystem", async () => {
    expect(await run("volume.database", { env: { FLY_APP_NAME: "orchestrator" }, onSeparateFilesystem: () => false })).toMatchObject([
      { state: "fail", fix: expect.stringContaining("fly.toml") },
    ]);
  });
});

describe("restate", () => {
  it("passes when the sidecar is ready and the endpoint registered", async () => {
    expect(await run("restate")).toMatchObject([{ state: "pass", detail: "The sidecar is ready and the endpoint registration is registered" }]);
  });

  it.each([
    ["starting", "not-attempted"],
    ["exited", "not-attempted"],
    ["missing-binary", "not-attempted"],
    ["ready", "declined-conflict"],
    ["ready", "unreachable"],
  ])("fails with the sidecar %s and the registration %s, naming both", async (sidecar, registration) => {
    expect(await run("restate", { restateStatus: () => ({ sidecar: { state: sidecar }, registration: { state: registration } }) })).toMatchObject([{
      state: "fail",
      detail: `The sidecar is ${sidecar} and the endpoint registration is ${registration}`,
      fix: "Read the [restate] lines in the orchestrator log, which name the cause. The orchestrator does not dispatch until Restate serves.",
    }]);
  });
});

describe("callback.config", () => {
  it("passes with an explicit address and the token secret", async () => {
    expect(await run("callback.config", { env: { RUNNER_CALLBACK_BASE_URL: "https://o.example.com", RUNNER_TOKEN_SECRET: "s" } })).toMatchObject([
      { state: "pass", detail: "Runs report to https://o.example.com" },
    ]);
  });

  it("passes with the address derived for RUNNER_MODE=local, and says so", async () => {
    expect(await run("callback.config", { env: { RUNNER_MODE: "local", PORT: "9090", RUNNER_TOKEN_SECRET: "s" } })).toMatchObject([
      { state: "pass", detail: "Runs report to http://host.docker.internal:9090, derived for RUNNER_MODE=local" },
    ]);
  });

  it.each([
    [{ RUNNER_CALLBACK_BASE_URL: "https://o.example.com" }, "RUNNER_TOKEN_SECRET not set"],
    [{ RUNNER_TOKEN_SECRET: "s" }, "RUNNER_CALLBACK_BASE_URL not set"],
    [{}, "RUNNER_CALLBACK_BASE_URL and RUNNER_TOKEN_SECRET not set"],
  ])("fails naming what is unset (%j)", async (env, missing) => {
    expect(await run("callback.config", { env })).toMatchObject([
      { state: "fail", detail: `${missing}, so runs cannot report back and planning is refused` },
    ]);
  });
});

describe("callback.reachable", () => {
  const PUBLIC = { RUNNER_CALLBACK_BASE_URL: "https://o.example.com" };
  const answering = (read: Awaited<ReturnType<SetupCheckContext["orchestratorHealthAt"]>>) => vi.fn(async () => read);

  // The fixture's own instance identifier is "this-orchestrator".
  const ITSELF = { outcome: "health-body", status: 200, restate: {}, instanceId: "this-orchestrator" } as const;

  it("asks the orchestrator's health endpoint at the callback address, and passes when it answers as itself", async () => {
    const orchestratorHealthAt = answering(ITSELF);

    expect(await run("callback.reachable", { env: PUBLIC, orchestratorHealthAt })).toEqual([
      { state: "pass", detail: "https://o.example.com answered as this orchestrator, so runs can report their results there" },
    ]);
    expect(orchestratorHealthAt).toHaveBeenCalledExactlyOnceWith("https://o.example.com");
  });

  it("passes on its own health body answering 503 while Restate cannot serve, which the restate check reports", async () => {
    const orchestratorHealthAt = answering({ ...ITSELF, status: 503 });

    expect(await run("callback.reachable", { env: PUBLIC, orchestratorHealthAt })).toMatchObject([{ state: "pass" }]);
  });

  it("fails when the address answers as a different orchestrator, which refuses this one's runs", async () => {
    const orchestratorHealthAt = answering({ ...ITSELF, instanceId: "another-orchestrator" });

    expect(await run("callback.reachable", { env: PUBLIC, orchestratorHealthAt })).toEqual([{
      state: "fail",
      detail: "https://o.example.com answered as a different orchestrator, which refuses this one's runs, so a finished run's results would be lost",
      fix: "Set RUNNER_CALLBACK_BASE_URL to this orchestrator's own public address.",
    }]);
  });

  it("cannot verify with no callback address, and points at callback.config", async () => {
    const orchestratorHealthAt = answering(ITSELF);

    expect(await run("callback.reachable", { env: {}, orchestratorHealthAt })).toEqual([
      { state: "cannot-verify", detail: "No callback address is set, so there is none to reach", fix: "More information is needed. Address the callback.config check first.", waitsOnCheck: "callback.config" },
    ]);
    expect(orchestratorHealthAt).not.toHaveBeenCalled();
  });

  it.each([
    ["the runner mode is local", { env: PUBLIC, runnerMode: () => ({ mode: "local" as const, source: "db" as const }) }, "The runner mode is local, so runs reach the orchestrator from containers on this host"],
    ["the address is host.docker.internal", { env: { RUNNER_CALLBACK_BASE_URL: "http://host.docker.internal:8080" } }, "http://host.docker.internal:8080 resolves only inside a local runner's container"],
    [
      "the address is the one derived for RUNNER_MODE=local",
      // getRunnerMode reads RUNNER_MODE too, so production meets the runner-mode skip first.
      { env: { RUNNER_MODE: "local", PORT: "9090" }, runnerMode: () => ({ mode: "local" as const, source: "env" as const }) },
      "The runner mode is local, so runs reach the orchestrator from containers on this host",
    ],
  ])("is not applicable, asking nothing, when %s", async (_case, overrides, detail) => {
    const orchestratorHealthAt = answering(ITSELF);

    expect(await run("callback.reachable", { ...overrides, orchestratorHealthAt })).toEqual([{ state: "not-applicable", detail }]);
    expect(orchestratorHealthAt).not.toHaveBeenCalled();
  });

  it.each([
    [
      "another response",
      { outcome: "other-response", status: 502 },
      "https://o.example.com answered HTTP 502 without the orchestrator's health response, so it reaches a proxy, a tunnel, another site, or a path the orchestrator does not serve",
    ],
    ["a timeout", { outcome: "no-response", timedOut: true, error: "The operation was aborted due to timeout" }, "Nothing answered at https://o.example.com within 5 seconds"],
    [
      "a failed request",
      { outcome: "no-response", timedOut: false, error: "fetch failed: getaddrinfo ENOTFOUND o.example.com" },
      "https://o.example.com could not be reached (fetch failed: getaddrinfo ENOTFOUND o.example.com)",
    ],
  ] as const)("fails on %s, naming what was seen and its fix", async (_case, read, seen) => {
    expect(await run("callback.reachable", { env: PUBLIC, orchestratorHealthAt: answering(read) })).toEqual([{
      state: "fail",
      detail: `${seen}. Runs report their results there, so a finished run would report nowhere.`,
      fix: "Check RUNNER_CALLBACK_BASE_URL for a typo, then that its DNS name, and any proxy or tunnel in front of it, lead to this orchestrator.",
    }]);
  });
});

describe("runner.fly-sessions", () => {
  const configured = () => ({ token: "fly-token", app: "ai-sessions", region: null, source: { app: "restate" as const, region: null } });
  const unconfigured = () => ({ token: null, app: null, region: null, source: { app: null, region: null } });
  const onGha = () => ({ ENG: makeMapping({ executionMode: "github-actions" }) });
  const onFly = () => ({ ENG: makeMapping({ executionMode: "fly-machines" }), OPS: makeMapping({ executionMode: "github-actions" }) });

  it.each([
    ["no projects", "default", () => ({})],
    ["only GitHub Actions projects", "default", onGha],
    ["a Fly project under runner mode gha", "gha", onFly],
    ["a Fly project under runner mode local", "local", onFly],
  ] as const)("does not apply with %s", async (_name, mode, mappings) => {
    expect(await run("runner.fly-sessions", { mappings, runnerMode: () => ({ mode, source: "db" }), flySessions: unconfigured })).toMatchObject([
      { state: "not-applicable" },
    ]);
  });

  it.each([
    [null, null],
    [null, "fly-token"],
    ["ai-sessions", null],
    ["ai-sessions", "fly-token"],
  ])("reports not-loaded before app=%s and token=%s checks", async (app, token) => {
    expect(await run("runner.fly-sessions", {
      mappings: onFly,
      runnerBackendSource: () => "not-loaded",
      flySessions: () => ({ app, token, region: null, source: { app: null, region: null } }),
    })).toMatchObject([{
      state: "fail",
      detail: "Restate has not answered yet, so the sessions app cannot be read",
      fix: "Wait for Restate to serve; read the [restate] lines in the orchestrator log.",
    }]);
  });

  it.each(["restate", "not-loaded"] as const)("does not apply without Fly projects when source is %s", async (source) => {
    expect(await run("runner.fly-sessions", {
      mappings: onGha,
      runnerBackendSource: () => source,
    })).toMatchObject([{ state: "not-applicable" }]);
  });

  it("reports only the missing token when the loaded app is set", async () => {
    expect(await run("runner.fly-sessions", {
      mappings: onFly,
      flySessions: () => ({ ...configured(), token: null }),
    })).toMatchObject([{ state: "fail", detail: expect.stringMatching(/^FLY_SESSIONS_TOKEN not set/) }]);
  });

  it("passes when the token and the sessions app are set, listing the projects on Fly", async () => {
    expect(await run("runner.fly-sessions", { mappings: onFly, flySessions: configured })).toMatchObject([
      { state: "pass", detail: "Projects on Fly Machines: ENG. The token and the sessions app are set." },
    ]);
  });

  it.each([
    ["fly", "ENG, OPS"],
    ["default", "ENG"],
  ] as const)("under runner mode %s, fails naming what is unset and the projects it strands (%s)", async (mode, projects) => {
    expect(await run("runner.fly-sessions", { mappings: onFly, runnerMode: () => ({ mode, source: "db" }), flySessions: unconfigured })).toMatchObject([{
      state: "fail",
      detail: `FLY_SESSIONS_TOKEN and the sessions app not set, so these projects cannot dispatch on Fly Machines: ${projects}`,
    }]);
  });

  it("names only what is unset", async () => {
    const tokenOnly = () => ({ token: "fly-token", app: null, region: null, source: { app: null, region: null } });
    expect(await run("runner.fly-sessions", { mappings: onFly, flySessions: tokenOnly })).toMatchObject([
      { state: "fail", detail: expect.stringMatching(/^the sessions app not set/) },
    ]);
  });
});

describe("runner.project-backend", () => {
  const OPT_IN = { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "ephemeral-runner-asserted-v1" };
  const projects = (executionMode: "github-actions" | "fly-machines") => () => ({
    BED: makeMapping({ provider: "bedrock", executionMode }),
    OPT: makeMapping({ extraEnv: OPT_IN, executionMode }),
    ENG: makeMapping({ executionMode }),
  });
  const under = (mode: "default" | "gha" | "fly" | "local", mappings: SetupCheckContext["mappings"]) =>
    run("runner.project-backend", { mappings, runnerMode: () => ({ mode, source: "db" }) });

  it("does not apply with no project saved", async () => {
    expect(await under("default", () => ({}))).toMatchObject([{ state: "not-applicable" }]);
  });

  it.each([
    ["projects on GitHub Actions under runner mode default", "default", projects("github-actions")],
    ["projects on GitHub Actions under runner mode gha", "gha", projects("github-actions")],
    ["projects forced to GitHub Actions from Fly Machines", "gha", projects("fly-machines")],
  ] as const)("passes with %s", async (_name, mode, mappings) => {
    expect(await under(mode, mappings)).toMatchObject([{ state: "pass" }]);
  });

  it("fails naming only the Bedrock and opted-in projects that run on Fly Machines, with each project's fix", async () => {
    expect(await under("default", () => ({ ...projects("fly-machines")(), GHA: makeMapping({ provider: "bedrock" }) }))).toEqual([{
      state: "fail",
      detail: "These projects use Bedrock or the ephemeral full-access opt-in, which run only on GitHub Actions, but their runs go to Fly Machines or local Docker, which refuse them: BED, OPT",
      fix: "Set each listed project's Execution Mode to GitHub Actions at /admin#projects.",
    }]);
  });

  it.each(["fly", "local"] as const)("fails under runner mode %s for projects set to GitHub Actions, with the runner mode's fix", async (mode) => {
    expect(await under(mode, projects("github-actions"))).toMatchObject([{
      state: "fail",
      detail: expect.stringMatching(/: BED, OPT$/),
      fix: "Set the runner mode back to default at /admin#runners, or set it to gha.",
    }]);
  });
});

describe("admin.path", () => {
  it.each([
    ["nothing", {}],
    ["only the refused placeholder code", { ADMIN_ACCESS_CODE: "your-secret-access-code" }],
    ["only a provider boot drops", { MICROSOFT_OAUTH_CLIENT_ID: "m", MICROSOFT_OAUTH_CLIENT_SECRET: "s", MICROSOFT_OAUTH_TENANT: "common" }],
  ])("fails with %s configured", async (_name, env) => {
    expect(await run("admin.path", { env })).toMatchObject([
      { state: "fail", fix: "Configure a sign-in provider (preferred), or set ADMIN_ACCESS_CODE." },
    ]);
  });

  it.each([
    [{ ADMIN_ACCESS_CODE: "a-real-code" }, "Admins sign in with the access code"],
    [GOOGLE, "Admins sign in with SSO (google)"],
    [{ ...GOOGLE, ADMIN_ACCESS_CODE: "a-real-code" }, "Admins sign in with SSO (google) and the access code"],
  ])("passes, naming each admin path (%j)", async (env, detail) => {
    expect(await run("admin.path", { env })).toMatchObject([{ state: "pass", detail }]);
  });
});

describe("admin.providers", () => {
  it("passes when every provider is complete or absent", async () => {
    expect(await run("admin.providers", { env: GOOGLE })).toMatchObject([{ state: "pass" }]);
  });

  it("warns for each provider boot drops, with its reason", async () => {
    expect(await run("admin.providers", { env: { GOOGLE_OAUTH_CLIENT_ID: "g", BUILDDOWN_OIDC_ISSUER: "http://cp.example.com", BUILDDOWN_OIDC_CLIENT_ID: "b", BUILDDOWN_OIDC_CLIENT_SECRET: "s" } })).toMatchObject([{
      state: "warn",
      detail: "builddown is disabled: BUILDDOWN_OIDC_ISSUER does not start with https://. google is disabled: GOOGLE_OAUTH_CLIENT_SECRET not set.",
    }]);
  });
});

describe("admin.redirect-url", () => {
  it("does not apply without a sign-in provider", async () => {
    expect(await run("admin.redirect-url", { env: { OAUTH_REDIRECT_BASE_URL: "https://o.example.com" } })).toMatchObject([{ state: "not-applicable" }]);
  });

  it("passes with a provider and the return address", async () => {
    expect(await run("admin.redirect-url", { env: { ...GOOGLE, OAUTH_REDIRECT_BASE_URL: "https://o.example.com" } })).toMatchObject([
      { state: "pass", detail: "Sign-in returns to https://o.example.com" },
    ]);
  });

  it("fails with a provider and no return address", async () => {
    expect(await run("admin.redirect-url", { env: GOOGLE })).toMatchObject([
      { state: "fail", fix: "Set OAUTH_REDIRECT_BASE_URL to the orchestrator's public address." },
    ]);
  });
});

describe("admin.allowlist", () => {
  // A domain read from OAUTH_ALLOWED_DOMAINS, as allowlistFromEnv builds it: no save time, no saver.
  const domainOnly = () => ({ entries: [makeAccessEntry({ kind: "domain", value: "example.com", role: "user", addedAt: 0, addedBy: null })], source: "env" as const });

  it("does not apply without a sign-in provider", async () => {
    expect(await run("admin.allowlist", { effectiveAllowlist: domainOnly })).toMatchObject([{ state: "not-applicable" }]);
  });

  it("passes with BuildDown configured, naming the claim path, whatever the list holds", async () => {
    const env = { BUILDDOWN_OIDC_ISSUER: "https://cp.example.com", BUILDDOWN_OIDC_CLIENT_ID: "b", BUILDDOWN_OIDC_CLIENT_SECRET: "s" };
    expect(await run("admin.allowlist", { env, effectiveAllowlist: domainOnly })).toMatchObject([
      { state: "pass", detail: expect.stringContaining("role claim, which /admin#access neither lists nor overrides") },
    ]);
  });

  it("cannot verify an allowlist that has never loaded", async () => {
    expect(await run("admin.allowlist", { env: GOOGLE, effectiveAllowlist: () => null })).toMatchObject([
      { state: "cannot-verify", fix: "Read the [access] lines in the orchestrator log." },
    ]);
  });

  it("passes when the list names an admin address", async () => {
    expect(await run("admin.allowlist", { env: GOOGLE, effectiveAllowlist: () => ({ entries: [makeAccessEntry()], source: "db" }) })).toMatchObject([
      { state: "pass", detail: "The sign-in allowlist names an admin address" },
    ]);
  });

  it("passes when the access code still reaches admin", async () => {
    expect(await run("admin.allowlist", { env: { ...GOOGLE, ADMIN_ACCESS_CODE: "a-real-code" }, effectiveAllowlist: domainOnly })).toMatchObject([
      { state: "pass" },
    ]);
  });

  it.each([
    ["is empty", () => ({ entries: [], source: "env" as const }), "The sign-in allowlist is empty, so sign-in admits nobody"],
    ["admits a domain only", domainOnly, "The sign-in allowlist names no admin address, so nobody can administer this orchestrator"],
  ])("fails when SSO is the only admin path and the list %s", async (_name, effectiveAllowlist, detail) => {
    expect(await run("admin.allowlist", { env: { ...GOOGLE, ADMIN_ACCESS_CODE: "your-secret-access-code" }, effectiveAllowlist })).toMatchObject([
      { state: "fail", detail, fix: "Add an admin address to OAUTH_ALLOWED_EMAILS. A domain admits its addresses as user only." },
    ]);
  });
});


describe("admin.sign-in-link", () => {
  it("is a feature-tier, non-admin-path, per-orchestrator check that reads only env", () => {
    const check = ORCHESTRATOR_CONFIG_CHECKS.find((c) => c.id === "admin.sign-in-link");
    expect(check).toMatchObject({ tier: "feature", onAdminPath: false, perProject: false, contextReaders: ["env"] });
  });

  it("leaves the eight admin-path checks unchanged", () => {
    expect(ORCHESTRATOR_CONFIG_CHECKS.filter((c) => c.onAdminPath).map((c) => c.id)).toEqual([
      "env.github-app", "env.admin-access-code", "volume.database", "restate",
      "admin.path", "admin.providers", "admin.redirect-url", "admin.allowlist",
    ]);
  });

  it.each([undefined, "false", "TRUE", "1", "yes", ""])("is not applicable for %s", async (value) => {
    const env = value === undefined ? {} : { ADMIN_SIGN_IN_LINK_ENABLED: value };
    expect(await run("admin.sign-in-link", { env })).toEqual([
      { state: "not-applicable", detail: "The one-time admin sign-in link is off" },
    ]);
  });

  it("warns that the link is for a test orchestrator only when it is exactly true", async () => {
    expect(await run("admin.sign-in-link", { env: { ADMIN_SIGN_IN_LINK_ENABLED: "true" } })).toMatchObject([
      { state: "warn", detail: expect.stringContaining("test orchestrator only"), fix: expect.stringContaining("Unset ADMIN_SIGN_IN_LINK_ENABLED") },
    ]);
  });
});

describe("isAdminPathConfigured", () => {
  const redirect = { OAUTH_REDIRECT_BASE_URL: "https://orchestrator.example.com" };
  const builddown = { BUILDDOWN_OIDC_ISSUER: "https://cp.example.com", BUILDDOWN_OIDC_CLIENT_ID: "b", BUILDDOWN_OIDC_CLIENT_SECRET: "s" };
  it.each([
    [{}, false],
    [{ ADMIN_ACCESS_CODE: "your-secret-access-code" }, false],
    [{ ADMIN_ACCESS_CODE: "real-code" }, true],
    [GOOGLE, false],
    [{ ...GOOGLE, ...redirect }, false],
    [builddown, false],
    [{ ...builddown, ...redirect }, true],
    [{ GOOGLE_OAUTH_CLIENT_ID: "partial", ...redirect }, false],
  ])("resolves configuration %j", (env, expected) => {
    expect(isAdminPathConfigured(makeSetupCheckContext({ env }))).toBe(expected);
  });
  it("requires a kept provider, redirect and an admin address for ordinary SSO", () => {
    for (const entry of [makeAccessEntry(), makeAccessEntry({ kind: "domain", role: "user" })]) {
      const ctx = makeSetupCheckContext({ env: { ...GOOGLE, ...redirect }, effectiveAllowlist: () => ({ entries: [entry], source: "db" }) });
      expect(isAdminPathConfigured(ctx)).toBe(entry.kind === "address");
      ctx.env = { MICROSOFT_OAUTH_CLIENT_ID: "m", MICROSOFT_OAUTH_CLIENT_SECRET: "s", MICROSOFT_OAUTH_TENANT: "common", ...redirect };
      expect(isAdminPathConfigured(ctx)).toBe(false);
    }
  });
  it("treats null or throwing allowlist readers as configured even without providers", () => {
    expect(isAdminPathConfigured(makeSetupCheckContext({ allowlistReadAvailable: () => false }))).toBe(true);
    expect(isAdminPathConfigured(makeSetupCheckContext({ effectiveAllowlist: () => null }))).toBe(true);
    expect(isAdminPathConfigured(makeSetupCheckContext({ effectiveAllowlist: () => { throw new Error("unreadable"); } }))).toBe(true);
  });
});

describe("model.credentials-adopted", () => {
  const stored = (mode: "configured" | "legacy"): ReturnType<SetupCheckContext["orchestratorDefaults"]> => ({
    configRevisionId: "revision", revision: 1, config: { version: 1, mode, stages: {} },
    createdAt: 0, createdBy: null, supersedesRevisionId: null,
  });
  // A configured project that sets all three stages itself, so it resolves with the defaults off.
  const ownStages = (): ReturnType<SetupCheckContext["orchestratorDefaults"]> => {
    const selection = { agent: "claude" as const, provider: "anthropic" as const, model: "claude-sonnet-5-5", accountProfileId: "profile", invocationTimeoutMs: 1000 };
    return {
      configRevisionId: "revision", revision: 1,
      config: { version: 1, mode: "configured", stages: { planning: selection, implementation: selection, review: selection } },
      createdAt: 0, createdBy: null, supersedesRevisionId: null,
    };
  };
  const mappings = () => ({ ENG: makeMapping(), OPS: makeMapping(), READY: makeMapping() });

  it.each(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"])("warns to adopt %s for missing or legacy defaults when a project is not configured", async (variable) => {
    for (const defaults of [null, stored("legacy")]) {
      const result = await run("model.credentials-adopted", {
        env: { [variable]: "secret-sentinel" }, orchestratorDefaults: () => defaults, mappings,
        projectStageConfig: () => stored("legacy"),
      });
      expect(result).toMatchObject([{ state: "warn", fix: expect.stringContaining("adopt-env") }]);
      expect(JSON.stringify(result)).not.toContain("secret-sentinel");
    }
  });

  describe("with the defaults off", () => {
    it.each([null, stored("legacy")])("passes when every mapped project sets all three stages itself, with or without an environment credential (%j)", async (defaults) => {
      for (const env of [{}, { CLAUDE_CODE_OAUTH_TOKEN: "secret-sentinel" }]) {
        const result = await run("model.credentials-adopted", {
          env, mappings, orchestratorDefaults: () => defaults, projectStageConfig: () => ownStages(),
        });
        expect(result).toMatchObject([{ state: "pass", detail: "All mapped projects are configured with their own stages; orchestrator defaults are off" }]);
        expect(JSON.stringify(result)).not.toContain("secret-sentinel");
      }
    });

    it.each([null, stored("legacy")])("does not pass when a configured project inherits fields the defaults no longer supply (%j)", async (defaults) => {
      // A project saved as configured while the defaults were on, overriding only implementation.
      const inherited = ownStages()!;
      inherited.config = {
        version: 1, mode: "configured",
        stages: { implementation: inherited.config.stages!.implementation },
      };
      const projectStageConfig = (key: string) => key === "READY" ? inherited : ownStages();
      const noCredential = await run("model.credentials-adopted", {
        env: {}, mappings, orchestratorDefaults: () => defaults, projectStageConfig,
      });
      expect(noCredential).toMatchObject([{ state: "fail", detail: "no model access configured" }]);
      const withCredential = await run("model.credentials-adopted", {
        env: { ANTHROPIC_API_KEY: "secret-sentinel" }, mappings, orchestratorDefaults: () => defaults, projectStageConfig,
      });
      expect(withCredential).toMatchObject([{ state: "warn", fix: expect.stringContaining("adopt-env") }]);
      expect(JSON.stringify(withCredential)).not.toContain("secret-sentinel");
    });

    it.each([null, stored("legacy")])("warns with an environment credential when a project is not configured (%j)", async (defaults) => {
      const result = await run("model.credentials-adopted", {
        env: { ANTHROPIC_API_KEY: "secret-sentinel" }, mappings, orchestratorDefaults: () => defaults,
        projectStageConfig: (key) => key === "READY" ? ownStages() : stored("legacy"),
      });
      expect(result).toMatchObject([{ state: "warn", fix: expect.stringContaining("adopt-env") }]);
      expect(JSON.stringify(result)).not.toContain("secret-sentinel");
    });

    it.each([null, stored("legacy")])("fails without an environment credential when a project is not configured (%j)", async (defaults) => {
      const result = await run("model.credentials-adopted", {
        env: {}, mappings, orchestratorDefaults: () => defaults,
        projectStageConfig: (key) => key === "READY" ? ownStages() : stored("legacy"),
      });
      expect(result).toMatchObject([{ state: "fail", detail: "no model access configured" }]);
    });

    it.each([null, stored("legacy")])("keeps the no-mapping results (%j)", async (defaults) => {
      expect(await run("model.credentials-adopted", {
        env: { ANTHROPIC_API_KEY: "secret-sentinel" }, orchestratorDefaults: () => defaults,
      })).toMatchObject([{ state: "warn", fix: expect.stringContaining("adopt-env") }]);
      expect(await run("model.credentials-adopted", { env: {}, orchestratorDefaults: () => defaults }))
        .toMatchObject([{ state: "pass", detail: "No environment model credential or project mappings" }]);
    });
  });

  it.each([{}, { ANTHROPIC_API_KEY: "secret-sentinel" }])("lists only mapped absent or legacy projects with configured defaults (%j)", async (env) => {
    const projectStageConfig = vi.fn((key: string) => key === "ENG" ? null : stored(key === "READY" ? "configured" : "legacy"));
    const result = await run("model.credentials-adopted", { env, mappings, orchestratorDefaults: () => stored("configured"), projectStageConfig });
    expect(result).toMatchObject([{ state: "warn", detail: "Projects without configured model access: ENG, OPS", fix: expect.stringContaining("adopt-projects") }]);
    expect(result[0].fix).toContain("stored legacy row");
    expect(result[0].fix).toContain("set_project_agent_mode");
    expect(projectStageConfig.mock.calls.map(([key]) => key)).toEqual(["ENG", "OPS", "READY"]);
    expect(JSON.stringify(result)).not.toContain("secret-sentinel");
  });

  it.each([false, true])("passes with all projects configured, noting unused environment credentials: %s", async (hasEnv) => {
    const result = await run("model.credentials-adopted", {
      env: hasEnv ? { CLAUDE_CODE_OAUTH_TOKEN: "secret-sentinel" } : {}, mappings,
      orchestratorDefaults: () => stored("configured"), projectStageConfig: () => stored("configured"),
    });
    expect(result).toMatchObject([{ state: "pass" }]);
    expect(result[0].detail?.includes("environment credential is unused")).toBe(hasEnv);
    expect(JSON.stringify(result)).not.toContain("secret-sentinel");
  });

  it.each([null, stored("legacy")])("passes without credentials or mappings (%j)", async (defaults) => {
    expect(await run("model.credentials-adopted", { env: { ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" }, orchestratorDefaults: () => defaults })).toMatchObject([{ state: "pass" }]);
  });

  it.each([null, stored("legacy")])("fails with mappings but no credentials or configured defaults (%j)", async (defaults) => {
    expect(await run("model.credentials-adopted", { mappings, orchestratorDefaults: () => defaults })).toMatchObject([{ state: "fail", detail: "no model access configured" }]);
  });

  it.each(["orchestratorDefaults", "projectStageConfig", "mappings"] as const)("reports a throwing %s reader as cannot-verify", async (reader) => {
    const { runSetupChecks } = await import("../../setup-checks/index.js");
    const check = ORCHESTRATOR_CONFIG_CHECKS.find((c) => c.id === "model.credentials-adopted")!;
    const result = await runSetupChecks(makeSetupCheckContext({
      mappings, orchestratorDefaults: () => stored("configured"),
      [reader]: () => { throw new Error("unreadable"); },
    }), [check]);
    expect(result.results).toMatchObject([{ state: "cannot-verify", detail: "unreadable" }]);
  });

  it("does not write to the database through the production readers", async () => {
    const { modules: { checks, db } } = await testDb({ modules: {
      checks: () => import("../../setup-checks/index.js"), db: () => import("../../dedup.js"),
    } });
    const check = checks.SETUP_CHECKS.find((c) => c.id === "model.credentials-adopted")!;
    const changes = () => db.getDb().prepare("SELECT total_changes() AS count").get();
    const before = changes();
    for (const env of [{}, { ANTHROPIC_API_KEY: "secret-sentinel" }]) {
      await check.run(checks.createSetupCheckContext({ env, mappings, restateStatus: () => ({ sidecar: { state: "ready" }, registration: { state: "registered" } }) }));
    }
    expect(changes()).toEqual(before);
    // Seed fixture rows directly so the configured branch exercises the real project reader too.
    db.getDb().prepare(`INSERT INTO stage_agent_config_revisions
      (config_revision_id, scope_kind, scope_key, version, revision, config_json, created_at)
      VALUES (?, ?, ?, 1, 1, ?, 0)`).run("defaults", "orchestrator", "default", JSON.stringify(stored("configured")!.config));
    db.getDb().prepare(`INSERT INTO stage_agent_config_revisions
      (config_revision_id, scope_kind, scope_key, version, revision, config_json, created_at)
      VALUES (?, ?, ?, 1, 1, ?, 0)`).run("legacy", "project", "OPS", JSON.stringify(stored("legacy")!.config));
    const configuredBefore = changes();
    const result = await check.run(checks.createSetupCheckContext({ env: {}, mappings,
      restateStatus: () => ({ sidecar: { state: "ready" }, registration: { state: "registered" } }),
    }));
    expect(result).toMatchObject([{ state: "warn", detail: "Projects without configured model access: ENG, OPS, READY" }]);
    expect(changes()).toEqual(configuredBefore);
  });
});

describe("BuildDown run requirements", () => {
  const env = { GITHUB_TOKEN_SOURCE: "builddown", RUNNER_MODE: "fly", FLY_SESSIONS_APP: "sessions", FLY_SESSIONS_TOKEN: "token" };
  it("manages App credentials and permits Fly even without projects", async () => {
    expect(await run("env.github-app", { env })).toEqual([{ state: "pass", detail: "managed by BuildDown" }]);
    expect(await run("github.builddown-runs", { env })).toMatchObject([{ state: "pass" }]);
    expect(await run("github.builddown-runs")).toMatchObject([{ state: "not-applicable" }]);
  });
  it.each([
    ["RUNNER_MODE", undefined, "RUNNER_MODE=fly"],
    ["RUNNER_MODE", "gha", "RUNNER_MODE=fly"],
    ["FLY_SESSIONS_APP", undefined, "FLY_SESSIONS_APP"],
    ["FLY_SESSIONS_TOKEN", undefined, "FLY_SESSIONS_TOKEN"],
  ])("names the fix for %s=%s", async (key, value, fix) => {
    expect(await run("github.builddown-runs", { env: { ...env, [key]: value } })).toMatchObject([{ state: "fail", fix: expect.stringContaining(fix) }]);
  });
  it("names incompatible projects and accepts only the exact ephemeral opt-in", async () => {
    const mappings = () => ({ BED: makeMapping({ provider: "bedrock" }), FULL: makeMapping({ extraEnv: { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "ephemeral-runner-asserted-v1" } }) });
    const result = await run("github.builddown-runs", { env, mappings });
    expect(result).toMatchObject([{ state: "fail", fix: expect.stringContaining("BED") }]);
    expect(result[0].fix).toContain("FULL");
    expect(await run("github.builddown-runs", { env, mappings: () => ({ SAFE: makeMapping({ extraEnv: { AI_IMPLEMENT_EPHEMERAL_FULL_ACCESS: "true" } }) }) })).toMatchObject([{ state: "pass" }]);
  });
});

describe("deploy.last-result", () => {
  const outcome = (fields: Record<string, unknown>) => rows({ [DEPLOY_OUTCOME_KEY]: JSON.stringify({ kind: "deploy-failed", commit: "abcdef1234567", timestamp: 1, detail: "build refused", ...fields }) });

  it("is declared as an orchestrator-wide feature check that reads the outcome row", () => {
    const check = ORCHESTRATOR_CONFIG_CHECKS.find((c) => c.id === "deploy.last-result")!;
    expect(check).toMatchObject({ title: "Last self-deploy result", group: "orchestrator", tier: "feature", onAdminPath: false, perProject: false, contextReaders: ["env", "readSetting"], settingsRows: [DEPLOY_OUTCOME_KEY] });
  });

  it.each([["no row", rows({})], ["a value that is not JSON", rows({ [DEPLOY_OUTCOME_KEY]: "{oops" })]])("is not applicable with %s", async (_name, readSetting) => {
    expect(await run("deploy.last-result", { readSetting })).toMatchObject([{ state: "not-applicable" }]);
  });

  it.each(["deployed-ok", "deploy-cancelled"])("passes after %s", async (kind) => {
    expect(await run("deploy.last-result", { readSetting: outcome({ kind }) })).toMatchObject([{ state: "pass" }]);
  });

  it.each(["deployed-not-serving", "build-failed", "deploy-failed"])("passes after %s when the orchestrator runs that commit", async (kind) => {
    expect(await run("deploy.last-result", { readSetting: outcome({ kind }), env: { AI_IMPLEMENT_SOURCE_COMMIT: "abcdef1234567" } })).toMatchObject([{ state: "pass" }]);
  });

  it.each(["deployed-not-serving", "build-failed", "deploy-failed"])("warns after %s of another commit while the running commit is unchanged, with the detail and the fix", async (kind) => {
    const outcomes = await run("deploy.last-result", { readSetting: outcome({ kind, runningCommit: "0000000" }), env: { AI_IMPLEMENT_SOURCE_COMMIT: "0000000" } });
    expect(outcomes).toEqual([{
      state: "warn",
      detail: "The deploy of abcdef1 failed: build refused. The orchestrator keeps its version.",
      fix: "Press Deploy now on the Deployments page, or merge the next change.",
    }]);
  });

  it.each(["deployed-not-serving", "build-failed", "deploy-failed"])("passes after %s when another version runs", async (kind) => {
    expect(await run("deploy.last-result", { readSetting: outcome({ kind, runningCommit: "0000000" }), env: { AI_IMPLEMENT_SOURCE_COMMIT: "1111111" } })).toMatchObject([{ state: "pass" }]);
  });

  it.each(["deployed-not-serving", "build-failed", "deploy-failed"])("passes after %s for a row without the running commit field", async (kind) => {
    expect(await run("deploy.last-result", { readSetting: outcome({ kind }), env: { AI_IMPLEMENT_SOURCE_COMMIT: "1111111" } })).toMatchObject([{ state: "pass" }]);
  });

  it("returns a warning, not an error, for a null commit or a missing detail", async () => {
    expect(await run("deploy.last-result", { readSetting: outcome({ commit: null, runningCommit: null }), env: {} })).toMatchObject([{ state: "warn" }]);
    expect(await run("deploy.last-result", { readSetting: outcome({ detail: undefined, runningCommit: "0000000" }), env: { AI_IMPLEMENT_SOURCE_COMMIT: "0000000" } })).toMatchObject([{ state: "warn", detail: expect.stringContaining("abcdef1") }]);
  });
});
