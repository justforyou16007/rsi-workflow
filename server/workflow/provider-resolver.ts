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
