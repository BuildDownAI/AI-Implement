import { z } from "zod";

/** The `structuredContent` of `list_orchestrator_tools`: the tools the caller may see. */
export const ToolListAnswer = z.object({
  tools: z.array(z.object({
    name: z.string(),
    description: z.string(),
    inputSchema: z.record(z.string(), z.unknown()),
    annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).optional(),
  })),
});
export type ToolListAnswer = z.infer<typeof ToolListAnswer>;
