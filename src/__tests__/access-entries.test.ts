import { describe, it, expect, beforeEach, vi } from "vitest";
import { testDb } from "./helpers/test-db.js";

let access: typeof import("../access-entries.js");
let dedup: typeof import("../dedup.js");

beforeEach(async () => {
  ({ access, dedup } = (
    await testDb({ modules: { access: () => import("../access-entries.js"), dedup: () => import("../dedup.js") } })
  ).modules);
});

function bind(value: string, provider: string, subject: string) {
  dedup
    .getDb()
    .prepare("INSERT OR IGNORE INTO access_entry_bindings (value, provider, subject, bound_at) VALUES (?, ?, ?, ?)")
    .run(value, provider, subject, 1);
  access.refreshEffectiveAllowlist();
}

function bindingRows(value: string) {
  return dedup
    .getDb()
    .prepare("SELECT provider, subject FROM access_entry_bindings WHERE value = ? ORDER BY provider")
    .all(value) as { provider: string; subject: string }[];
}

function rawRow(kind: string, value: string) {
  return dedup
    .getDb()
    .prepare("SELECT kind, value, role, provider, subject, added_at, added_by FROM access_entries WHERE kind = ? AND value = ?")
    .get(kind, value) as
    | { kind: string; value: string; role: string; provider: string | null; subject: string | null; added_at: number; added_by: string | null }
    | undefined;
}

describe("listAccessEntries", () => {
  it("returns an empty list before anything is stored — the signal that the env list still applies", () => {
    expect(access.listAccessEntries()).toEqual([]);
  });

  it("orders by kind then value, so the page renders deterministically", () => {
    access.saveAccessEntries(
      [
        { kind: "address", value: "zoe@eudoxus.ai", role: "admin" },
        { kind: "domain", value: "eudoxus.ai", role: "user" },
        { kind: "address", value: "ada@eudoxus.ai", role: "user" },
      ],
      "ricardo@eudoxus.ai",
    );
    expect(access.listAccessEntries().map((e) => `${e.kind}:${e.value}`)).toEqual([
      "address:ada@eudoxus.ai",
      "address:zoe@eudoxus.ai",
      "domain:eudoxus.ai",
    ]);
  });

  it("narrows an unreadable row toward less access rather than more", () => {
    const now = Date.now();
    dedup
      .getDb()
      .prepare("INSERT INTO access_entries (kind, value, role, provider, subject, added_at, added_by) VALUES (?, ?, ?, NULL, NULL, ?, NULL)")
      .run("Domain", "eudoxus.ai", "Admin", now);

    const [entry] = access.listAccessEntries();
    // 'Domain' would have admitted everyone at the company; 'Admin' would have granted management.
    expect(entry.kind).toBe("address");
    expect(entry.role).toBe("user");
  });
});

describe("saveAccessEntries", () => {
  it("stores entries with their provenance and no binding", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], "ricardo@eudoxus.ai");
    const [entry] = access.listAccessEntries();
    expect(entry).toMatchObject({
      kind: "address",
      value: "ada@eudoxus.ai",
      role: "admin",
      bindings: [],
      addedBy: "ricardo@eudoxus.ai",
    });
    expect(entry.addedAt).toBeGreaterThan(0);
  });

  it("trims and lowercases the value, so matching is case-insensitive", () => {
    access.saveAccessEntries([{ kind: "address", value: "  Ada@Eudoxus.AI  ", role: "admin" }], null);
    expect(access.listAccessEntries()[0].value).toBe("ada@eudoxus.ai");
  });

  it("removes entries absent from the next list", () => {
    access.saveAccessEntries(
      [
        { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
        { kind: "address", value: "zoe@eudoxus.ai", role: "user" },
      ],
      null,
    );
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    expect(access.listAccessEntries().map((e) => e.value)).toEqual(["ada@eudoxus.ai"]);
  });

  it("keeps a surviving entry's binding and provenance while updating its role", () => {
    // keeper carries the admin role throughout, so ada is free to start as a user.
    const keeper = { kind: "address" as const, value: "keeper@eudoxus.ai", role: "admin" as const };
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "user" }, keeper], "first@eudoxus.ai");
    bind("ada@eudoxus.ai", "google", "google|123");
    dedup.getDb().prepare("UPDATE access_entries SET added_at = ? WHERE value = ?").run(1000, "ada@eudoxus.ai");

    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }, keeper], "second@eudoxus.ai");

    const row = rawRow("address", "ada@eudoxus.ai")!;
    expect(row.role).toBe("admin");
    // A save must not unbind or re-attribute someone who has already signed in.
    expect(bindingRows("ada@eudoxus.ai")).toEqual([{ provider: "google", subject: "google|123" }]);
    expect(row.added_at).toBe(1000);
    expect(row.added_by).toBe("first@eudoxus.ai");
  });

  it("refuses a domain carrying the admin role", () => {
    expect(() => access.saveAccessEntries([{ kind: "domain", value: "eudoxus.ai", role: "admin" }], null)).toThrow(
      /domain entry cannot carry the admin role/,
    );
  });

  it("refuses an entry that is empty once trimmed", () => {
    expect(() => access.saveAccessEntries([{ kind: "address", value: "   ", role: "user" }], null)).toThrow(
      /cannot be empty/,
    );
  });

  it("writes nothing at all when one entry in the batch is invalid", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    expect(() =>
      access.saveAccessEntries(
        [
          { kind: "address", value: "zoe@eudoxus.ai", role: "user" },
          { kind: "domain", value: "eudoxus.ai", role: "admin" },
        ],
        null,
      ),
    ).toThrow();
    // Validation runs before the transaction, so the previous list is untouched.
    expect(access.listAccessEntries().map((e) => e.value)).toEqual(["ada@eudoxus.ai"]);
  });
});

describe("allowlistHasNoAdmin", () => {
  beforeEach(() => {
    delete process.env.OAUTH_ALLOWED_DOMAINS;
    delete process.env.OAUTH_ALLOWED_EMAILS;
  });

  it("reports a domain-only env seed, the shape .env.example ships", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    expect(access.allowlistHasNoAdmin()).toBe(true);
  });

  it("is satisfied by one listed address, since env addresses are admins", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    process.env.OAUTH_ALLOWED_EMAILS = "ada@eudoxus.ai";
    expect(access.allowlistHasNoAdmin()).toBe(false);
  });

  it("stays quiet for an empty list, which is a different misconfiguration", () => {
    // Nobody can sign in at all — pointing the operator at the admin role would misdirect them.
    expect(access.allowlistHasNoAdmin()).toBe(false);
  });

  it("stays quiet once a stored list is in force, which the last-admin guard keeps admin-bearing", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    expect(access.allowlistHasNoAdmin()).toBe(false);
  });
});

describe("saveAccessEntries — the last-admin guard", () => {
  const ada = { provider: "google", sub: "google|123", email: "ada@eudoxus.ai" };

  it("refuses a save that would leave the stored list with no admin", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);

    expect(() =>
      access.saveAccessEntries([{ kind: "domain", value: "eudoxus.ai", role: "user" }], null),
    ).toThrow(/nobody able to administer/);
    expect(access.listAccessEntries().map((e) => e.value)).toEqual(["ada@eudoxus.ai"]);
  });

  it("refuses a save whose addresses are all users, since only an admin address can administer", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);

    expect(() =>
      access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "user" }], null),
    ).toThrow(/nobody able to administer/);
    expect(access.listAccessEntries().map((e) => e.role)).toEqual(["admin"]);
  });

  it("allows demoting yourself while another admin remains", () => {
    access.saveAccessEntries(
      [
        { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
        { kind: "address", value: "cam@eudoxus.ai", role: "admin" },
      ],
      null,
    );

    access.saveAccessEntries(
      [
        { kind: "address", value: "ada@eudoxus.ai", role: "user" },
        { kind: "address", value: "cam@eudoxus.ai", role: "admin" },
      ],
      "ada@eudoxus.ai",
      { mustAdmit: ada },
    );

    const roles = Object.fromEntries(access.listAccessEntries().map((e) => [e.value, e.role]));
    expect(roles).toEqual({ "ada@eudoxus.ai": "user", "cam@eudoxus.ai": "admin" });
  });

  it("refuses emptying the list, so the handover to the database stays one-way", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);

    // The self-lockout guard fires first: it evaluates the stored rows, which an empty save leaves
    // with nothing to match, regardless of what the environment would fall back to.
    expect(() => access.saveAccessEntries([], "ada@eudoxus.ai", { mustAdmit: ada })).toThrow(
      /remove your own access/,
    );
    expect(access.listAccessEntries()).toHaveLength(1);
  });
});

describe("addAccessAddress", () => {
  const actor = { provider: "google", sub: "google|admin", email: "admin@eudoxus.ai" };

  const auditCount = () =>
    (dedup.getDb().prepare("SELECT COUNT(*) AS n FROM access_audit").get() as { n: number }).n;

  beforeEach(() => {
    delete process.env.OAUTH_ALLOWED_DOMAINS;
    delete process.env.OAUTH_ALLOWED_EMAILS;
    // The self-lockout guard evaluates the saved list, so the caller must already be admitted.
    access.saveAccessEntries([{ kind: "address", value: actor.email, role: "admin" }], "setup@eudoxus.ai");
  });

  it("refuses an address that is not an email and writes nothing", () => {
    const before = auditCount();
    expect(access.addAccessAddress("not-an-address", "user", actor)).toEqual({
      ok: false,
      error: "access-entry-invalid-email",
    });
    expect(access.listAccessEntries().map((e) => e.value)).toEqual([actor.email]);
    expect(auditCount()).toBe(before);
  });

  it("leaves a listed address unchanged with its listed role, even when another role is asked for", () => {
    access.saveAccessEntries(
      [
        { kind: "address", value: actor.email, role: "admin" },
        { kind: "address", value: "ada@eudoxus.ai", role: "user" },
      ],
      "setup@eudoxus.ai",
    );
    const before = auditCount();

    expect(access.addAccessAddress("  Ada@Eudoxus.AI ", "admin", actor)).toEqual({
      ok: true,
      status: "unchanged",
      email: "ada@eudoxus.ai",
      role: "user",
    });
    expect(access.listAccessEntries().find((e) => e.value === "ada@eudoxus.ai")!.role).toBe("user");
    expect(auditCount()).toBe(before);
  });

  it("refuses when the start list already holds the 200-entry cap", () => {
    const entries: { kind: "address"; value: string; role: "user" | "admin" }[] = Array.from(
      { length: 200 },
      (_, i) => ({ kind: "address", value: `user${i}@eudoxus.ai`, role: "user" }),
    );
    entries[0] = { kind: "address", value: actor.email, role: "admin" };
    access.saveAccessEntries(entries, "setup@eudoxus.ai");
    const before = auditCount();

    expect(access.addAccessAddress("new@eudoxus.ai", "user", actor)).toEqual({
      ok: false,
      error: "access-list-full",
    });
    expect(access.listAccessEntries()).toHaveLength(200);
    expect(auditCount()).toBe(before);
  });

  it("answers unchanged for a listed address even when the list is full", () => {
    const entries: { kind: "address"; value: string; role: "user" | "admin" }[] = Array.from(
      { length: 200 },
      (_, i) => ({ kind: "address", value: `user${i}@eudoxus.ai`, role: "user" }),
    );
    entries[0] = { kind: "address", value: actor.email, role: "admin" };
    entries[1] = { kind: "address", value: "ada@eudoxus.ai", role: "user" };
    access.saveAccessEntries(entries, "setup@eudoxus.ai");
    const before = auditCount();

    expect(access.addAccessAddress("ada@eudoxus.ai", "admin", actor)).toEqual({
      ok: true,
      status: "unchanged",
      email: "ada@eudoxus.ai",
      role: "user",
    });
    expect(auditCount()).toBe(before);
  });

  it("reports access-entry-not-saved when a guard refuses the save, leaving the list and audit unchanged", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = auditCount();
      // The stranger is not on the resulting list, so the self-lockout guard refuses the save.
      const stranger = { provider: "google", sub: "google|stranger", email: "stranger@evil.com" };

      expect(access.addAccessAddress("new@eudoxus.ai", "user", stranger)).toEqual({
        ok: false,
        error: "access-entry-not-saved",
      });
      expect(access.listAccessEntries().map((e) => e.value)).toEqual([actor.email]);
      expect(auditCount()).toBe(before);
    } finally {
      warn.mockRestore();
    }
  });

  it("adds a normalized address with one audit row naming the caller", () => {
    const before = auditCount();

    expect(access.addAccessAddress("  New@Eudoxus.AI  ", "user", actor)).toEqual({
      ok: true,
      status: "added",
      email: "new@eudoxus.ai",
      role: "user",
    });
    expect(access.listAccessEntries().map((e) => `${e.value}:${e.role}`)).toEqual([
      `${actor.email}:admin`,
      "new@eudoxus.ai:user",
    ]);
    expect(auditCount()).toBe(before + 1);
    const row = dedup.getDb().prepare("SELECT actor, action FROM access_audit ORDER BY id DESC LIMIT 1").get();
    expect(row).toEqual({ actor: actor.email, action: "save" });
  });

  it("adds an address that only a domain entry covers, giving it the chosen role", () => {
    access.saveAccessEntries(
      [
        { kind: "address", value: actor.email, role: "admin" },
        { kind: "domain", value: "eudoxus.ai", role: "user" },
      ],
      "setup@eudoxus.ai",
    );

    expect(access.addAccessAddress("ada@eudoxus.ai", "admin", actor)).toMatchObject({
      ok: true,
      status: "added",
      email: "ada@eudoxus.ai",
      role: "admin",
    });
    expect(access.listAccessEntries().find((e) => e.value === "ada@eudoxus.ai")!.role).toBe("admin");
  });

  it("stores the whole environment seed plus the new address when the stored list is empty", () => {
    dedup.getDb().prepare("DELETE FROM access_entries").run();
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    process.env.OAUTH_ALLOWED_EMAILS = "seed-admin@eudoxus.ai";
    const seedActor = { provider: "google", sub: "google|seed", email: "seed-admin@eudoxus.ai" };

    expect(access.addAccessAddress("new@other.com", "user", seedActor)).toEqual({
      ok: true,
      status: "added",
      email: "new@other.com",
      role: "user",
    });
    const stored = Object.fromEntries(access.listAccessEntries().map((e) => [`${e.kind}:${e.value}`, e.role]));
    expect(stored).toEqual({
      "domain:eudoxus.ai": "user",
      "address:seed-admin@eudoxus.ai": "admin",
      "address:new@other.com": "user",
    });
  });
});

describe("access_entry_bindings", () => {
  const ada = (provider: string, sub: string) => ({ provider, sub, email: "ada@eudoxus.ai" });
  const adaEntry = () => access.listAccessEntries().find((e) => e.value === "ada@eudoxus.ai")!;

  it("admits an entry bound to google through builddown, and both match after the bind", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    bind("ada@eudoxus.ai", "google", "g-1");

    expect(access.recheckIdentity(ada("builddown", "u-9")).status).toBe("ok");
    bind("ada@eudoxus.ai", "builddown", "u-9");
    expect(access.recheckIdentity(ada("builddown", "u-9")).status).toBe("ok");
    expect(access.recheckIdentity(ada("google", "g-1")).status).toBe("ok");
  });

  it("refuses a second identity for a bound provider, and leaves unbound providers open", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    bind("ada@eudoxus.ai", "google", "g-1");

    expect(access.recheckIdentity(ada("google", "g-2")).status).toBe("denied");
    expect(access.recheckIdentity(ada("microsoft", "m-1")).status).toBe("ok");
  });

  it("loads bindings into the cached allowlist", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    bind("ada@eudoxus.ai", "google", "g-1");
    bind("ada@eudoxus.ai", "builddown", "u-9");
    expect(access.getEffectiveAllowlist()!.entries[0].bindings.map((b) => b.provider)).toEqual(["builddown", "google"]);
  });

  it("migrates a legacy provider/subject once, leaving the columns alone", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    dedup.getDb().prepare("UPDATE access_entries SET provider = 'google', subject = 'g-1' WHERE value = 'ada@eudoxus.ai'").run();

    access.initAccessEntriesTable();
    access.initAccessEntriesTable();

    expect(bindingRows("ada@eudoxus.ai")).toEqual([{ provider: "google", subject: "g-1" }]);
    expect(rawRow("address", "ada@eudoxus.ai")!.provider).toBe("google");
  });

  it("does not resurrect cleared bindings from the legacy columns on the next init", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    dedup.getDb().prepare("UPDATE access_entries SET provider = 'google', subject = 'g-1' WHERE value = 'ada@eudoxus.ai'").run();
    access.initAccessEntriesTable();

    access.clearAccessBindings("ada@eudoxus.ai", null);
    access.initAccessEntriesTable();

    expect(bindingRows("ada@eudoxus.ai")).toEqual([]);
  });

  it("does not migrate an unbound entry", () => {
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    access.initAccessEntriesTable();
    expect(bindingRows("ada@eudoxus.ai")).toEqual([]);
  });

  it("drops an address's bindings when the entry is removed, so a re-add starts unbound", () => {
    const keeper = { kind: "address" as const, value: "keeper@eudoxus.ai", role: "admin" as const };
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "user" }, keeper], null);
    bind("ada@eudoxus.ai", "google", "g-1");
    access.saveAccessEntries([keeper], null);
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "user" }, keeper], null);

    expect(bindingRows("ada@eudoxus.ai")).toEqual([]);
    expect(adaEntry().bindings).toEqual([]);
  });

  it("clears an address's bindings, audits it, and refreshes the cache", () => {
    const keeper = { kind: "address" as const, value: "keeper@eudoxus.ai", role: "admin" as const };
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "user" }, keeper], null);
    bind("ada@eudoxus.ai", "google", "g-1");
    bind("keeper@eudoxus.ai", "google", "k-1");

    expect(access.clearAccessBindings("Ada@Eudoxus.ai", "admin@eudoxus.ai")).toBe(1);

    expect(bindingRows("ada@eudoxus.ai")).toEqual([]);
    expect(bindingRows("keeper@eudoxus.ai")).toHaveLength(1);
    expect(adaEntry().bindings).toEqual([]);
    const row = dedup.getDb().prepare("SELECT actor, action, address FROM access_audit ORDER BY id DESC LIMIT 1").get();
    expect(row).toEqual({ actor: "admin@eudoxus.ai", action: "clear-bindings", address: "ada@eudoxus.ai" });
  });
});

describe("parseAccessEntries", () => {
  const ok = (raw: unknown) => {
    const parsed = access.parseAccessEntries(raw);
    if (!parsed.ok) throw new Error(`expected accept, got: ${parsed.error}`);
    return parsed.entries;
  };
  const rejection = (raw: unknown) => {
    const parsed = access.parseAccessEntries(raw);
    return parsed.ok ? null : parsed.error;
  };

  it("accepts a well-formed list and normalizes each value", () => {
    expect(
      ok([
        { kind: "domain", value: " Eudoxus.AI ", role: "user" },
        { kind: "address", value: "Ada@Eudoxus.ai", role: "admin" },
      ]),
    ).toEqual([
      { kind: "domain", value: "eudoxus.ai", role: "user" },
      { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
    ]);
  });

  it("accepts an empty list — clearing the stored list is a legitimate edit", () => {
    expect(ok([])).toEqual([]);
  });

  it("rejects anything that is not an array of objects", () => {
    expect(rejection(undefined)).toMatch(/must be an array/);
    expect(rejection("eudoxus.ai")).toMatch(/must be an array/);
    expect(rejection([null])).toMatch(/must be an object/);
  });

  it("rejects an unknown kind or role rather than coercing it", () => {
    expect(rejection([{ kind: "wildcard", value: "eudoxus.ai", role: "user" }])).toMatch(/kind must be/);
    expect(rejection([{ kind: "address", value: "ada@eudoxus.ai", role: "owner" }])).toMatch(/role must be/);
  });

  it("rejects a missing or blank value", () => {
    expect(rejection([{ kind: "address", role: "admin" }])).toMatch(/non-empty string/);
    expect(rejection([{ kind: "address", value: "   ", role: "admin" }])).toMatch(/non-empty string/);
  });

  it("rejects an address that is not an address, which would otherwise save and match nobody", () => {
    expect(rejection([{ kind: "address", value: "eudoxus.ai", role: "admin" }])).toMatch(/not an email address/);
    expect(rejection([{ kind: "address", value: "ada@localhost", role: "admin" }])).toMatch(/not an email address/);
  });

  it("rejects a domain that is not a domain, for the same reason", () => {
    expect(rejection([{ kind: "domain", value: "ada@eudoxus.ai", role: "user" }])).toMatch(/not a domain/);
    expect(rejection([{ kind: "domain", value: "localhost", role: "user" }])).toMatch(/not a domain/);
  });

  it("rejects a duplicate, including one that only collides after normalizing", () => {
    expect(
      rejection([
        { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
        { kind: "address", value: "ADA@eudoxus.ai", role: "user" },
      ]),
    ).toMatch(/listed twice/);
  });

  it("allows the same value under both kinds, which are different entries", () => {
    // Nonsensical in practice, but they key differently and neither shadows the other.
    expect(ok([
      { kind: "domain", value: "eudoxus.ai", role: "user" },
      { kind: "address", value: "ada@eudoxus.ai", role: "admin" },
    ])).toHaveLength(2);
  });

  it("bounds the list, since it is scanned on every authenticated request", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      kind: "address" as const,
      value: `user${i}@eudoxus.ai`,
      role: "user" as const,
    }));
    expect(rejection(many)).toMatch(/at most/);
    expect(access.parseAccessEntries(many.slice(0, 200)).ok).toBe(true);
  });
});

describe("matchAccessEntry", () => {
  const entry = (over: Partial<import("../access-entries.js").AccessEntry> = {}) => ({
    kind: "address" as const,
    value: "ada@eudoxus.ai",
    role: "admin" as const,
    bindings: [] as { provider: string; subject: string }[],
    addedAt: 0,
    addedBy: null as string | null,
    ...over,
  });

  const ada = { provider: "google", sub: "google|123", email: "ada@eudoxus.ai" };

  it("prefers an address over a domain, so the more specific grant carries the role", () => {
    const domain = entry({ kind: "domain", value: "eudoxus.ai", role: "user" });
    const address = entry({ value: "ada@eudoxus.ai", role: "admin" });
    expect(access.matchAccessEntry(ada, [domain, address])).toBe(address);
  });

  it("matches an unbound address on the email", () => {
    const address = entry();
    expect(access.matchAccessEntry(ada, [address])).toBe(address);
  });

  it("keeps matching a bound entry after the address changes — a rename does not cost the role", () => {
    const address = entry({ bindings: [{ provider: "google", subject: "google|123" }] });
    const renamed = { provider: "google", sub: "google|123", email: "a.lovelace@eudoxus.ai" };
    expect(access.matchAccessEntry(renamed, [address])).toBe(address);
  });

  it("refuses a bound entry to a different subject, so a reassigned address inherits nothing", () => {
    const domain = entry({ kind: "domain", value: "eudoxus.ai", role: "user" });
    const address = entry({ bindings: [{ provider: "google", subject: "google|123" }], role: "admin" });
    const newHolder = { provider: "google", sub: "google|999", email: "ada@eudoxus.ai" };

    // Falls through to ordinary domain admission rather than inheriting admin.
    expect(access.matchAccessEntry(newHolder, [domain, address])).toBe(domain);
  });

  it("matches a bound entry through a second, unbound provider on the email", () => {
    const address = entry({ bindings: [{ provider: "google", subject: "google|123" }] });
    const viaMicrosoft = { provider: "microsoft", sub: "ms|123", email: "ada@eudoxus.ai" };
    expect(access.matchAccessEntry(viaMicrosoft, [address])).toBe(address);
  });

  it("returns null when nothing matches", () => {
    expect(access.matchAccessEntry({ provider: "google", sub: "x", email: "stranger@evil.com" }, [entry()])).toBeNull();
  });
});

describe("getEffectiveAllowlist", () => {
  beforeEach(() => {
    // An ambient value would otherwise decide these tests — the same leak that makes
    // the step suites fail inside a dev-run container.
    delete process.env.OAUTH_ALLOWED_DOMAINS;
    delete process.env.OAUTH_ALLOWED_EMAILS;
  });

  it("serves the env list while nothing is stored, admitting domains as user and addresses as admin", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "Eudoxus.AI, ";
    process.env.OAUTH_ALLOWED_EMAILS = " cameron@theaboutbox.com ,john@oolidata.ai";

    const effective = access.getEffectiveAllowlist()!;
    expect(effective.source).toBe("env");
    expect(effective.entries).toEqual([
      { kind: "domain", value: "eudoxus.ai", role: "user", bindings: [], addedAt: 0, addedBy: null },
      { kind: "address", value: "cameron@theaboutbox.com", role: "admin", bindings: [], addedAt: 0, addedBy: null },
      { kind: "address", value: "john@oolidata.ai", role: "admin", bindings: [], addedAt: 0, addedBy: null },
    ]);
  });

  it("denies everyone when neither the env nor the stored list has anything", () => {
    const effective = access.getEffectiveAllowlist()!;
    expect(effective.source).toBe("env");
    expect(effective.entries).toEqual([]);
  });

  it("applies a save without a manual refresh, so no caller has to remember one", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    // Warm on the env list first; a cold cache would re-read and pass regardless of the save.
    expect(access.getEffectiveAllowlist()!.source).toBe("env");

    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);

    expect(access.getEffectiveAllowlist()!.source).toBe("db");
  });

  it("hands authority to the stored list once a row exists, ignoring the env from then on", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    access.refreshEffectiveAllowlist();

    const effective = access.getEffectiveAllowlist()!;
    expect(effective.source).toBe("db");
    expect(effective.entries.map((e) => e.value)).toEqual(["ada@eudoxus.ai"]);
  });

  it("falls back to the env list if the stored list ceases to exist", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    access.saveAccessEntries([{ kind: "address", value: "ada@eudoxus.ai", role: "admin" }], null);
    access.refreshEffectiveAllowlist();
    expect(access.getEffectiveAllowlist()!.source).toBe("db");

    // A restored-from-empty volume must fall back rather than lock everyone out.
    dedup.getDb().prepare("DELETE FROM access_entries").run();
    access.refreshEffectiveAllowlist();
    expect(access.getEffectiveAllowlist()!.source).toBe("env");
  });

  it("holds the list in memory, so the per-request check costs no query", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    expect(access.getEffectiveAllowlist()!.source).toBe("env");

    // Inserted behind the module's back: every write it owns refreshes the cache itself, so only
    // a read that re-queries could observe this row.
    dedup
      .getDb()
      .prepare(
        "INSERT INTO access_entries (kind, value, role, provider, subject, added_at, added_by) VALUES ('address', 'ada@eudoxus.ai', 'admin', NULL, NULL, 0, NULL)",
      )
      .run();
    expect(access.getEffectiveAllowlist()!.source).toBe("env");

    access.refreshEffectiveAllowlist();
    expect(access.getEffectiveAllowlist()!.source).toBe("db");
  });

  it("keeps serving the last good list when a read fails", () => {
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(access.getEffectiveAllowlist()!.entries).toHaveLength(1);

    dedup.getDb().exec("DROP TABLE access_entries");
    access.refreshEffectiveAllowlist();

    // Nobody is ejected by a database problem.
    expect(access.getEffectiveAllowlist()!.entries).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("re-reads after one poll interval, so a write from another process lands without a restart", () => {
    vi.useFakeTimers();
    try {
      process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
      expect(access.getEffectiveAllowlist()!.source).toBe("env");

      // Stands in for the recovery command: a write this process cannot be told about, so only
      // the age of the cached list can bring it into effect.
      dedup
        .getDb()
        .prepare(
          "INSERT INTO access_entries (kind, value, role, provider, subject, added_at, added_by) VALUES ('address', 'ada@eudoxus.ai', 'admin', NULL, NULL, 0, NULL)",
        )
        .run();
      expect(access.getEffectiveAllowlist()!.source).toBe("env");

      vi.advanceTimersByTime(60_000);
      expect(access.getEffectiveAllowlist()!.source).toBe("db");
    } finally {
      vi.useRealTimers();
    }
  });

  it("warns once per window while a read keeps failing, not on every request", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
      expect(access.getEffectiveAllowlist()!.entries).toHaveLength(1);
      dedup.getDb().exec("DROP TABLE access_entries");

      vi.advanceTimersByTime(60_000);
      access.getEffectiveAllowlist(); // the window elapsed: one failed read, one warning
      access.getEffectiveAllowlist(); // inside the new window: no read, no warning
      access.getEffectiveAllowlist();

      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns null when a read fails with nothing cached, and recovers on a later call", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    dedup.getDb().exec("DROP TABLE access_entries");
    expect(access.getEffectiveAllowlist()).toBeNull();
    expect(error).toHaveBeenCalled();

    // The next call retries rather than staying disabled until a restart.
    access.initAccessEntriesTable();
    process.env.OAUTH_ALLOWED_DOMAINS = "eudoxus.ai";
    expect(access.getEffectiveAllowlist()!.source).toBe("env");
    error.mockRestore();
  });
});

describe("BuildDown access switch", () => {
  it.each(["builddown", "google", "microsoft", "other"])("checks both off-list states for %s with warm admin admission and a live claim", provider => {
    const identity = { provider, sub: "u-9", email: "ada@example.com" };
    access.saveAccessEntries([{ kind: "address", value: identity.email, role: "admin" }], null);
    access.recordOrgClaimRole(identity, "admin", Date.now() + 60_000);
    const entries = access.listAccessEntries();
    expect(access.recheckIdentity(identity).status).toBe("ok");
    for (let i = 0; i < 2; i++) {
      access.setBuilddownAccess(identity.sub, false);
      expect(access.isBuilddownAccessOff(identity)).toBe(provider === "builddown");
      expect(access.matchAccessEntryOrOrgClaim(identity, entries)?.role ?? null).toBe(provider === "builddown" ? null : "admin");
      expect(access.recheckIdentity(identity).status).toBe(provider === "builddown" ? "denied" : "ok");
      expect(dedup.getDb().prepare("SELECT subject FROM builddown_access_off").all()).toEqual([{ subject: "u-9" }]);
    }
    for (let i = 0; i < 2; i++) {
      access.setBuilddownAccess(identity.sub, true);
      expect(access.isBuilddownAccessOff(identity)).toBe(false);
      expect(access.matchAccessEntryOrOrgClaim(identity, entries)?.role).toBe("admin");
      expect(access.recheckIdentity(identity).status).toBe("ok");
      expect(dedup.getDb().prepare("SELECT subject FROM builddown_access_off").all()).toEqual([]);
    }
  });

  it("overrides claim-only admission and restores it", () => {
    const identity = { provider: "builddown", sub: "claim-only", email: "claim@example.com" };
    access.recordOrgClaimRole(identity, "admin", Date.now() + 60_000);
    access.setBuilddownAccess(identity.sub, false);
    expect(access.matchAccessEntryOrOrgClaim(identity, [])).toBeNull();
    access.setBuilddownAccess(identity.sub, true);
    expect(access.matchAccessEntryOrOrgClaim(identity, [])?.role).toBe("admin");
  });

  it("does no database read for other providers", () => {
    const spy = vi.spyOn(dedup, "getDb").mockImplementation(() => { throw new Error("unexpected database read"); });
    try {
      for (const provider of ["google", "microsoft", "other"]) {
        expect(access.isBuilddownAccessOff({ provider, sub: "u-9" })).toBe(false);
      }
    } finally { spy.mockRestore(); }
  });
});
