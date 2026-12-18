# Open model providers

An open model on OpenRouter is served by many companies. OpenRouter picks one for each request. This page says which companies may receive our requests, how the limit is set, and how to add a model.

## The rule

Operator decision, 2026-12-17:

- A request that carries project code does not go to a provider that is a Chinese company, or is owned by one.
- If the owner of a provider is not clear, treat the provider as not allowed.
- Every open model has a provider list on every runner backend **before** a project uses it.

The rule is about the company that serves the model, not the company that made it. DeepSeek, Kimi and GLM are Chinese models with open weights. They are allowed when an allowed provider serves them.

A request with no provider list can go to any provider of the model. That is the default, so a missing list is a fault.

## Providers that are not allowed

Checked 2026-12-17. `headquarters` is the value in OpenRouter's [provider list](https://openrouter.ai/api/v1/providers).

| Slug | Company | `headquarters` |
|---|---|---|
| `alibaba` | Alibaba Cloud | SG |
| `baidu` | Baidu | CN |
| `stepfun` | StepFun, Shanghai ([source](https://www.caixinglobal.com/2026-04-21/in-depth-chinas-scrutiny-of-offshore-listing-structure-clouds-ai-firms-ipo-paths-102436517.html)) | CN |
| `streamlake` | StreamLake, a Kuaishou brand ([source](https://www.caixinglobal.com/2022-08-11/kuaishou-dives-into-cloud-services-and-chipmaking-101924698.html)) | CN |
| `siliconflow` | SiliconFlow, Beijing, with a Singapore entity ([source](https://www1.hkexnews.hk/app/sehk/2026/108701/a134761/sehk26063002989.pdf)) | SG |
| `nex-agi` | Nex AGI, started by the Shanghai Innovation Institute ([source](https://nex-agi-readme.static.hf.space/README.md)) | CN |
| `moonshotai` | Moonshot AI, Beijing | SG |
| `z-ai` | Z.AI (Zhipu), Beijing ([source](https://english.beijing.gov.cn/investinginbeijing/Investmentnews/202603/t20260302_4546344.html)) | SG |
| `minimax` | MiniMax, Shanghai ([source](https://www.caixinglobal.com/2026-06-01/minimax-eyes-shanghai-listing-as-china-ai-firms-chase-capital-102449938.html)) | SG |
| `novita` | Owner not clear: OpenRouter lists China, its terms use Delaware law | CN |

This list is not complete. OpenRouter adds providers at any time.

**Do not use `headquarters` alone.** Five of the companies above show `SG`. Look up the owner.

## How the limit works

The limit is the `provider` object in a model's `body`, in the [model settings](stage-agent-configuration.md#model-settings) of each runner backend:

```json
{
  "contextTokens": 1000000,
  "body": {
    "provider": {
      "only": ["cohere/fp8", "deepinfra/fp8", "morph/fp8", "inference-net/us"],
      "order": ["cohere/fp8", "deepinfra/fp8", "morph/fp8", "inference-net/us"],
      "allow_fallbacks": true
    }
  }
}
```

- `only` is the limit. `allow_fallbacks: true` moves a failed request to another provider **in `only`**, never outside it.
- `order` alone is not a limit. With fallbacks on, OpenRouter goes on to providers that are not in `order`.
- `ignore` blocks named providers but lets in each new one. Use `only`.
- `order` turns OpenRouter's sticky routing off. The first provider still gets each request while it is up, so its prompt cache stays in use.
- Use the full slug (`deepinfra/fp8`). It fixes the precision too. A base slug (`deepinfra`) matches each variant and region of that provider.

Four things leave a request without a limit:

1. **A new orchestrator.** The built-in entries (`DEFAULT_MODEL_SETTINGS` in `src/model-settings.ts`) hold only `contextTokens`. Save the lists before its first run with an open model. On an orchestrator that the BuildDown control plane runs, once the control plane's provider lists ship ([CON-282](https://linear.app/eudoxus/issue/CON-282/read-and-change-an-orchestrators-model-setup-and-send-the-open-model)), change the lists on the control plane's Platform settings page. Its Apply replaces `body.provider` of each listed model, so a list saved here by hand is replaced.
2. **Another backend.** Each backend has its own map. Save the entry on `fly-machines`, `github-actions` and `local-docker`. The runner mode can move a project from one to another.
3. **Another model id.** The key is the exact id. `z-ai/glm-5.3:floor` does not use the entry of `z-ai/glm-5.3`, and the runner gives no warning.
4. **A local run, the dev harness, or a runner that an older orchestrator started.** They carry no settings map, so the runner uses the built-in entries.

A failed read is safe: when the orchestrator cannot read the map, it does not launch the run (`src/managed-dispatch-auth.ts`).

## Add or change a model

1. Read the endpoints: `https://openrouter.ai/api/v1/models/<model>/endpoints`.
2. Find the owner of each provider you want. Use a source outside OpenRouter.
3. Keep providers that OpenRouter shows as [zero retention, no training](https://openrouter.ai/docs/guides/privacy/provider-logging).
4. Compare the price of a typical run. For builds, compare the cached input price first, because most build input is cached.
5. Prefer `fp8` to `fp4`. Choose two providers or more, so that one that is down does not stop a run.
6. Save the entry on each backend. Follow [Saving the map safely](stage-agent-configuration.md#saving-the-map-safely). On an orchestrator that the BuildDown control plane runs, once the control plane's provider lists ship ([CON-282](https://linear.app/eudoxus/issue/CON-282/read-and-change-an-orchestrators-model-setup-and-send-the-open-model)), change the lists on the control plane's Platform settings page. Its Apply replaces `body.provider` of each listed model, so a list saved here by hand is replaced. An orchestrator that no control plane runs keeps this hand step, because forks use this page.
7. Read each map back and compare.
8. After the first run, open OpenRouter's Activity page, group by provider, and confirm that only listed providers appear.

Do this check again when a listed provider changes its owner or leaves the model.

## Account-wide protection

OpenRouter's [privacy settings](https://openrouter.ai/settings/privacy) apply to every key and model of one account. They are a second layer, not a replacement for the lists.

| Setting | Covers | Does not cover |
|---|---|---|
| Ignored Providers | Each provider named there, for every request | A new provider that nobody added |
| Zero Data Retention | Each endpoint that stores prompts, or whose policy is unknown | A provider that is not allowed but stores nothing |

Neither setting covers a request that does not go through OpenRouter. An account owner sets them; the orchestrator cannot.
