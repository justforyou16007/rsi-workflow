import type { ServerPaseoApi } from "../paseo-types.js";
import type { RsiSettingsValues } from "../../shared/settings.js";

export interface ProviderResolveInput {
  mainProvider: string | null;
  mainModel: string | null;
  roleOverride?: string;
  settingsOverride?: string;
}

export function formatProviderSpec(provider: string | null, model: string | null): string | null {
  const p = provider?.trim();
  if (!p) return null;
  const m = model?.trim();
  if (!m) return p;
  if (p.includes("/")) return p;
  return `${p}/${m}`;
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
  cwd?: string,
): Promise<string | undefined> {
  const providerName = extractProviderName(providerSpec);
  try {
    if (typeof paseo.providers?.listModes === "function") {
      const res = await paseo.providers.listModes(providerName, cwd ? { cwd } : undefined);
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
            m.label.toLowerCase().includes("auto"),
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

export async function resolveRoleProvider(
  paseo: ServerPaseoApi,
  input: ProviderResolveInput,
): Promise<string> {
  const directOverride = input.roleOverride?.trim();
  if (directOverride) return directOverride;

  const settingsOverride = input.settingsOverride?.trim();
  if (settingsOverride) return settingsOverride;

  const inherited = formatProviderSpec(input.mainProvider, input.mainModel);
  if (inherited) return inherited;

  try {
    const available = await paseo.providers.listAvailable();
    const first = available.providers[0];
    if (first) {
      const modelsRes = await paseo.providers.listModels(first.provider);
      const modelList = modelsRes.models ?? [];
      const preferred = modelList.find((m) => m.isDefault) ?? modelList[0];
      if (preferred) {
        return `${first.provider}/${preferred.id}`;
      }
      return first.provider;
    }
  } catch {
    // Fallback below.
  }

  return "claude";
}

export async function resolveWorkerAndVerifierProviders(
  paseo: ServerPaseoApi,
  settings: RsiSettingsValues,
  params: {
    mainProvider: string | null;
    mainModel: string | null;
    workerProviderOverride?: string;
    verifierProviderOverride?: string;
  },
): Promise<{ workerProvider: string; verifierProvider: string }> {
  const [workerProvider, verifierProvider] = await Promise.all([
    resolveRoleProvider(paseo, {
      mainProvider: params.mainProvider,
      mainModel: params.mainModel,
      roleOverride: params.workerProviderOverride,
      settingsOverride: settings.workerProviderOverride,
    }),
    resolveRoleProvider(paseo, {
      mainProvider: params.mainProvider,
      mainModel: params.mainModel,
      roleOverride: params.verifierProviderOverride,
      settingsOverride: settings.verifierProviderOverride,
    }),
  ]);
  return { workerProvider, verifierProvider };
}
