// The parent's closing work (AII-687): proves this tree's guarantees as tests rather than
// leaving them as claims in the issue body. Unit tests only — no Restate scenario, no
// Docker requirement (npm test must stay green with Docker unavailable).
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadAddons } from "../addon-loader.js";
import { runnerServiceName } from "../runner-service.js";

function gitGrepFiles(pattern: string, paths: string[]): string[] {
  try {
    const output = execSync(`git grep -l '${pattern}' -- ${paths.join(" ")}`, { encoding: "utf8" });
    return output.trim().split("\n").filter(Boolean);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 1) return []; // git grep: no matches
    throw err;
  }
}

/** An expression without the parentheses, `as`, `satisfies` and type assertions around it, which leave a literal path a literal. */
function unwrapped(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Every module specifier in `content`, and whether it is type-only, read from its syntax tree: imports and re-exports of every kind, `import()` calls and types, and `require` calls, with a literal path read through parentheses, `as` and `satisfies`.
 * A regular expression misses re-exports and `import()` calls, so this reads the tree as `addon-boundary.test.ts` does.
 */
function extractImportSpecifiers(content: string): Array<{ isTypeOnly: boolean; source: string }> {
  const file = ts.createSourceFile("source.ts", content, ts.ScriptTarget.Latest, true);
  const results: Array<{ isTypeOnly: boolean; source: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      results.push({ isTypeOnly: node.importClause?.isTypeOnly ?? false, source: node.moduleSpecifier.text });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      results.push({ isTypeOnly: node.isTypeOnly, source: node.moduleSpecifier.text });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      results.push({ isTypeOnly: node.isTypeOnly, source: node.moduleReference.expression.text });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      results.push({ isTypeOnly: true, source: node.argument.literal.text });
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const argument = node.arguments[0] === undefined ? undefined : unwrapped(node.arguments[0]);
      if (argument !== undefined && ts.isStringLiteralLike(argument)) results.push({ isTypeOnly: false, source: argument.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return results;
}

function listTsFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  let files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files = files.concat(listTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("dependency direction: the main pipeline never reaches into Restate (AII-687)", () => {
  it("no file under src/pipeline/, workflows/, or src/github.ts imports @restatedev/* or src/restate/", () => {
    // Matches "restate/" rather than "src/restate/" literally: a relative import from
    // src/pipeline/ (e.g. "../restate/tools.js") never spells the "src/" prefix, so the
    // literal string from the issue's operator-run command would miss a real violation.
    const hits = gitGrepFiles("@restatedev\\|restate/", ["src/pipeline/", "workflows/", "src/github.ts"]);
    expect(hits).toEqual([]);
  });
});

// ---- AII-717: widens the directory-list check above into a named allowlist over every
// src/**/*.ts file (outside src/__tests__/), so a new adapter module can't quietly start
// importing Restate without this test being touched. src/admin.ts is on the allowlist only
// for a *type* import (its `callTool` reference is used purely for a parameter type, never
// invoked), so it carries no runtime dependency on Restate — that's checked separately below.
describe("import allowlist: only the door adapters may import Restate from outside src/restate/ (AII-717)", () => {
  // deploy.ts is the self-deployment door: it probes the old Restate endpoint
  // before replacing the process (AII-810), without importing the SDK itself.
  // webhook.ts is the review-event door: it forwards a validated GitHub review event to ReviewFixPR.feedback
  // through an injected ingress client and takes the body cap and event type from src/restate/review-fix-pr.ts (AII-1184).
  // reaper.ts imports the durable-runner machine-metadata constants from
  // src/restate/fly-machine-profile.ts so the stamp and the reaper's reading of it share one definition (AII-1132).
  // orchestrator-settings.ts is the RunnerBackend cache's reader and boot seed: it reaches the object through the ingress client (AII-1243).
  // model-account-cli.ts is the operator command; it reaches ChatGptPlanAccount through the ingress client (AII-1204).
  // health-body.ts reads only the local status contract to report HTTP availability (AII-1750).
  // comment-gapfill-drain.ts is the gap-fill submission door (AII-1554): ingress and readiness only.
  // runner-service.ts is the local runner's own SDK endpoint door (AII-2034): it serves one
  // per-run Restate service and imports no orchestrator service graph.
  // model-auth-runtime.ts reaches ModelAbTest through the ingress client only.
  const ALLOWLIST = new Set(["src/comment-gapfill-drain.ts", "src/health-body.ts", "src/model-account-cli.ts", "src/model-auth-runtime.ts", "src/orchestrator-settings.ts", "src/mcp.ts", "src/mcp-oauth.ts", "src/oauth/routes.ts", "src/admin.ts", "src/index.ts", "src/deploy.ts", "src/runner-callback.ts", "src/reaper.ts", "src/runner-service.ts", "src/webhook.ts"]);

  const isRestateSpecifier = (source: string): boolean => source.startsWith("@restatedev/") || /(^|\/)restate\//.test(source);

  // src/**/*.ts outside src/__tests__/, with paths relative to the repo root and forward-slashed
  // (readdirSync/join already produce "/" on this project's CI and dev platforms).
  const allTsFiles = listTsFiles("src").filter((f) => !f.startsWith("src/__tests__/"));

  /**
   * Restate's own folder, the door adapters, and in an add-on's folder its `restate/` folder, its `addon.ts` and its own `__tests__/` (AII-2376).
   * An add-on's manifest is where it hands its Restate contributions to the host, so no other file in its folder may import Restate code.
   * Its tests are left out as the host's are, since an add-on mirrors the host's layout (docs/addons.md).
   */
  function mayImportRestate(file: string): boolean {
    return file.startsWith("src/restate/") || ALLOWLIST.has(file) || /^src\/addons\/[^/]+\/(?:(?:restate|__tests__)\/.+|addon)\.ts$/.test(file);
  }

  it("no file outside src/restate/, the allowlist, and an add-on's restate/ folder, addon.ts and tests imports @restatedev/* or ./restate/*", () => {
    const violations: string[] = [];
    for (const file of allTsFiles) {
      if (mayImportRestate(file)) continue;
      const content = readFileSync(file, "utf8");
      const restateImports = extractImportSpecifiers(content).filter((i) => isRestateSpecifier(i.source));
      if (restateImports.length > 0) violations.push(file);
    }
    expect(violations).toEqual([]);
  });

  it("lets an add-on's restate/ files, its addon.ts and its own tests import Restate code, and no other file in its folder (AII-2376)", () => {
    expect(mayImportRestate("src/addons/release/restate/tools.ts")).toBe(true);
    expect(mayImportRestate("src/addons/release/restate/gate/decide.ts")).toBe(true);
    expect(mayImportRestate("src/addons/release/addon.ts")).toBe(true);
    expect(mayImportRestate("src/addons/release/__tests__/restate/gate.restate.test.ts")).toBe(true);
    expect(mayImportRestate("src/addons/release/id.ts")).toBe(false);
    expect(mayImportRestate("src/addons/release/settings.ts")).toBe(false);
    expect(mayImportRestate("src/addons/release/restate.ts")).toBe(false);
    expect(mayImportRestate("src/addons/release/admin-ui/release-page.ts")).toBe(false);
    expect(mayImportRestate("src/addons/release/other/addon.ts")).toBe(false);
    expect(mayImportRestate("src/addons/release/admin-ui/__tests__/release-page.test.ts")).toBe(false);
    expect(mayImportRestate("src/addons/__tests__/release.test.ts")).toBe(false);
  });

  it("reads re-exports, import() calls and import types as imports, each with whether it is type-only", () => {
    const source = [
      'import { a } from "./restate/a.js";',
      'import type { B } from "./restate/b.js";',
      'export { addonTool } from "../../restate/tools.js";',
      'export * from "@restatedev/restate-sdk";',
      'export type { C } from "./restate/c.js";',
      'const d = await import("./restate/d.js");',
      'type E = import("./restate/e.js").E;',
      'import "./restate/f.js";',
      'const g = await import(("./restate/g.js") as string);',
    ].join("\n");

    expect(extractImportSpecifiers(source)).toEqual([
      { isTypeOnly: false, source: "./restate/a.js" },
      { isTypeOnly: true, source: "./restate/b.js" },
      { isTypeOnly: false, source: "../../restate/tools.js" },
      { isTypeOnly: false, source: "@restatedev/restate-sdk" },
      { isTypeOnly: true, source: "./restate/c.js" },
      { isTypeOnly: false, source: "./restate/d.js" },
      { isTypeOnly: true, source: "./restate/e.js" },
      { isTypeOnly: false, source: "./restate/f.js" },
      { isTypeOnly: false, source: "./restate/g.js" },
    ]);
  });

  it("the comment gap-fill door imports only ImplementationRun ingress and local readiness", () => {
    const imports = extractImportSpecifiers(readFileSync("src/comment-gapfill-drain.ts", "utf8"))
      .filter((entry) => isRestateSpecifier(entry.source))
      .map((entry) => entry.source).sort();
    expect(imports).toEqual(["./restate/implementation-run-client.js", "./restate/status.js"]);
  });

  it("src/health-body.ts imports only local Restate status, never the SDK or ingress", () => {
    const imports = extractImportSpecifiers(readFileSync("src/health-body.ts", "utf8"))
      .filter((entry) => isRestateSpecifier(entry.source))
      .map((entry) => entry.source);
    expect(imports).toEqual(["./restate/status.js"]);
  });

  it("src/admin.ts's Restate import(s) are type-only — it carries no runtime Restate dependency", () => {
    const content = readFileSync("src/admin.ts", "utf8");
    const restateImports = extractImportSpecifiers(content).filter((i) => isRestateSpecifier(i.source));
    expect(restateImports.length).toBeGreaterThan(0);
    for (const imp of restateImports) {
      expect(imp.isTypeOnly, `src/admin.ts imports "${imp.source}" without "import type"`).toBe(true);
    }
  });

  // endpoint.ts imports every service for its list, so a module that imports it at run time can
  // close a cycle back to a service, and that service then fails when a process loads it first.
  // The admin API's client lives in admin-api.ts, which imports no service.
  it("only src/index.ts imports src/restate/endpoint.ts at run time, so no service module reaches the service list", () => {
    const endpointImporters = allTsFiles.filter((file) => file !== "src/restate/endpoint.ts"
      && extractImportSpecifiers(readFileSync(file, "utf8")).some((entry) => !entry.isTypeOnly
        && entry.source.startsWith(".")
        && join(dirname(file), entry.source).replace(/\.js$/, ".ts") === "src/restate/endpoint.ts"));
    expect(endpointImporters).toEqual(["src/index.ts"]);
  });

  it("src/deploy.ts imports only the admin API's drain adapters, never the SDK", () => {
    const imports = extractImportSpecifiers(readFileSync("src/deploy.ts", "utf8"))
      .filter((entry) => isRestateSpecifier(entry.source))
      .map((entry) => entry.source)
      .sort();
    expect(imports).toEqual(["./restate/admin-api.js", "./restate/drain.js", "./restate/server.js"]);
  });

  // Regression proof for the allowlist test itself (acceptance criterion): temporarily adding
  // `import "./restate/tools-client.js";` to src/stuck-watchdog.ts and rerunning `npm test`
  // makes the first test above fail with that file listed in `violations`, confirmed by hand
  // and reverted before this PR — see the PR description for the before/after transcript.
  it("sanity: the allowlist contains only the documented door and deployment adapters", () => {
    expect([...ALLOWLIST].sort()).toEqual(["src/admin.ts", "src/comment-gapfill-drain.ts", "src/deploy.ts", "src/health-body.ts", "src/index.ts", "src/mcp-oauth.ts", "src/mcp.ts", "src/model-account-cli.ts", "src/model-auth-runtime.ts", "src/oauth/routes.ts", "src/orchestrator-settings.ts", "src/reaper.ts", "src/runner-callback.ts", "src/runner-service.ts", "src/webhook.ts"]);
  });
});

describe("src/mcp.ts is adapter-only: the pre-migration tool registries are gone (AII-687)", () => {
  it("contains no DIAG_TOOLS, WRITE_TOOLS, or proxyCall", () => {
    const content = readFileSync("src/mcp.ts", "utf8");
    expect(content).not.toMatch(/\bDIAG_TOOLS\b/);
    expect(content).not.toMatch(/\bWRITE_TOOLS\b/);
    expect(content).not.toMatch(/\bproxyCall\b/);
  });
});

const TOOLS_SOURCE = readFileSync("src/restate/tools.ts", "utf8");
const MCP_DOC = readFileSync("docs/mcp-server.md", "utf8");

/** Each `toolName: identifier,` pair in the body of a tool map, one per line, as both `BUILTIN_TOOL_HANDLERS` and an add-on's manifest write them. */
function toolMapEntries(body: string): Array<{ toolName: string; identifier: string }> {
  return [...body.matchAll(/(\w+):\s*(\w+),/g)].map(([, toolName, identifier]) => ({ toolName, identifier }));
}

/** The tool name in each row of a tools table in `docs/mcp-server.md`'s row format (`| \`name\` | user|admin |`), which an add-on's docs page uses too. */
function toolTableNames(section: string): string[] {
  return [...section.matchAll(/^\|\s*`([a-z][a-z0-9_]*)`\s*\|\s*(?:user|admin)\s*\|/gm)].map((m) => m[1]);
}

/** One `toolName: identifier` pair per line of `BUILTIN_TOOL_HANDLERS`, the map `orchestratorTools` takes its handlers from. */
function extractHandlerEntries(source: string): Array<{ toolName: string; identifier: string }> {
  const mapMatch = source.match(/export const BUILTIN_TOOL_HANDLERS = \{\n([\s\S]*?)\n\};/);
  if (!mapMatch) throw new Error("could not locate BUILTIN_TOOL_HANDLERS in src/restate/tools.ts");
  if (!/restate\.service\(\{\s*name: TOOL_SERVICE_NAME,\s*handlers: \{\s*\.\.\.addonHandlers,\s*\.\.\.BUILTIN_TOOL_HANDLERS\s*\}\s*\}\)/.test(source)
    || !/^const TOOL_SERVICE_NAME = "orchestratorTools";$/m.test(source)
    || !/export const orchestratorTools = createOrchestratorTools\(\[\]\);/.test(source)) {
    throw new Error("the tool service no longer takes its built-in handlers from BUILTIN_TOOL_HANDLERS, after the add-ons' (createOrchestratorTools, src/restate/tools.ts)");
  }
  return toolMapEntries(mapMatch[1]);
}

/** Every backtick-quoted name in a `docs/mcp-server.md` tools table row, plus the kg_* names named in the KG-reads prose paragraph. */
function extractDocumentedToolNames(doc: string): Set<string> {
  const start = doc.indexOf("\n## Tools\n");
  const end = doc.indexOf("\n## Run identities\n");
  if (start === -1 || end === -1) throw new Error("could not locate the ## Tools section in docs/mcp-server.md");
  const section = doc.slice(start, end);
  const kgNames = [...section.matchAll(/`(kg_[a-z0-9_]+)`/g)].map((m) => m[1]);
  return new Set([...toolTableNames(section), ...kgNames]);
}

describe("orchestratorTools' handlers carry mcp.type/mcp.role metadata and match docs/mcp-server.md (AII-687)", () => {
  const handlerEntries = extractHandlerEntries(TOOLS_SOURCE);

  it("found at least one handler to check (the parser matched the source)", () => {
    expect(handlerEntries.length).toBeGreaterThan(0);
  });

  it("every handler is declared via the tool()/kgTool() wrapper, which always sets mcp.type/mcp.role metadata", () => {
    for (const { identifier } of handlerEntries) {
      const declaredViaWrapper = new RegExp(`export const ${identifier} = (?:tool|kgTool)\\(`).test(TOOLS_SOURCE);
      expect(declaredViaWrapper, `${identifier} is not declared via tool()/kgTool() in src/restate/tools.ts`).toBe(true);
    }
  });

  it("every tool declared with tool() or kgTool() is in BUILTIN_TOOL_HANDLERS, so none is declared and never served", () => {
    const declared = [...TOOLS_SOURCE.matchAll(/^export const (\w+) = (?:tool|kgTool)\(/gm)].map((match) => match[1]);
    const mapped = new Set(handlerEntries.map((entry) => entry.identifier));

    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((identifier) => !mapped.has(identifier))).toEqual([]);
  });

  it("every handler has a row in docs/mcp-server.md's tools tables", () => {
    const documented = extractDocumentedToolNames(MCP_DOC);
    for (const { toolName } of handlerEntries) {
      expect(documented.has(toolName), `${toolName} is a handler but has no row in docs/mcp-server.md`).toBe(true);
    }
  });

  it("every documented tool name is either an exported handler or get_session_identity", () => {
    const documented = extractDocumentedToolNames(MCP_DOC);
    const handlerNames = new Set(handlerEntries.map((e) => e.toolName));
    for (const name of documented) {
      if (name === "get_session_identity") continue;
      expect(handlerNames.has(name), `docs/mcp-server.md documents "${name}", which is not a handler in orchestratorTools`).toBe(true);
    }
  });
});

/**
 * The full `export const <identifier> = ...` source text for one handler, from its `export
 * const` line up to (but not including) the next top-level `export const` — every definition
 * in this file is one contiguous `export const` statement, so this is a safe slice despite the
 * nested braces/parens inside a `tool({...}, async (...) => {...})` call.
 */
function definitionBlockFor(identifier: string, source: string): string {
  const startMarker = `export const ${identifier} = `;
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`could not locate "${startMarker}" in src/restate/tools.ts`);
  const nextExport = source.indexOf("\nexport const ", start + startMarker.length);
  return source.slice(start, nextExport === -1 ? source.length : nextExport);
}

// ---- AII-717: a static proxy for "this write's side effect is journaled and can't be
// re-delivered" — reading the actual ctx.run wiring back out of a compiled Restate
// handler isn't practical from a unit test, so this checks the source text directly. It fails
// if `ctx.run(` is removed from any one declared write handler's
// definition (the acceptance-criterion regression this test exists to catch). Admin reads are
// explicit `operation: "read"` handlers and intentionally excluded from this write rail.
describe("every declared write handler wraps its side effect in ctx.run (AII-717)", () => {
  const handlerEntries = extractHandlerEntries(TOOLS_SOURCE);
  const writeEntries = handlerEntries.filter(({ identifier }) => {
    const block = definitionBlockFor(identifier, TOOLS_SOURCE);
    return /operation:\s*"write"/.test(block);
  });
  const adminReadEntries = handlerEntries.filter(({ identifier }) => {
    const block = definitionBlockFor(identifier, TOOLS_SOURCE);
    return /role:\s*"admin"/.test(block) && /operation:\s*"read"/.test(block);
  });

  // AII-2511: the first user-role write is intentional and exact. A second one fails this
  // test until someone decides on it and updates the list (and ADR 015).
  it("the only role: \"user\" declaration with operation: \"write\" is unpark_issue", () => {
    const userWrites = handlerEntries.filter(({ identifier }) => {
      const block = definitionBlockFor(identifier, TOOLS_SOURCE);
      return /role:\s*"user"/.test(block) && /operation:\s*"write"/.test(block);
    });
    expect(userWrites.map((e) => e.toolName).sort()).toEqual(["unpark_issue"]);
  });

  it("found the thirty documented write handlers (not zero, not accidentally all of them)", () => {
    expect(writeEntries.map((e) => e.toolName).sort()).toEqual(
      ["add_model_account", "add_project", "apply_creation_settings", "clear_dispatch_dedup", "create_admin_sign_in_link", "create_issue", "decide_kg_refresh", "deliver_github_webhook", "import_environment_credential", "pause_project", "release_dispatch_reservation", "set_ab_test_share", "set_builddown_access", "set_fly_machine_profile", "set_kg_base_settings", "set_kg_graph_source", "set_model_settings", "set_pipeline_schedule", "set_project_agent_mode", "set_project_execution_mode", "set_project_run_limit", "set_project_stage", "set_run_profile", "set_runner_backend", "set_runner_mode", "start_deploy", "trigger_kg_refresh", "trigger_workflow_sync", "unpark_issue", "update_project_settings"],
    );
  });

  it.each(writeEntries.map(({ toolName, identifier }) => [toolName, identifier] as const))(
    "%s (%s) contains a journaled side effect (ctx.run( or an object client call) in its definition",
    (_toolName, identifier) => {
      const block = definitionBlockFor(identifier, TOOLS_SOURCE);
      expect(block).toMatch(/ctx\.run\(|ctx\.objectClient\(/);
    },
  );

  it("the admin reads are explicitly marked read-only", () => {
    expect(adminReadEntries.map((e) => e.toolName).sort()).toEqual(["check_openrouter_costs", "get_fly_setup", "get_project_stage_settings", "get_review_fix_activity", "get_review_fix_attempt", "get_run_details"]);
    for (const { identifier } of adminReadEntries) {
      const block = definitionBlockFor(identifier, TOOLS_SOURCE);
      expect(block).toContain('operation: "read"');
      if (identifier === "checkOpenRouterCostsTool") expect(block).toContain("ctx.run(");
      else expect(block).not.toContain("ctx.run(");
    }
  });
});

// ---- AII-2376: an add-on's tools get the built-in tools' checks that hold for any tool, read from the add-on's own files.
// The pinned lists of write tools and admin reads above stay the built-in lists.

/**
 * The add-on writes a user may call, by full name. A first one is an operator's decision, recorded in ADR 015 as `unpark_issue` was, so a user-role add-on write fails until it is listed here.
 */
const ADDON_USER_WRITES = new Set<string>();

/** One `toolName: identifier` pair per line of the `tools: { … }` block in an add-on's `addon.ts`. */
function extractAddonToolEntries(addonSource: string): Array<{ toolName: string; identifier: string }> {
  const block = addonSource.match(/\btools:\s*\{\n([\s\S]*?)\n\s*\}/);
  return block === null ? [] : toolMapEntries(block[1]);
}

/** The tool names the loader finds in an add-on's manifest that cannot be read from its `addon.ts`, which would leave them unchecked here. */
function unreadToolNames(addonSource: string, loadedToolNames: readonly string[]): string[] {
  const read = new Set(extractAddonToolEntries(addonSource).map((entry) => entry.toolName));
  return loadedToolNames.filter((toolName) => !read.has(toolName));
}

/** Every tool name in the `## Tools` table of an add-on's docs page. */
function extractAddonDocToolNames(doc: string): Set<string> {
  const start = doc.indexOf("\n## Tools\n");
  if (start === -1) return new Set();
  const section = doc.slice(start + 1);
  const end = section.indexOf("\n## ");
  return new Set(toolTableNames(end === -1 ? section : section.slice(0, end)));
}

interface AddonSources {
  name: string;
  addon: string;
  tools: string;
  doc: string;
}

/** What the built-in tools' checks find wrong with one add-on's tools, given the text of its `addon.ts`, `restate/tools.ts` and docs page. */
function addonToolViolations({ name, addon, tools, doc }: AddonSources): string[] {
  const entries = extractAddonToolEntries(addon);
  const documented = extractAddonDocToolNames(doc);
  const violations: string[] = [];
  if (extractImportSpecifiers(tools).some((entry) => /^\.\.\/addon(?:\.js)?$/.test(entry.source))) {
    violations.push(`${name}: src/addons/${name}/restate/tools.ts imports ../addon.js, which imports it back, so the two load in a cycle`);
  }
  for (const { toolName, identifier } of entries) {
    if (!new RegExp(`export const ${identifier} = addonTool\\(`).test(tools)) {
      violations.push(`${name}: ${toolName} (${identifier}) is not declared with addonTool() in src/addons/${name}/restate/tools.ts`);
      continue;
    }
    if (!documented.has(toolName)) violations.push(`${name}: ${toolName} has no row in docs/addons/${name}.md's ## Tools table`);
    const block = definitionBlockFor(identifier, tools);
    // The checks below read the operation and role from the source, so each must be written where they can read it.
    if (!/operation:\s*"(?:read|write)"/.test(block) || !/role:\s*"(?:user|admin)"/.test(block)) {
      violations.push(`${name}: ${toolName} does not state its operation and role as quoted literals ("read" or "write", "user" or "admin"), which these checks read`);
      continue;
    }
    const isWrite = /operation:\s*"write"/.test(block);
    if (isWrite && !/ctx\.run\(|ctx\.objectClient\(/.test(block)) {
      violations.push(`${name}: ${toolName} is a write tool whose definition journals no side effect (ctx.run( or an object client call)`);
    }
    if (isWrite && /role:\s*"user"/.test(block) && !ADDON_USER_WRITES.has(toolName)) {
      violations.push(`${name}: ${toolName} is a write a user may call, which needs an operator's decision recorded in ADR 015 and an entry in ADDON_USER_WRITES`);
    }
  }
  const toolNames = new Set(entries.map((entry) => entry.toolName));
  for (const toolName of documented) {
    if (!toolNames.has(toolName)) violations.push(`${name}: docs/addons/${name}.md documents ${toolName}, which is not one of its tools`);
  }
  return violations;
}

describe("each add-on's tools get the built-in tools' checks (AII-2376)", () => {
  const SOUND: AddonSources = {
    name: "demo",
    addon: [
      'import { demoStart, demoStatus } from "./restate/tools.js";',
      "",
      "export default {",
      '  id: "0b6a3f9e-4c1d-4e8a-9f2b-5d7c8e1a2b3c", name: "demo", title: "Demo", description: "Does one thing.", orchestratorMajor: 2,',
      "  tools: {",
      "    demo_status: demoStatus,",
      "    demo_start: demoStart,",
      "  },",
      "};",
      "",
    ].join("\n"),
    tools: [
      'import { addonTool } from "../../../restate/tools.js";',
      "",
      'export const demoStatus = addonTool({ description: "d", input: z.object({}), role: "user", operation: "read" }, async () => ({ content: [] }));',
      'export const demoStart = addonTool({ description: "d", input: z.object({}), role: "admin", operation: "write" }, async (ctx) => {',
      '  await ctx.run("demo-start", () => start());',
      "  return { content: [] };",
      "});",
      "",
    ].join("\n"),
    doc: [
      "# Demo",
      "",
      "## Tools",
      "",
      "| Tool | Role | What it does |",
      "| -- | -- | -- |",
      "| `demo_status` | user | Reads the status. |",
      "| `demo_start` | admin | Starts it. |",
      "",
      "## Settings",
      "",
    ].join("\n"),
  };

  it("finds nothing wrong with an add-on whose tools meet every check", () => {
    expect(extractAddonToolEntries(SOUND.addon)).toEqual([
      { toolName: "demo_status", identifier: "demoStatus" },
      { toolName: "demo_start", identifier: "demoStart" },
    ]);
    expect(addonToolViolations(SOUND)).toEqual([]);
  });

  it("names a tool that has no row in its add-on's docs page", () => {
    const doc = SOUND.doc.replace("| `demo_start` | admin | Starts it. |\n", "");

    expect(addonToolViolations({ ...SOUND, doc })).toEqual(["demo: demo_start has no row in docs/addons/demo.md's ## Tools table"]);
  });

  it("reads a docs row only inside the page's ## Tools section", () => {
    const doc = SOUND.doc.replace("| `demo_start` | admin | Starts it. |\n", "").replace("## Settings\n", "## Settings\n\n| `demo_start` | admin | Starts it. |\n");

    expect(addonToolViolations({ ...SOUND, doc })).toEqual(["demo: demo_start has no row in docs/addons/demo.md's ## Tools table"]);
  });

  it("names a write tool whose definition journals no side effect", () => {
    const tools = SOUND.tools.replace('  await ctx.run("demo-start", () => start());\n', "  start();\n");

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([
      "demo: demo_start is a write tool whose definition journals no side effect (ctx.run( or an object client call)",
    ]);
  });

  it("accepts an object client call as a write tool's journaled side effect", () => {
    const tools = SOUND.tools.replace('await ctx.run("demo-start", () => start());', 'await ctx.objectClient(gate, "key").open({ question: "?" });');

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([]);
  });

  it("names a tool that is not declared with addonTool()", () => {
    const tools = SOUND.tools.replace("export const demoStatus = addonTool(", "export const demoStatus = tool(");

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([
      "demo: demo_status (demoStatus) is not declared with addonTool() in src/addons/demo/restate/tools.ts",
    ]);
  });

  it.each([
    ["an operation in single quotes", 'role: "admin", operation: "write"', "role: \"admin\", operation: 'write'"],
    ["an operation from a constant", 'role: "admin", operation: "write"', 'role: "admin", operation: WRITE'],
    ["a role from a constant", 'role: "admin", operation: "write"', 'role: ADMIN, operation: "write"'],
  ])("names a tool whose %s the checks cannot read", (_label, from, to) => {
    const tools = SOUND.tools.replace(from, to);

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([
      'demo: demo_start does not state its operation and role as quoted literals ("read" or "write", "user" or "admin"), which these checks read',
    ]);
  });

  it("names a write a user may call, since a first one is an operator's decision", () => {
    const tools = SOUND.tools.replace('role: "admin", operation: "write"', 'role: "user", operation: "write"');

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([
      "demo: demo_start is a write a user may call, which needs an operator's decision recorded in ADR 015 and an entry in ADDON_USER_WRITES",
    ]);
  });

  it("names a docs row for a tool the add-on does not have", () => {
    const doc = SOUND.doc.replace("| `demo_start` | admin | Starts it. |\n", "| `demo_start` | admin | Starts it. |\n| `demo_stop` | admin | Stops it. |\n");

    expect(addonToolViolations({ ...SOUND, doc })).toEqual(["demo: docs/addons/demo.md documents demo_stop, which is not one of its tools"]);
  });

  it("names a tool file that imports addon.ts, which imports the tool file back", () => {
    const tools = `import manifest from "../addon.js";\n${SOUND.tools}`;

    expect(addonToolViolations({ ...SOUND, tools })).toEqual([
      "demo: src/addons/demo/restate/tools.ts imports ../addon.js, which imports it back, so the two load in a cycle",
    ]);
  });

  it("names each tool the loader finds that it cannot read from addon.ts, in a layout other than one per line with a comma", () => {
    const loaded = ["demo_status", "demo_start"];

    expect(unreadToolNames(SOUND.addon, loaded)).toEqual([]);
    expect(unreadToolNames(SOUND.addon.replace("    demo_start: demoStart,\n", "    demo_start: demoStart\n"), loaded)).toEqual(["demo_start"]);
    expect(unreadToolNames(SOUND.addon.replace("  tools: {\n    demo_status: demoStatus,\n    demo_start: demoStart,\n  },", "  tools: { demo_status: demoStatus, demo_start: demoStart },"), loaded)).toEqual(loaded);
  });

  it("loads every add-on in the tree with the tool doors' own checks, and reads every tool the loader finds there", async () => {
    const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
    const { buildAddonTool, isReservedToolName } = await import("../restate/tools.js");
    const { createRestateEndpointHandler } = await import("../restate/endpoint.js");
    const results = await loadAddons({
      isReservedToolName,
      buildAddonTool,
      buildEndpointHandler: (services) => createRestateEndpointHandler(services as Parameters<typeof createRestateEndpointHandler>[0]),
    });

    // An add-on the loader refuses contributes no tools to read below, so it would pass unseen.
    expect(results.filter((result) => result.state === "failed")).toEqual([]);
    const violations = results.flatMap((result) => {
      const sources = {
        name: result.name,
        addon: read(`src/addons/${result.name}/addon.ts`),
        tools: read(`src/addons/${result.name}/restate/tools.ts`),
        doc: read(`docs/addons/${result.name}.md`),
      };
      const unread = result.state === "loaded" ? unreadToolNames(sources.addon, Object.keys(result.manifest.tools ?? {})) : [];
      return [
        ...unread.map((toolName) => `${result.name}: ${toolName} is in its manifest, and addon.ts does not list it on a line of its own as \`${toolName}: <identifier>,\``),
        ...addonToolViolations(sources),
      ];
    });

    expect(violations).toEqual([]);
  });
});

// ---- AII-2378: the names Restate definitions outside the tests give themselves. An add-on's services are named `addon<Name>…`, so no
// other code may take that prefix, and an endpoint refuses two services with one name, so a repeat in the core's list stops boot.

const RESTATE_SDK = "@restatedev/restate-sdk";
const DEFINITION_KINDS = new Set(["service", "object", "workflow"]);

/**
 * Each Restate service, object and workflow definition in `content`, read from its syntax tree, with the name it is given when the source states it.
 * A definition is a call through the SDK's namespace under any name the file imports it as (and `restate`, as `src` imports it), or a definition function
 * imported from the SDK by name. A name is read from a string literal, or from a constant the file declares once as one: a name declared more than once
 * in the file is left unread rather than read from the wrong declaration.
 */
function restateDefinitions(content: string): Array<{ line: number; name: string | undefined; written: string }> {
  const file = ts.createSourceFile("source.ts", content, ts.ScriptTarget.Latest, true);
  const namespaces = new Set(["restate"]);
  const definers = new Set<string>();
  const literals = new Map<string, string>();
  const declarations = new Map<string, number>();
  const declare = (name: ts.BindingName | undefined): void => {
    if (name !== undefined && ts.isIdentifier(name)) declarations.set(name.text, (declarations.get(name.text) ?? 0) + 1);
  };
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === RESTATE_SDK && node.importClause !== undefined && !node.importClause.isTypeOnly) {
      const bound = node.importClause.namedBindings;
      if (bound !== undefined && ts.isNamespaceImport(bound)) namespaces.add(bound.name.text);
      if (bound !== undefined && ts.isNamedImports(bound)) {
        for (const element of bound.elements) if (!element.isTypeOnly && DEFINITION_KINDS.has((element.propertyName ?? element.name).text)) definers.add(element.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) declare(node.name);
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) declare(node.name);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const value = unwrapped(node.initializer);
      if (ts.isStringLiteralLike(value)) literals.set(node.name.text, value.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const isDefinition = (callee: ts.Expression): boolean =>
    (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && DEFINITION_KINDS.has(callee.name.text))
    || (ts.isIdentifier(callee) && definers.has(callee.text));
  const found: Array<{ line: number; initializer: ts.Expression | undefined }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isDefinition(node.expression)) {
      const options = node.arguments[0] === undefined ? undefined : unwrapped(node.arguments[0]);
      const name = options !== undefined && ts.isObjectLiteralExpression(options)
        ? options.properties.find((property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "name")
        : undefined;
      found.push({ line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, initializer: name !== undefined && ts.isPropertyAssignment(name) ? unwrapped(name.initializer) : undefined });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found.map(({ line, initializer }) => {
    const name = initializer === undefined ? undefined
      : ts.isStringLiteralLike(initializer) ? initializer.text
      : ts.isIdentifier(initializer) && declarations.get(initializer.text) === 1 ? literals.get(initializer.text)
      : undefined;
    return { line, name, written: initializer?.getText(file) ?? "(no name)" };
  });
}

type SourceFile = { file: string; content: string };
type FileDefinition = ReturnType<typeof restateDefinitions>[number] & { file: string };

function definitionsIn(sources: SourceFile[]): FileDefinition[] {
  return sources.flatMap(({ file, content }) => restateDefinitions(content).map((definition) => ({ file, ...definition })));
}

function namedOnly(definitions: FileDefinition[]): Array<FileDefinition & { name: string }> {
  return definitions.filter((definition): definition is FileDefinition & { name: string } => definition.name !== undefined);
}

/** Each definition outside `src/addons/` whose name takes the add-ons' `addon` prefix, in any case, by where it is. */
function addonPrefixTaken(definitions: FileDefinition[]): string[] {
  return namedOnly(definitions).filter(({ file, name }) => !file.startsWith("src/addons/") && /^addon/i.test(name)).map(({ file, line, name }) => `${file}:${line} ${name}`);
}

/** Each name two or more definitions give themselves, with where each is. */
function repeatedNames(definitions: FileDefinition[]): string[] {
  const byName = new Map<string, string[]>();
  for (const { file, line, name } of namedOnly(definitions)) byName.set(name, [...(byName.get(name) ?? []), `${file}:${line}`]);
  return [...byName].filter(([, sharing]) => sharing.length > 1).map(([name, sharing]) => `${name}: ${sharing.join(", ")}`);
}

describe("the names Restate definitions give themselves (AII-2378)", () => {
  /** A definition whose name is computed, by file and the expression that computes it, with what makes the name. */
  const COMPUTED_NAMES = new Map([
    // The runner's per-run service, served in its own container and registered as a runner deployment.
    ["src/runner-service.ts", "runnerServiceName(runId)"],
  ]);

  const definitions = definitionsIn(listTsFiles("src")
    .filter((file) => !file.split("/").includes("__tests__"))
    .map((file) => ({ file, content: readFileSync(file, "utf8") })));
  const named = namedOnly(definitions);

  /** A module defining one object under `name`, written as a TypeScript expression, on its second line. */
  const objectNamed = (name: string): string =>
    `import * as restate from "@restatedev/restate-sdk";\nexport const thing = restate.object({ name: ${name}, handlers: {} });\n`;

  it("reads a name written as a literal and one written as a constant, so the scan matched both shapes", () => {
    expect(named).toContainEqual(expect.objectContaining({ file: "src/restate/operator-object.ts", name: "Operator" }));
    expect(named).toContainEqual(expect.objectContaining({ file: "src/restate/tools.ts", name: "orchestratorTools", written: "TOOL_SERVICE_NAME" }));
  });

  it("finds every definition's name in its source, apart from the computed ones listed here, and each listed one still in its file", () => {
    const unread = definitions.filter((definition) => definition.name === undefined).map(({ file, written }) => `${file}: ${written}`);
    expect(unread).toEqual([...COMPUTED_NAMES].map(([file, written]) => `${file}: ${written}`));
  });

  it("names no definition outside src/addons/ addon…, in any case, since that prefix is the add-ons' own", () => {
    expect(addonPrefixTaken(definitions)).toEqual([]);
    expect(runnerServiceName("run-1")).not.toMatch(/^addon/i);
  });

  it("names a source outside src/addons/ that defines addon… in any case, and leaves the same name inside src/addons/ and the prefix mid-name", () => {
    const sources = [
      { file: "src/restate/thing.ts", content: objectNamed(`"addonX"`) },
      { file: "src/restate/other.ts", content: `const NAME = "AddonY";\n${objectNamed("NAME")}` },
      { file: "src/addons-index.ts", content: objectNamed(`"ADDONZ"`) },
      { file: "src/addons/x/restate/thing.ts", content: objectNamed(`"addonXThing"`) },
      { file: "src/restate/padding.ts", content: objectNamed(`"paddingAddon"`) },
    ];

    expect(addonPrefixTaken(definitionsIn(sources))).toEqual(["src/restate/thing.ts:2 addonX", "src/restate/other.ts:3 AddonY", "src/addons-index.ts:2 ADDONZ"]);
  });

  it("reads every kind of definition, through the SDK under another name or a definition function imported by name, and no other library's calls", () => {
    const sources = [
      { file: "src/restate/kinds.ts", content: `import * as restate from "@restatedev/restate-sdk";\nexport const a = restate.service({ name: "addonServed", handlers: {} });\nexport const b = restate.workflow({ name: "addonFlowed", handlers: {} });\n` },
      { file: "src/restate/aliased.ts", content: `import * as sdk from "@restatedev/restate-sdk";\nexport const c = sdk.object({ name: "addonAliased", handlers: {} });\n` },
      { file: "src/restate/named.ts", content: `import { object, workflow as defineWorkflow } from "@restatedev/restate-sdk";\nexport const d = object({ name: "addonNamed", handlers: {} });\nexport const e = defineWorkflow({ name: "addonRenamed", handlers: {} });\n` },
      { file: "src/schema.ts", content: `import { z } from "zod";\nimport { object } from "zod";\nexport const f = z.object({ name: "addonZodNamespace" });\nexport const g = object({ name: "addonZodNamed" });\n` },
    ];

    expect(addonPrefixTaken(definitionsIn(sources))).toEqual([
      "src/restate/kinds.ts:2 addonServed",
      "src/restate/kinds.ts:3 addonFlowed",
      "src/restate/aliased.ts:2 addonAliased",
      "src/restate/named.ts:2 addonNamed",
      "src/restate/named.ts:3 addonRenamed",
    ]);
  });

  it("leaves a name unread when the constant it names is declared more than once in its file, rather than read the wrong declaration", () => {
    const content = `import * as restate from "@restatedev/restate-sdk";\nconst NAME = "Outer";\nexport function define(NAME: string) {\n  return restate.object({ name: NAME, handlers: {} });\n}\n`;

    expect(restateDefinitions(content)).toEqual([{ line: 4, name: undefined, written: "NAME" }]);
  });

  it("gives no two definitions one name, since an endpoint refuses two services with one name and a repeat in the core's list stops boot", () => {
    expect(repeatedNames(definitions)).toEqual([]);
  });

  it("names a name two sources give, literal or constant, with where each is, and not a name one source gives", () => {
    const sources = [
      { file: "src/a.ts", content: objectNamed(`"Shared"`) },
      { file: "src/b.ts", content: `const NAME = "Shared";\n${objectNamed("NAME")}` },
      { file: "src/c.ts", content: objectNamed(`"Alone"`) },
    ];

    expect(repeatedNames(definitionsIn(sources))).toEqual(["Shared: src/a.ts:2, src/b.ts:3"]);
  });
});

describe("ADR 025 exists, is Proposed, and is linked from CLAUDE.md's subsystem index (AII-687)", () => {
  it("docs/adr/025-*.md exists with Status: Proposed and is referenced from CLAUDE.md", () => {
    const adrFiles = readdirSync("docs/adr").filter((f) => /^025-.*\.md$/.test(f));
    expect(adrFiles).toHaveLength(1);
    const adrContent = readFileSync(`docs/adr/${adrFiles[0]}`, "utf8");
    expect(adrContent).toContain("**Status:** Proposed");
    const claudeMd = readFileSync("CLAUDE.md", "utf8");
    expect(claudeMd).toContain(`docs/adr/${adrFiles[0]}`);
  });
});
