/** Recorded from the testing orchestrator on 2026-12-04 (AII-2253). */
export const recordedKgSearchRow = {
  iri: "https://kg.builddown.dev/resource/comment/AII-944/0",
  type: "Learning",
  title: "AII-944 build-down learnings — Extend runner configuration with a resolved stage snapshot",
  snippet: "# ai-implement-build-down-learnings\n\n**Driven by:** Codex App · GPT-6",
  score: 0.0164,
  matched_by: ["semantic"],
};

export function kgSearchSidecarFixture(results: unknown[] = [recordedKgSearchRow]) {
  return { content: [{ type: "text", text: JSON.stringify({ results }) }] };
}
