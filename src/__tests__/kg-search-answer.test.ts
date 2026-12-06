import { describe, expect, it } from "vitest";
import { kgSearchAnswerFromSidecar, readKgSearchAnswer } from "../kg-search-answer.js";
import { kgSearchSidecarFixture, recordedKgSearchRow } from "./helpers/fixtures/kg-search.js";

const { score: _score, matched_by: _matchedBy, ...projected } = recordedKgSearchRow;

describe("kgSearchAnswerFromSidecar", () => {
  it("projects the recorded 2026-12-04 result to only the fields in use", () => {
    expect(kgSearchAnswerFromSidecar(kgSearchSidecarFixture())).toEqual({ results: [projected] });
  });

  it.each([
    null, 42, [], { ...recordedKgSearchRow, type: null },
    ...["iri", "type", "title", "snippet"].map(field => Object.fromEntries(Object.entries(recordedKgSearchRow).filter(([key]) => key !== field))),
  ])("skips a bad row (%j) and keeps other rows in order", bad => {
    const second = { ...recordedKgSearchRow, iri: "second" };
    expect(kgSearchAnswerFromSidecar(kgSearchSidecarFixture([recordedKgSearchRow, bad, second])))
      .toEqual({ results: [projected, { ...projected, iri: "second" }] });
  });

  it("selects the first text entry after non-text content", () => {
    const fixture = kgSearchSidecarFixture();
    expect(kgSearchAnswerFromSidecar({ content: [{ type: "image" }, ...fixture.content, { type: "text", text: "invalid" }] }))
      .toEqual({ results: [projected] });
  });

  it.each([
    { ...kgSearchSidecarFixture(), isError: true },
    { content: [{ type: "image" }] },
    { content: [{ type: "text", text: "invalid" }] },
    { content: [{ type: "text", text: "{}" }] },
    { content: [{ type: "text", text: '{"results":null}' }] },
    null,
  ])("returns undefined for unreadable sidecar output (%j)", value => {
    expect(kgSearchAnswerFromSidecar(value)).toBeUndefined();
  });
});

describe("readKgSearchAnswer", () => {
  it("checks the structured answer with the shared schema", () => {
    expect(readKgSearchAnswer({ results: [recordedKgSearchRow] })).toEqual({ results: [projected] });
    expect(readKgSearchAnswer({ results: [projected, { ...projected, type: null }] })).toBeUndefined();
    expect(readKgSearchAnswer(undefined)).toBeUndefined();
  });
});
