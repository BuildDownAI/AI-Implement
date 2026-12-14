# Standing rules for design and analysis work

These rules apply to all work on AI-Implement: plans, issues, ADRs, reviews, analysis, and code. They come from the operator (John, 2026-10-02). A plan or an issue that breaks one of them must say so and say why.

## 1. Verify every claim in code before you present it

A claim about how this system behaves is verified before it reaches the operator, an issue body, an ADR, or a doc. "Not verified yet" is not a finding. Do not present a theory as an analysis result.

* **Code behaviour:** open the file and read the function. Cite the path and the symbol. Grep for routes, tables, keys, and settings.
* **Engine or platform behaviour** (Restate, GitHub Actions, Fly): read the vendor documentation, and when the claim decides a design, prove it with a small experiment against the version this repo pins (for Restate: `@restatedev/restate-server` and `@restatedev/restate-sdk` from `package.json`). Record the commands and the result.
* **Infrastructure facts that code cannot show** (an app's Fly organization, an App installation's settings): state them as unverified, name the command or page that verifies them, and do not base a recommendation on them until they are checked.
* A doc, an ADR, a memory, a knowledge-graph hit, or an earlier issue is a lead, not a verification (see the skills repo `plugin/skills/bd-shared/anchor-verification.md`).

If a claim cannot be verified in the session, leave it out of the conclusions and list it under "not verified" with the step that would verify it.

## 2. Do not change or expand the rights a deployment needs

Prefer the design that needs no new right in GitHub, GitHub Actions, or any other customer-side system. A new right means a change at every customer and every running orchestrator, and it is hard to roll out.

Cost order, from the cheapest to the most expensive. Pick the cheapest level that works, and state the level in the plan:

| Level | What changes | Who acts | Reference |
|---|---|---|---|
| 1 | Orchestrator code or runner image only | Nobody outside our deploy | `docs/deployment.md` |
| 2 | A new field inside the `run_config` envelope | Nobody: the synced template already passes the envelope | `docs/workflow-envelope.md` |
| 3 | A change to a synced workflow template (a new `workflow_dispatch` input, a new step, a new `permissions:` entry) | Each target repo merges a sync PR | `docs/workflow-sync.md` |
| 4 | A new GitHub App permission, a new GitHub App event subscription, or a repository setting | The owner of each orchestrator's GitHub App changes the App settings (one App per orchestrator). A new permission also needs an org owner at each installation to accept it | `docs/deployment.md` § "GitHub App permissions", ADR 033 |

A design at level 3 or 4 needs an explicit decision by the operator before it is planned in detail. ADR 033 is the rule for run signals; this rule applies to every feature.

Re-check this rule from time to time. If a level-4 right becomes necessary for many features, decide it once for all of them, not one feature at a time.

## 3. Re-evaluate ADR rules as Restate use grows

Many ADRs record a decision for the context of their date: the first run kind on Restate, one workflow, one signal. As more run kinds move to Restate, that context changes.

* Before a new Restate design relies on an ADR rule, or is blocked by one, read the ADR's **Context** and the reason for each rejected alternative. Check that the reason still holds today, in code or by experiment (rule 1).
* If the reason no longer holds, say so in the plan and add a dated amendment to the ADR. If the reason still holds, a one-line note in the plan is enough.
* A rejected alternative is rejected for its stated reason only. Example: awakeables were removed from kg-refresh because the resolver was the `workflow_run` webhook, which needs a new GitHub App event subscription. The permission behind that event (Actions, read) was already held; the event subscription was the only missing right. An awakeable that needs no new right is allowed (ADR 033 and ADR 034, amendments of 2026-10-02).

The Restate-related ADRs today: 017, 018, 023, 025, 030, 031, 032, 033, 034.

## 4. Wrap a proven mechanism; do not rebuild it

When working behavior moves into Restate, into a new object, or behind a new caller (for example the control plane), keep the mechanism exactly as it was: the same command, the same arguments, the same order. Only the wrapper is new. A change to the mechanism itself is a separate decision by the operator, in its own issue, with the reason stated.

* **Why (2026-11-03):** AII-1609/1610 moved self-deploy into the `SelfDeploy` Restate object (correct) and in the same change replaced the proven single `flyctl deploy --remote-only` of the old `runDeploy` with `flyctl --build-only --push` plus a Machines API `updateMachine` call (not asked for). The Machines API could not resolve the new tag yet, so most testing-orchestrator deploys failed from 2026-11-01 to 2026-11-03. AII-1653 and AII-1660 were workarounds; AII-1681 restores the original command.
* **In a plan:** for each mechanism that moves, write "same command and arguments as before" and cite the old code (`git show <commit>^:<file>`). List any change to it as its own decision.
* **When a regression follows a move:** compare against the old code path first, before you add retries or waits.
* **Redeploys:** every merge into `testing` redeploys the testing orchestrator once. Put a multi-issue change to the orchestrator in a feature branch (`ai-implement/feature/<key>`), so that only the roll-up reaches `testing`.

## 5. Add missing reference data without a confirmation

A model that runs use but that has no price row gets no cost estimate. To add the row is a data step, not a decision.

- Find the models with the BuildDown Control Plane tool `list_unpriced_models`.
- Add each row with `add_model_price`. Use the recorded model name for `model` and the OpenRouter id for `openrouterId`. The tool reads the rates from OpenRouter.
- Call `list_unpriced_models` again. The model must not be in the answer.
- Record what you added in the related issue: a comment, or the learnings comment.
- When a new model goes into an A/B test row, add its price row in the same step.

Do not ask the operator before you add such a row, and do not file an operator issue for it. More values of this kind will come. Prefer automation to a hand step: file the issue that makes the step automatic (for price rows, CON-260).

The rule applies to additive reference data of this kind only. A setting change of an orchestrator or a project, a deploy, a merge and a pickup label still need the operator's word.

Operator decision, 2026-12-11 (AII-2321): the price rows of `z-ai/glm-5.4` and `moonshotai/kimi-k3.1-pro` waited more than one day for a confirmation that was not necessary.
