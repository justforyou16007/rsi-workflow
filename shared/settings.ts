import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const rsiSettingsSchema = z.object({
  wikiRoot: z.string().default("~/.rsi-wiki"),
  mcpPort: z.number().int().min(1024).max(65535).default(17420),
  autoOrganizeEnabled: z.boolean().default(true),
  autoOrganizeCardThreshold: z.number().int().min(1).max(100).default(5),
  autoOrganizeIntervalHours: z.number().min(0.5).max(720).default(24),
  workerProviderOverride: z.string().default(""),
  verifierProviderOverride: z.string().default(""),
  organizerProviderOverride: z.string().default(""),
  notifyPeersOnRefresh: z.boolean().default(true),
});

export type RsiSettingsValues = z.infer<typeof rsiSettingsSchema>;

export const rsiSettings = defineSettings({
  id: "rsi-workflow",
  scope: "host",
  version: 1,
  schema: rsiSettingsSchema,
});
