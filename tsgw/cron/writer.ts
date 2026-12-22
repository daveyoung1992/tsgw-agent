import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// The heartbeat lease alone cannot exclude a suspended process whose SDK may
// append after resuming. Publish a unique live-process witness BEFORE scanning.
// Even if the lease is stolen during startup, at least one contender sees the
// other and backs off. Never remove another live process's witness by age.
export function reserveWriter(dir: string) {
  const own = "writer-" + process.pid + "-" + randomUUID();
  const file = join(dir, own);
  closeSync(openSync(file, "wx", 0o600));
  let released = false;
  function release() {
    if (released) return;
    unlinkSync(file);
    released = true;
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (entry === own || !entry.startsWith("writer-")) continue;
      const m = /^writer-([1-9]\d*)-[a-f0-9-]{36}$/.exec(entry);
      if (!m) throw new Error("Malformed Cron writer witness");
      try { process.kill(Number(m[1]), 0); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        unlinkSync(join(dir, entry));
        continue;
      }
      throw new Error("Previous Cron writer still active");
    }
    return release;
  } catch (e) { release(); throw e; }
}
