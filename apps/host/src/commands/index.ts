import type { Command } from "../cli";
import { alertsCommand } from "./alerts";
import { backupCommand } from "./backup";
import { nameCommand } from "./name";
import { publishCommand } from "./publish";
import { setupCommand } from "./setup";
import { statusCommand } from "./status";
import { uninstallCommand } from "./uninstall";
import { updateCommand } from "./update";
import { watchdogCommand } from "./watchdog";

export const COMMANDS: Record<string, Command> = {
  setup: setupCommand,
  status: statusCommand,
  publish: publishCommand,
  name: nameCommand,
  "backup-keys": backupCommand,
  alerts: alertsCommand,
  update: updateCommand,
  uninstall: uninstallCommand,
  /** Not in --help: run by anyone-host-watchdog.service. */
  watchdog: watchdogCommand,
};
