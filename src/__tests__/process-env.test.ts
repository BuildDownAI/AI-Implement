import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoProcessEnv, modelProcessEnv, gitProcessEnv, gitDependencyProcessEnv, isConfiguredModelRun, MODEL_SESSION_KEYS, RUNNER_CREDENTIAL_KEYS } from "../pipeline/process-env.js";
import { encodeTrustedRunConfig } from "../run-config.js";
import { makeGrant, makeSnapshot } from "./helpers/fixtures/configured-run.js";
import { testDir } from "./helpers/test-dir.js";

const SAVED: Record<string, string | undefined> = {};

/** Sets `key` for this test; the first save of a key keeps its value from before the test, which restoreAll puts back. */
function saveAndSet(key: string, value: string | undefined): void {
  if (!(key in SAVED)) SAVED[key] = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function restoreAll(): void {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const key of Object.keys(SAVED)) delete SAVED[key];
}

beforeEach(() => {
  saveAndSet("ANTHROPIC_API_KEY", undefined);
  saveAndSet("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  saveAndSet("RUN_PROGRESS_TOKEN", undefined);
  saveAndSet("RUN_PUBLICATION_TOKEN", undefined);
  saveAndSet("RUN_TOKEN", undefined);
  saveAndSet("GITHUB_TOKEN", undefined);
  saveAndSet("NPM_TOKEN", undefined);
});

afterEach(() => {
  restoreAll();
});

describe("repoProcessEnv", () => {
  it("strips ANTHROPIC_API_KEY", () => {
    process.env.ANTHROPIC_API_KEY = "sentinel-api-key";
    const env = repoProcessEnv();
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("strips an inherited OpenRouter key", () => {
    saveAndSet("OPENROUTER_API_KEY", "sentinel-openrouter");
    expect(repoProcessEnv({ configured: false })).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("strips CLAUDE_CODE_OAUTH_TOKEN", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sentinel-oauth-token";
    const env = repoProcessEnv();
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("preserves PATH and non-credential variables", () => {
    const env = repoProcessEnv();
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("does not mutate process.env", () => {
    process.env.ANTHROPIC_API_KEY = "sentinel-api-key";
    repoProcessEnv();
    expect(process.env.ANTHROPIC_API_KEY).toBe("sentinel-api-key");
  });
});

describe("repoProcessEnv run tokens", () => {
  it("strips every runner credential without mutating process.env", () => {
    for (const key of RUNNER_CREDENTIAL_KEYS) saveAndSet(key, `sentinel-${key}`);
    const env = repoProcessEnv();
    for (const key of RUNNER_CREDENTIAL_KEYS) {
      expect(env).not.toHaveProperty(key);
      expect(process.env[key]).toBe(`sentinel-${key}`);
    }
  });

  it("keeps forwarded secrets while stripping run tokens", () => {
    saveAndSet("AI_IMPLEMENT_FORWARDED_SECRETS", "QA_TOKEN");
    saveAndSet("QA_TOKEN", "sentinel-qa");
    saveAndSet("RUN_TOKEN", "sentinel-run");
    const env = repoProcessEnv();
    expect(env.QA_TOKEN).toBe("sentinel-qa");
    expect(env).not.toHaveProperty("RUN_TOKEN");
  });
});

describe("repoProcessEnv install credentials", () => {
  it("keeps NPM_TOKEN for the install step and hooks", () => {
    process.env.NPM_TOKEN = "sentinel-npm-token";
    const env = repoProcessEnv();
    expect(env.NPM_TOKEN).toBe("sentinel-npm-token");
  });
});

describe("modelProcessEnv", () => {
  it("OAuth-wins: when both are set, only OAuth token is present", () => {
    process.env.ANTHROPIC_API_KEY = "sentinel-api-key";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sentinel-oauth-token";
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sentinel-oauth-token");
  });

  it("API key alone: when OAuth is absent, API key is present", () => {
    process.env.ANTHROPIC_API_KEY = "sentinel-api-key";
    const env = modelProcessEnv(false);
    expect(env.ANTHROPIC_API_KEY).toBe("sentinel-api-key");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("OAuth alone: when API key is absent, OAuth token is present", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sentinel-oauth-token";
    const env = modelProcessEnv(false);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sentinel-oauth-token");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("neither credential set: neither key is present", () => {
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("strips RUN_PROGRESS_TOKEN", () => {
    process.env.RUN_PROGRESS_TOKEN = "sentinel-progress-token";
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("RUN_PROGRESS_TOKEN");
  });

  it("strips RUN_PUBLICATION_TOKEN", () => {
    process.env.RUN_PUBLICATION_TOKEN = "sentinel-publication-token";
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("RUN_PUBLICATION_TOKEN");
  });

  it("strips RUN_TOKEN", () => {
    process.env.RUN_TOKEN = "sentinel-run-token";
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("RUN_TOKEN");
  });

  it("strips NPM_TOKEN even when it is not a forwarded secret", () => {
    process.env.NPM_TOKEN = "sentinel-npm-token";
    const env = modelProcessEnv(true);
    expect(env).not.toHaveProperty("NPM_TOKEN");
  });

  it("modelProcessEnv(false) strips GITHUB_TOKEN", () => {
    process.env.GITHUB_TOKEN = "sentinel-github-token";
    const env = modelProcessEnv(false);
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
  });

  it("modelProcessEnv(true) keeps GITHUB_TOKEN", () => {
    process.env.GITHUB_TOKEN = "sentinel-github-token";
    const env = modelProcessEnv(true);
    expect(env.GITHUB_TOKEN).toBe("sentinel-github-token");
  });

  it("does not mutate process.env", () => {
    process.env.ANTHROPIC_API_KEY = "sentinel-api-key";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sentinel-oauth-token";
    modelProcessEnv(false);
    expect(process.env.ANTHROPIC_API_KEY).toBe("sentinel-api-key");
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sentinel-oauth-token");
  });
});

describe("gitProcessEnv", () => {
  const SENTINEL_KEYS = [
    "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
    "RUN_PROGRESS_TOKEN", "RUN_PUBLICATION_TOKEN", "RUN_TOKEN",
    "NPM_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
    "GH_ENTERPRISE_TOKEN", "GIT_PASSWORD", "MY_FORWARDED_SECRET",
    "AI_IMPLEMENT_RUN_CONFIG", "AI_IMPLEMENT_FORWARDED_SECRETS",
  ];
  const KEEP_KEYS = [
    "PATH", "HOME", "SSL_CERT_FILE", "GIT_SSL_CAINFO", "GIT_SSL_NO_VERIFY",
    "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
  ];

  beforeEach(() => {
    for (const key of [...SENTINEL_KEYS, ...KEEP_KEYS]) saveAndSet(key, `sentinel-${key}`);
    process.env.AI_IMPLEMENT_FORWARDED_SECRETS = "MY_FORWARDED_SECRET";
  });
  afterEach(restoreAll);

  it("strips every runner, model, install, GitHub and forwarded credential", () => {
    const env = gitProcessEnv();
    for (const key of SENTINEL_KEYS) expect(env[key], key).toBeUndefined();
  });

  it("strips ambient model session and cloud credentials", () => {
    const keys = [...MODEL_SESSION_KEYS, "AI_IMPLEMENT_MODEL_AUTH_GRANT", "AI_IMPLEMENT_MODEL_AUTH_BEARER"];
    for (const key of keys) saveAndSet(key, `sentinel-${key}`);
    for (const env of [gitProcessEnv(), gitDependencyProcessEnv()]) {
      for (const key of keys) expect(env[key], key).toBeUndefined();
    }
    for (const key of keys) expect(process.env[key]).toBe(`sentinel-${key}`);
  });

  it("keeps PATH, HOME, TLS, proxy and git config discovery variables", () => {
    const env = gitProcessEnv();
    for (const key of KEEP_KEYS) expect(env[key], key).toBe(`sentinel-${key}`);
  });

  it("applies operation-scoped extras after stripping", () => {
    const env = gitProcessEnv({ GIT_PASSWORD: "scoped", GIT_CONFIG_COUNT: "1" });
    expect(env.GIT_PASSWORD).toBe("scoped");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GH_TOKEN).toBeUndefined();
  });

  it("does not mutate process.env", () => {
    gitProcessEnv();
    expect(process.env.GH_TOKEN).toBe("sentinel-GH_TOKEN");
    expect(process.env.AI_IMPLEMENT_RUN_CONFIG).toBe("sentinel-AI_IMPLEMENT_RUN_CONFIG");
    expect(process.env.MY_FORWARDED_SECRET).toBe("sentinel-MY_FORWARDED_SECRET");
  });
});

describe("gitProcessEnv dependency credentials", () => {
  const DEP = {
    GIT_DEPENDENCY_TOKEN_FILE: "/sentinel/cache.json",
    GIT_DEPENDENCY_CALLBACK_URL: "https://sentinel.invalid",
    COMPOSER_AUTH: '{"sentinel":"composer"}',
  };

  beforeEach(() => {
    for (const [k, v] of Object.entries(DEP)) saveAndSet(k, v);
    saveAndSet("RUN_PROGRESS_TOKEN", "sentinel-progress");
    saveAndSet("RUN_TOKEN", "sentinel-run");
    saveAndSet("NPM_TOKEN", "sentinel-npm");
    saveAndSet("GITHUB_TOKEN", "sentinel-github");
    saveAndSet("AI_IMPLEMENT_RUN_CONFIG", "sentinel-run-config");
  });

  it("strips the three derived dependency variables and leaves process.env intact", () => {
    const env = gitProcessEnv();
    for (const k of Object.keys(DEP)) expect(env[k], k).toBeUndefined();
    for (const [k, v] of Object.entries(DEP)) expect(process.env[k]).toBe(v);
  });

  it("gitDependencyProcessEnv restores only the helper handle, callback URL and progress bearer", () => {
    const env = gitDependencyProcessEnv();
    expect(env.GIT_DEPENDENCY_TOKEN_FILE).toBe(DEP.GIT_DEPENDENCY_TOKEN_FILE);
    expect(env.GIT_DEPENDENCY_CALLBACK_URL).toBe(DEP.GIT_DEPENDENCY_CALLBACK_URL);
    expect(env.RUN_PROGRESS_TOKEN).toBe("sentinel-progress");
    for (const k of ["COMPOSER_AUTH", "RUN_TOKEN", "NPM_TOKEN", "GITHUB_TOKEN", "AI_IMPLEMENT_RUN_CONFIG"]) {
      expect(env[k], k).toBeUndefined();
    }
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("gitDependencyProcessEnv applies extras and omits unset variables", () => {
    saveAndSet("GIT_DEPENDENCY_CALLBACK_URL", undefined);
    const env = gitDependencyProcessEnv({ GIT_TERMINAL_PROMPT: "0" });
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env).not.toHaveProperty("GIT_DEPENDENCY_CALLBACK_URL");
  });

  describe("git-credential-helper.sh cache", () => {
    function runHelper(env: NodeJS.ProcessEnv) {
      return spawnSync("bash", [join(process.cwd(), "session", "git-credential-helper.sh"), "get"], {
        input: "protocol=https\nhost=github.com\n\n",
        env,
        encoding: "utf8",
      });
    }

    it("a missing progress bearer alone does not fence the cached token; gitProcessEnv does", () => {
      const cache = join(testDir("helper-cache"), "cache.json");
      // A vended token as the endpoint caches it, with GitHub's expiry; without a progress bearer the helper never acts on the expiry.
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      writeFileSync(cache, JSON.stringify({ token: "SENTINEL-CACHED", expires_at: expiresAt }));
      saveAndSet("GIT_DEPENDENCY_TOKEN_FILE", cache);
      delete process.env.RUN_PROGRESS_TOKEN;

      const bearerOnly = { ...process.env };
      expect(runHelper(bearerOnly).stdout).toContain("password=SENTINEL-CACHED");

      expect(runHelper(gitProcessEnv()).stdout).not.toContain("SENTINEL-CACHED");
    });
  });
});

describe("private envelope and model-auth bootstrap stripping (AII-981)", () => {
  const SENTINELS: Record<string, string> = {
    AI_IMPLEMENT_RUN_CONFIG: "SENTINEL-encoded-envelope",
    AI_IMPLEMENT_MODEL_AUTH_GRANT: "SENTINEL-grant",
    AI_IMPLEMENT_MODEL_AUTH_BEARER: "SENTINEL-bearer",
    AI_IMPLEMENT_MODEL_AUTH_PROTECTION_KEY: "SENTINEL-protection",
    ANTHROPIC_API_KEY: "SENTINEL-claude-api",
    CLAUDE_CODE_OAUTH_TOKEN: "SENTINEL-claude-sub",
    CLAUDE_CONFIG_DIR: "/sentinel/claude",
    OPENAI_API_KEY: "SENTINEL-openai",
    OPENROUTER_API_KEY: "SENTINEL-openrouter",
    ANTHROPIC_AUTH_TOKEN: "SENTINEL-bearer",
    CODEX_API_KEY: "SENTINEL-codex",
    CODEX_HOME: "/sentinel/codex-home",
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_ACCESS_KEY_ID: "SENTINEL-aws-id",
    AWS_SECRET_ACCESS_KEY: "SENTINEL-aws-secret",
    AWS_SESSION_TOKEN: "SENTINEL-aws-session",
  };
  beforeEach(() => {
    for (const [k, v] of Object.entries(SENTINELS)) saveAndSet(k, v);
    saveAndSet("AI_IMPLEMENT_FORWARDED_SECRETS", "REPO_HOOK_SECRET");
    saveAndSet("REPO_HOOK_SECRET", "approved-forwarded");
  });
  afterEach(() => restoreAll());

  it("repoProcessEnv removes envelope, bootstrap and every model-mode credential, keeping forwarded secrets", () => {
    const env = repoProcessEnv();
    for (const k of Object.keys(SENTINELS)) expect(env).not.toHaveProperty(k);
    expect(JSON.stringify(env)).not.toContain("SENTINEL");
    expect(env.REPO_HOOK_SECRET).toBe("approved-forwarded");
  });

  it("repoProcessEnv keeps a forwarded secret that shares a model key name", () => {
    process.env.AI_IMPLEMENT_FORWARDED_SECRETS = "AWS_ACCESS_KEY_ID";
    delete process.env.AI_IMPLEMENT_RUN_CONFIG;
    expect(repoProcessEnv().AWS_ACCESS_KEY_ID).toBe("SENTINEL-aws-id");
  });

  it("modelProcessEnv removes the envelope, bootstrap keys and forwarded secrets", () => {
    for (const allow of [false, true]) {
      const env = modelProcessEnv(allow);
      for (const k of ["AI_IMPLEMENT_RUN_CONFIG", "AI_IMPLEMENT_MODEL_AUTH_GRANT",
        "AI_IMPLEMENT_MODEL_AUTH_BEARER", "AI_IMPLEMENT_MODEL_AUTH_PROTECTION_KEY", "REPO_HOOK_SECRET"]) {
        expect(env).not.toHaveProperty(k);
      }
    }
  });

  it("gitProcessEnv also drops bootstrap keys", () => {
    const env = gitProcessEnv();
    expect(env).not.toHaveProperty("AI_IMPLEMENT_MODEL_AUTH_GRANT");
    expect(env).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
  });

  // AII-1427: the independent trusted launch context reaches the Run step's process env only.
  describe("independent model-auth launch context", () => {
    const CONTEXT: Record<string, string> = {
      AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID: "SENTINEL-ctx-dispatch",
      AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY: "SENTINEL-ctx-project",
      AI_IMPLEMENT_MODEL_AUTH_BACKEND: "gha",
      AI_IMPLEMENT_MODEL_AUTH_URL: "https://sentinel-ctx.example.com/base",
    };
    beforeEach(() => {
      for (const [k, v] of Object.entries(CONTEXT)) saveAndSet(k, v);
    });

    it("is absent from hook (repo), configured hook, model, git and dependency-git children", () => {
      const children: Record<string, NodeJS.ProcessEnv> = {
        repo: repoProcessEnv(),
        repoConfigured: repoProcessEnv({ configured: true }),
        modelNoWrite: modelProcessEnv(false),
        modelWrite: modelProcessEnv(true),
        git: gitProcessEnv(),
        gitDependency: gitDependencyProcessEnv(),
      };
      for (const [name, env] of Object.entries(children)) {
        for (const k of Object.keys(CONTEXT)) expect(env, `${name} leaked ${k}`).not.toHaveProperty(k);
        expect(JSON.stringify(env), name).not.toContain("SENTINEL-ctx");
      }
    });

    it("does not mutate process.env", () => {
      repoProcessEnv();
      modelProcessEnv(true);
      for (const [k, v] of Object.entries(CONTEXT)) expect(process.env[k]).toBe(v);
    });
  });
});

describe("configured runs and selected authentication (AII-951)", () => {
  const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const SENT = "SENTINEL-bootstrap-bearer";
  const configuredEnvelope = encode({
    v: 1,
    issue: { id: "1", identifier: "A-1", title: "t", description: "d" },
    agentConfig: { version: 1 }, // invalid on purpose: configured intent still fails closed
    credentials: { version: 1, modelAuthGrant: { bearer: SENT } },
  });
  const AMBIENT: Record<string, string> = {
    AI_IMPLEMENT_MODEL_AUTH_BEARER: SENT,
    OPENAI_API_KEY: "SENTINEL-openai",
    OPENROUTER_API_KEY: "SENTINEL-openrouter",
    ANTHROPIC_AUTH_TOKEN: "SENTINEL-bearer",
    OPENAI_BASE_URL: "https://sentinel.example",
    CODEX_API_KEY: "SENTINEL-codex",
    CODEX_HOME: "/sentinel/codex",
    ANTHROPIC_API_KEY: "SENTINEL-claude",
    ANTHROPIC_BASE_URL: "https://sentinel.example",
    CLAUDE_CONFIG_DIR: "/sentinel/claude",
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_REGION: "us-east-1",
    AWS_SECRET_ACCESS_KEY: "SENTINEL-aws",
    RUN_PROGRESS_TOKEN: "SENTINEL-progress",
    REPO_HOOK_SECRET: "approved-forwarded",
    GITHUB_TOKEN: "SENTINEL-gh",
  };
  beforeEach(() => {
    for (const [k, v] of Object.entries(AMBIENT)) saveAndSet(k, v);
    saveAndSet("AI_IMPLEMENT_RUN_CONFIG", configuredEnvelope);
    saveAndSet("AI_IMPLEMENT_FORWARDED_SECRETS", "REPO_HOOK_SECRET,OPENAI_API_KEY,CODEX_HOME,OPENROUTER_API_KEY,ANTHROPIC_BASE_URL");
  });
  afterEach(() => restoreAll());

  it("configured repoProcessEnv drops forwarded model-name collisions, provider routing and bootstrap, keeping ordinary secrets", () => {
    const env = repoProcessEnv();
    for (const k of Object.keys(AMBIENT)) if (!["REPO_HOOK_SECRET", "GITHUB_TOKEN", "RUN_PROGRESS_TOKEN"].includes(k)) expect(env).not.toHaveProperty(k);
    expect(env).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
    expect(env.REPO_HOOK_SECRET).toBe("approved-forwarded");
    expect(JSON.stringify(env)).not.toContain(SENT);
    expect(JSON.stringify(env)).not.toContain(configuredEnvelope);
  });

  it("legacy repoProcessEnv keeps the explicit forwarded-collision exception", () => {
    delete process.env.AI_IMPLEMENT_RUN_CONFIG;
    const env = repoProcessEnv();
    expect(env.OPENAI_API_KEY).toBe("SENTINEL-openai");
    expect(env.CODEX_HOME).toBe("/sentinel/codex");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    // An envelope without agentConfig/credentials is legacy too.
    process.env.AI_IMPLEMENT_RUN_CONFIG = encode({ v: 1, issue: { id: "1", identifier: "A-1", title: "t", description: "d" } });
    expect(repoProcessEnv().OPENAI_API_KEY).toBe("SENTINEL-openai");
    expect(repoProcessEnv({ configured: true })).not.toHaveProperty("OPENAI_API_KEY");
  });

  describe("isConfiguredModelRun classification (fail closed on bad protected input)", () => {
    const issue = { id: "1", identifier: "A-1", title: "t", description: "d" };
    it.each([
      ["invalid base64/JSON", "not-base64-json!!"],
      ["truncated JSON", configuredEnvelope.slice(0, -12)],
      ["non-object JSON", encode("just a string")],
      ["null JSON", encode(null)],
      ["array JSON", encode([])],
      ["unsupported version", encode({ v: 2, issue })],
      ["invalid credentials namespace", encode({ v: 1, issue, credentials: { version: 9 } })],
      ["agentConfig without grant", encode({ v: 1, issue, agentConfig: { version: 1 } })],
    ])("treats %s as configured so forwarded model-name collisions are stripped", (_n, envelope) => {
      process.env.AI_IMPLEMENT_RUN_CONFIG = envelope;
      expect(isConfiguredModelRun(process.env)).toBe(true);
      const env = repoProcessEnv();
      expect(env).not.toHaveProperty("OPENAI_API_KEY");
      expect(env).not.toHaveProperty("CODEX_HOME");
      expect(env).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
      expect(env.REPO_HOOK_SECRET).toBe("approved-forwarded");
    });

    it("keeps a valid callback/publication-only private credentials namespace legacy", () => {
      process.env.AI_IMPLEMENT_RUN_CONFIG = encode({ v: 1, issue, credentials: { version: 1, resultToken: "tok-a", publicationToken: "tok-b" } });
      expect(isConfiguredModelRun(process.env)).toBe(false);
      const env = repoProcessEnv();
      expect(env.OPENAI_API_KEY).toBe("SENTINEL-openai");
      expect(env).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
    });
  });

  describe("an unknown model settings key never re-logs on classification-only decodes", () => {
    /** `encodeTrustedRunConfig` drops an unknown model-settings key, so raw-write it after encoding. */
    const withUnknownModelSetting = (encoded: string): string => {
      const cfg = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8")) as Record<string, unknown>;
      cfg.modelSettings = { "gpt-impl": { futureTuning: "SENTINEL-WARN" } };
      return Buffer.from(JSON.stringify(cfg), "utf-8").toString("base64");
    };
    const issue = { id: "1", identifier: "A-1", title: "t", description: "d" };
    const snapshot = makeSnapshot();
    const configured = withUnknownModelSetting(encodeTrustedRunConfig({
      v: 1,
      issue,
      agentConfig: snapshot,
      credentials: { version: 1, modelAuthGrant: makeGrant(snapshot) },
    }));
    const legacy = withUnknownModelSetting(encodeTrustedRunConfig({ v: 1, issue }));

    it("keeps the configured classification and stays quiet across repeated env builds", () => {
      process.env.AI_IMPLEMENT_RUN_CONFIG = configured;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(isConfiguredModelRun(process.env)).toBe(true);
        expect(isConfiguredModelRun(process.env)).toBe(true);
        expect(repoProcessEnv()).not.toHaveProperty("OPENAI_API_KEY");
        expect(repoProcessEnv()).not.toHaveProperty("OPENAI_API_KEY");
        expect(warn.mock.calls.map(([line]) => String(line))
          .filter((line) => line.includes("[run-config] Ignoring unsupported model settings keys"))).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });

    it("keeps the legacy classification quiet too", () => {
      process.env.AI_IMPLEMENT_RUN_CONFIG = legacy;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(isConfiguredModelRun(process.env)).toBe(false);
        expect(repoProcessEnv().OPENAI_API_KEY).toBe("SENTINEL-openai");
        expect(warn.mock.calls.map(([line]) => String(line))
          .filter((line) => line.includes("[run-config] Ignoring unsupported model settings keys"))).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("git, dependency-git and repository envs never contain the encoded envelope or decoded bootstrap values", () => {
    for (const env of [repoProcessEnv(), gitProcessEnv(), gitDependencyProcessEnv()]) {
      expect(JSON.stringify(env)).not.toContain(configuredEnvelope);
      expect(JSON.stringify(env)).not.toContain(SENT);
      expect(env).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
      expect(env).not.toHaveProperty("AI_IMPLEMENT_MODEL_AUTH_BEARER");
      for (const k of MODEL_SESSION_KEYS) expect(env).not.toHaveProperty(k);
    }
  });

  it("preserves all four selected OpenRouter values, including the empty API key", () => {
    const selected = {
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      ANTHROPIC_AUTH_TOKEN: "SYNTHETIC-selected",
      ANTHROPIC_API_KEY: "",
      OPENROUTER_API_KEY: "SYNTHETIC-selected",
    };
    expect(modelProcessEnv(false, { env: selected })).toEqual(selected);
    // The selected environment is never merged into the runner's ambient environment.
    expect(process.env.OPENROUTER_API_KEY).toBe(AMBIENT.OPENROUTER_API_KEY);
    expect(repoProcessEnv()).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(repoProcessEnv()).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("modelProcessEnv with selected auth returns only the selected credential and never mutates process.env", () => {
    const selected = {
      PATH: "/usr/bin", HOME: "/home/coder", CODEX_API_KEY: "SYNTHETIC-selected",
      // A wider map must still lose protected material and other secrets.
      AI_IMPLEMENT_RUN_CONFIG: configuredEnvelope, AI_IMPLEMENT_MODEL_AUTH_BEARER: SENT,
      RUN_PROGRESS_TOKEN: "x", NPM_TOKEN: "y", GITHUB_TOKEN: "z", AI_IMPLEMENT_FORWARDED_SECRETS: "REPO_HOOK_SECRET",
    };
    const before = JSON.stringify(process.env);
    const env = modelProcessEnv(false, { env: selected });
    expect(JSON.stringify(process.env)).toBe(before);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/coder", CODEX_API_KEY: "SYNTHETIC-selected" });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("REPO_HOOK_SECRET");
  });

  it("a forwarded secret named like the selected credential does not remove the selection", () => {
    process.env.AI_IMPLEMENT_FORWARDED_SECRETS = "CODEX_API_KEY";
    expect(modelProcessEnv(false, { env: { CODEX_API_KEY: "SYNTHETIC-selected" } }).CODEX_API_KEY).toBe("SYNTHETIC-selected");
  });

  it("selected auth never restores ambient GitHub or runner credentials for either write flag", () => {
    saveAndSet("GH_TOKEN", "SENTINEL-ambient-gh");
    process.env.RUN_PUBLICATION_TOKEN = "SENTINEL-publication";
    process.env.RUN_PROGRESS_TOKEN = "SENTINEL-progress";
    const selected = { PATH: "/usr/bin", CODEX_API_KEY: "SYNTHETIC-selected" };
    for (const allow of [false, true]) {
      const env = modelProcessEnv(allow, { env: selected });
      expect(env).toEqual(selected);
      expect(JSON.stringify(env)).not.toContain("SENTINEL");
    }
  });

  it("selected auth keeps a GitHub write token only when the trusted selected env carries it and writes are allowed", () => {
    const selected = { PATH: "/usr/bin", CODEX_API_KEY: "SYNTHETIC-selected", GITHUB_TOKEN: "SYNTHETIC-selected-gh", RUN_TOKEN: "x" };
    expect(modelProcessEnv(false, { env: selected })).not.toHaveProperty("GITHUB_TOKEN");
    const env = modelProcessEnv(true, { env: selected });
    expect(env.GITHUB_TOKEN).toBe("SYNTHETIC-selected-gh");
    expect(env).not.toHaveProperty("RUN_TOKEN");
  });

  it("without selected auth modelProcessEnv keeps its legacy output", () => {
    delete process.env.AI_IMPLEMENT_RUN_CONFIG;
    const env = modelProcessEnv(false);
    expect(env.ANTHROPIC_API_KEY).toBe("SENTINEL-claude");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("REPO_HOOK_SECRET");
  });
});
