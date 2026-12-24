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

export type AddProjectAnswer = z.infer<typeof AddProjectAnswerSchema>;
export type ListProjectsAnswer = z.infer<typeof ListProjectsAnswerSchema>;
