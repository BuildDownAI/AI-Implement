import { readFileSync } from "node:fs";
import { fakeFetch } from "./fake-fetch.js";

export const githubContractRoot = new URL("../fixtures/contracts/github-token/", import.meta.url);
export const readGithubContract = (name: string) => readFileSync(new URL(name, githubContractRoot));
export const recording = (name: string) => JSON.parse(readGithubContract(name).toString());
export const githubIssuer = "https://control.example";
export const githubControlSecret = "test-client-secret";
export const githubControlBearer = "test-control-bearer";
export const wholeGithubAnswer = recording("ok-whole-install.json").response.body as {
  token: string; expiresAt: string; installationId: number; account: { login: string };
  appSlug: string; permissions: Record<string, string>; installationPermissions: Record<string, string>;
  repositorySelection: "all" | "selected";
};

/** Producer answers, in order; exhausted sequences are rejected by the shared harness. */
export function githubRecordingFetch(names: string[]) {
  return fakeFetch({
    "POST /api/auth/oauth2/token": { json: { access_token: githubControlBearer } },
    "POST /api/connections/github/token": names.map(name => {
      const response = recording(name).response;
      return { status: response.status, headers: response.headers, json: response.body };
    }),
  }).install();
}
