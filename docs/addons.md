# Add-ons

An add-on is a feature that runs inside the orchestrator from a folder of its own under `src/addons/`. Deleting the folder removes the add-on's code and leaves the orchestrator building, starting and passing its tests. Its row in the add-on record, and what it owns, stay until it is uninstalled. The first planned add-on is the release pipeline. The loader (`loadAddons`, `src/addon-loader.ts`) finds each add-on by its folder, reads its manifest, and checks that it was built for this orchestrator's major version, and an add-on that is broken or hangs fails alone. At startup, the orchestrator loads the add-ons and records each one that loads, in the add-on record (`src/addon-record.ts`). An add-on can declare tools in its manifest ([Tools](#tools)), which the orchestrator serves through both tool doors. Later changes let it contribute Restate services, tables and admin pages, each with a section here.

## Where an add-on lives

Each add-on has one folder, `src/addons/<name>/`, named after its manifest's `name`. Inside, it mirrors the host's layout: `restate/` for its Restate code, `admin-ui/` for its admin pages and `__tests__/` for its tests. Its entry is `addon.ts`, whose default export is its manifest.

The loader imports each entry as `addon.js` through a file URL, whichever of the two files the folder holds:

| Where it runs | What answers `addon.js` |
| -- | -- |
| `npm run dev` (tsx) | The folder's `addon.ts`, compiled as it loads |
| `npm test` (vitest) | The folder's `addon.ts`, as under tsx |
| The image | `dist/addons/<name>/addon.js`, which `npm run build` compiles from `addon.ts` |

The loader looks in `addons/` beside its own module: `src/addons/` under tsx and vitest, and `dist/addons/` in the image. A build with every add-on deleted has no such folder, and the loader finds no add-ons. `tsc` never removes what an earlier build wrote, so a local build into a `dist/` that already held a deleted add-on still has its `addon.js`, and the loader still finds it there. Build into an empty `dist/` after deleting an add-on. The image's build always starts empty (`Dockerfile`).

An add-on's tests live in its own `__tests__/` folder, never under `src/__tests__/`, so the host's tests still pass when the add-on is deleted. `tsconfig.json` excludes `src/addons/*/__tests__`, so they stay out of `dist/` and the image. `tsconfig.tests.json` keeps its empty `exclude`, so `npm run typecheck` still checks them.

## The manifest

`addon.ts` default-exports an `AddonManifest`, which the loader checks against `AddonManifestSchema`. The schema is strict: a field it does not name, a misspelled one included, fails the load instead of being dropped.

| Field | Holds | Rule |
| -- | -- | -- |
| `id` | The add-on's identity | A lowercase UUID, written once and never changed |
| `name` | The machine name: the add-on's folder name, and the prefix of the names the add-on adds, such as its tools' `<name>_<tool>` | `/^[a-z][a-z0-9]{0,31}$/`, and equal to the folder's name |
| `title` | The name an operator sees | Not empty |
| `description` | What enabling the add-on does, in one or two sentences for an operator | Not empty |
| `orchestratorMajor` | The orchestrator major version the add-on was built for | A whole number, equal to the running orchestrator's major |
| `tools` | The add-on's tools, by their full names | Optional. Each name is the add-on's name, an underscore, then lowercase letters, digits and underscores, at most 64 characters. Each value is what `addonTool()` returns, the tool's options and its handler, which the host builds as the add-on loads ([Tools](#tools)) |

**The id.** The author writes it when the add-on is created, with `node -e "console.log(crypto.randomUUID())"`, which prints a lowercase UUID, so two ids compare as plain strings. It never changes, even when the add-on's name or title does. A name can be used again once an add-on is uninstalled, and the id keeps the two add-ons apart.

**The name.** It has no hyphen, because a tool name allows only lowercase letters, digits and underscores (`TOOL_NAME_SHAPE`, `src/mcp.ts`). It has no underscore either, so the part of a tool's name before its first underscore always names its add-on, and two add-ons' tools can never share a name.

**The major.** The loader compares only the major version. It reads the running version from the `version` field of the package root's `package.json`, which the image copies to `/app` beside `dist/` (`Dockerfile`). A first-party add-on is built with the orchestrator in one tree, and a major version is where the orchestrator may break what add-ons rely on. A minimum version, for an add-on built outside this repository, is a later follow-up.

## What the loader gives

`loadAddons(options?)` returns one result per folder under its root, sorted by folder name. A result is `loaded`, with the manifest and its tools as the host built them (`toolHandlers`, by their full names), or `failed`, with a failure code, its error text and, once the manifest was read, the add-on's `id`, so the add-on record can be matched to a folder that failed. The loader never throws because of an add-on's own fault.

| What the loader finds | Result |
| -- | -- |
| No root folder | An empty list |
| A file, not a folder, in the root | Ignored |
| A folder with no `addon.ts` or `addon.js` | `failed`, `no-entry` |
| An entry that throws when it is imported, a missing module inside it included | `failed`, `import-failed`, with the thrown message |
| An entry whose import does not finish within the time limit | `failed`, `import-failed`, "did not finish importing within <ms> ms" |
| No default export, or one that fails the schema | `failed`, `invalid-manifest`, naming the field at fault |
| A manifest that throws while the loader reads it, such as from a getter | `failed`, `import-failed`, with the thrown message, and the add-on's `id` when a tool threw after the manifest's own fields were read |
| A manifest whose `name` differs from its folder's name | `failed`, `name-mismatch`, naming both |
| A manifest whose `orchestratorMajor` differs from the running major | `failed`, `wrong-major`, naming both majors |
| A manifest with a tool that is misnamed, or not declared with `addonTool()` | `failed`, `invalid-manifest`, naming every tool at fault |
| A manifest with a tool whose name the tool doors already answer | `failed`, `tool-conflict`, naming every such tool |
| A manifest with tools, when the loader is not told which names the tool doors answer | `failed`, `tool-conflict`, labeled `add-on tools (orchestrator fault):` |
| A manifest with a tool that cannot be built from its declaration | `failed`, `invalid-manifest`, naming the tool and the builder's error |
| A manifest with tools, when the loader is not given the add-on tool builder | `failed`, `invalid-manifest`, labeled `add-on tools (orchestrator fault):` |
| Two folders whose manifests are otherwise valid and give the same `id` | Both `failed`, `duplicate-id`, each naming the other folder |
| A valid manifest | `loaded` |

The loader checks that the entry exists before it imports it, because a missing module inside an existing entry throws the same `ERR_MODULE_NOT_FOUND` as a missing entry.

Two folders with one id are almost always a folder copied to start a new add-on, with its id left unchanged. The loader cannot tell which of the two the id belongs to, so neither loads until one of them has an id of its own.

`AddonLoadFailure` also holds `name-in-use` and `renamed`, which the loader never gives. The add-on record sets them at startup ([The add-on record](#the-add-on-record)).

Each option of `loadAddons` defaults to the real value, except `isReservedToolName` and `buildAddonTool`, which its caller passes from the tools module, since the loader cannot import Restate code ([Tools](#tools)). A test passes its own:

| Option | Default |
| -- | -- |
| `root` | `addons/` beside the loader's module |
| `orchestratorVersion` | The `version` field of the package root's `package.json` |
| `importFn` | The runtime's `import()` |
| `importTimeLimitMs` | `ADDON_IMPORT_TIME_LIMIT_MS`, 30,000 |
| `isReservedToolName` | None, so an add-on that has tools fails as `tool-conflict` ([Tools](#tools)) |
| `buildAddonTool` | None, so an add-on that has tools fails as `invalid-manifest` ([Tools](#tools)) |

## One add-on never holds up another

The add-ons load side by side (`Promise.allSettled`), so a failure or a wait in one leaves every other add-on its own result. Each import is bounded by `ADDON_IMPORT_TIME_LIMIT_MS`, 30 seconds of time the thread is free, the bound `BOOT_PROBE_TIMEOUT_MS` (`src/kg-provider.ts`) puts on the knowledge graph sidecar's boot probe: long enough for any real import, and short enough that a hung add-on fails instead of stalling the start. Loading side by side buys isolation, not speed, since Node evaluates one module at a time.

The limit counts free time because every module evaluates on one thread. While one add-on's top-level code runs, no other add-on's import and no timer can run, so a limit counting wall time would fail an add-on that was only waiting beside a slow one. The loader counts the limit in firings of an interval a thirtieth of it long instead, rounded up to a whole millisecond, so a limit that is not a multiple of 30 ms ends within one tick after it. Node fires an overdue repeating timer once, however long it waited, so time one add-on holds the thread costs an add-on beside it at most one tick, a second of the 30.

An add-on that hangs waiting, such as one whose top-level `await` never resolves, fails as `import-failed` once the limit passes. Node cannot stop a module's evaluation, so its import keeps running unseen, and nothing reads its result. The loader keeps nothing about a failure, so the next start loads every add-on again. Acting on a broken add-on is the operator's, never automatic.

An add-on whose top-level code never gives the thread back is bounded by nothing in the process: it holds up the start, as the orchestrator's own code would. Add-ons run in the orchestrator's process, as its own modules and `custom/` overrides do, so what bounds them is what bounds that code: review, and the image check that pull requests into `testing` and `main` run (`.github/workflows/orchestrator-image.yml`), which fails when the orchestrator does not report itself healthy within 120 seconds of starting.

## The add-on record

The orchestrator keeps a record of each add-on that has loaded, by its `id`, and of what each add-on owns (`src/addon-record.ts`). At startup, `main()` creates the record's tables with `initAddonRecordTables()` beside its other tables. Then, before it reads its configuration, `loadAndRecordAddons()` loads the add-ons and records them. Startup goes on whatever the add-ons do, since the loader never throws for an add-on's own fault. Each add-on that fails, a refusal by the record included, logs one line, `[addons] <name> failed to load (<code>): <error>`. `getAddonLoadResults()` gives this process's results, and `contributingAddons()` the add-ons that contribute to it: each that loaded and is recorded as `disabled` or `enabled` ([Tools](#tools)).

Two tables hold the record:

| Table | One row per | Holds |
| -- | -- | -- |
| `addons` | Add-on that has loaded, by its `id` | The name it last loaded with, its state (`disabled`, `enabled` or `uninstalled`), when it was first and last seen, and when and by whom its state last changed |
| `addons_owned` | Thing an add-on owns | The owner's `id`, the kind (`table` or `restate-service`) and the name. It stays empty until add-ons declare tables and Restate services |

Neither table has a CHECK constraint on its values, since widening a CHECK list later rebuilds the table ([sqlite-schema.md](sqlite-schema.md#openrouter-check-constraint-rebuilds-aii-1883)). The module writes only the values its types allow.

**Why the record lives in the database.** A deleted folder takes its manifest with it, while the add-on's tables and Restate state stay. The record outlives the folder, so an uninstall, which a later change adds, can still drop what the add-on owned after its code is gone. Odoo works the same way: it records the module that owns each table.

**Why it is keyed by the id.** A name can be used again. Keyed by the name, a later add-on given the name of one that was removed but never uninstalled would take over its row with no error: its state, so it could start enabled, and the tables and Restate state the row points at.

**Why a new add-on starts disabled.** An operator learns what an action changes before it changes it, so an add-on that arrives with a deploy changes nothing until an admin enables it. Startup never changes a recorded state. Only an admin's action does, through tools a later change adds.

What startup does with each add-on, by the first row that matches:

| At startup | Result |
| -- | -- |
| An add-on loads under a new name, and its row is not `uninstalled` | `failed`, `renamed`, naming its id and the name it was recorded under. Its row stays as it was |
| An add-on loads, and another add-on's row that is not `uninstalled` holds its name | `failed`, `name-in-use`, naming that add-on's id and state. Nothing is written |
| An add-on loads, and has no row | Recorded as `disabled`, first and last seen now |
| An add-on loads, and has a row | Its state kept, and its name and the time it was last seen updated |
| An add-on fails to load | Nothing is written. An add-on is recorded only once it loads, and a manifest that cannot be read gives no id to record it by. The load results and the log carry its failure |
| A recorded add-on's folder is gone | Its row stays as it was, and so does what it owns, until an uninstall |

**A rename waits for an admin.** An add-on's name is the prefix of everything it adds, so a rename recorded silently would leave its tables and Restate services under the old name, and free that name for another add-on to take them over. A recorded add-on that loads under a new name does not load until its rename is confirmed, an admin action a later change adds. An uninstalled add-on owns nothing, so it may come back under any name.

**A name in use.** An add-on whose name another add-on still holds would add tools, Restate services and tables under the other add-on's names, so it loads only once the other is uninstalled.

## Tools

Tools are the first of an add-on's contribution points, the kinds of thing an add-on can add to the orchestrator through its manifest. An add-on's tools are built like the built-in ones and served from the same tools service (`orchestratorTools`, `src/restate/tools.ts`), so `/mcp` and `POST /api/tools/<name>` answer them beside the built-in tools.

**Declaring a tool.** An add-on declares each tool in `src/addons/<name>/restate/tools.ts` as `export const <identifier> = addonTool(options, handler)`, with the options `tool()` takes and the handler's body. `addonTool()` builds nothing: it returns the two, and only the host builds the handler, with the add-on's id from its manifest, so an add-on tool is made no other way and always checks that its add-on is enabled. A `tool()` handler, or any value not shaped as `addonTool()` returns it, fails the add-on. Its manifest lists each tool as `tools: { <name>_<tool>: <identifier>, … }`, one per line, each ending in a comma, which is how the boundary test reads them (**Its docs row**, below).

**Its name.** A tool's name is its add-on's name, an underscore, then lowercase letters, digits and underscores, at most 64 characters, so it fits `TOOL_NAME_SHAPE` (`src/mcp.ts`). An add-on's name has no underscore, so two add-ons' tools never share a name. Once the manifest's own schema passes, the loader checks the tools with a schema built from that manifest's name (`toolsSchema`, `src/addon-loader.ts`), so a tool's failure carries the add-on's id. The schema also holds each value to `{ options, handler }`, with no other key.

**Names the tool doors already answer.** The loader refuses a tool whose name the tool doors already answer, as `tool-conflict`, by asking its `isReservedToolName` option. Startup passes it (`isReservedToolName`, `src/restate/tools.ts`), built from the doors' own rules: the built-in tools (`BUILTIN_TOOL_HANDLERS`), `get_session_identity`, which `/mcp` answers itself, and the `kg_` names (`isKgToolName`, `src/mcp.ts`). A `kg_` name is reserved whether or not a knowledge graph is served, since a graph can be installed after boot with no restart. Without the option, the loader cannot check the names, so an add-on that has tools fails, its error labeled `add-on tools (orchestrator fault):`.

**Built as the add-on loads.** Once a manifest's tools pass the name checks, the loader builds each one with its `buildAddonTool` option, which startup passes from `src/restate/tools.ts`, and a loaded result carries the built handlers as `toolHandlers`. A tool that cannot be built fails its add-on as `invalid-manifest`, `tools.<tool>: cannot be built from its declaration (<error>)`, so a broken add-on never stops boot. That includes options `tool()` cannot take, each named as `options.<option>: <fault>`, which every tool's definition checks ([restate.md](restate.md#the-tools-service)), since the SDK reads some, such as the timeouts, only when the endpoint is built, after every add-on has loaded. Without the `buildAddonTool` option, an add-on that has tools fails, its error labeled `add-on tools (orchestrator fault):`.

**Served from one tool service.** Startup builds the tool service with `createOrchestratorTools(contributingAddons())` and registers it through `restateServices(…)` (`src/restate/endpoint.ts`). Each add-on recorded as `disabled` or `enabled` contributes its tools, so enabling one needs no restart. An uninstalled add-on contributes nothing, even when its folder loads again. One uninstalled while the orchestrator runs keeps refusing and stays hidden until the next restart, which leaves its tools out. The built-in tools are added last, so an add-on tool never replaces one.

**Hidden while its add-on is not enabled.** `tools/list` shows an add-on's tool only while its add-on is enabled, through the one function that also hides the knowledge-graph tools while no graph serves them (`toolVisible`, `src/mcp.ts`, which reads `isAddonEnabled` in `src/addon-record.ts` and leaves every other tool to `kgToolVisible`). Discovery (`discoverTools`, `src/restate/tools-client.ts`) still reports every add-on tool, with its add-on's id from `mcp.addon` (`addonId`), so a caller's idempotency key reaches a newly enabled add-on's write. Hiding is a courtesy: the handler's own check refuses a call from a stale list.

| The add-on's recorded state | `tools/list` | A call to one of its tools |
| -- | -- | -- |
| `enabled` | Listed | Runs, with the caller's role checked as for a built-in tool |
| `disabled` | Left out | For a caller `tool()`'s checks admit, the not-enabled refusal (**When a tool runs**, below) |
| `uninstalled` while the orchestrator runs | Left out | The same |
| No row | Left out | The same, naming no add-on |

In every row, a caller `tool()`'s checks refuse gets its `forbidden: …` result before the add-on's state is read.

**When a tool runs.** `buildAddonTool()` builds the handler as `tool()` builds a built-in one, with the same caller checks, write audit and single attempt, and publishes the add-on's id as `mcp.addon`. The handler runs only while the add-on's recorded state is `enabled`. It reads the state in a journaled step (`addon-state`) after `tool()`'s caller checks, so a caller who may not call the tool gets `tool()`'s refusal and learns nothing about the add-on, and a replayed call sees the state its first attempt read. While the add-on is not enabled, it runs nothing and answers `isError` with the text `<tool> is not available because its add-on <name> (<id>) is <state>`, or, with no record, `… because its add-on <id> is not recorded`. The same answer carries `structuredContent` `{ refused: { status: 409, error, code: "addon-not-enabled" } }`, where `error` is that same text and `code` is fixed, so a caller that acts on the refusal reads `code`, never the text ([A tool that code calls](mcp-server.md#a-tool-that-code-calls)).

**Its docs row.** Each tool has a row in a `## Tools` table in `docs/addons/<name>.md`, in the row format of `docs/mcp-server.md`'s tables (`` | `<tool>` | user | … | ``, with `admin` for an admin tool). `restate-boundary.test.ts` gives each add-on's tools the built-in tools' checks that hold for any tool:
- the manifest lists every tool the loader finds, in the layout above;
- each tool is declared with `addonTool(` and has its row, and the table has no row for a tool the add-on lacks;
- each tool states its `operation` and `role` as quoted literals, which the checks below read from its source;
- a write journals its side effect with `ctx.run(` or an object client call;
- a write a user may call fails until an operator decides on it, recorded in ADR 015 as `unpark_issue` was, and it is added to the test's `ADDON_USER_WRITES`;
- the tool file never imports `addon.ts`, which imports it back, so the two would load in a cycle.

## The import rules

`src/__tests__/addon-boundary.test.ts` checks every `.ts` file under `src/`:

- A file outside `src/addons/`, a test included, never imports from `src/addons/`, in any form, a type-only import included. An import of an add-on breaks the build, or the tests, when the add-on's folder is deleted.
- A file in one add-on's folder never imports from another add-on's folder, because removing one add-on would then break the other. Add-ons reach each other only through the orchestrator.
- An add-on may import host code, packages and its own files.

The test reads each file's module specifiers from TypeScript's syntax tree, so it sees every form: imports with bindings, bare and type-only imports, re-exports, namespace re-exports included, `import()` calls and types, `require` calls, module augmentations (`declare module "…"`) and triple-slash path references, with a literal path read through parentheses, `as` and `satisfies`. It cannot see a path that is computed, such as the loader's own `import()`, which reaches an add-on only at runtime and only through the loader.

Restate code has a rule of its own, which keeps it behind a few named files so no other module comes to depend on Restate unnoticed. `src/__tests__/restate-boundary.test.ts` lets only `src/restate/`, the door adapters it lists, and each add-on's `restate/` folder and `addon.ts` import it, and reads each file's imports from its syntax tree in the same way. An add-on's manifest is where it hands its Restate contributions to the host, so no other file in its folder imports Restate code. Its own `__tests__/` folder is left out of that check, as the host's is.
