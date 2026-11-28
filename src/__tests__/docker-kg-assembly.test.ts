import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
const instructions = dockerfile.replace(/\\\n/g, "").split("\n");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function assemble(token: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), "docker-kg-assembly-"));
  roots.push(root);
  const put = (path: string, contents: string) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };
  // Both repositories deliberately contain every candidate input, with distinct
  // contents AND filenames so an accidental merge cannot pass as replacement.
  for (const origin of ["base", "customer"]) {
    for (const dir of ["kg_query", "kg_ingest", "snapshot"]) {
      put(`${origin}/${dir}/origin`, origin);
      put(`${origin}/${dir}/${origin}-only`, origin);
    }
    put(`${origin}/requirements.txt`, `${origin}-requirements`);
    put(`${origin}/sources.yml`, `${origin}-sources`);
  }
  mkdirSync(join(root, "tmp"));
  execFileSync("tar", ["-czf", join(root, "tmp/kg-base.tgz"), "-C", root, "base"]);
  cpSync(new URL("../../kg/", import.meta.url), join(root, "app/kg"), { recursive: true });
  if (token !== undefined) put("run/secrets/kg_token", token);
  put("bin/apt-get", "#!/bin/sh\nexit 0\n");
  put("bin/git", '#!/bin/sh\n[ "$1" = clone ] || exit 1\nfor destination do :; done\ncp -R "$CUSTOMER_FIXTURE" "$destination"\n');
  execFileSync("chmod", ["+x", join(root, "bin/apt-get"), join(root, "bin/git")]);

  // Execute the production shell, rather than a reimplementation of its copy
  // rules. Redirect container paths into a disposable root; only network and
  // package-manager commands are stubbed. No Docker daemon or credentials needed.
  for (const prefix of ["RUN --mount=type=secret,id=kg_token,required=false ", "RUN if [ -d /app/kg/kg_query ]; then "]) {
    const instruction = instructions.find(line => line.startsWith(prefix));
    expect(instruction, `Dockerfile instruction ${prefix}`).toBeDefined();
    const shell = instruction!.replace(/^RUN (?:--mount=\S+ )?/, "")
      .replace(/\/app\/kg|\/tmp\/kg[\w.-]*|\/run\/secrets\/kg_token|\/var\/lib\/apt\/lists/g, path => `${root}${path}`);
    execFileSync("/bin/sh", ["-ec", shell], {
      env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, KG_SOURCE_REPO: "example/customer", CUSTOMER_FIXTURE: join(root, "customer") },
    });
  }
  return join(root, "app/kg");
}

describe("Dockerfile customer KG assembly", () => {
  it("uses base code and dependencies with customer data and config, without a base-only marker", () => {
    const kg = assemble("fixture-token");
    for (const dir of ["kg_query", "kg_ingest"]) {
      expect(readFileSync(join(kg, dir, "origin"), "utf8")).toBe("base");
      expect(existsSync(join(kg, dir, "base-only"))).toBe(true);
      expect(existsSync(join(kg, dir, "customer-only"))).toBe(false);
    }
    expect(readFileSync(join(kg, "requirements.txt"), "utf8")).toBe("base-requirements");
    expect(readFileSync(join(kg, "snapshot/origin"), "utf8")).toBe("customer");
    expect(existsSync(join(kg, "snapshot/customer-only"))).toBe(true);
    expect(existsSync(join(kg, "snapshot/base-only"))).toBe(false);
    expect(readFileSync(join(kg, "sources.yml"), "utf8")).toBe("customer-sources");
    expect(existsSync(join(kg, ".base-only"))).toBe(false);
    expect(readFileSync(join(kg, "start.sh"), "utf8")).toContain("-m kg_query.server");
    expect(statSync(join(kg, "start.sh")).mode & 0o111).not.toBe(0);
  });

  it.each([undefined, ""])("copies no KG inputs and generates no launcher with token %s", token => {
    const kg = assemble(token);
    for (const path of ["kg_query", "kg_ingest", "requirements.txt", "snapshot", "sources.yml", ".base-only", "start.sh"]) {
      expect(existsSync(join(kg, path)), path).toBe(false);
    }
  });
});
