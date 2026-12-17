import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The route reads startup flags at module load. Keep this fixture in its own test process.
test("managed Web startup skips registry checks independently of PI_OFFLINE", async (t) => {
  delete process.env.PI_OFFLINE;
  process.env.PI_WEB_SKIP_VERSION_CHECK = "1";
  const version = "0.1.0-dev.2.1.g0123456789ab";
  process.env.NEXT_PUBLIC_APP_VERSION = version;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected registry request"); });
  const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
  const { GET } = await jiti.import("../../app/api/app-update/route.ts");
  const response = await GET();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    currentVersion: version, latestVersion: version, updateAvailable: false, releaseUrl: "",
  });
});
