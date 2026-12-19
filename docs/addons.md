# Add-ons

An add-on is a feature that runs inside the orchestrator from a folder of its own under `src/addons/`. Deleting the folder removes the add-on and leaves the orchestrator building, starting and passing its tests. The first planned add-on is the release pipeline. The loader (`loadAddons`, `src/addon-loader.ts`) finds each add-on by its folder, reads its manifest, and checks that it was built for this orchestrator's major version, and an add-on that is broken or hangs fails alone. Nothing calls the loader yet. Later changes call it at startup, record each add-on, and let an add-on contribute tools, Restate services, tables and admin pages, each with a section here.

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

**The id.** The author writes it when the add-on is created, with `node -e "console.log(crypto.randomUUID())"`, which prints a lowercase UUID, so two ids compare as plain strings. It never changes, even when the add-on's name or title does. A name can be used again once an add-on is gone, and the id keeps the two add-ons apart.

**The name.** It has no hyphen, because a tool name allows only lowercase letters, digits and underscores (`TOOL_NAME_SHAPE`, `src/mcp.ts`). It has no underscore either, so the part of a tool's name before its first underscore always names its add-on, and two add-ons' tools can never share a name.

**The major.** The loader compares only the major version. It reads the running version from the `version` field of the package root's `package.json`, which the image copies to `/app` beside `dist/` (`Dockerfile`). A first-party add-on is built with the orchestrator in one tree, and a major version is where the orchestrator may break what add-ons rely on. A minimum version, for an add-on built outside this repository, is a later follow-up.

## What the loader gives

`loadAddons(options?)` returns one result per folder under its root, sorted by folder name. A result is `loaded`, with the manifest, or `failed`, with a failure code and its error text. The loader never throws because of an add-on's own fault.

| What the loader finds | Result |
| -- | -- |
| No root folder | An empty list |
| A file, not a folder, in the root | Ignored |
| A folder with no `addon.ts` or `addon.js` | `failed`, `no-entry` |
| An entry that throws when it is imported, a missing module inside it included | `failed`, `import-failed`, with the thrown message |
| An entry whose import does not finish within the time limit | `failed`, `import-failed`, "did not finish importing within <ms> ms" |
| No default export, or one that fails the schema | `failed`, `invalid-manifest`, naming the field at fault |
| A manifest that throws while the loader reads it, such as from a getter | `failed`, `import-failed`, with the thrown message |
| A manifest whose `name` differs from its folder's name | `failed`, `name-mismatch`, naming both |
| A manifest whose `orchestratorMajor` differs from the running major | `failed`, `wrong-major`, naming both majors |
| Two folders whose manifests are otherwise valid and give the same `id` | Both `failed`, `duplicate-id`, each naming the other folder |
| A valid manifest | `loaded` |

The loader checks that the entry exists before it imports it, because a missing module inside an existing entry throws the same `ERR_MODULE_NOT_FOUND` as a missing entry.

Two folders with one id are almost always a folder copied to start a new add-on, with its id left unchanged. The loader cannot tell which of the two the id belongs to, so neither loads until one of them has an id of its own.

`AddonLoadFailure` also holds `name-in-use`, which the loader never gives. It is the add-on record's, for an add-on whose name another add-on still holds.

Each option of `loadAddons` defaults to the real value, and a test passes its own:

| Option | Default |
| -- | -- |
| `root` | `addons/` beside the loader's module |
| `orchestratorVersion` | The `version` field of the package root's `package.json` |
| `importFn` | The runtime's `import()` |
| `importTimeLimitMs` | `ADDON_IMPORT_TIME_LIMIT_MS`, 30,000 |

## One add-on never holds up another

The add-ons load side by side (`Promise.allSettled`), so a failure or a wait in one leaves every other add-on its own result. Each import is bounded by `ADDON_IMPORT_TIME_LIMIT_MS`, 30 seconds of time the thread is free, the bound `BOOT_PROBE_TIMEOUT_MS` (`src/kg-provider.ts`) puts on the knowledge graph sidecar's boot probe: long enough for any real import, and short enough that a hung add-on fails instead of stalling the start. Loading side by side buys isolation, not speed, since Node evaluates one module at a time.

The limit counts free time because every module evaluates on one thread. While one add-on's top-level code runs, no other add-on's import and no timer can run, so a limit counting wall time would fail an add-on that was only waiting beside a slow one. The loader counts the limit in firings of an interval a thirtieth of it long instead, rounded up to a whole millisecond, so a limit that is not a multiple of 30 ms ends within one tick after it. Node fires an overdue repeating timer once, however long it waited, so time one add-on holds the thread costs an add-on beside it at most one tick, a second of the 30.

An add-on that hangs waiting, such as one whose top-level `await` never resolves, fails as `import-failed` once the limit passes. Node cannot stop a module's evaluation, so its import keeps running unseen, and nothing reads its result. The loader keeps nothing about a failure, so the next start loads every add-on again. Acting on a broken add-on is the operator's, never automatic.

An add-on whose top-level code never gives the thread back is bounded by nothing in the process: it holds up the start, as the orchestrator's own code would. Add-ons run in the orchestrator's process, as its own modules and `custom/` overrides do, so what bounds them is what bounds that code: review, and the image check that pull requests into `testing` and `main` run (`.github/workflows/orchestrator-image.yml`), which fails when the orchestrator does not report itself healthy within 120 seconds of starting.

## The import rule

`src/__tests__/addon-boundary.test.ts` checks every `.ts` file under `src/`:

- A file outside `src/addons/`, a test included, never imports from `src/addons/`, in any form, a type-only import included. An import of an add-on breaks the build, or the tests, when the add-on's folder is deleted.
- A file in one add-on's folder never imports from another add-on's folder, because removing one add-on would then break the other. Add-ons reach each other only through the orchestrator.
- An add-on may import host code, packages and its own files.

The test reads each file's module specifiers from TypeScript's syntax tree, so it sees every form: imports with bindings, bare and type-only imports, re-exports, namespace re-exports included, `import()` calls and types, `require` calls, module augmentations (`declare module "…"`) and triple-slash path references, with a literal path read through parentheses, `as` and `satisfies`. It cannot see a path that is computed, such as the loader's own `import()`, which reaches an add-on only at runtime and only through the loader.
