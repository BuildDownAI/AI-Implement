import { describe, expect, it } from "vitest";
import { reaperHtml, reaperScript } from "../pages/reaper.js";
import { mountAdminPage } from "../../__tests__/helpers/fixtures/admin-ui.js";

describe("reaper page", () => {
  it("lists the rules the summary route sends, each with its count from the last day", async () => {
    const { win, doc } = mountAdminPage({
      html: reaperHtml,
      script: reaperScript,
      route: "reaper",
      api: async (url) => {
        if (url === "/api/reaper/summary") {
          return {
            ok: true,
            status: 200,
            // Not the server's order, so a page that kept its own list would fail here.
            json: async () => ({ total24h: 2, byRule: { orphan: 2 }, lastSweepAt: null, rules: ["durable-expired", "orphan", "stale-terminal-job"] }),
          };
        }
        return { ok: true, status: 200, json: async () => [] };
      },
    });

    await win.loadReaper();

    const block = doc.getElementById("reaper-summary-block")!;
    expect([...block.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "24h total: 2",
      "durable-expired: 0",
      "orphan: 2",
      "stale-terminal-job: 0",
    ]);
  });
});
