import { NextResponse } from "next/server";
import { getPackageSource, isDisabledPackage, keyFor, readPluginReport } from "@/lib/plugin-report";
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
  type PackageSource,
} from "@earendil-works/pi-coding-agent";
import { cwdAccessRefusal, getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { toPluginScope } from "@/lib/plugin-updates";
import { invalidateModelRuntimeWithExtensions } from "@/lib/model-runtime";
import type {
  PluginScope,
  PluginsBulkResponse,
  PluginsResponse,
  PluginToggleResult,
} from "@/lib/api-types";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

type PluginAction = "install" | "remove" | "update" | "disable" | "enable";

/**
 * An enabled entry that is an object: it filters the package's resources, or
 * sets `autoload`. Disabling replaces its resource lists, and Pi Web keeps no
 * copy, so enabling it again cannot bring the filters back.
 */
function hasEntrySettings(entry: PackageSource): boolean {
  return typeof entry === "object" && !isDisabledPackage(entry);
}

const FILTERED_PACKAGE_ERROR =
  "Has resource filters, which disabling would remove; use the package's own switch";

/**
 * Disables or re-enables the given packages of one scope with a single
 * settings write. Returns the sources that scope does not configure, and with
 * `keepEntrySettings` the ones left enabled because disabling would drop
 * their filters.
 *
 * An entry already in the requested state is left exactly as it is, and
 * enabling keeps every key except the emptied resource lists (`autoload` on a
 * project entry, say), so neither drops what the entry configures.
 */
function setPackagesDisabled(
  settingsManager: SettingsManager,
  sources: readonly string[],
  scope: PluginScope,
  disabled: boolean,
  { keepEntrySettings = false }: { keepEntrySettings?: boolean } = {},
): { missing: Set<string>; kept: Set<string> } {
  const current = scope === "project"
    ? settingsManager.getProjectSettings().packages ?? []
    : settingsManager.getGlobalSettings().packages ?? [];
  const missing = new Set(sources);
  const kept = new Set<string>();
  let changed = false;
  const next = current.map((entry): PackageSource => {
    const source = getPackageSource(entry);
    if (!sources.includes(source)) return entry;
    missing.delete(source);
    if (isDisabledPackage(entry) === disabled) return entry;
    if (disabled && keepEntrySettings && hasEntrySettings(entry)) {
      kept.add(source);
      return entry;
    }
    changed = true;
    if (disabled) {
      return {
        ...(typeof entry === "string" ? { source: entry } : entry),
        extensions: [],
        skills: [],
        prompts: [],
        themes: [],
      };
    }
    if (typeof entry === "string") return source;
    const rest = { ...entry };
    delete rest.extensions;
    delete rest.skills;
    delete rest.prompts;
    delete rest.themes;
    return Object.keys(rest).length > 1 ? rest : source;
  });
  if (changed) {
    if (scope === "project") settingsManager.setProjectPackages(next);
    else settingsManager.setPackages(next);
  }
  return { missing, kept };
}

/** pi's `isLocalPath()`, which it does not export: any source without a remote prefix. */
function isLocalPackageSource(source: string): boolean {
  return !/^(npm|git|github|http|https|ssh|builtin):/.test(source.trim());
}

/**
 * Removes the entry the listing showed, then uninstalls what pi installed for
 * it. The panel sends the source exactly as settings.json stores it, and a
 * local path there is relative to the scope's settings folder (the agent dir,
 * or the project's `.pi`). pi's `removeAndPersist()` takes CLI input instead,
 * a path relative to the cwd, so it never matched a relative local entry and
 * removed nothing. A local package has nothing installed; `remove()` only
 * uninstalls npm and git sources, which read the same from any folder.
 */
async function removePackage(
  packageManager: DefaultPackageManager,
  settingsManager: SettingsManager,
  source: string,
  scope: PluginScope,
): Promise<boolean> {
  const current = scope === "project"
    ? settingsManager.getProjectSettings().packages ?? []
    : settingsManager.getGlobalSettings().packages ?? [];
  const next = current.filter((entry) => getPackageSource(entry).trim() !== source);
  if (next.length === current.length) return false;
  await packageManager.remove(source, { local: scope === "project" });
  if (scope === "project") settingsManager.setProjectPackages(next);
  else settingsManager.setPackages(next);
  await settingsManager.flush();
  const [failed] = settingsManager.drainErrors();
  if (failed) throw new Error(failed.path ? `${failed.path}: ${failed.error.message}` : failed.error.message);
  return true;
}

/**
 * The bulk form of enable/disable behind the panel's "Enable all" /
 * "Disable all". Each package gets its own result, so one the route refuses
 * (an untrusted project, a package removed since the panel loaded, a filtered
 * package it would have to strip to disable) does not stop the rest.
 *
 * SettingsManager never throws a failed load or write: it skips the write,
 * records the error, and `flush()` still resolves. Those errors are read back
 * and charged to their scope, or an unreadable settings.json would be reported
 * as a successful toggle.
 */
async function setPackageListDisabled(
  settingsManager: SettingsManager,
  packages: readonly { source: string; scope: PluginScope }[],
  disabled: boolean,
  projectTrusted: boolean,
): Promise<PluginToggleResult[]> {
  const errors = new Map<string, string>();
  for (const scope of ["global", "project"] as const) {
    const sources = packages.filter((pkg) => pkg.scope === scope).map((pkg) => pkg.source);
    if (sources.length === 0) continue;
    if (scope === "project" && !projectTrusted) {
      for (const source of sources) {
        errors.set(keyFor(source, scope), "Project resources must be trusted before modifying project plugins");
      }
      continue;
    }
    // "Disable all" must not wipe filters the operator set up by hand.
    const { missing, kept } = setPackagesDisabled(settingsManager, sources, scope, disabled, {
      keepEntrySettings: true,
    });
    for (const source of missing) errors.set(keyFor(source, scope), "Package is not configured");
    for (const source of kept) errors.set(keyFor(source, scope), FILTERED_PACKAGE_ERROR);
  }
  await settingsManager.flush();
  const settingsErrors = new Map<string, string>();
  for (const { scope, path, error } of settingsManager.drainErrors()) {
    if (!settingsErrors.has(scope)) settingsErrors.set(scope, path ? `${path}: ${error.message}` : error.message);
  }
  return packages.map((pkg) => {
    // A settings file that failed to load also reads as "not configured", so
    // its error wins. An untrusted project is never loaded and records none.
    const error = settingsErrors.get(pkg.scope) ?? errors.get(keyFor(pkg.source, pkg.scope));
    return error ? { ...pkg, error } : { ...pkg };
  });
}

function readPackageList(value: unknown): { source: string; scope: PluginScope }[] | null {
  if (!Array.isArray(value)) return null;
  const packages = new Map<string, { source: string; scope: PluginScope }>();
  for (const item of value) {
    const source = typeof item?.source === "string" ? item.source.trim() : "";
    if (!source) return null;
    const scope = toPluginScope(item.scope);
    packages.set(keyFor(source, scope), { source, scope });
  }
  return [...packages.values()];
}

async function readPlugins(cwd: string): Promise<PluginsResponse> {
  const agentDir = getAgentDir();
  const projectTrust = getProjectTrustStatus(cwd, agentDir);
  const settingsManager = SettingsManager.create(cwd, agentDir, {
    projectTrusted: projectTrust.trusted,
  });
  return readPluginReport(cwd, agentDir, settingsManager);
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd") ?? "";

  try {
    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;
    return NextResponse.json(await readPlugins(cwd));
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/plugins body: { action, source?, scope?, cwd }
// enable/disable also take { packages: [{ source, scope }] } in place of
// source/scope and add per-package `results` to the response.
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as {
      action?: PluginAction;
      source?: string;
      scope?: PluginScope;
      packages?: unknown;
      cwd?: string;
    };
    if (!body.cwd) return NextResponse.json({ error: "cwd required" }, { status: 400 });
    if (!body.action) return NextResponse.json({ error: "action required" }, { status: 400 });
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(body.cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const agentDir = getAgentDir();
    const projectTrust = getProjectTrustStatus(body.cwd, agentDir);
    const settingsManager = SettingsManager.create(body.cwd, agentDir, {
      projectTrusted: projectTrust.trusted,
    });

    if (body.packages !== undefined) {
      if (body.action !== "enable" && body.action !== "disable") {
        return NextResponse.json({ error: "packages is only supported by enable and disable" }, { status: 400 });
      }
      const packages = readPackageList(body.packages);
      if (!packages) {
        return NextResponse.json({ error: "packages must be a list of { source, scope }" }, { status: 400 });
      }
      const results = await setPackageListDisabled(
        settingsManager,
        packages,
        body.action === "disable",
        projectTrust.trusted,
      );
      return NextResponse.json({ ...(await readPlugins(body.cwd)), results } satisfies PluginsBulkResponse);
    }

    const scope = toPluginScope(body.scope);
    if (scope === "project" && !projectTrust.trusted) {
      return NextResponse.json(
        { error: "Project resources must be trusted before modifying project plugins" },
        { status: 403 },
      );
    }
    const packageManager = new DefaultPackageManager({
      cwd: body.cwd,
      agentDir,
      settingsManager,
    });
    const source = body.source?.trim();
    const local = scope === "project";

    if (body.action === "install") {
      if (!source) return NextResponse.json({ error: "source required" }, { status: 400 });
      await packageManager.installAndPersist(source, { local });
    } else if (body.action === "remove") {
      if (!source) return NextResponse.json({ error: "source required" }, { status: 400 });
      if (!await removePackage(packageManager, settingsManager, source, scope)) {
        return NextResponse.json({ error: `No matching package found for ${source}` }, { status: 404 });
      }
    } else if (body.action === "update") {
      if (!source && !projectTrust.trusted && packageManager.listConfiguredPackages().some((pkg) => pkg.scope === "project")) {
        return NextResponse.json(
          { error: "Project resources must be trusted before updating project plugins" },
          { status: 403 },
        );
      }
      // pi updates only npm and git sources. Its update() also reads a local
      // source as CLI input relative to the cwd (see removePackage), so a local
      // entry stored relative to its settings folder would not be found.
      if (!source || !isLocalPackageSource(source)) await packageManager.update(source);
    } else if (body.action === "disable") {
      if (!source) return NextResponse.json({ error: "source required" }, { status: 400 });
      setPackagesDisabled(settingsManager, [source], scope, true);
      await settingsManager.flush();
    } else if (body.action === "enable") {
      if (!source) return NextResponse.json({ error: "source required" }, { status: 400 });
      setPackagesDisabled(settingsManager, [source], scope, false);
      await settingsManager.flush();
    } else {
      return NextResponse.json({ error: `Unsupported action: ${body.action}` }, { status: 400 });
    }

    return NextResponse.json(await readPlugins(body.cwd));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  } finally {
    // The provider lists share one extension-loaded runtime, and a package can
    // add or drop a provider; an update that failed halfway may have, too. An
    // in-place update keeps the package's path, so its new code shows after
    // /reload, or once a session start in a project has moved the SDK's
    // extension factory cache, when the runtime is next built (at the latest
    // when it expires).
    invalidateModelRuntimeWithExtensions();
  }
}
