# Add-ons

An add-on is a feature that runs inside the orchestrator from a folder of its own under `src/addons/`. Deleting the folder removes the add-on's code and leaves the orchestrator building, starting and passing its tests. Its row in the add-on record, and what it owns, stay until it is uninstalled, apart from its Restate deployment, which boot removes once no call is open on it, keeping its services' state ([Restate services](#restate-services)). The first planned add-on is the release pipeline. The loader (`loadAddons`, `src/addon-loader.ts`) finds each add-on by its folder, reads its manifest, and checks that it was built for this orchestrator's major version, and an add-on that is broken or hangs fails alone. At startup, the orchestrator loads the add-ons, records each one that loads, in the add-on record (`src/addon-record.ts`), and creates the tables of each enabled one. An add-on can declare tools in its manifest ([Tools](#tools)), which the orchestrator serves through both tool doors, Restate services ([Restate services](#restate-services)), which it registers as a Restate deployment of the add-on's own, and tables ([Tables](#tables)), each created by an init function of its own as a built-in module's are. A later change lets it contribute admin pages, with a section here.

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
| `name` | The machine name: the add-on's folder name, and the prefix of the names its tools and services are called by, such as its tools' `<name>_<tool>`. Its tables are named by its `id` instead ([Tables](#tables)) | `/^[a-z][a-z0-9]{0,31}$/`, and equal to the folder's name |
| `title` | The name an operator sees | Not empty |
| `description` | What enabling the add-on does, in one or two sentences for an operator | Not empty |
| `orchestratorMajor` | The orchestrator major version the add-on was built for | A whole number, equal to the running orchestrator's major |
| `tools` | The add-on's tools, by their full names | Optional. Each name is the add-on's name, an underscore, then lowercase letters, digits and underscores, at most 64 characters. Each value is what `addonTool()` returns, the tool's options and its handler, which the host builds as the add-on loads ([Tools](#tools)) |
| `services` | The add-on's Restate services, virtual objects and workflows | Optional. Each is named `addon`, then the add-on's name with its first letter in upper case, then an upper case letter and only letters and digits, such as `addonReleaseGate` for the `release` add-on. The host builds them into an endpoint of their own as the add-on loads ([Restate services](#restate-services)) |
| `tables` | The add-on's tables, by their full names, each with the init function that creates it | Optional. Each name is `addon_`, the add-on's `id` without its hyphens, `_`, then lowercase letters, digits and underscores, as `addonTableName(id, table)` builds it. Each value is a function, which the add-on record runs ([Tables](#tables)) |

**The id.** The author writes it when the add-on is created, with `node -e "console.log(crypto.randomUUID())"`, which prints a lowercase UUID, so two ids compare as plain strings. It never changes, even when the add-on's name or title does. A name can be used again once an add-on is uninstalled, and the id keeps the two add-ons apart.

**The name.** It has no hyphen, because a tool name allows only lowercase letters, digits and underscores (`TOOL_NAME_SHAPE`, `src/mcp.ts`). It has no underscore either, so the part of a tool's name before its first underscore always names its add-on, and two add-ons' tools can never share a name.

**The major.** The loader compares only the major version. It reads the running version from the `version` field of the package root's `package.json`, which the image copies to `/app` beside `dist/` (`Dockerfile`). A first-party add-on is built with the orchestrator in one tree, and a major version is where the orchestrator may break what add-ons rely on. A minimum version, for an add-on built outside this repository, is a later follow-up.

## What the loader gives

`loadAddons(options?)` returns one result per folder under its root, sorted by folder name. A result is `loaded`, with the manifest, its tools as the host built them (`toolHandlers`, by their full names) and, when it declares services, the endpoint handler the host built from them (`endpointHandler`) and the names they register under (`serviceNames`, read from the copies the endpoint was built from), or `failed`, with a failure code, its error text and, once the manifest was read, the add-on's `id`, so the add-on record can be matched to a folder that failed. The loader never throws because of an add-on's own fault.

| What the loader finds | Result |
| -- | -- |
| No root folder | An empty list |
| A file, not a folder, in the root | Ignored |
| A folder with no `addon.ts` or `addon.js` | `failed`, `no-entry` |
| An entry that throws when it is imported, a missing module inside it included | `failed`, `import-failed`, with the thrown message |
| An entry whose import does not finish within the time limit | `failed`, `import-failed`, "did not finish importing within <ms> ms" |
| No default export, or one that fails the schema | `failed`, `invalid-manifest`, naming the field at fault |
| A manifest that throws while the loader reads it, such as from a getter | `failed`, `import-failed`, with the thrown message, and the add-on's `id` when a tool or a service threw after the manifest's own fields were read |
| A manifest whose `name` differs from its folder's name | `failed`, `name-mismatch`, naming both |
| A manifest whose `orchestratorMajor` differs from the running major | `failed`, `wrong-major`, naming both majors |
| A manifest with a tool that is misnamed, or not declared with `addonTool()` | `failed`, `invalid-manifest`, naming every tool at fault |
| A manifest with a tool whose name the tool doors already answer | `failed`, `tool-conflict`, naming every such tool |
| A manifest with tools, when the loader is not told which names the tool doors answer | `failed`, `tool-conflict`, labeled `add-on tools (orchestrator fault):` |
| A manifest with a tool that cannot be built from its declaration | `failed`, `invalid-manifest`, naming the tool and the builder's error |
| A manifest with tools, when the loader is not given the add-on tool builder | `failed`, `invalid-manifest`, labeled `add-on tools (orchestrator fault):` |
| A manifest with a service that is not an object with a string `name` | `failed`, `invalid-manifest`, naming its position (`services.1`) |
| A manifest with a service that is misnamed | `failed`, `invalid-manifest`, naming the service's name and the rule |
| A manifest whose services cannot be built into one endpoint, such as a value that is not a Restate definition, or two services with one name | `failed`, `invalid-manifest`, `services: cannot be built into a Restate endpoint (<error>)` |
| A manifest with services, when the loader is not given the endpoint builder | `failed`, `invalid-manifest`, labeled `add-on services (orchestrator fault):` |
| A manifest with a table that is misnamed, or whose init is not a function | `failed`, `invalid-manifest`, naming every table at fault |
| Two folders whose manifests are otherwise valid and give the same `id` | Both `failed`, `duplicate-id`, each naming the other folder |
| A valid manifest | `loaded` |

The loader checks that the entry exists before it imports it, because a missing module inside an existing entry throws the same `ERR_MODULE_NOT_FOUND` as a missing entry.

Two folders with one id are almost always a folder copied to start a new add-on, with its id left unchanged. The loader cannot tell which of the two the id belongs to, so neither loads until one of them has an id of its own.

`AddonLoadFailure` also holds `name-in-use`, `renamed` and `table-init-failed`, which the loader never gives. The add-on record sets them at startup ([The add-on record](#the-add-on-record), [Tables](#tables)).

Each option of `loadAddons` defaults to the real value, except `isReservedToolName`, `buildAddonTool` and `buildEndpointHandler`, which its caller passes from the tools module and the endpoint module, since the loader cannot import Restate code ([Tools](#tools), [Restate services](#restate-services)). Startup assembles the three in one place. A test passes its own:

| Option | Default |
| -- | -- |
| `root` | `addons/` beside the loader's module |
| `orchestratorVersion` | The `version` field of the package root's `package.json` |
| `importFn` | The runtime's `import()` |
| `importTimeLimitMs` | `ADDON_IMPORT_TIME_LIMIT_MS`, 30,000 |
| `isReservedToolName` | None, so an add-on that has tools fails as `tool-conflict` ([Tools](#tools)) |
| `buildAddonTool` | None, so an add-on that has tools fails as `invalid-manifest` ([Tools](#tools)) |
| `buildEndpointHandler` | None, so an add-on that has services fails as `invalid-manifest` ([Restate services](#restate-services)) |

## One add-on never holds up another

The add-ons load side by side (`Promise.allSettled`), so a failure or a wait in one leaves every other add-on its own result. Each import is bounded by `ADDON_IMPORT_TIME_LIMIT_MS`, 30 seconds of time the thread is free, the bound `BOOT_PROBE_TIMEOUT_MS` (`src/kg-provider.ts`) puts on the knowledge graph sidecar's boot probe: long enough for any real import, and short enough that a hung add-on fails instead of stalling the start. Loading side by side buys isolation, not speed, since Node evaluates one module at a time.

The limit counts free time because every module evaluates on one thread. While one add-on's top-level code runs, no other add-on's import and no timer can run, so a limit counting wall time would fail an add-on that was only waiting beside a slow one. The loader counts the limit in firings of an interval a thirtieth of it long instead, rounded up to a whole millisecond, so a limit that is not a multiple of 30 ms ends within one tick after it. Node fires an overdue repeating timer once, however long it waited, so time one add-on holds the thread costs an add-on beside it at most one tick, a second of the 30.

An add-on that hangs waiting, such as one whose top-level `await` never resolves, fails as `import-failed` once the limit passes. Node cannot stop a module's evaluation, so its import keeps running unseen, and nothing reads its result. The loader keeps nothing about a failure, so the next start loads every add-on again. Acting on a broken add-on is the operator's, never automatic.

An add-on whose top-level code never gives the thread back is bounded by nothing in the process: it holds up the start, as the orchestrator's own code would. Add-ons run in the orchestrator's process, as its own modules and `custom/` overrides do, so what bounds them is what bounds that code: review, and the image check that pull requests into `testing` and `main` run (`.github/workflows/orchestrator-image.yml`), which fails when the orchestrator does not report itself healthy within 120 seconds of starting.

## The add-on record

The orchestrator keeps a record of each add-on that has loaded, by its `id`, and of what each add-on owns (`src/addon-record.ts`). At startup, `main()` creates the record's tables with `initAddonRecordTables()` beside its other tables. Then, before it reads its configuration, `loadAndRecordAddons()` loads the add-ons, records them and creates each enabled add-on's tables ([Tables](#tables)). Startup goes on whatever the add-ons do, since neither the loader nor the record throws for an add-on's own fault. Each add-on that fails, a refusal by the record included, logs one line, `[addons] <name> failed to load (<code>): <error>`. `getAddonLoadResults()` gives this process's results, and `contributingAddons()` the add-ons that contribute to it: each that loaded and is recorded as `disabled` or `enabled` ([Tools](#tools)).

Two tables hold the record:

| Table | One row per | Holds |
| -- | -- | -- |
| `addons` | Add-on that has loaded, by its `id` | The name it last loaded with, its state (`disabled`, `enabled` or `uninstalled`), when it was first and last seen, and when and by whom its state last changed |
| `addons_owned` | Thing an add-on owns | The owner's `id`, the kind (`table` or `restate-service`), the name, and when it was first recorded. Written when the add-on's tables are created ([Tables](#tables)), so an uninstall can still name them, and its services, once the add-on's folder and its deployment are gone ([Restate services](#restate-services)) |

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
| A recorded add-on's folder is gone | Its row stays as it was, and so does what it owns, until an uninstall. Its Restate deployment is the exception: boot removes it once no call is open on it, and its services' state stays ([Restate services](#restate-services)) |

**A rename waits for an admin.** An add-on's name is the prefix of its tools' and Restate services' names, so a rename recorded silently would leave its services under the old name, and free that name for another add-on to take them over. Its tables are named by its id, so a rename leaves them as they are. A recorded add-on that loads under a new name does not load until its rename is confirmed, an admin action a later change adds. An uninstalled add-on owns nothing, so it may come back under any name.

**A name in use.** An add-on whose name another add-on still holds would add tools and Restate services under the other add-on's names, so it loads only once the other is uninstalled.

## Tools

Tools are the first of an add-on's contribution points, the kinds of thing an add-on can add to the orchestrator through its manifest. An add-on's tools are built like the built-in ones and served from the same tools service (`orchestratorTools`, `src/restate/tools.ts`), so `/mcp` and `POST /api/tools/<name>` answer them beside the built-in tools.

**Declaring a tool.** An add-on declares each tool in `src/addons/<name>/restate/tools.ts` as `export const <identifier> = addonTool(options, handler)`, with the options `tool()` takes and the handler's body. `addonTool()` builds nothing: it returns the two, and only the host builds the handler, with the add-on's id from its manifest, so an add-on tool is made no other way and always checks that its add-on is enabled. A `tool()` handler, or any value not shaped as `addonTool()` returns it, fails the add-on. Its manifest lists each tool as `tools: { <name>_<tool>: <identifier>, … }`, one per line, each ending in a comma, which is how the boundary test reads them (**Its docs row**, below).

**Its name.** A tool's name is its add-on's name, an underscore, then lowercase letters, digits and underscores, at most 64 characters, so it fits `TOOL_NAME_SHAPE` (`src/mcp.ts`). An add-on's name has no underscore, so two add-ons' tools never share a name. Once the manifest's own schema passes, the loader checks the tools, the services and the tables with one schema built from that manifest's name (`contributionsSchema`, `src/addon-loader.ts`), so a failure carries the add-on's id, and the faults of every part are reported together. The schema also holds each value to `{ options, handler }`, with no other key.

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

## Restate services

Restate services are an add-on's second contribution point. Each contributing add-on's services, virtual objects and workflows are a Restate deployment of their own, served on the orchestrator's one endpoint server under `/addons/<id>`, so a fault in one add-on's services, when they are built or registered, and the wait for its own open calls stay with that add-on. A caller reaches an add-on's service by its name, as it reaches a built-in one.

**Declaring a service.** An add-on defines each one in its `restate/` folder with the SDK (`restate.service`, `restate.object` or `restate.workflow`) and lists it in its manifest's `services`. Each name is `addon`, then the add-on's name with its first letter in upper case, then an upper case letter and only letters and digits (`contributionsSchema`, `src/addon-loader.ts`), so no two add-ons' services share a name, and `restate-boundary.test.ts` fails any definition outside `src/addons/` named `addon…` in any case, and any two definitions in `src/` outside the tests that share a name.

**Built as the add-on loads.** Once a manifest's services pass the naming rule, the loader builds them, alone, into one endpoint handler with its `buildEndpointHandler` option, and a loaded result carries it as `endpointHandler`. Startup passes `createRestateEndpointHandler` (`src/restate/endpoint.ts`) with the orchestrator's request identity keys, the ones the main endpoint uses, so the add-on's endpoint checks requests as the main endpoint does. A value that is not a Restate definition, or two services with one name, which the builder refuses because the SDK would keep the last and drop the other unseen, fails the add-on as `invalid-manifest`, so a broken add-on never stops boot.

**Served and registered before the tool service.** At boot, the endpoint server starts in two phases (`startRestateEndpoints`, `src/restate/endpoint.ts`). It first serves each contributing add-on's endpoint under `/addons/<id>`, keyed by the add-on's id so an add-on that reuses an uninstalled one's name never registers over that one's deployment, while its root answers 503. `serveAndRegisterAddons` (`src/addon-record.ts`) registers each add-on's deployment at its path, side by side (`register()`, `src/restate/admin-api.ts`). Only then does startup build the tool service from the add-ons still contributing, serve the main endpoint and register the core. So the core's registration waits for each add-on's first registration to answer, never for an add-on's drain (below). Each `register()` makes at most four admin calls of 10 seconds each, so a slow admin API holds the core up to about 40 seconds. A path under `/addons/` that no add-on serves answers 404, so Restate never registers the main endpoint's services at such a path.

| An add-on's registration | What follows |
| -- | -- |
| Registered | It contributes its services and its tools |
| Refused, or the admin API does not answer | It fails as `invalid-manifest`, `its services could not be registered as a Restate deployment (<Restate's message>)`, logged as `[addons] <name> failed to load (invalid-manifest): …`. Its endpoint is withdrawn, so its path answers 404, and it contributes nothing more, its tools included |
| Declined, because its services changed while calls are open on its old deployment | It keeps contributing, since its new code already serves at its path. It retries `ADDON_DRAIN_RETRIES` (5) times, spread evenly across the core's boot limit (`RESTATE_BOOT_DEADLINE_MS`, 5 minutes, so once a minute), then registers by force (`registerByForce`, `src/restate/admin-api.ts`). It logs one `[addons]` line when it starts waiting and one when the wait ends. Boot never waits for it |

**A registration by force parks calls.** A call to a handler the new version removed stays parked: `suspended` when it was waiting, or `backing-off`, retrying, when a restart cut it off while it ran. An admin can kill it, and it resumes when a later version brings the handler back. The add-on's other calls carry on. A delayed send whose timer has not fired is the exception when the new version drops its whole service: it fails for good when it fires, and nothing counts it before the registration yet. A refusal during the retries only logs (`[addons] <name>'s deployment was refused while it waited: …`), since the add-on's tools are already built.

**When an add-on's folder leaves the image, or it no longer loads.** Its deployment stays registered, with nothing serving its path. Once the add-ons have registered, boot removes each deployment under `/addons/` at its own address that no add-on is served at: one whose add-on is uninstalled, whose folder is gone, that failed to load or was refused, or that no longer declares services. It removes one only when no call is open on it, counted as `register()` counts them, with delayed sends whose timer has not fired counted too, since a send that fires once its deployment is gone finds nothing to run it and fails for good (`listDeploymentsUnder` and `removeIdleDeployment`, `src/restate/admin-api.ts`). It keeps and names each other one, `[addons] kept <name> (<id>)'s leftover deployment, since <n> invocation(s) are still open on it…`. An admin can kill those calls, and the next boot removes the deployment once none are open. Removing a deployment keeps its objects' state, so an add-on that comes back at its path finds its state again. This runs in the background, so boot never waits for it, and a leftover deployment never holds the core's registration, which counts only the core's own deployment's calls.

**The core's registration and add-on tools.** An add-on's tools stay in the one tool service, in the core's deployment. A restart whose only change is to add-on tools registers the core by force even with calls open, answering `registered-allowed-force` (`allowForceForAddonTools`, `src/restate/tools.ts`), since a cut-off tool call is killed or runs once more ([restate.md](restate.md#register-the-sdk-endpoint-without-force-and-force-only-after-draining-or-for-a-stated-reason)).

**What the add-on record imports.** `src/addon-record.ts` may not import Restate code, so startup hands it the admin-API client's functions, and it names their answers from `src/restate-admin-answers.ts`, which has no Restate import.

## Tables

Tables are an add-on's third contribution point. An add-on declares each table in its manifest's `tables`, by its full name, with the init function that creates it, as a built-in module creates its own (`initAccessPageGrantsTable`, `src/access-page-grants.ts`). An init takes no argument, runs its statements through `getDb()` (`src/dedup.ts`) and follows the rules of [sqlite-schema.md](sqlite-schema.md#6-how-to-add-a-schema-change-safely), so an add-on changes its schema as a built-in module does: with statements a second run leaves unchanged, never with a migration tool.

**Its name.** A table is named `addon_`, then the add-on's `id` without its hyphens, since an unquoted SQL name cannot hold one, then `_` and lowercase letters, digits and underscores. `addonTableName(id, table)` (`src/addon-loader.ts`) builds it, for the manifest's key and for the add-on's own statements. The id never changes with a rename and is never another add-on's, so a table is its add-on's by its name alone: a rename leaves its tables as they are, and a later add-on given an uninstalled one's name never meets them. The loader checks each name, and that each value is a function, in `contributionsSchema` ([Tools](#tools)). It cannot run an init, which writes to the orchestrator's database.

**When the tables are created.** Once the add-ons are recorded at startup, `loadAndRecordAddons()` creates the tables of each add-on that loaded and is recorded `enabled`, one add-on after another, with `initAddonTables(addon, now)` (`src/addon-record.ts`). A disabled add-on creates nothing, so a new add-on creates nothing until an admin enables it, through a tool a later change adds, which creates its tables the same way. Every start runs an enabled add-on's inits again, which change nothing once its tables are in place.

**One transaction per add-on.** `initAddonTables` reads every schema object in `sqlite_master` and its temporary twin, `temp.sqlite_master` (tables, indexes, triggers and views, apart from SQLite's own, such as an automatic index, which follow from a table's definition), runs the inits in the manifest's order, then reads them again and compares. An add-on owns its declared tables and the indexes on them, so it may change or drop those, while every other object must be as it was. An object that differs is judged on both sides, what it was and what it is now:

| What the inits did | Result |
| -- | -- |
| An init threw | Fails, naming the table and the error |
| An init returned a promise | Fails: an init must finish before it returns. What it runs after its first wait runs outside the transaction, unchecked, and stays. The promise's later rejection is handled, so it never ends the process |
| An init ended the transaction itself (`COMMIT` or `ROLLBACK`), even one that began another after it | Fails, naming the table. What it ran after that outside any transaction stays, unchecked, while what it ran in a transaction it began is rolled back with it |
| A declared table is missing | Fails, naming the table |
| A table or a view the manifest does not declare | Fails, naming it |
| An object the add-on does not own was changed or dropped | Fails, naming it |
| An index was added to a table the add-on does not own, or moved onto one under the name of an index the add-on owned | Fails, naming it |
| An index on its own table is not named as its tables are (`addon_<id>_`, then lowercase letters, digits and underscores) | Fails, naming it |
| A trigger, on any table | Fails, naming it. SQLite records nothing of what a trigger's body reads, so one that reads another table would block that table's rebuild ("error in trigger … no such table" at its rename) |
| A declared table references a table the add-on does not declare | Fails, naming both. SQLite enforces foreign keys in the orchestrator's database, so a reference into a built-in table changes how the core's own writes to it behave: one to the record's `name`, which is not unique, fails the record's own write at the next start, with the add-on's folder gone or not. A name is matched apart from ASCII case alone, as SQLite matches it, and the check reads the declared table in `main`, never a temporary table of its name |
| A row of a declared table breaks a foreign key, a deferred one included | Fails, naming the table, before the commit, where SQLite would refuse it outside the add-on's own error handling |
| SQLite refuses the commit for a foreign key, as a rebuild of a table another declared table references with a deferred key meets, even with every row back in place | Fails, as "SQLite refused the commit of its tables" |
| A declared table's foreign keys cannot be checked, such as one referencing a column that is not unique | Fails, naming the table and SQLite's error |
| A temporary table, view, index or trigger is left behind | Fails, naming it, since one lasts as long as the process's one database handle and can stand in for a built-in table of the same name. One an init drops again before it returns meets no other code, since nothing else runs until the init returns, so an init may use one as scratch space, such as to rebuild one of its tables |
| Its own declared tables changed, an index named as its tables are was added on one, or one references another | Its tables are in place |

The inits stop at the first that throws, returns a promise or ends the transaction, since a later one may rest on it, while the comparison's faults are reported together. The transaction then rolls back, so the schema and the add-on's owned rows are as they were, apart from what an init ran outside the transaction, after its first wait or after it ended the transaction, which nothing in the process can undo. An index takes the prefix because two add-ons' `CREATE INDEX IF NOT EXISTS` with one name would leave the second with no index and no fault, its statement changing nothing. An init may run a transaction of its own, which runs inside this one.

An init runs inside the transaction, so a statement SQLite refuses there fails it: `VACUUM` ("cannot VACUUM from within a transaction") and a change of journal mode ("cannot change out of wal mode from within a transaction"), while `PRAGMA table_info` runs (better-sqlite3 13.0.3, the version the repository pins). An init that never returns holds the thread, as a built-in init would ([One add-on never holds up another](#one-add-on-never-holds-up-another)).

**What it records.** Once the check passes, the same transaction writes an `addons_owned` row for each declared table (`table`) and for each name its services are registered under (`restate-service`, from the loaded result's `serviceNames`, [What the loader gives](#what-the-loader-gives)), keeping a row that already exists, so its `created_at` stays the first time. What an add-on owns is written in this one place.

**When it fails.** Startup replaces the add-on's result with `failed`, `table-init-failed`, and logs one line, `[addons] <name> failed to load (table-init-failed): <reason>`. The reason names a table by its own part first, `table settings (addon_<id>_settings)`, since the line already names the add-on. The add-on stays `enabled`, contributes no tools or services this run, since only a loaded add-on contributes, and its inits run again at the next start. A database fault outside the add-on's inits, such as one writing its owned rows, stops startup, as it would stop boot's other writes, while one an init meets fails that add-on alone, as its init's error.

## The import rules

`src/__tests__/addon-boundary.test.ts` checks every `.ts` file under `src/`:

- A file outside `src/addons/`, a test included, never imports from `src/addons/`, in any form, a type-only import included. An import of an add-on breaks the build, or the tests, when the add-on's folder is deleted.
- A file in one add-on's folder never imports from another add-on's folder, because removing one add-on would then break the other. Add-ons reach each other only through the orchestrator.
- An add-on may import host code, packages and its own files.

The test reads each file's module specifiers from TypeScript's syntax tree, so it sees every form: imports with bindings, bare and type-only imports, re-exports, namespace re-exports included, `import()` calls and types, `require` calls, module augmentations (`declare module "…"`) and triple-slash path references, with a literal path read through parentheses, `as` and `satisfies`. It cannot see a path that is computed, such as the loader's own `import()`, which reaches an add-on only at runtime and only through the loader.

Restate code has a rule of its own, which keeps it behind a few named files so no other module comes to depend on Restate unnoticed. `src/__tests__/restate-boundary.test.ts` lets only `src/restate/`, the door adapters it lists, and each add-on's `restate/` folder and `addon.ts` import it, and reads each file's imports from its syntax tree in the same way. An add-on's manifest is where it hands its Restate contributions to the host, so no other file in its folder imports Restate code. Its own `__tests__/` folder is left out of that check, as the host's is.
