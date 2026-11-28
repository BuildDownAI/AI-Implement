import { describe, expect, it } from "vitest";
import { validateKgSourcesDocument, resolveKgRefreshSource, type KgBaseSettings } from "../kg-refresh-source.js";
const base = { kgCodeRepo: "acme/code", kgNamespace: "https://kg.example/", kgGraphName: "graph", kgGraphLabel: "Graph", kgStardogDb: "database" };
describe("refresh source", () => {
  it("uses the code repo identity when all base values exist", () => {
    expect(resolveKgRefreshSource(null, base)).toEqual({ mode: "base", runRepo: "acme/code", ...base });
  });
  it("customer configuration takes precedence", () => {
    expect(resolveKgRefreshSource("acme/kg", base)).toEqual({ mode: "customer", runRepo: "acme/kg" });
  });
  it.each([undefined, null, "", "   "])("defaults an empty label (%j) to the repository name", kgGraphLabel => {
    expect(resolveKgRefreshSource(null, { ...base, kgGraphLabel })).toEqual({ mode: "base", runRepo: "acme/code", ...base, kgGraphLabel: "code" });
  });
  it.each(Object.keys(base).filter(k => k !== "kgGraphLabel") as Array<keyof KgBaseSettings>)("names missing %s and KG_SOURCE_REPO", key => {
    const resolved = resolveKgRefreshSource(null, { ...base, [key]: "" });
    expect(resolved.mode).toBe("unavailable");
    if (resolved.mode === "unavailable") {
      expect(resolved.reason).toContain("KG_SOURCE_REPO");
      expect(resolved.reason).toContain(key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`));
    }
  });
});

describe("sources document validation", () => {
  it("preserves safe text, ignores checkout paths, and accepts the size boundary", () => {
    const text = "# comment\ncode_repo: {path: /../checkout, doc_globs: ['docs/**/*.md'], doc_exclude: ['draft/*']}\n";
    expect(validateKgSourcesDocument(text)).toBe(text);
    expect(validateKgSourcesDocument("a: " + "x".repeat(32763))).toHaveLength(32766);
    expect(validateKgSourcesDocument(null)).toBeNull();
    expect(validateKgSourcesDocument("")).toBeNull();
  });
  it("limits the UTF-8 bytes of the JSON form", () => {
    const text = "a: " + "x".repeat(32763);
    expect(Buffer.byteLength(JSON.stringify(text), "utf8")).toBe(32768);
    expect(validateKgSourcesDocument(text)).toBe(text);
    expect(() => validateKgSourcesDocument(text + "x")).toThrow("32,768 bytes");
    expect(() => validateKgSourcesDocument("a: " + "界".repeat(12000))).toThrow("32,768 bytes");
  });
  for (const repo of ["code_repo", "secondary_repos"]) for (const field of ["doc_globs", "doc_exclude"]) {
    it.each([["/etc/passwd", "absolute path"], ["docs/../secret", ".. segment"]])(`rejects merged unsafe ${repo}.${field}: %s`, (path, cause) => {
      const text = `defaults: &d {${field}: ['${path}']}\n${repo}: ${repo === "secondary_repos" ? "[{<<: *d}]" : "{<<: *d}"}\n`;
      expect(() => validateKgSourcesDocument(text)).toThrow(cause);
    });
  }
  it("preserves safe merged text verbatim", () => {
    const text = "defaults: &d {doc_globs: ['docs/**']}\ncode_repo: {<<: *d}\n";
    expect(validateKgSourcesDocument(text)).toBe(text);
  });
  it.each([["[]", "YAML map"], ["hello", "YAML map"], ["a: [", "invalid YAML"], ["x".repeat(32769), "32,768"]])("rejects invalid documents", (text, cause) => {
    expect(() => validateKgSourcesDocument(text)).toThrow(cause);
  });
  for (const repo of ["code_repo", "secondary_repos"]) for (const field of ["doc_globs", "doc_exclude"]) {
    it.each(["/etc/passwd", "C:/secret", "../secret", "docs/../secret", "docs\\..\\secret"])(`rejects unsafe ${repo}.${field}: %s`, path => {
      const entry = { [field]: [path] };
      const text = JSON.stringify({ [repo]: repo === "code_repo" ? entry : [entry] });
      expect(() => validateKgSourcesDocument(text)).toThrow(`${repo}${repo === "secondary_repos" ? "[0]" : ""}.${field}`);
    });
  }
});
