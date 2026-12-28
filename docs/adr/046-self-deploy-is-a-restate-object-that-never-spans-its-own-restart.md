# 046. Self-deploy is a Restate object that never keeps an invocation open across its own restart

**Status:** Accepted
**Date:** 2026-10-29
**References:** ADR 023, [AII-1607](https://linear.app/eudoxus/issue/AII-1607), [CON-81](https://linear.app/eudoxus/issue/CON-81/update-an-orchestrator-to-the-newest-testing-or-main-build-from-the)

## Context

Self-deploy replaces the machine that runs the orchestrator's own Restate server. Two checks count every invocation that is not `completed` and not `scheduled`: the deploy drain (`queryNonCompletedInvocations`, `src/restate/endpoint.ts`) and the boot registration, which forces only when that count is 0. The old self-deploy was a plain async function: a crash during the drain lost the deploy, and boot guessed the outcome.

## Decision

Self-deploy is the Virtual Object `SelfDeploy` (`src/restate/self-deploy.ts`), keyed by the Fly app name. Each step is a short handler: `start`, then `checkDrain`, then `apply`, then `verify`. A step moves to the next one with a delayed send, never with `ctx.sleep`, so between steps only a `scheduled` call exists, and both checks ignore it (the same rule as the KG hold, AII-1402). `apply` schedules `verify` before it changes the image, and it returns before Fly stops the machine. `verify` runs on the new code and records the outcome. The deploy hold is set by `start` and cleared by `finish()` when the deploy ends, whether it succeeded, failed (`drain-timeout`, `apply-failed`, `verify-timeout`) or was cancelled. `cancel` works only while the deploy is draining and answers `too-late` after that.

Every orchestrator changes its code the same way: the machine's image only, with the Machines API. The image comes from one rule. An orchestrator with no knowledge graph (`kgSourceRepo` unset) uses the published image `<branch>-<sha7>` and refuses with `image-not-published` when there is none; an orchestrator with a knowledge graph builds its own image. `start` also refuses with `not-configured` or `head-unknown`.

The `SelfDeploy` option `applyFlyToml` (default off, set through the `setOptions` handler) runs `flyctl deploy --image <ref> --detach` with the repo `fly.toml` instead. `setOptions` refuses it with `apply-fly-toml-refused` when `FLY_IMAGE_APP` is set (the control plane created that machine and owns its config), and `apply` falls back to the image-only path if the option is set later.

Only a human orchestrator admin, the control plane's deploy-scoped token, and internal calls may start a deploy.

## Alternatives considered

- **One workflow with `ctx.sleep`**: the drain waits for the deploy itself, and the boot registration declines while the deploy invocation is open. A per-service exclusion in both checks would fix it, but `docs/restate.md` rejects exclusions by service ("the rule is about the status").
- **`flyctl deploy` with `fly.toml` on every orchestrator**: runs 20 minutes and is stopped part way, so the step never completes; on a created orchestrator it applies the BD orchestrator's VM and mount.
- **Build from source when no published image exists**: builds an image that CI did not test.
- **Map the deploy scope to the admin role**: the control plane would reach every admin write tool.

## Consequences

- A crash during the drain resumes after boot; the hold stays set until the deploy ends (`verify`, `cancel`, or a failure).
- The `SelfDeploy` journal must stay compatible across versions, because a retried `apply` runs on the new code. A journal snapshot test (`src/__tests__/restate/self-deploy-journal.restate.test.ts`) guards it.
- A change to the VM size or the mount needs `applyFlyToml`, or a manual `fly deploy`.
- Follow-on: load the knowledge graph at runtime, so that one image serves every orchestrator.

## Amendment (2026-11-24): the published image is on GHCR, and `start` checks that anyone can pull it

**The published image is the watched repository owner's GHCR image** ([AII-1837](https://linear.app/eudoxus/issue/AII-1837)). An orchestrator with no knowledge graph applies `ghcr.io/<owner, lowercased>/ai-implement-orchestrator:<branch>-<sha7>`, where the owner is the watched repository's, so the publication status `start` reads and the image it applies always name the same repository. A machine with `FLY_IMAGE_APP` keeps `registry.fly.io/<FLY_IMAGE_APP>:<branch>-<sha7>`: the control plane created it in the Fly organization that owns that image app. The rule's first form named only Fly's registry, which only the owning organization can pull from, so every self-hosted orchestrator without a knowledge graph failed at `apply`, after its drain.

**The operator contract.** A self-hosted orchestrator, with or without a knowledge graph, updates itself with its own `FLY_DEPLOY_TOKEN` and GitHub App, and needs no access to BuildDown's Fly organization or registry. A change to the image rule has to keep that true.

**`start` refuses an image nobody can pull, before the hold.** Inside the existing "find target" step, after the publication status, `start` reads a GHCR image the way another Fly organization pulls it: a pull token requested with no credentials, then the manifest. A refusal there is the existing `image-not-published`, with a log line naming the image. The step's name, its result and the refusal codes are unchanged, so the journal stays compatible (Consequences above). This is not the registry check AII-1645 replaced with the publication status: that one needed access to BuildDown's Fly registry, which tenants do not have, while an anonymous read needs no credential.

**Each copy has its own publication status.** `orchestrator-image/public` says the GHCR copy can be pulled anonymously, and `orchestrator-image/published` keeps the meaning every earlier release reads: the Fly image app holds the copy. `start` reads the status of the copy it would apply (`publicationContext`, src/deploy-availability.ts), so a status never stands for a copy that was not pushed: a fork that publishes without a Fly token sets only `public`, and a control-plane machine watching that fork refuses before the hold instead of draining for a tag its image app never received. The publish job builds the image once on its runner, refuses one that could hold a private knowledge graph, pushes it to GHCR, reads that copy anonymously and sets `public`, then, given the token, pushes it to Fly's registry and sets `published`. The job creates the package with `GITHUB_TOKEN`, so it takes the visibility of the repository the job runs in: public for this repository, and private for a private fork, whose owner makes it public once ([deployment.md](../deployment.md) § Self-deploy, "Publishing shared images").

**The rejected alternatives, re-checked** (standing rule 3). "Build from source when no published image exists" still holds: the published path applies only an image CI built. The other two are unaffected.

## Amendment (2026-12-17): the images can be built on Fly before the hold

**The decision of 2026-12-16 ([AII-2369](https://linear.app/eudoxus/issue/AII-2369/decide-where-ai-implement-images-are-built-before-self-deploys-remote)) replaces the one of 2026-11-02 ([AII-1613](https://linear.app/eudoxus/issue/AII-1613/load-the-knowledge-graph-at-runtime-so-every-orchestrator-deploys-from)).** With the option `buildOnFly` on (and no `KG_SOURCE_REPO`), `start` does not look for a published image. It records the deploy as `draining` with `building`, sets no hold, and the shared `buildImages` handler builds the runner image (`Dockerfile.session`, the sessions token) and then the orchestrator image (`Dockerfile`, the deploy token, with `RUNNER_IMAGE`) on Fly, each from `docker.io` and then `mirror.gcr.io`. `imagesBuilt` then sets the hold and the existing drain and `apply` run unchanged. A failed orchestrator build ends the deploy `failed` / `apply-failed`. No phase and no reason is new, because the control plane accepts only those it knows.

**Why "Build from source … builds an image that CI did not test" no longer decides.** GitHub is not a safe single builder: a GitHub outage or a registry limit stops every orchestrator at once. And each pull request already builds the orchestrator image and starts it (`orchestrator-image.yml`), so CI tests the build that Fly repeats.

**The history of standing rule 4, and why a separate build is used again.** [AII-1660](https://linear.app/eudoxus/issue/AII-1660/wait-until-the-built-orchestrator-image-is-visible-to-fly-before) added a wait until Fly could see a built image, and [AII-1681](https://linear.app/eudoxus/issue/AII-1681/deploy-a-built-orchestrator-image-with-one-flyctl-deploy-command-again) went back to one `flyctl deploy` command that builds, pushes and releases. That command applies `fly.toml`, and control-plane machines must not get it: it would change their VM size and mount. So the build is separate again (`--build-only --push`), and the machine changes only its image, as for a published image. That brings back the delay AII-1660 handled: `apply` treats a Machines API 400 that says `failed to get manifest ... not found` as a tag Fly has not seen yet, waiting 5 seconds and retrying for at most 2 minutes apart from its ordinary attempts, while every other 4xx stays final.

**Rejected: one orchestrator that builds for all.** It needs a key that can write to GHCR, and a step that copies the image to every other registry.

The `KG_SOURCE_REPO` build is unchanged.

## Amendment (2026-12-27): the boot registration can force with calls open, for a change limited to add-on tools

**The Context's "forces only when that count is 0" no longer holds alone** ([AII-2378](https://linear.app/eudoxus/issue/AII-2378)). The count is now in `src/restate/admin-api.ts`, and the boot registration also forces with calls open when the caller's rule gives a reason: startup's `allowForceForAddonTools` gives one only when every handler that changed is an add-on tool, answering `registered-allowed-force` ([ADR 023's amendment of 2026-12-27](023-run-the-restate-server-as-an-orchestrator-sidecar.md#amendment-2026-12-27-two-registrations-force-with-calls-open-each-for-a-stated-reason)). The count itself is unchanged: the drain and the boot registration still leave out `scheduled` calls, so the delayed sends between `SelfDeploy`'s steps hold neither. The one check that counts them is the removal of an add-on's leftover deployment, since nothing serves a send once its deployment is gone, and that cleanup never touches the core's deployment.

**The rejected alternative, re-checked** (standing rule 3). "A per-service exclusion in both checks" stays rejected, since the count is still by status. The add-on tools rule leaves the count as it is and decides only whether a changed manifest may force. It reads which handlers changed, not which service an open call belongs to, so a change to `SelfDeploy` or any other built-in service still waits for the drain.

