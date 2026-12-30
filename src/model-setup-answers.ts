// The `structuredContent` shapes of the six model setup tools (AII-2520), of
// `get_chatgpt_plan_status`, of `add_model_account`, of `update_model_account` and of
// `delete_model_account`. This module has no Restate import (docs/mcp-server.md
// § "A tool that code calls"), so it declares its own backend enum rather than importing
// `modelSettingsBackendSchema` from `src/restate/model-settings.ts`, which imports the SDK.
import { z } from "zod";

export const ModelSetupBackendSchema = z.enum(["fly-machines", "github-actions", "local-docker"]);

const ModelEntrySchema = z.record(z.string(), z.unknown());
const ModelSettingsMapSchema = z.record(z.string(), ModelEntrySchema);

/** `get_model_settings`: the runner's map. `allowedKeys` stays in the second text item only. */
export const GetModelSettingsAnswerSchema = z.object({
  backend: ModelSetupBackendSchema,
  settings: ModelSettingsMapSchema,
});

/** `set_model_settings`: the full map, and the per-key results only when the tool returns them. */
export const SetModelSettingsAnswerSchema = z.object({
  backend: ModelSetupBackendSchema,
  settings: ModelSettingsMapSchema,
  results: z.record(z.string(), z.object({ status: z.string(), reason: z.string().optional() })).optional(),
});

/** `get_ab_test_share` and `set_ab_test_share`. */
export const AbTestShareAnswerSchema = z.object({
  teamKey: z.string(),
  every: z.number(),
  stages: z.object({
    planning: z.number(),
    implementation: z.number(),
    review: z.number(),
  }),
});

/** `get_project_stage_settings`: the same fields as the text today. */
export const GetProjectStageSettingsAnswerSchema = z.object({
  teamKey: z.string(),
  agentMode: z.enum(["legacy", "configured"]),
  revision: z.number().nullable(),
  stages: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  accounts: z.array(z.object({
    profileId: z.string(),
    agent: z.string(),
    provider: z.string(),
    authMode: z.string(),
    status: z.string(),
  })),
});

/** `set_project_stage`: the `body` of the 200 result of `putProjectAgentConfigAction`. */
export const SetProjectStageAnswerSchema = z.object({
  projectKey: z.string(),
  enabled: z.boolean(),
  mode: z.enum(["legacy", "configured"]),
  stages: z.record(z.string(), z.record(z.string(), z.unknown())),
  abTestStages: z.array(z.string()),
  revision: z.number(),
  configRevisionId: z.string(),
  updatedAt: z.number(),
});

/** `get_chatgpt_plan_status`: the `PairingStatus` value; never a token. */
export const ChatGptPlanStatusAnswerSchema = z.object({
  connected: z.boolean(),
  email: z.string().nullable(),
  secondsLeft: z.number().nullable(),
  lastRefresh: z.string(),
});

/** `add_model_account` and `update_model_account`: the fields a caller uses; the answer carries more. */
export const AddModelAccountAnswerSchema = z.looseObject({
  profileId: z.string(),
  identity: z.string(),
  agent: z.string(),
  provider: z.string(),
  authMode: z.string(),
  profileStatus: z.string(),
});

/** `delete_model_account`: the deleted profile's id; the delete either happened or was refused. */
export const DeleteModelAccountAnswerSchema = z.object({
  profileId: z.string(),
  deleted: z.literal(true),
});

/** A refusal answer.`error` and `code` are independently optional, as each source supplies them. */
export const ModelSetupRefusalSchema = z.object({
  refused: z.object({
    status: z.number(),
    error: z.string().optional(),
    code: z.string().optional(),
  }),
});

export type GetModelSettingsAnswer = z.infer<typeof GetModelSettingsAnswerSchema>;
export type SetModelSettingsAnswer = z.infer<typeof SetModelSettingsAnswerSchema>;
export type AbTestShareAnswer = z.infer<typeof AbTestShareAnswerSchema>;
export type GetProjectStageSettingsAnswer = z.infer<typeof GetProjectStageSettingsAnswerSchema>;
export type SetProjectStageAnswer = z.infer<typeof SetProjectStageAnswerSchema>;
export type ChatGptPlanStatusAnswer = z.infer<typeof ChatGptPlanStatusAnswerSchema>;
export type AddModelAccountAnswer = z.infer<typeof AddModelAccountAnswerSchema>;
export type DeleteModelAccountAnswer = z.infer<typeof DeleteModelAccountAnswerSchema>;
export type ModelSetupRefusal =z.infer<typeof ModelSetupRefusalSchema>;
