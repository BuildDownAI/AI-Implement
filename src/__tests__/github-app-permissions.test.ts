// Pins GITHUB_APP_PERMISSIONS to every permission the code and the synced workflows request, and to the install guide's table.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS, permissionLevelCovers, type GitHubPermissionLevel } from "../github-app-permissions.js";

const declared = new Map<string, GitHubPermissionLevel>(GITHUB_APP_PERMISSIONS.map((p) => [p.name, p.level]));

function productionSources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "__tests__" ? [] : productionSources(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/** Each `permissions: { … }` literal in production source outside the declaration itself, with the grants it names. */
function tokenRequests(): Array<{ site: string; grants: Array<{ name: string; level: string }> }> {
  return productionSources("src").filter((file) => file !== join("src", "github-app-permissions.ts")).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return [...text.matchAll(/permissions:\s*\{([^}]*)\}/g)].map((literal) => ({
      site: `${file}:${text.slice(0, literal.index).split("\n").length}`,
      grants: [...literal[1].matchAll(/(\w+):\s*"(\w+)"/g)].map(([, name, level]) => ({ name, level })),
    }));
  });
}

/** The `permission-<name>: <level>` inputs a synced workflow passes to `create-github-app-token`. */
function workflowRequests(file: string): Array<{ name: string; level: string }> {
  return [...readFileSync(file, "utf8").matchAll(/^\s*permission-([a-z-]+):\s*(\S+)\s*$/gm)].map(([, name, level]) => ({
    name: name.replace(/-/g, "_"),
    level,
  }));
}

function expectDeclared(grant: { name: string; level: string }, site: string): void {
  expect(declared.has(grant.name), `${site} requests ${grant.name}, which GITHUB_APP_PERMISSIONS does not declare`).toBe(true);
  expect(["read", "write"], `${site} requests ${grant.name}: ${grant.level}`).toContain(grant.level);
  expect(
    permissionLevelCovers(declared.get(grant.name), grant.level as GitHubPermissionLevel),
    `${site} requests ${grant.name}: ${grant.level}, above the declared ${declared.get(grant.name)}`,
  ).toBe(true);
}

describe("permissionLevelCovers", () => {
  it.each([
    ["write", "write", true],
    ["write", "read", true],
    ["read", "read", true],
    ["read", "write", false],
    [undefined, "read", false],
    ["admin", "read", false],
  ] as const)("held %s covers needed %s: %s", (held, needed, covers) => {
    expect(permissionLevelCovers(held, needed)).toBe(covers);
  });
});

describe("GITHUB_APP_PERMISSIONS", () => {
  it("reads a grant from every token request it finds", () => {
    const requests = tokenRequests();
    expect(requests.map((r) => r.site)).toContainEqual(expect.stringContaining("publication-token-vending.ts"));
    for (const request of requests) expect(request.grants, `${request.site} names no grant this test can read`).not.toHaveLength(0);
  });

  it("declares every permission a token request in src/ names, at or above its level", () => {
    for (const request of tokenRequests()) for (const grant of request.grants) expectDeclared(grant, request.site);
  });

  it.each(["workflows/claude-implement.yml", "workflows/claude-plan.yml"])("declares every permission %s requests", (file) => {
    for (const grant of workflowRequests(file)) expectDeclared(grant, file);
  });

  it.each(["workflows/claude-plan.yml", ".github/workflows/claude-plan.yml"])("restricts %s to read-only planning permissions", (file) => {
    expect(workflowRequests(file)).toEqual([
      { name: "contents", level: "read" },
      { name: "metadata", level: "read" },
    ]);
  });

  it("reads the permission inputs of the implement workflow", () => {
    expect(workflowRequests("workflows/claude-implement.yml")).toContainEqual({ name: "metadata", level: "read" });
  });

  it("matches the table in docs/deployment.md § GitHub App permissions", () => {
    const doc = readFileSync("docs/deployment.md", "utf8");
    const section = doc.slice(doc.indexOf("## GitHub App permissions"), doc.indexOf("\n## ", doc.indexOf("## GitHub App permissions") + 1));
    const LEVELS: Record<string, string> = { "Read and write": "write", "Read-only": "read" };
    const rows = section
      .split("\n")
      .filter((line) => line.startsWith("|") && !line.startsWith("| Repository permission") && !line.startsWith("|---"))
      .map((line) => line.split("|").map((cell) => cell.trim()))
      .map(([, title, level]) => ({ title, level: LEVELS[level] ?? level }));
    const expected = GITHUB_APP_PERMISSIONS.map(({ title, level }) => ({ title, level }));
    const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);
    expect(rows.sort(byTitle)).toEqual([...expected].sort(byTitle));
  });
});

/** The event names `handleGitHubWebhook` compares a delivery's `x-github-event` header with. */
function routedEvents(): string[] {
  const text = readFileSync("src/webhook.ts", "utf8");
  return [...new Set([...text.matchAll(/\bevent [!=]== "([a-z_]+)"/g)].map(([, name]) => name))].sort();
}

describe("GITHUB_APP_EVENTS", () => {
  it("reads the events the webhook routes", () => {
    expect(routedEvents()).toEqual(expect.arrayContaining(["pull_request", "push"]));
  });

  it("declares exactly the events the webhook acts on", () => {
    expect(GITHUB_APP_EVENTS.map((event) => event.name).sort()).toEqual(routedEvents());
  });

  it("matches the table in docs/deployment.md § GitHub App webhook events", () => {
    const doc = readFileSync("docs/deployment.md", "utf8");
    const heading = "## GitHub App webhook events";
    const start = doc.indexOf(heading);
    expect(start, `docs/deployment.md does not contain the "${heading}" heading`).toBeGreaterThanOrEqual(0);
    const nextHeading = doc.indexOf("\n## ", start + heading.length);
    const section = doc.slice(start, nextHeading === -1 ? doc.length : nextHeading);
    const rows = section
      .split("\n")
      .filter((line) => line.startsWith("|") && !line.startsWith("| Event ") && !line.startsWith("|---"))
      .map((line) => line.split("|").map((cell) => cell.trim()))
      .map(([, event, title, requiredCell]) => {
        const name = event.replace(/`/g, "");
        expect(
          ["Required", "Optional"],
          `docs/deployment.md's webhook events row for ${name} has Required cell "${requiredCell}"; expected "Required" or "Optional"`,
        ).toContain(requiredCell);
        return { name, title, required: requiredCell === "Required" };
      });
    const expected = GITHUB_APP_EVENTS.map(({ name, title, required }) => ({ name, title, required }));
    const rowNames = rows.map((row) => row.name);
    for (const event of expected) {
      expect(rowNames, `the webhook events table is missing the ${event.name} row`).toContain(event.name);
    }
    const expectedNames = new Set<string>(expected.map((event) => event.name));
    const unexpected = rowNames.filter((name) => !expectedNames.has(name));
    expect(unexpected, `the webhook events table has rows GITHUB_APP_EVENTS does not declare: ${unexpected.join(", ")}`).toEqual([]);
    for (const event of expected) {
      const matching = rows.filter((candidate) => candidate.name === event.name);
      expect(matching, `the webhook events table has more than one row for ${event.name}`).toHaveLength(1);
      expect(matching[0].title, `the webhook events table's GitHub label for ${event.name} differs from GITHUB_APP_EVENTS`).toBe(event.title);
      expect(matching[0].required, `the webhook events table's Required cell for ${event.name} differs from GITHUB_APP_EVENTS`).toBe(event.required);
    }
  });

  it("names every event in the .env.example comment above GITHUB_WEBHOOK_SECRET", () => {
    const lines = readFileSync(".env.example", "utf8").split("\n");
    const assignment = lines.findIndex((line) => line.startsWith("GITHUB_WEBHOOK_SECRET="));
    expect(assignment, ".env.example does not contain a GITHUB_WEBHOOK_SECRET= assignment").toBeGreaterThanOrEqual(0);

    let blockStart = 0;
    for (let index = assignment - 1; index >= 0; index -= 1) {
      if (lines[index].trim() === "") {
        blockStart = index + 1;
        break;
      }
    }
    const commentBlock = lines
      .slice(blockStart, assignment)
      .filter((line) => line.trimStart().startsWith("#"))
      .join("\n");
    const backtickedWords = new Set([...commentBlock.matchAll(/`([^`]+)`/g)].map(([, word]) => word));
    for (const { name } of GITHUB_APP_EVENTS) {
      expect(
        backtickedWords.has(name),
        `.env.example's comment block above GITHUB_WEBHOOK_SECRET= does not name ${name} as a backticked word`,
      ).toBe(true);
    }
  });
});
