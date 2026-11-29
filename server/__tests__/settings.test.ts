import assert from "node:assert/strict";
import test from "node:test";

// @ts-ignore Node's native TypeScript runner requires the explicit .ts extension.
import { DEFAULT_EXPERIMENTS_SETTINGS, ExperimentsSettingsSchema } from "../../shared/settings.ts";

test("ExperimentsSettingsSchema strips legacy compute default fields", () => {
  const parsed = ExperimentsSettingsSchema.parse({
    orxBinaryPath: "/opt/orx",
    orxDataDir: "/tmp/orx-data",
    defaultBackend: "slurm",
    defaultSlurmHost: "hpc3",
    autoWakeup: false,
    injectAgentTools: true,
  });

  assert.deepEqual(parsed, {
    orxBinaryPath: "/opt/orx",
    orxDataDir: "/tmp/orx-data",
    autoWakeup: false,
    injectAgentTools: true,
  });
  assert.equal("defaultBackend" in parsed, false);
  assert.equal("defaultSlurmHost" in parsed, false);
});

test("default settings contain only plugin-owned fields", () => {
  assert.deepEqual(Object.keys(DEFAULT_EXPERIMENTS_SETTINGS).sort(), [
    "autoWakeup",
    "injectAgentTools",
    "orxBinaryPath",
    "orxDataDir",
  ]);
});
