// The `structuredContent` shapes of the project tools the control plane calls (AII-2576).
// This module has no Restate import (docs/mcp-server.md § "A tool that code calls"), so the
// handlers import it with `import type` and check their answers with `satisfies`.
import { z } from "zod";

/** `add_project`: the five fields of a created project, and `warnings` only when the save has them. */
export const AddProjectAnswerSchema = z.object({
  teamKey: z.string(),
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  syncJobId: z.number(),
  warnings: z.array(z.string()).optional(),
});

/** One entry of `list_projects`, as the text answer carries it. */
const ProjectSummarySchema = z.object({
  teamKey: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  executionMode: z.string(),
  provider: z.string(),
  paused: z.boolean(),
});

/** `list_projects`: the array the text holds today, wrapped because `structuredContent` is a record. */
export const ListProjectsAnswerSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});

/** `create_issue`: the created issue's human-readable key and its tracker URL. */
export const CreateIssueAnswerSchema = z.object({
  identifier: z.string(),
  url: z.string(),
});

/** One entry of `get_issue_dispatch_status`'s `recentDispatches`, as the text answer carries it. */
const DispatchSummarySchema = z.object({
  dispatchedAt: z.number(),
  phase: z.string().nullable(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  prUrl: z.string().nullable(),
  failureMessage: z.string().nullable(),
});

/** `get_issue_dispatch_status`: the fields the control plane reads, newest dispatch first. */
export const IssueDispatchStatusAnswerSchema = z.object({
  identifier: z.string(),
  inFlight: z.boolean(),
  recentDispatches: z.array(DispatchSummarySchema),
});

/** `update_project_settings`: `changed` is empty when the call changes nothing. */
export const UpdateProjectSettingsAnswerSchema = z.object({
  teamKey: z.string(),
  dryRun: z.boolean(),
  changed: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })),
  syncJobId: z.number().optional(),
});

export type UpdateProjectSettingsAnswer = z.infer<typeof UpdateProjectSettingsAnswerSchema>;
export type AddProjectAnswer = z.infer<typeof AddProjectAnswerSchema>;
export type ListProjectsAnswer = z.infer<typeof ListProjectsAnswerSchema>;
export type CreateIssueAnswer = z.infer<typeof CreateIssueAnswerSchema>;
export type IssueDispatchStatusAnswer = z.infer<typeof IssueDispatchStatusAnswerSchema>;
