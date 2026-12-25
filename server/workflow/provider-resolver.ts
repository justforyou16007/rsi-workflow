import { resolve } from "node:path";
import type { ServerPaseoApi } from "../paseo-types.js";

// Workspace panels don't identify a selected chat. Prefer the last user message,
// not updatedAt: a late assistant response shouldn't switch the main session.
export async function mainSessionProvider(
  paseo: ServerPaseoApi,
  root: string,
  workspaceId?: string
): Promise<string> {
  let latest = -Infinity;
  let spec: string | undefined;
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ page: { limit: 100, cursor } });
    for (const { agent, project } of page.entries) {
      if (
        agent.archivedAt || agent.background || agent.internal ||
        agent.labels?.rsiRole || /^(rsi:|RSI 角色审核|wiki-organizer)/i.test(agent.title ?? "")
      ) continue;
      if (workspaceId && agent.workspaceId) {
        if (agent.workspaceId !== workspaceId) continue;
      } else {
        const checkout = project?.checkout;
        const dir = checkout?.isGit ? checkout.worktreeRoot : agent.cwd;
        if (resolve(dir) !== root) continue;
      }
      // Never prefer a newly created empty chat over an actual conversation.
      const time = agent.lastUserMessageAt ? Date.parse(agent.lastUserMessageAt) : 0;
      if (time > latest) {
        latest = time;
        const model = agent.model?.trim();
        spec = model && agent.provider ? `${agent.provider}/${model}` : undefined;
      }
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  if (!spec) throw new Error(
    "无法读取主会话模型，请在当前工作区的主会话选择模型并发送消息，或在 RSI 设置中指定 provider/model。"
  );
  return spec;
}

export function extractProviderName(providerSpec: string): string {
  const trimmed = providerSpec.trim();
  const slashIdx = trimmed.indexOf("/");
  return (slashIdx > 0 ? trimmed.slice(0, slashIdx) : trimmed).toLowerCase();
}

const AUTO_MODE_PREFERENCE_ORDER = [
  "auto",
  "auto-review",
  "acceptEdits",
  "full-access",
  "bypassPermissions",
] as const;

/**
 * Selects the best automatic (non-blocking) `modeId` supported by the target provider:
 * 1. Queries `paseo.providers.listModes(providerName, { cwd })` first so we never send a
 *    mode rejected by the current provider or transport (e.g. Claude Bedrock/Vertex where
 *    `auto` is hidden and `acceptEdits` / `bypassPermissions` is available).
 * 2. Picks the first available mode in preference order: `auto` -> `auto-review` ->
 *    `acceptEdits` -> `full-access` -> `bypassPermissions` (or any mode whose id/label
 *    contains "auto").
 * 3. If `listModes` fails or is unavailable on older daemons, falls back to `"auto"` for
 *    known providers (`claude`, `codex`) and `undefined` otherwise so creation never breaks.
 */
export async function resolveAutoModeId(
  paseo: ServerPaseoApi,
  providerSpec: string,
  cwd?: string
): Promise<string | undefined> {
  const providerName = extractProviderName(providerSpec);
  try {
    if (typeof paseo.providers?.listModes === "function") {
      const res = await paseo.providers.listModes(
        providerName,
        cwd ? { cwd } : undefined
      );
      const modes = res.modes ?? [];
      if (modes.length > 0) {
        const byId = new Map(modes.map((m) => [m.id, m]));
        for (const preferred of AUTO_MODE_PREFERENCE_ORDER) {
          if (byId.has(preferred)) {
            return preferred;
          }
        }
        const fuzzyAuto = modes.find(
          (m) =>
            m.id.toLowerCase().includes("auto") ||
            m.label.toLowerCase().includes("auto")
        );
        if (fuzzyAuto) {
          return fuzzyAuto.id;
        }
      }
    }
  } catch {
    // Fall through to safe provider fallback below.
  }

  if (providerName === "claude" || providerName === "codex") {
    return "auto";
  }
  return undefined;
}
