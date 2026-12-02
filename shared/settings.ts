import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PreferencesSchema = z.object({
  showAgentContextBar: z.boolean().default(true),
  showAgentSwarmBadge: z.boolean().default(true),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = {
  showAgentContextBar: true,
  showAgentSwarmBadge: true,
};

export const preferencesSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: PreferencesSchema,
});
