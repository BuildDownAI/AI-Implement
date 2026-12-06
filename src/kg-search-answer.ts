import { z } from "zod";

/** The fields of one search result that a code caller uses. */
export const KgSearchRow = z.object({ iri: z.string(), type: z.string(), title: z.string(), snippet: z.string() });
export const KgSearchAnswer = z.object({ results: z.array(KgSearchRow) });
export type KgSearchAnswer = z.infer<typeof KgSearchAnswer>;

/** From the sidecar's tool result to the typed answer. Never throws. */
export function kgSearchAnswerFromSidecar(sidecarResult: unknown): KgSearchAnswer | undefined {
  try {
    const envelope = z.object({
      isError: z.boolean().optional(),
      content: z.array(z.unknown()),
    }).safeParse(sidecarResult);
    if (!envelope.success || envelope.data.isError) return undefined;
    const text = envelope.data.content.find((entry): entry is { type: "text"; text: unknown } =>
      typeof entry === "object" && entry !== null && "type" in entry && entry.type === "text");
    if (!text || typeof text.text !== "string") return undefined;
    const parsed = z.object({ results: z.array(z.unknown()) }).safeParse(JSON.parse(text.text));
    if (!parsed.success) return undefined;
    const results: KgSearchAnswer["results"] = [];
    for (const row of parsed.data.results) {
      const checked = KgSearchRow.safeParse(row);
      if (checked.success) results.push(checked.data);
    }
    return { results };
  } catch {
    return undefined;
  }
}

/** From a tool answer's structuredContent to the typed answer. Never throws. */
export function readKgSearchAnswer(structuredContent: unknown): KgSearchAnswer | undefined {
  const answer = KgSearchAnswer.safeParse(structuredContent);
  return answer.success ? answer.data : undefined;
}
