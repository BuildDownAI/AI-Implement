import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/test-db.js";

async function fixture() {
  return testDb({ modules: {
    seed: () => import("../seed-once-settings.js"),
    kg: () => import("../kg-graph-source.js"),
    dedup: () => import("../dedup.js"),
    secrets: () => import("../model-protected-secrets.js"),
  } });
}
beforeEach(() => vi.stubEnv("RUNNER_TOKEN_SECRET", "kg-test-encryption-key"));
afterEach(() => vi.unstubAllEnvs());

describe("KG graph source", () => {
  it("validates and persists the source row across reopen", async () => {
    const f = await fixture();
    expect(f.modules.dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
    f.modules.kg.setKgGraphSource("stardog_run");
    const restarted = await f.reopen();
    expect(restarted.dedup.getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get())
      .toEqual({ value: "stardog_run" });
    expect(() => f.modules.kg.setKgGraphSource("other" as never)).toThrow("Invalid KG graph source");
  });

  it("round trips stored fields and a long encrypted token without exposing it", async () => {
    const f = await fixture();
    const { kg, dedup } = f.modules;
    vi.stubEnv("KG_STARDOG_DB", "ambient-db");
    expect(kg.getStardogValues()).toEqual({
      db: "", runEndpoint: "", runConsole: "", runPlatform: "https://app.stardog.run",
      namespace: "", graphName: "", tokenSet: false,
      endpoint: "", user: "", passwordMode: false, credentialSet: false,
    });
    const token = "SENTINEL-" + "t".repeat(1191);
    expect(token).toHaveLength(1200);
    const fields = {
      db: "stored-db", runEndpoint: "https://query.example/sparql", runConsole: "https://console.example/",
      runPlatform: "https://import.example/", namespace: "https://kg.example/", graphName: "builddown-kg",
    };
    kg.setStardogValues({ ...fields, token });
    expect(kg.getStardogValues()).toEqual({
      ...fields, tokenSet: true, endpoint: "", user: "", passwordMode: false, credentialSet: true,
    });
    const settings = dedup.getDb().prepare("SELECT * FROM settings").all();
    expect(JSON.stringify(settings)).not.toContain(token);
    expect(settings).not.toContainEqual(expect.objectContaining({ key: "kg_stardog_dataset" }));
    const row = dedup.getDb().prepare("SELECT secret_ref, ciphertext FROM model_protected_secrets").get() as { secret_ref: string; ciphertext: Buffer };
    expect(row.secret_ref).toBe(kg.STARDOG_RUN_TOKEN_REF);
    expect(row.ciphertext.toString()).not.toContain(token);
    vi.stubEnv("KG_STARDOG_DATASET", "ambient-dataset");
    expect(kg.stardogChildEnv()).toEqual({
      KG_BACKEND: "stardog_run", KG_STARDOG_DB: fields.db, KG_STARDOG_RUN_ENDPOINT: fields.runEndpoint,
      KG_STARDOG_RUN_CONSOLE: fields.runConsole, KG_STARDOG_RUN_PLATFORM: fields.runPlatform,
      KG_NAMESPACE: fields.namespace, KG_STARDOG_RUN_TOKEN: token,
      KG_STARDOG_DATASET: "tag:stardog:kit:alias:builddown_kg",
    });
    expect((await f.reopen()).kg.stardogChildEnv().KG_STARDOG_RUN_TOKEN).toBe(token);
  });

  it("uses only the dataset environment fallback and supports clearing and partial updates", async () => {
    const { modules: { kg } } = await fixture();
    vi.stubEnv("KG_STARDOG_DATASET", "legacy-dataset");
    expect(kg.stardogChildEnv().KG_STARDOG_DATASET).toBe("legacy-dataset");
    kg.setStardogValues({ graphName: "builddown-kg", token: "stored-token", db: "db" });
    kg.setStardogValues({ runConsole: "https://console.example" });
    expect(kg.getStardogValues()).toMatchObject({ db: "db", tokenSet: true });
    kg.setStardogValues({ graphName: "", token: "", runPlatform: "" });
    expect(kg.stardogDataset()).toBe("legacy-dataset");
    expect(kg.getStardogValues()).toMatchObject({ tokenSet: false, runPlatform: "https://app.stardog.run" });
    vi.stubEnv("KG_STARDOG_DATASET", undefined);
    expect(kg.stardogDataset()).toBeUndefined();
  });

  it("reports unreadable or non-string credentials as not set", async () => {
    const { modules: { kg, secrets } } = await fixture();
    kg.setStardogValues({ token: "stored-token" });
    vi.stubEnv("RUNNER_TOKEN_SECRET", "rotated-key");
    expect(kg.getStardogValues().tokenSet).toBe(false);
    expect(kg.stardogChildEnv()).not.toHaveProperty("KG_STARDOG_RUN_TOKEN");
    vi.stubEnv("RUNNER_TOKEN_SECRET", undefined);
    expect(kg.getStardogValues().tokenSet).toBe(false);
    vi.stubEnv("RUNNER_TOKEN_SECRET", "kg-test-encryption-key");
    secrets.createModelProtectedSecrets().write(kg.STARDOG_RUN_TOKEN_REF, {
      region: "us-east-1", accessKeyId: "access", secretAccessKey: "secret",
    });
    expect(kg.getStardogValues().tokenSet).toBe(false);
  });

  it("rejects invalid fields and rolls back updates when token storage fails", async () => {
    const { modules: { kg, dedup } } = await fixture();
    for (const values of [
      { graphName: "bad/name" }, { namespace: "relative" }, { namespace: "javascript:alert(1)" },
      { runEndpoint: "https://user:password@example.com" }, { db: "bad\nvalue" }, { token: "x".repeat(4097) },
    ]) expect(() => kg.setStardogValues(values)).toThrow();
    expect(dedup.getDb().prepare("SELECT * FROM settings").all()).toEqual([]);
    vi.stubEnv("RUNNER_TOKEN_SECRET", undefined);
    expect(() => kg.setStardogValues({ db: "no-write", token: "token" })).toThrow("key_unavailable");
    vi.stubEnv("RUNNER_TOKEN_SECRET", "kg-test-encryption-key");
    dedup.getDb().exec("CREATE TRIGGER reject_token BEFORE INSERT ON model_protected_secrets BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => kg.setStardogValues({ db: "no-write", token: "token" })).toThrow("write_failed");
    expect(kg.getStardogValues()).toMatchObject({ db: "", tokenSet: false });
  });
});


it("seeds values and encrypted token once, preserving even an unreadable token row", async () => {
  const { modules: { kg, seed, dedup } } = await fixture();
  const env = {
    KG_BACKEND: "stardog_run", KG_STARDOG_DB: "graph", KG_NAMESPACE: "https://kg.example/",
    KG_STARDOG_RUN_ENDPOINT: "https://query.example/", KG_STARDOG_RUN_CONSOLE: "https://console.example/",
    KG_STARDOG_RUN_TOKEN: "seed-token", KG_STARDOG_DATASET: "dataset",
  };
  seed.seedSettingsFromEnv(env);
  expect(dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
  expect(kg.stardogChildEnv()).toMatchObject({
    KG_STARDOG_DB: env.KG_STARDOG_DB, KG_NAMESPACE: env.KG_NAMESPACE,
    KG_STARDOG_RUN_ENDPOINT: env.KG_STARDOG_RUN_ENDPOINT, KG_STARDOG_RUN_CONSOLE: env.KG_STARDOG_RUN_CONSOLE,
    KG_STARDOG_RUN_TOKEN: env.KG_STARDOG_RUN_TOKEN,
  });
  const before = dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all();
  vi.stubEnv("RUNNER_TOKEN_SECRET", "rotated");
  seed.seedSettingsFromEnv({ ...env, KG_STARDOG_DB: "changed", KG_STARDOG_RUN_TOKEN: "replacement" });
  expect(kg.getStardogValues().db).toBe("graph");
  expect(dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all()).toEqual(before);
  expect(dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = 'kg_stardog_dataset'").get()).toBeUndefined();
});

const STARDOG_SEED_ENV = {
  KG_BACKEND: "stardog_run",
  KG_STARDOG_DB: "graph",
  KG_STARDOG_RUN_ENDPOINT: "https://query.example/",
  KG_STARDOG_RUN_CONSOLE: "https://console.example/",
  KG_NAMESPACE: "https://kg.example/",
  KG_STARDOG_RUN_TOKEN: "seed-token",
} as const;

it.each([
  ["KG_STARDOG_DB", { db: "" }, "db"],
  ["KG_STARDOG_RUN_ENDPOINT", { runEndpoint: "" }, "runEndpoint"],
  ["KG_STARDOG_RUN_CONSOLE", { runConsole: "" }, "runConsole"],
  ["KG_NAMESPACE", { namespace: "" }, "namespace"],
] as const)("keeps a cleared %s value cleared after reboot and reseed", async (variable, clear, field) => {
  const f = await fixture();
  f.modules.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(f.modules.kg.getStardogValues()[field]).toBe(STARDOG_SEED_ENV[variable]);
  f.modules.kg.setStardogValues(clear);
  expect(f.modules.kg.getStardogValues()[field]).toBe("");
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(restarted.kg.getStardogValues()[field]).toBe("");
});

it("keeps a cleared token cleared after reboot and reseed", async () => {
  const f = await fixture();
  f.modules.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(f.modules.kg.getStardogValues().tokenSet).toBe(true);
  f.modules.kg.setStardogValues({ token: "" });
  expect(f.modules.kg.getStardogValues().tokenSet).toBe(false);
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(restarted.kg.getStardogValues().tokenSet).toBe(false);
  expect(restarted.kg.getStardogRunToken()).toBeUndefined();
  expect(restarted.dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all()).toEqual([]);
});

it("does not seed a source row and does not overwrite one, with KG_BACKEND=stardog_run", async () => {
  const f = await fixture();
  f.modules.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(f.modules.dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
  f.modules.kg.setKgGraphSource("stardog_run");
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(restarted.dedup.getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get())
    .toEqual({ value: "stardog_run" });
});

it("keeps pre-seed saves, clears, and a sidecar choice through reboot and seeds only untouched values", async () => {
  const f = await fixture();
  f.modules.kg.setKgGraphSource("sidecar");
  f.modules.kg.setStardogValues({ db: "saved-db", runConsole: "", token: "saved-token" });
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(restarted.dedup.getDb().prepare("SELECT value FROM settings WHERE key = 'kg_graph_source'").get())
    .toEqual({ value: "sidecar" });
  expect(restarted.kg.getStardogValues()).toMatchObject({
    db: "saved-db", runConsole: "", runEndpoint: STARDOG_SEED_ENV.KG_STARDOG_RUN_ENDPOINT,
    namespace: STARDOG_SEED_ENV.KG_NAMESPACE, tokenSet: true,
  });
  expect(restarted.kg.getStardogRunToken()).toBe("saved-token");
});

it("keeps a token cleared before the first seed absent through reboot and seed", async () => {
  const f = await fixture();
  f.modules.kg.setStardogValues({ token: "" });
  expect(f.modules.kg.getStardogValues().tokenSet).toBe(false);
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv(STARDOG_SEED_ENV);
  expect(restarted.kg.getStardogValues().tokenSet).toBe(false);
  expect(restarted.kg.getStardogRunToken()).toBeUndefined();
  expect(restarted.dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all()).toEqual([]);
});

it("still seeds a value that was never seeded or saved on a later boot", async () => {
  const f = await fixture();
  f.modules.seed.seedSettingsFromEnv({});
  const restarted = await f.reopen();
  restarted.seed.seedSettingsFromEnv({
    KG_STARDOG_DB: "graph",
    KG_STARDOG_RUN_ENDPOINT: "https://query.example/",
    KG_STARDOG_RUN_TOKEN: "seed-token",
  });
  expect(restarted.kg.getStardogValues()).toMatchObject({
    db: "graph", runEndpoint: "https://query.example/", tokenSet: true,
  });
  expect(restarted.kg.getStardogRunToken()).toBe("seed-token");
});

it.each([undefined, "sidecar", "STARDOG_RUN", "stardog_run ", "stardog_run"])("does not seed source from %s", async (backend) => {
  const { modules: { seed, dedup } } = await fixture();
  seed.seedSettingsFromEnv({ KG_BACKEND: backend });
  expect(dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = 'kg_graph_source'").get()).toBeUndefined();
});

it.each([undefined, ""])("continues seeding without an encryption key (%s) and retries next boot", async (key) => {
  const f = await fixture();
  vi.stubEnv("RUNNER_TOKEN_SECRET", key);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const env = { KG_BACKEND: "stardog_run", KG_STARDOG_DB: "graph", KG_STARDOG_RUN_TOKEN: "SENTINEL-seed-token" };
    expect(() => f.modules.seed.seedSettingsFromEnv(env)).not.toThrow();
    expect(f.modules.kg.getStardogValues()).toMatchObject({ db: "graph", tokenSet: false });
    expect(f.modules.dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all()).toEqual([]);
    expect(f.modules.dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = ?").get(f.modules.kg.KG_STARDOG_RUN_TOKEN_HANDLED_SETTING_KEY)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(env.KG_STARDOG_RUN_TOKEN);
    vi.stubEnv("RUNNER_TOKEN_SECRET", "configured-key");
    const restarted = await f.reopen();
    restarted.seed.seedSettingsFromEnv(env);
    expect(restarted.kg.stardogChildEnv().KG_STARDOG_RUN_TOKEN).toBe(env.KG_STARDOG_RUN_TOKEN);
    expect(restarted.dedup.getDb().prepare("SELECT 1 FROM settings WHERE key = ?").get(restarted.kg.KG_STARDOG_RUN_TOKEN_HANDLED_SETTING_KEY)).toBeDefined();
  } finally { warn.mockRestore(); }
});

const PASSWORD = "SENTINEL-stardog-password";
const LOGIN = {
  KG_STARDOG_ENDPOINT: "https://query.stardog.example",
  KG_STARDOG_USER: "tenant-user",
  KG_STARDOG_PASSWORD: PASSWORD,
} as const;
const stubLogin = (values: Partial<Record<keyof typeof LOGIN, string | undefined>> = LOGIN) => {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
};

it("turns password mode on with the three variables and no token", async () => {
  const { modules: { kg } } = await fixture();
  stubLogin();
  expect(kg.getStardogValues()).toMatchObject({
    endpoint: LOGIN.KG_STARDOG_ENDPOINT, user: LOGIN.KG_STARDOG_USER,
    passwordMode: true, tokenSet: false, credentialSet: true,
  });
  expect(kg.getStardogPassword()).toBe(PASSWORD);
});

it.each(Object.keys(LOGIN) as Array<keyof typeof LOGIN>)("leaves password mode off when %s is empty, unset or blank", async (name) => {
  const { modules: { kg } } = await fixture();
  for (const tokenSet of [false, true]) {
    kg.setStardogValues({ token: tokenSet ? "stored-token" : "" });
    for (const value of ["", undefined, "   "]) {
      stubLogin();
      vi.stubEnv(name, value);
      expect(kg.getStardogValues()).toMatchObject({ passwordMode: false, tokenSet, credentialSet: tokenSet });
    }
  }
});

it("trims the three variables and reads them again at each call", async () => {
  const { modules: { kg } } = await fixture();
  expect(kg.getStardogPassword()).toBeUndefined();
  stubLogin({
    KG_STARDOG_ENDPOINT: ` ${LOGIN.KG_STARDOG_ENDPOINT} `,
    KG_STARDOG_USER: `\t${LOGIN.KG_STARDOG_USER}\n`,
    KG_STARDOG_PASSWORD: ` ${PASSWORD} `,
  });
  expect(kg.getStardogValues()).toMatchObject({ endpoint: LOGIN.KG_STARDOG_ENDPOINT, user: LOGIN.KG_STARDOG_USER });
  expect(kg.getStardogPassword()).toBe(PASSWORD);
  vi.stubEnv("KG_STARDOG_PASSWORD", "rotated");
  expect(kg.getStardogPassword()).toBe("rotated");
  vi.stubEnv("KG_STARDOG_PASSWORD", " ");
  expect(kg.getStardogPassword()).toBeUndefined();
  expect(kg.getStardogValues().passwordMode).toBe(false);
});

it("uses every graph as the dataset in password mode, over the graph name and the variable", async () => {
  const { modules: { kg } } = await fixture();
  kg.setStardogValues({ graphName: "builddown-kg" });
  vi.stubEnv("KG_STARDOG_DATASET", "legacy-dataset");
  stubLogin();
  expect(kg.stardogDataset()).toBe("tag:stardog:api:context:all");
  expect(kg.stardogChildEnv().KG_STARDOG_DATASET).toBe("tag:stardog:api:context:all");
});

it("never returns or stores the password", async () => {
  const { modules: { kg, seed, dedup } } = await fixture();
  stubLogin();
  seed.seedSettingsFromEnv(process.env);
  expect(kg.getStardogPassword()).toBe(PASSWORD);
  expect(JSON.stringify(kg.getStardogValues())).not.toContain(PASSWORD);
  expect(JSON.stringify(kg.stardogChildEnv())).not.toContain(PASSWORD);
  expect(JSON.stringify(dedup.getDb().prepare("SELECT * FROM settings").all())).not.toContain(PASSWORD);
  expect(dedup.getDb().prepare("SELECT * FROM model_protected_secrets").all()).toEqual([]);
});

const DEFAULT_NAMESPACE = "https://kg.builddown.ai/bd-kg-7/";

it("defaults the graph name and namespace from the database in password mode, without storing them", async () => {
  const { modules: { kg, dedup } } = await fixture();
  stubLogin();
  kg.setStardogValues({ db: "bd-kg-7" });
  expect(kg.getStardogValues()).toMatchObject({ graphName: "bd-kg-7", namespace: DEFAULT_NAMESPACE });
  expect(kg.stardogChildEnv().KG_NAMESPACE).toBe(DEFAULT_NAMESPACE);
  expect(dedup.getDb().prepare("SELECT key FROM settings").all()).toEqual([{ key: "kg_stardog_db" }]);
});

it.each([
  ["graph name", { graphName: "stored-graph" }, { graphName: "stored-graph", namespace: DEFAULT_NAMESPACE }],
  ["namespace", { namespace: "https://stored.example/" }, { graphName: "bd-kg-7", namespace: "https://stored.example/" }],
])("keeps a stored %s and defaults the other value", async (_label, stored, expected) => {
  const { modules: { kg } } = await fixture();
  stubLogin();
  kg.setStardogValues({ db: "bd-kg-7", ...stored });
  expect(kg.getStardogValues()).toMatchObject(expected);
});

it("defaults a cleared row in password mode and leaves it empty in token mode", async () => {
  const { modules: { kg } } = await fixture();
  kg.setStardogValues({ db: "bd-kg-7", graphName: "", namespace: "" });
  expect(kg.getStardogValues()).toMatchObject({ graphName: "", namespace: "" });
  stubLogin();
  expect(kg.getStardogValues()).toMatchObject({ graphName: "bd-kg-7", namespace: DEFAULT_NAMESPACE });
});

it("has no default in password mode without a database", async () => {
  const { modules: { kg } } = await fixture();
  stubLogin();
  expect(kg.getStardogValues()).toMatchObject({ db: "", graphName: "", namespace: "" });
});

it("has no default in token mode with a database", async () => {
  const { modules: { kg } } = await fixture();
  kg.setStardogValues({ db: "bd-kg-7", token: "stored-token" });
  expect(kg.getStardogValues()).toMatchObject({ passwordMode: false, graphName: "", namespace: "" });
});

it("does not default the graph name to a database name that fails the graph name rule", async () => {
  const { modules: { kg } } = await fixture();
  stubLogin();
  kg.setStardogValues({ db: "bad.name" });
  expect(kg.getStardogValues()).toMatchObject({ graphName: "", namespace: "https://kg.builddown.ai/bad.name/" });
});

it("resolves a base-mode refresh source from the defaults", async () => {
  const { modules: { kg } } = await fixture();
  const { resolveKgRefreshSource } = await import("../kg-refresh-source.js");
  stubLogin();
  kg.setStardogValues({ db: "bd-kg-7" });
  const { db, graphName, namespace } = kg.getStardogValues();
  expect(resolveKgRefreshSource(undefined, {
    kgCodeRepo: "org/code", kgNamespace: namespace, kgGraphName: graphName, kgStardogDb: db,
  })).toMatchObject({ mode: "base", kgGraphName: "bd-kg-7", kgNamespace: DEFAULT_NAMESPACE });
});
