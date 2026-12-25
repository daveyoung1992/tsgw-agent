import { existsSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, getAgentDir, loadSkills, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readAppUpdate } from "@/lib/app-update-status";
import { readPluginReport } from "@/lib/plugin-report";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { getAwaitingInputRpcSessionIds, getRpcSessionDebugSnapshots, getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { readSubagentSettings } from "@/lib/subagent-settings";
import { listSubagentProfileSources } from "@/lib/subagents";
import { getTerminalStats } from "@/lib/terminal-manager";

export function idle() {
  // The summary getters install shutdown handlers if they have to create a registry.
  const running = new Set(globalThis.__piSessions ? getRunningRpcSessionIds() : []);
  const awaitingInput = globalThis.__piSessions ? getAwaitingInputRpcSessionIds().length : 0;
  for (const { snapshot } of getRpcSessionDebugSnapshots()) {
    if (snapshot.run.running) running.add(snapshot.sessionId);
  }
  const { count, exited } = getTerminalStats();
  const activeTerminals = count - exited;
  return {
    idle: running.size === 0 && awaitingInput === 0 && activeTerminals === 0,
    runningSessions: running.size, awaitingInput, activeTerminals,
  };
}

export async function version() {
  const { currentVersion, updateAvailable, releaseUrl } = await readAppUpdate();
  return { currentVersion, updateAvailable, releaseUrl };
}

function resources(cwd: string) {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, {
    projectTrusted: getProjectTrustStatus(cwd, agentDir).trusted,
  });
  if (settingsManager.drainErrors().length) throw new Error("Cannot read settings");
  return { cwd, agentDir, settingsManager };
}

// Preserve the updater's npm identity check, never a registry URL, git ref or local path.
const packageNamePattern = /^(?:@[\w.-]+\/)?[\w.-]+$/;
function npmIdentity(source: string) {
  const match = /^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[^\s]*)?$/.exec(source);
  return match ? `npm:${match[1]}` : null;
}

export async function components(cwd: string) {
  const { agentDir, settingsManager } = resources(cwd);
  const report = await readPluginReport(cwd, agentDir, settingsManager);
  return {
    diagnostics: report.diagnostics.map(() => ({})),
    packages: report.packages.map(({ packageName, status, version, source, counts }) => ({
      packageName: packageName && packageNamePattern.test(packageName) ? packageName : null,
      version: version && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ? version : null,
      status, source: npmIdentity(source), counts: { extensions: counts.extensions },
    })),
    standaloneExtensions: report.standaloneExtensions.map(({ name, enabled }) => ({ name, enabled })),
  };
}

export async function capabilities(cwd: string) {
  // DefaultResourceLoader.reload() can install a missing package and discovers
  // context and system prompts. Use its enabled skill paths and SDK parser only.
  const options = resources(cwd);
  const paths = await new DefaultPackageManager(options).resolve(async () => "skip");
  const skillPaths = new Set<string>();
  for (const { path, enabled, metadata } of paths.skills) {
    if (!enabled) continue;
    const file = join(path, "SKILL.md");
    const root = metadata.source === "auto" || metadata.origin === "package";
    skillPaths.add(root && existsSync(file) ? file : path);
  }
  const result = loadSkills({ cwd, agentDir: options.agentDir, skillPaths: [...skillPaths], includeDefaults: false });
  const profiles = listSubagentProfileSources(cwd, { includeProject: false })
    .map(p => ({
      scope: p.scope, name: p.name, enabled: p.enabled, tools: p.tools,
      loadExtensions: p.loadExtensions, loadSkills: p.loadSkills, mcp: p.mcp, codemode: p.codemode,
      inheritContext: p.inheritContext, promptMode: p.promptMode,
      // Only presence matters for fields that must be empty in managed profiles.
      extensionTools: p.extensionTools?.length ? ["redacted"] : [],
      skills: p.skills?.length ? ["redacted"] : [],
      model: p.model ? "redacted" : undefined, thinking: p.thinking ? "redacted" : undefined,
    }));
  return {
    settings: { enabled: readSubagentSettings().builtInEnabled },
    profiles: { profiles },
    skills: {
      skills: result.skills.map(({ name }) => ({ name })),
      diagnostics: result.diagnostics.map(() => ({})),
    },
  };
}
