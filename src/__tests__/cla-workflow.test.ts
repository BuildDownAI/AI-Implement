import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

type Workflow = {
  on: Record<string, unknown>;
  jobs: {
    CLAAssistant: {
      steps: Array<{
        name?: string;
        if?: string;
        uses?: string;
        with?: Record<string, string>;
      }>;
    };
  };
};

const workflowText = readFileSync(".github/workflows/cla.yml", "utf8");
const workflow = parse(workflowText) as Workflow;

describe("CLA Assistant workflow", () => {
  it("runs only on newly created issue comments", () => {
    expect(workflow.on).toEqual({ issue_comment: { types: ["created"] } });
  });

  it("does not mention the blocked pull_request_target trigger", () => {
    expect(workflowText).not.toContain("pull_request_target");
  });

  it("runs CLA Assistant only for recheck and the configured signing sentence", () => {
    const step = workflow.jobs.CLAAssistant.steps.find((candidate) => candidate.name === "CLA Assistant");
    expect(step).toBeDefined();
    const signingSentence = "I have read the CLA Document and I hereby sign the CLA";
    expect(step?.if?.replace(/\s+/g, " ").trim()).toBe(
      `(github.event.comment.body == 'recheck' || github.event.comment.body == '${signingSentence}')`,
    );
    expect(step?.with?.["custom-pr-sign-comment"]).toBe(signingSentence);
  });

  it("does not check out repository code", () => {
    for (const step of workflow.jobs.CLAAssistant.steps) {
      expect(step.uses?.startsWith("actions/checkout")).not.toBe(true);
    }
  });
});
