import type { PluginServerContext } from "@getpaseo/plugin/server";
import { experimentsSettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(experimentsSettings);
  return () => {};
}
