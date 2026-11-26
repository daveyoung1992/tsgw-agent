import { NextResponse } from "next/server";
import type { AppUpdateResponse } from "@/lib/api-types";
import { getNpmLatestUrl, getReleaseUrl, readReleaseVersion, isNewerReleaseVersion } from "@/tsgw/release";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { errorMessage } from "@/lib/errors";
import { isPiOffline } from "@/lib/pi-offline";

export const dynamic = "force-dynamic";

const CURRENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";
const NPM_LATEST_URL = getNpmLatestUrl(CURRENT_VERSION);
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();

async function fetchLatestVersion(): Promise<AppUpdateResponse> {
  const response = await fetch(NPM_LATEST_URL, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);

  const latestVersion = readReleaseVersion(await response.json(), CURRENT_VERSION);
  const releaseUrl = getReleaseUrl(latestVersion);
  if (!releaseUrl) throw new Error("npm registry returned an invalid version");

  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    updateAvailable: isNewerReleaseVersion(latestVersion, CURRENT_VERSION),
    releaseUrl,
  };
}

const loadUpdateStatus = createRefreshingCache("pi-web:app-update", CACHE_TTL_MS, fetchLatestVersion);

export async function GET() {
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json({
      currentVersion: CURRENT_VERSION,
      latestVersion: CURRENT_VERSION,
      updateAvailable: false,
      releaseUrl: "",
    } satisfies AppUpdateResponse);
  }
  try {
    return NextResponse.json(await loadUpdateStatus());
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502 },
    );
  }
}
