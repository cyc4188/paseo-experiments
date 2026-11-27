import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ExperimentsSettingsSchema = z.object({
  orxBinaryPath: z.string().default(""),
  orxDataDir: z.string().default(""),
  defaultBackend: z.enum(["local", "slurm", "ssh"]).default("local"),
  defaultSlurmHost: z.string().default(""),
  autoWakeup: z.boolean().default(true),
  injectAgentTools: z.boolean().default(true),
});

export type ExperimentsSettings = z.infer<typeof ExperimentsSettingsSchema>;

export const DEFAULT_EXPERIMENTS_SETTINGS: ExperimentsSettings =
  ExperimentsSettingsSchema.parse({});

export const experimentsSettings = defineSettings({
  id: "paseo-experiments",
  scope: "host",
  version: 1,
  schema: ExperimentsSettingsSchema,
});
