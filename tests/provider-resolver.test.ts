import { expect, it } from "vitest";
import type { ServerPaseoApi } from "../server/paseo-types.js";
import { mainSessionProvider } from "../server/workflow/provider-resolver.js";

const entry = (fields: object) => ({
  agent: {
    cwd: "/repo", workspaceId: "here", provider: "claude", model: "wrong",
    lastUserMessageAt: "2026-06-03", ...fields,
  },
});
function api(...pages: object[][]) {
  return { agents: {
    list: async ({ page }: { page: { cursor?: string } }) => {
      const index = Number(page.cursor ?? 0);
      const nextCursor = pages[index + 1] ? String(index + 1) : null;
      return { entries: pages[index], pageInfo: { nextCursor } };
    },
  } } as unknown as ServerPaseoApi;
}

it("inherits the most recent user conversation across pages within the workspace", async () => {
  const paseo = api([
    entry({ workspaceId: "other" }), entry({ archivedAt: "2026-06-03" }),
    entry({ background: true }), entry({ internal: true }),
    entry({ labels: { rsiRole: "role-review" } }), entry({ title: "rsi:producers/test" }),
    entry({ lastUserMessageAt: "2026-06-01" }),
  ], [entry({ provider: "codex", model: "proxy/custom", lastUserMessageAt: "2026-06-02" })]);
  await expect(mainSessionProvider(paseo, "/repo", "here")).resolves.toBe("codex/proxy/custom");
});

it("does not substitute another project or an older model when the main model is missing", async () => {
  const paseo = api([
    entry({ cwd: "/other" }), entry({ model: null }),
    entry({ lastUserMessageAt: "2026-06-01" }),
  ]);
  await expect(mainSessionProvider(paseo, "/repo")).rejects.toThrow("主会话模型");
  await expect(mainSessionProvider(paseo, "/missing")).rejects.toThrow("主会话模型");
});
