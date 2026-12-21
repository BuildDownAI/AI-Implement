import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { dirname } from "path";

const FALLBACK_DB_PATH = "/tmp/ai-implement.sqlite";

/** Where the database lives, and whether creating its directory failed so `/tmp` was used instead. */
export interface DatabasePath {
  path: string;
  configured: string;
  fellBack: boolean;
}

function resolveDbPath(): DatabasePath {
  const configured = process.env.DEDUP_DB_PATH || "/data/dedup.sqlite";
  if (configured === ":memory:") {
    return { path: configured, configured, fellBack: false };
  }
  try {
    mkdirSync(dirname(configured), { recursive: true });
    return { path: configured, configured, fellBack: false };
  } catch (err: any) {
    if (!["EACCES", "ENOENT", "EPERM", "EROFS"].includes(err.code)) throw err;
    console.warn(`[db] Cannot create ${dirname(configured)} (${err.code}), falling back to ${FALLBACK_DB_PATH}`);
    return { path: FALLBACK_DB_PATH, configured, fellBack: true };
  }
}

let resolvedPath: DatabasePath | null = null;

/** Resolved on first use, so a process that imports this module and never opens the database creates nothing. */
function dbPath(): DatabasePath {
  resolvedPath ??= resolveDbPath();
  return resolvedPath;
}

export function getDatabasePath(): DatabasePath {
  return { ...dbPath() };
}

let db: Database.Database | null = null;
let readOnly = false;

/** Opens the database read-only from here on, with no migrations, and never creates it: for a command run beside the orchestrator. */
export function useReadOnlyDb(): void {
  if (db) throw new Error("useReadOnlyDb() must run before the database is opened");
  readOnly = true;
}

/**
 * Replaces the active SQLite handle for tests without resetting the ESM module registry.
 * Passing `null` clears the handle so the next `getDb()` opens `nextPath` (or re-resolves
 * `DEDUP_DB_PATH` when `nextPath` is omitted) and runs schema initialization.
 */
export function setTestDb(nextDb: Database.Database | null, nextPath?: string): void {
  if (db) {
    db.close();
    db = null;
  }
  readOnly = false;
  resolvedPath = nextPath !== undefined ? { path: nextPath, configured: nextPath, fellBack: false } : null;
  db = nextDb;
}

function ensureDispatchedColumns(): void {
  if (!db) return;
  const info = db.prepare("PRAGMA table_info(dispatched)").all() as Array<{ name: string }>;
  const names = new Set(info.map((c) => c.name));
  if (!names.has("issue_identifier")) {
    db.exec("ALTER TABLE dispatched ADD COLUMN issue_identifier TEXT");
  }
  if (!names.has("issue_title")) {
    db.exec("ALTER TABLE dispatched ADD COLUMN issue_title TEXT");
  }
  if (!names.has("team_key")) {
    db.exec("ALTER TABLE dispatched ADD COLUMN team_key TEXT");
  }
}

/**
 * AII-2029: `action_key` names one record of one destroy (the reaper keys it by its sweep and the machine),
 * so a record step that runs again after its write adds no second row. Other writers leave it NULL, which never conflicts.
 */
function ensureReaperActionKey(): void {
  if (!db) return;
  const names = new Set((db.prepare("PRAGMA table_info(reaper_actions)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!names.has("action_key")) db.exec("ALTER TABLE reaper_actions ADD COLUMN action_key TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_reaper_action_key ON reaper_actions(action_key)");
}

function ensureAdminSessionColumns(): void {
  if (!db) return;
  const info = db.prepare("PRAGMA table_info(admin_sessions)").all() as Array<{ name: string }>;
  const names = new Set(info.map((c) => c.name));

  // SSO sessions carry the signed-in user's identity; access-code sessions leave these NULL.
  if (!names.has("email")) db.exec("ALTER TABLE admin_sessions ADD COLUMN email TEXT");
  if (!names.has("sub")) db.exec("ALTER TABLE admin_sessions ADD COLUMN sub TEXT");
  if (!names.has("provider")) db.exec("ALTER TABLE admin_sessions ADD COLUMN provider TEXT");
  if (!names.has("name")) db.exec("ALTER TABLE admin_sessions ADD COLUMN name TEXT");
  // A session minted from a one-time sign-in link (AII-2536) is read-only on the Access page.
  // Additive with a default, so rows written before the column read as an ordinary session.
  if (!names.has("sign_in_link")) db.exec("ALTER TABLE admin_sessions ADD COLUMN sign_in_link INTEGER NOT NULL DEFAULT 0");
}

/** AII-792: the source event identity a webhook-intake caller supplies to
 *  `acceptReviewFixWebhookEvent` (review-fix-queue.ts) — the GitHub delivery id when
 *  present, else a synthesized hash. NULL for the pre-existing internal producers
 *  (open_pr, lease_rejected) that never carry one, so the partial unique index below
 *  never conflicts across them. */
function ensureReviewFixEventsColumns(): void {
  if (!db) return;
  const info = db.prepare("PRAGMA table_info(review_fix_events)").all() as Array<{ name: string }>;
  const names = new Set(info.map((c) => c.name));
  if (!names.has("source_event_id")) {
    db.exec("ALTER TABLE review_fix_events ADD COLUMN source_event_id TEXT");
  }
}

function ensureReviewFixAttemptsColumns(): void {
  if (!db) return;
  const info = db.prepare("PRAGMA table_info(review_fix_attempts)").all() as Array<{ name: string }>;
  const names = new Set(info.map((c) => c.name));
  if (!names.has("execution_backend")) {
    db.exec("ALTER TABLE review_fix_attempts ADD COLUMN execution_backend TEXT NOT NULL DEFAULT 'github-actions'");
  }
  if (!names.has("execution_ref")) {
    db.exec("ALTER TABLE review_fix_attempts ADD COLUMN execution_ref TEXT");
  }
}

function createRunnerTokensTable(): void {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_tokens (
      dispatch_id      TEXT NOT NULL,
      audience         TEXT NOT NULL DEFAULT 'result',
      issue_id         TEXT NOT NULL,
      phase            TEXT NOT NULL,
      expires_at       INTEGER NOT NULL,
      consumed_at      INTEGER,
      mapping_team_key TEXT NOT NULL,
      PRIMARY KEY (dispatch_id, audience)
    )
  `);
}

function ensureRunnerTokensTable(): void {
  if (!db) return;

  const info = db.prepare("PRAGMA table_info(runner_tokens)").all() as Array<{
    name: string;
    pk: number;
  }>;
  const names = new Set(info.map((c) => c.name));
  if (info.length > 0 && !names.has("mapping_team_key")) {
    console.warn("[db] runner_tokens table is missing mapping_team_key column — dropping and recreating (outstanding tokens will be invalidated)");
    db.exec("DROP TABLE runner_tokens");
    createRunnerTokensTable();
    return;
  }

  if (info.length === 0) {
    createRunnerTokensTable();
    return;
  }

  const hasAudience = names.has("audience");
  const dispatchIdPkOnly =
    info.find((c) => c.name === "dispatch_id")?.pk === 1 &&
    info.find((c) => c.name === "audience")?.pk !== 2;

  if (!hasAudience || dispatchIdPkOnly) {
    db.exec(`
      CREATE TABLE runner_tokens_new (
        dispatch_id      TEXT NOT NULL,
        audience         TEXT NOT NULL DEFAULT 'result',
        issue_id         TEXT NOT NULL,
        phase            TEXT NOT NULL,
        expires_at       INTEGER NOT NULL,
        consumed_at      INTEGER,
        mapping_team_key TEXT NOT NULL,
        PRIMARY KEY (dispatch_id, audience)
      )
    `);
    const audienceExpr = hasAudience ? "audience" : "'result'";
    db.exec(`
      INSERT OR REPLACE INTO runner_tokens_new
        (dispatch_id, audience, issue_id, phase, expires_at, consumed_at, mapping_team_key)
      SELECT dispatch_id, ${audienceExpr}, issue_id, phase, expires_at, consumed_at, mapping_team_key
      FROM runner_tokens
    `);
    db.exec("DROP TABLE runner_tokens");
    db.exec("ALTER TABLE runner_tokens_new RENAME TO runner_tokens");
  }
  createRunnerTokensTable();
}

// CHECK constraints cannot be altered in place. Each table upgrades independently and atomically.
function ensureOpenRouterTable(createSql: string, table: string, columns: string, objectSql: string): void {
  if (!db) return;
  const connection = db;
  connection.exec(createSql);
  const stored = connection.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string };
  if (!stored.sql.includes("openrouter")) {
    connection.transaction(() => {
      connection.exec(createSql.replace(`IF NOT EXISTS ${table}`, `${table}_new`));
      connection.exec(`INSERT INTO ${table}_new (${columns}) SELECT ${columns} FROM ${table}`);
      // SQLite validates other tables' triggers during RENAME. Preserve the prune trigger,
      // whose DELETE references attribution, while that table is temporarily absent.
      const pruneTrigger = table === "model_invocation_attribution"
        ? connection.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_dispatch_log_pruned'")
          .get() as { sql: string } | undefined
        : undefined;
      if (pruneTrigger) connection.exec("DROP TRIGGER trg_dispatch_log_pruned");
      connection.exec(`DROP TABLE ${table}`);
      connection.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
      connection.exec(objectSql);
      if (pruneTrigger) connection.exec(pruneTrigger.sql);
    })();
  } else {
    connection.exec(objectSql);
  }
}

function createAgentConfigurationTables(): void {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_account_profiles (
      profile_id TEXT PRIMARY KEY,
      current_profile_revision INTEGER NOT NULL CHECK (current_profile_revision > 0),
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (status IN ('active', 'disabled', 'archived'))
    )
  `);
  const immutableProfileTriggerSql = `CREATE TRIGGER IF NOT EXISTS trg_model_account_profile_revisions_immutable
    BEFORE UPDATE ON model_account_profile_revisions
    BEGIN SELECT RAISE(ABORT, 'model account profile revisions are immutable'); END`;
  ensureOpenRouterTable(
    `
    CREATE TABLE IF NOT EXISTS model_account_profile_revisions (
      profile_id TEXT NOT NULL,
      profile_revision INTEGER NOT NULL CHECK (profile_revision > 0),
      agent TEXT NOT NULL,
      provider TEXT NOT NULL,
      auth_mode TEXT NOT NULL,
      display_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (profile_id, profile_revision),
      CHECK (agent IN ('claude', 'codex')),
      CHECK (provider IN ('anthropic', 'bedrock', 'openai', 'openrouter')),
      CHECK (auth_mode IN ('anthropic-api-key', 'claude-subscription', 'bedrock', 'openai-api-key', 'codex-subscription', 'openrouter-api-key'))
    )
  `,
    "model_account_profile_revisions",
    "profile_id, profile_revision, agent, provider, auth_mode, display_name, created_at, metadata_json",
    immutableProfileTriggerSql,
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_agent_config_revisions (
      config_revision_id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version = 1),
      revision INTEGER NOT NULL CHECK (revision > 0),
      config_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      supersedes_revision_id TEXT,
      CHECK (scope_kind IN ('orchestrator', 'project'))
    )
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_stage_agent_config_revisions_scope
    ON stage_agent_config_revisions(scope_kind, scope_key, revision)`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_agent_config_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL UNIQUE,
      project_key TEXT NOT NULL,
      resolved_config_json TEXT NOT NULL,
      source_map_json TEXT NOT NULL,
      config_revision_ids_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_run_agent_config_snapshots_immutable
    BEFORE UPDATE ON run_agent_config_snapshots
    BEGIN SELECT RAISE(ABORT, 'run agent config snapshots are immutable'); END`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_profile_reservations (
      reservation_id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      owner_generation INTEGER NOT NULL CHECK (owner_generation > 0),
      owner_kind TEXT NOT NULL,
      recovery_status TEXT NOT NULL DEFAULT 'reserved',
      reserved_at INTEGER NOT NULL,
      heartbeat_at INTEGER,
      released_at INTEGER,
      release_reason TEXT,
      CHECK (recovery_status IN ('reserved', 'held', 'recovering', 'released', 'failed')),
      CHECK (released_at IS NULL OR recovery_status IN ('released', 'failed'))
    )
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_model_profile_reservations_active_profile
    ON model_profile_reservations(profile_id) WHERE released_at IS NULL`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_model_profile_reservations_dispatch_profile
    ON model_profile_reservations(dispatch_id, profile_id)`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_model_profile_reservations_generation_fence
    BEFORE INSERT ON model_profile_reservations
    WHEN NEW.owner_generation <= COALESCE((SELECT MAX(owner_generation) FROM model_profile_reservations WHERE profile_id = NEW.profile_id), 0)
    BEGIN SELECT RAISE(ABORT, 'model profile reservation generation must increase'); END`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_session_generations (
      profile_id TEXT NOT NULL,
      owner_generation INTEGER NOT NULL CHECK (owner_generation > 0),
      checkpoint_sequence INTEGER NOT NULL CHECK (checkpoint_sequence >= 0),
      encrypted_session_state BLOB NOT NULL,
      encryption_key_id TEXT NOT NULL,
      nonce BLOB NOT NULL,
      auth_tag BLOB NOT NULL,
      checkpointed_at INTEGER NOT NULL,
      valid_until_at INTEGER,
      state_status TEXT NOT NULL DEFAULT 'checkpointed',
      PRIMARY KEY (profile_id, owner_generation, checkpoint_sequence),
      CHECK (state_status IN ('checkpointed', 'held', 'expired', 'revoked'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS model_protected_secrets (
      secret_ref TEXT PRIMARY KEY,
      ciphertext BLOB NOT NULL,
      nonce BLOB NOT NULL,
      auth_tag BLOB NOT NULL,
      encryption_key_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_credential_grants (
      grant_id TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      backend TEXT NOT NULL,
      audience TEXT NOT NULL,
      bearer_hash TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      revoked_at INTEGER
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_credential_grant_profiles (
      grant_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      profile_revision INTEGER NOT NULL CHECK (profile_revision > 0),
      owner_generation INTEGER CHECK (owner_generation IS NULL OR owner_generation > 0),
      PRIMARY KEY (grant_id, stage, profile_id),
      CHECK (stage IN ('planning', 'implementation', 'review'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_model_credential_grants_dispatch
    ON model_credential_grants(dispatch_id)`);
  const invocationDispatchIndexSql = `CREATE INDEX IF NOT EXISTS idx_model_invocation_attribution_dispatch
    ON model_invocation_attribution(dispatch_id, stage)`;
  ensureOpenRouterTable(
    `
    CREATE TABLE IF NOT EXISTS model_invocation_attribution (
      invocation_id TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      profile_revision INTEGER NOT NULL CHECK (profile_revision > 0),
      agent TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      auth_mode TEXT NOT NULL,
      config_revision_id TEXT,
      snapshot_id TEXT,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      usage_json TEXT NOT NULL DEFAULT '{}',
      CHECK (stage IN ('planning', 'implementation', 'review')),
      CHECK (agent IN ('claude', 'codex')),
      CHECK (provider IN ('anthropic', 'bedrock', 'openai', 'openrouter')),
      CHECK (status IN ('started', 'succeeded', 'failed', 'timed_out', 'cancelled'))
    )
  `,
    "model_invocation_attribution",
    "invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, config_revision_id, snapshot_id, status, started_at, completed_at, usage_json",
    invocationDispatchIndexSql,
  );
  // What the runner reported about one job beyond the single attribution (AII-1562, AII-1566): the SHAs it
  // pushed, oldest first, as a JSON array (null = not reported, '[]' = nothing pushed), and whether its
  // `invocations` list arrived whole (1 only when the result carried the list and none was dropped or unstored).
  db.exec(`
    CREATE TABLE IF NOT EXISTS dispatch_job_report (
      dispatch_id TEXT PRIMARY KEY,
      pushed_shas_json TEXT,
      invocations_complete INTEGER NOT NULL DEFAULT 0 CHECK (invocations_complete IN (0, 1)),
      recorded_at INTEGER NOT NULL
    )
  `);
  // The newest (changed_at, jid) of any finished job the prune deleted (AII-1566); one row, never moves back.
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_accounting_pruned (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      changed_at INTEGER NOT NULL,
      jid TEXT NOT NULL
    )
  `);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_model_profile_reservations_owner_immutable
    BEFORE UPDATE OF profile_id, dispatch_id, owner_generation, owner_kind ON model_profile_reservations
    WHEN NEW.profile_id <> OLD.profile_id
      OR NEW.dispatch_id <> OLD.dispatch_id
      OR NEW.owner_generation <> OLD.owner_generation
      OR NEW.owner_kind <> OLD.owner_kind
    BEGIN SELECT RAISE(ABORT, 'model profile reservation owner identity is immutable'); END`);
}

export function getDb(): Database.Database {
  if (!db && readOnly) {
    // A read-only open never creates the file, so a wrong path throws here instead of creating an empty database there.
    try {
      db = new Database(dbPath().path, { readonly: true });
    } catch (err) {
      throw new Error(`Cannot open the database at ${dbPath().path} read-only (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  if (!db) {
    const targetPath = dbPath().path;
    db = new Database(targetPath);
    if (targetPath !== ":memory:") {
      db.pragma("journal_mode = WAL");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatched (
        issue_id TEXT PRIMARY KEY,
        dispatched_at INTEGER NOT NULL
      )
    `);
    ensureDispatchedColumns();
    // runner_tokens migration:
    // The fork's pre-reset schema had columns provider_id + issue_json instead of
    // mapping_team_key. If we detect that old shape, drop and recreate.
    // The callback architecture also now supports multiple scoped tokens per
    // dispatch id, keyed by audience.
    ensureRunnerTokensTable();
    db.exec(`CREATE INDEX IF NOT EXISTS idx_runner_tokens_issue ON runner_tokens(issue_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_runner_tokens_expires ON runner_tokens(expires_at)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        finding_key TEXT NOT NULL,
        source TEXT NOT NULL,
        severity TEXT NOT NULL,
        body TEXT NOT NULL,
        path TEXT,
        line INTEGER,
        url TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        revision INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        resolved_at INTEGER,
        UNIQUE (repo, pr_number, finding_key)
      )
    `);
    // Existing finding identities and history remain untouched. SQLite fills
    // the new version field as 1 for old rows without a rewrite or backfill.
    const findingColumns = new Set((db.prepare("PRAGMA table_info(review_findings)").all() as Array<{ name: string }>)
      .map((column) => column.name));
    if (!findingColumns.has("disposition")) {
      db.exec("ALTER TABLE review_findings ADD COLUMN disposition TEXT");
    }
    if (!findingColumns.has("revision")) {
      db.exec("ALTER TABLE review_findings ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_findings_open ON review_findings(repo, pr_number, status)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS internal_review_finding_reports (
        dispatch_id TEXT NOT NULL,
        finding_id INTEGER NOT NULL REFERENCES review_findings(id),
        revision INTEGER NOT NULL,
        PRIMARY KEY (dispatch_id, finding_id)
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL,
        issue_identifier TEXT,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        UNIQUE (repo, pr_number)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_queue_status ON review_fix_queue(status, created_at)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        queue_id INTEGER NOT NULL,
        issue_id TEXT NOT NULL,
        issue_identifier TEXT,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        reason TEXT NOT NULL,
        source_url TEXT,
        actor TEXT,
        finding_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      )
    `);
    ensureReviewFixEventsColumns();
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_events_queue ON review_fix_events(queue_id, created_at)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_events_pr ON review_fix_events(repo, pr_number, created_at)`);
    // A webhook-intake source event is accepted at most once per repo: a second
    // insert attempt for the same (repo, source_event_id) is exactly the "duplicate
    // delivery" case acceptReviewFixWebhookEvent checks for before it ever reaches
    // this INSERT. NULL source_event_id (the legacy open_pr/lease_rejected producers)
    // is excluded from the index, since SQLite would otherwise treat repeated NULLs
    // as distinct anyway — the WHERE clause just makes that explicit.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_review_fix_events_source_event
      ON review_fix_events(repo, source_event_id) WHERE source_event_id IS NOT NULL`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        queue_id INTEGER NOT NULL,
        dispatch_id TEXT NOT NULL UNIQUE,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        finding_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_dispatches_pr ON review_fix_dispatches(repo, pr_number, created_at)`);
    // AII-771: additive admission ledger. Consumers and cutover follow in AII-775;
    // old dispatch history is deliberately not backfilled into active occupancy.
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_admissions (
        dispatch_id TEXT PRIMARY KEY,
        mapping_key TEXT NOT NULL,
        issue_scope TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        installation_id TEXT,
        repository TEXT,
        pr_number INTEGER,
        lifecycle_owner TEXT NOT NULL,
        phase TEXT NOT NULL,
        backend TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        released_at INTEGER,
        release_reason TEXT,
        execution_id TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        CHECK (pr_number IS NULL OR (installation_id IS NOT NULL AND repository IS NOT NULL))
      )
    `);
    // AII-775 review fix: a released dispatch_id can be reacquired by a new
    // owner-equivalent reservation (e.g. two "legacy" holders), so matching
    // release() on (dispatch_id, lifecycle_owner) alone lets a delayed release
    // from the first holder clear its replacement. generation disambiguates
    // successive reservations under the same dispatch_id.
    const dispatchAdmissionColumns = new Set(
      (db.prepare("PRAGMA table_info(dispatch_admissions)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dispatchAdmissionColumns.has("generation")) {
      db.exec("ALTER TABLE dispatch_admissions ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_admissions_active_issue
      ON dispatch_admissions(issue_scope, issue_id)
      WHERE released_at IS NULL AND pr_number IS NULL`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_admissions_active_pr
      ON dispatch_admissions(installation_id, repository, pr_number)
      WHERE released_at IS NULL AND pr_number IS NOT NULL`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_dispatch_admissions_active_mapping
      ON dispatch_admissions(mapping_key) WHERE released_at IS NULL`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_budget_entries (
        dispatch_id TEXT PRIMARY KEY,
        repository TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        request_kind TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_dispatch_budget_entries_pr_window
      ON dispatch_budget_entries(repository, pr_number, created_at)`);
    createAgentConfigurationTables();
    // AII-774: immutable attempt snapshots and authenticated event inbox. No
    // consumer is wired here; accepted deliveries retain identity tombstones.
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_attempts (
        attempt_id TEXT PRIMARY KEY,
        dispatch_id TEXT NOT NULL UNIQUE,
        mapping_key TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        repository TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        issue_scope TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL,
        authority_revoked_at INTEGER,
        github_run_id INTEGER,
        github_run_attempt INTEGER,
        execution_backend TEXT NOT NULL DEFAULT 'github-actions',
        execution_ref TEXT,
        task_snapshot_json TEXT NOT NULL,
        finding_versions_json TEXT NOT NULL,
        accepted_result_json TEXT,
        accepted_result_hash TEXT,
        result_conflict_at INTEGER,
        terminal_outcome_json TEXT,
        completed_at INTEGER,
        changed_at INTEGER,
        CHECK ((github_run_id IS NULL) = (github_run_attempt IS NULL)),
        CHECK ((accepted_result_json IS NULL) = (accepted_result_hash IS NULL))
      )
    `);
    ensureReviewFixAttemptsColumns();
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_attempts_pr_history
      ON review_fix_attempts(installation_id, repository, pr_number, created_at)`);
    // AII-1566: when a record the control plane reads last changed (epoch ms, set by SQLite).
    const fixCols = db.prepare("PRAGMA table_info(review_fix_attempts)").all() as Array<{ name: string }>;
    if (!fixCols.some((c) => c.name === "changed_at")) {
      db.exec("ALTER TABLE review_fix_attempts ADD COLUMN changed_at INTEGER");
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_attempts_changed_at
      AFTER UPDATE OF state, terminal_outcome_json, completed_at ON review_fix_attempts
      BEGIN UPDATE review_fix_attempts SET changed_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE attempt_id = NEW.attempt_id; END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_attempt_owner_immutable
      BEFORE UPDATE OF owner ON review_fix_attempts
      WHEN NEW.owner <> OLD.owner
      BEGIN SELECT RAISE(ABORT, 'review-fix attempt owner is immutable'); END`);
    // The `review_fix_inbox` table (AII-781) is no longer created or read: review-fix events go
    // straight to Restate ingress (AII-1187, ADR 031). An existing table is left in place, rows
    // and all, for history; nothing drops it.
    // AII-779: retain bounded redacted activity independently from completed
    // cycle evidence. The byte tally is updated only after a new event insert,
    // so replayed identities cannot consume the allowance again.
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_activity_streams (
        attempt_id TEXT PRIMARY KEY,
        accepted_bytes INTEGER NOT NULL DEFAULT 0
          CHECK (accepted_bytes BETWEEN 0 AND 10485760),
        limit_reached_at INTEGER,
        truncated_at INTEGER,
        conflict_at INTEGER
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_activity_producers (
        attempt_id TEXT NOT NULL,
        producer_id TEXT NOT NULL,
        highest_contiguous_sequence INTEGER NOT NULL DEFAULT -1,
        final_sequence INTEGER,
        gap_detected_at INTEGER,
        limit_reached_at INTEGER,
        conflict_at INTEGER,
        PRIMARY KEY (attempt_id, producer_id),
        CHECK (highest_contiguous_sequence >= -1),
        CHECK (final_sequence IS NULL OR final_sequence >= 0)
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_activity (
        attempt_id TEXT NOT NULL,
        producer_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 0),
        payload_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        cycle INTEGER NOT NULL CHECK (cycle > 0),
        occurred_at INTEGER NOT NULL,
        redacted_payload_json TEXT NOT NULL,
        byte_count INTEGER NOT NULL
          CHECK (byte_count = length(CAST(redacted_payload_json AS BLOB))
            AND byte_count BETWEEN 0 AND 16384),
        PRIMARY KEY (attempt_id, producer_id, sequence)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_review_fix_activity_cycle
      ON review_fix_activity(attempt_id, cycle, occurred_at)`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_activity_conflicting_replay
      BEFORE INSERT ON review_fix_activity
      WHEN EXISTS (
        SELECT 1 FROM review_fix_activity AS existing
        WHERE existing.attempt_id = NEW.attempt_id
          AND existing.producer_id = NEW.producer_id
          AND existing.sequence = NEW.sequence
          AND (existing.payload_hash <> NEW.payload_hash
            OR existing.kind <> NEW.kind OR existing.cycle <> NEW.cycle
            OR existing.occurred_at <> NEW.occurred_at
            OR existing.redacted_payload_json <> NEW.redacted_payload_json
            OR existing.byte_count <> NEW.byte_count)
      )
      BEGIN SELECT RAISE(ABORT, 'conflicting review-fix activity replay'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_activity_immutable
      BEFORE UPDATE ON review_fix_activity
      BEGIN SELECT RAISE(ABORT, 'review-fix activity is immutable'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_activity_bytes_monotonic
      BEFORE UPDATE OF accepted_bytes ON review_fix_activity_streams
      WHEN NEW.accepted_bytes < OLD.accepted_bytes
      BEGIN SELECT RAISE(ABORT, 'review-fix activity byte count cannot decrease'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_activity_count_bytes
      AFTER INSERT ON review_fix_activity
      BEGIN
        INSERT OR IGNORE INTO review_fix_activity_streams (attempt_id)
          VALUES (NEW.attempt_id);
        UPDATE review_fix_activity_streams
          SET accepted_bytes = accepted_bytes + NEW.byte_count
          WHERE attempt_id = NEW.attempt_id;
      END`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_fix_cycles (
        attempt_id TEXT NOT NULL,
        cycle INTEGER NOT NULL CHECK (cycle > 0),
        summary_id TEXT NOT NULL UNIQUE,
        summary_hash TEXT NOT NULL,
        input_commit TEXT,
        output_commit TEXT,
        dispositions_json TEXT NOT NULL,
        tests_json TEXT NOT NULL,
        verdict TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        PRIMARY KEY (attempt_id, cycle)
      )
    `);
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_review_fix_cycle_identity_immutable
      BEFORE UPDATE OF summary_id ON review_fix_cycles
      WHEN NEW.summary_id <> OLD.summary_id
      BEGIN SELECT RAISE(ABORT, 'review-fix cycle identity is immutable'); END`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS comment_gapfill_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        comment_id INTEGER NOT NULL UNIQUE,
        commenter TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        processed_at INTEGER
      )
    `);
    const gapfillColumns = new Set((db.prepare("PRAGMA table_info(comment_gapfill_queue)").all() as Array<{ name: string }>).map(c => c.name));
    if (!gapfillColumns.has("refusal_count")) db.exec("ALTER TABLE comment_gapfill_queue ADD COLUMN refusal_count INTEGER NOT NULL DEFAULT 0");
    if (!gapfillColumns.has("last_refusal_reason")) db.exec("ALTER TABLE comment_gapfill_queue ADD COLUMN last_refusal_reason TEXT");
    if (!gapfillColumns.has("last_refusal_dispatch_id")) db.exec("ALTER TABLE comment_gapfill_queue ADD COLUMN last_refusal_dispatch_id TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS comment_gapfill_refusals (
      queue_item_id INTEGER NOT NULL, dispatch_id TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY (queue_item_id, dispatch_id)
    )`);
    // Preserve the replay decision available from pre-ledger databases.
    db.exec(`INSERT OR IGNORE INTO comment_gapfill_refusals
      SELECT id, last_refusal_dispatch_id, last_refusal_reason FROM comment_gapfill_queue
      WHERE last_refusal_dispatch_id IS NOT NULL AND last_refusal_reason IS NOT NULL`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_comment_gapfill_queue_status ON comment_gapfill_queue(status, created_at)`);
    // PR #202 review (minor): countConflictAttempts / hasPendingConflictResolution /
    // markCommentGapfillRunTerminal all filter by repo+PR — give them an index.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_comment_gapfill_queue_pr ON comment_gapfill_queue(owner, repo, pr_number)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        result_json TEXT,
        error_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_workflow_sync_queue_status ON workflow_sync_queue(status, created_at)`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `);
    ensureAdminSessionColumns();
    db.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").run(Date.now());
    // AII-2536: one-time codes for an admin sign-in link. Only the SHA-256 hash is stored;
    // a row is consumed (deleted) on redemption, and expired rows are swept at boot and on create.
    db.exec(`
      CREATE TABLE IF NOT EXISTS admin_sign_in_links (
        code_hash  TEXT PRIMARY KEY,
        email      TEXT NOT NULL,
        sub        TEXT NOT NULL,
        provider   TEXT NOT NULL,
        name       TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    db.prepare("DELETE FROM admin_sign_in_links WHERE expires_at < ?").run(Date.now());
    db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_transactions (
        state         TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        nonce         TEXT NOT NULL,
        redirect_to   TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL
      )
    `);
    db.prepare("DELETE FROM oauth_transactions WHERE expires_at < ?").run(Date.now());
    db.exec(`
      CREATE TABLE IF NOT EXISTS reaper_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        rule_matched TEXT NOT NULL,
        machine_id TEXT NOT NULL,
        tenant_id TEXT,
        issue_identifier TEXT,
        age_seconds INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_reaper_created_at ON reaper_actions(created_at)
    `);
    ensureReaperActionKey();
    db.exec(`
      CREATE TABLE IF NOT EXISTS chatgpt_pairing_codes (
        code_hash  TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at    INTEGER,
        created_at INTEGER NOT NULL
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_chatgpt_pairing_profile ON chatgpt_pairing_codes(profile_id, used_at)`);
  }
  return db;
}

export function isAlreadyDispatched(issueId: string): boolean {
  const row = getDb()
    .prepare("SELECT 1 FROM dispatched WHERE issue_id = ?")
    .get(issueId);
  return row !== undefined;
}

export function markDispatched(
  issueId: string,
  teamKey: string,
  issueIdentifier?: string,
  issueTitle?: string,
): void {
  getDb()
    .prepare(
      "INSERT OR REPLACE INTO dispatched (issue_id, dispatched_at, issue_identifier, issue_title, team_key) VALUES (?, ?, ?, ?, ?)",
    )
    .run(issueId, Date.now(), issueIdentifier ?? null, issueTitle ?? null, teamKey);
}

export interface DedupEntry {
  issueId: string;
  dispatchedAt: number;
  issueIdentifier: string | null;
  issueTitle: string | null;
}

export function listDispatched(): DedupEntry[] {
  const rows = getDb()
    .prepare(
      "SELECT issue_id, dispatched_at, issue_identifier, issue_title FROM dispatched ORDER BY dispatched_at DESC",
    )
    .all() as Array<{
      issue_id: string;
      dispatched_at: number;
      issue_identifier: string | null;
      issue_title: string | null;
    }>;

  return rows.map((row) => ({
    issueId: row.issue_id,
    dispatchedAt: row.dispatched_at,
    issueIdentifier: row.issue_identifier ?? null,
    issueTitle: row.issue_title ?? null,
  }));
}

export function getDispatchedIds(): string[] {
  return (
    getDb()
      .prepare("SELECT issue_id FROM dispatched")
      .all() as Array<{ issue_id: string }>
  ).map((row) => row.issue_id);
}

export function getDispatchedRows(): Array<{ issueId: string; teamKey: string | null }> {
  return (
    getDb()
      .prepare("SELECT issue_id, team_key FROM dispatched")
      .all() as Array<{ issue_id: string; team_key: string | null }>
  ).map((row) => ({ issueId: row.issue_id, teamKey: row.team_key ?? null }));
}

export function deleteDispatched(issueId: string): boolean {
  const result = getDb()
    .prepare("DELETE FROM dispatched WHERE issue_id = ?")
    .run(issueId);
  return result.changes > 0;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

// ---------- Reaper actions ----------

export interface ReaperAction {
  id: number;
  createdAt: number;
  ruleMatched: string;
  machineId: string;
  tenantId: string | null;
  issueIdentifier: string | null;
  ageSeconds: number | null;
  dryRun: boolean;
}

export interface ReaperSummary {
  total24h: number;
  byRule: Record<string, number>;
}

/**
 * Writes one `reaper_actions` row, at `createdAt` when given (else now). A row with an `actionKey` is written once:
 * a second write with the same key changes nothing.
 */
export function recordReaperAction(
  action: Omit<ReaperAction, "id" | "createdAt"> & { createdAt?: number; actionKey?: string },
): void {
  getDb()
    .prepare(
      "INSERT INTO reaper_actions (created_at, rule_matched, machine_id, tenant_id, issue_identifier, age_seconds, dry_run, action_key)"
        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (action_key) DO NOTHING",
    )
    .run(
      action.createdAt ?? Date.now(),
      action.ruleMatched,
      action.machineId,
      action.tenantId ?? null,
      action.issueIdentifier ?? null,
      action.ageSeconds ?? null,
      action.dryRun ? 1 : 0,
      action.actionKey ?? null,
    );
}

export function getReaperSummary(): ReaperSummary {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const rows = getDb()
    .prepare(
      "SELECT rule_matched, COUNT(*) as cnt FROM reaper_actions WHERE created_at >= ? AND dry_run = 0 GROUP BY rule_matched",
    )
    .all(since) as Array<{ rule_matched: string; cnt: number }>;

  const byRule: Record<string, number> = {};
  let total24h = 0;
  for (const row of rows) {
    byRule[row.rule_matched] = row.cnt;
    total24h += row.cnt;
  }
  return { total24h, byRule };
}

export function listReaperActions(limit = 20): ReaperAction[] {
  const rows = getDb()
    .prepare(
      "SELECT id, created_at, rule_matched, machine_id, tenant_id, issue_identifier, age_seconds, dry_run FROM reaper_actions ORDER BY created_at DESC LIMIT ?",
    )
    .all(limit) as Array<{
      id: number;
      created_at: number;
      rule_matched: string;
      machine_id: string;
      tenant_id: string | null;
      issue_identifier: string | null;
      age_seconds: number | null;
      dry_run: number;
    }>;

  return rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    ruleMatched: row.rule_matched,
    machineId: row.machine_id,
    tenantId: row.tenant_id,
    issueIdentifier: row.issue_identifier,
    ageSeconds: row.age_seconds,
    dryRun: row.dry_run === 1,
  }));
}
