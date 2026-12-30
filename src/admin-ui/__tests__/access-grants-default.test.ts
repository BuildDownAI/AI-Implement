// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { accessHtml, accessScript } from "../pages/access.js";
import { mountAdminPage } from "../../__tests__/helpers/fixtures/admin-ui.js";

/** The set the server reports while no grant set is saved. */
const DEFAULT_PAGES = [
  "issues", "jobs", "pulls", "blockers", "pipelines", "sessions", "reaper", "audit", "customizations",
];

const DEFAULT_TEXT = "Default pages are in force. No grant set is saved yet.";

function mount(api: Parameters<typeof mountAdminPage>[0]["api"]) {
  let init: () => void = () => {};
  const mounted = mountAdminPage({
    html: accessHtml,
    script: accessScript,
    route: "access",
    api,
    before: (w) => {
      w.registerPage = (_route: string, fn: () => void) => { init = fn; };
    },
  });
  return { ...mounted, init: () => init() };
}

describe("Access page default page grants", () => {
  it("shows the default notice, and clears it after a save that stores the pages the editor showed", async () => {
    const posted: string[][] = [];
    const api = async (url: string, options?: { method?: string; body?: string }) => {
      if (url === "/api/access-grants") {
        if (options?.method === "POST") {
          posted.push(JSON.parse(options.body!).pages);
          return { ok: true, status: 200, json: async () => ({ granted: DEFAULT_PAGES, grantable: DEFAULT_PAGES, source: "stored" }) };
        }
        return { ok: true, status: 200, json: async () => ({ granted: DEFAULT_PAGES, grantable: DEFAULT_PAGES, source: "default" }) };
      }
      return { ok: true, status: 200, json: async () => ({ entries: [], env: [], changes: [] }) };
    };
    const { win, doc, init } = mount(api);
    init();

    const note = await vi.waitFor(() => {
      const found = doc.getElementById("grants-default-note")!;
      expect(found.textContent).toBe(DEFAULT_TEXT);
      return found;
    });
    // Inside the button, and set as a text node — no markup was parsed.
    expect(doc.getElementById("grants-section")!.contains(note)).toBe(true);
    expect(note.childNodes).toHaveLength(1);
    expect(note.childNodes[0].nodeType).toBe(3);

    (win.openGrantEditor as () => void)();
    await (win.saveGrants as () => Promise<void>)();

    expect(posted).toEqual([DEFAULT_PAGES]);
    expect(doc.getElementById("grants-default-note")!.textContent).toBe("");
  });

  it("does not show the notice when the source is stored", async () => {
    const api = async (url: string) => {
      if (url === "/api/access-grants") {
        return { ok: true, status: 200, json: async () => ({ granted: ["issues"], grantable: DEFAULT_PAGES, source: "stored" }) };
      }
      return { ok: true, status: 200, json: async () => ({ entries: [], env: [], changes: [] }) };
    };
    const { win, doc, init } = mount(api);
    init();

    // Wait for the load to have applied, not for the text's absence: the stored grant makes the
    // first checkbox checked once applyGrants has run.
    await vi.waitFor(() => {
      (win.openGrantEditor as () => void)();
      const box = doc.querySelector("#grant-list input[type=checkbox]") as HTMLInputElement | null;
      expect(box).not.toBeNull();
      expect(box!.checked).toBe(true);
    });
    expect(doc.getElementById("grants-default-note")!.textContent).toBe("");
  });
});
