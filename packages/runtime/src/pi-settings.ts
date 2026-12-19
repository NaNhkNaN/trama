// Keep the trust boundary of pi's three settings consumers in one place.
// Import only types here. Loading pi stays lazy, including for non-agent runs.
import type { SettingsManager as Settings } from "@earendil-works/pi-coding-agent";
import type { AgentCall } from "./agent-backend.js";

/**
 * Settings as they are, but for what pi puts before every command of its
 * shell: there, first, that the command is told where a run's runner is
 * (see `AgentCall.runner`) — and then what the user has there.
 */
function toldOfTheRunner(settings: Settings, file: string): Settings {
  // (And nothing of a program's own bridge, should the process that serves the call have been started with any.)
  const said = `unset TRAMA_PORT TRAMA_INIT; export TRAMA_RUNNER='${file.replace(/'/g, `'\\''`)}'`;
  return Object.assign(Object.create(settings) as Settings, {
    getShellCommandPrefix: () => { const users = settings.getShellCommandPrefix(); return users ? `${said}\n${users}` : said; },
  });
}

export function settingsForCall(
  SettingsManager: typeof Settings, cwd: string, agentDir: string, extensions: AgentCall["extensions"],
) {
  if (extensions !== undefined && typeof extensions !== "boolean" && extensions !== "project") {
    throw new Error(`extensions is true, false or "project", not ${JSON.stringify(extensions)}`);
  }
  const trusted = extensions === "project";
  const userSettings = () => SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const projectSettings = () => SettingsManager.create(cwd, agentDir);

  return {
    // Discovery may install packages. Keep project skills and templates, but
    // only a trusted project can choose packages or the command that installs them.
    resources(): Settings | undefined {
      if (trusted) return undefined;
      const user = userSettings();
      return Object.assign(Object.create(projectSettings()) as Settings, {
        getProjectSettings(this: Settings) {
          const { packages: _ignored, ...rest } = SettingsManager.prototype.getProjectSettings.call(this);
          return rest;
        },
        getNpmCommand: () => user.getNpmCommand(),
      });
    },
    extensions: () => SettingsManager.create(cwd, agentDir, { projectTrusted: trusted }),

    // Read the base for user extensions before loading their code. Resolve
    // shell settings at session creation, when pi actually needs them.
    prepareSession() {
      const wary = extensions && !trusted
        ? Object.assign(Object.create(projectSettings()) as Settings, { isProjectTrusted: () => false })
        : undefined;
      return (runner?: string): Settings => {
        const base = wary ?? projectSettings();
        const user = trusted ? undefined : userSettings();
        const shells = !user ? base : Object.assign(Object.create(base) as Settings, {
          getShellCommandPrefix: () => user.getShellCommandPrefix(),
          getShellPath: () => user.getShellPath(),
        });
        return runner === undefined ? shells : toldOfTheRunner(shells, runner);
      };
    },
  };
}
