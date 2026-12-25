import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import lockfile from "proper-lockfile";

const maxBytes = process.platform === "darwin" ? 103 : 107;

function sameFile(a: Stats, b: Stats | undefined): boolean {
  return a.dev === b?.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

function unlinkSocket(path: string, expected: Stats) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current?.isSocket() && sameFile(expected, current) && expected.ctimeMs === current.ctimeMs) {
    unlinkSync(path);
  }
}

function privateParent(path: string): Stats {
  if (!process.getuid || !isAbsolute(path) || resolve(path) !== path || Buffer.byteLength(path) > maxBytes) {
    throw new Error("Invalid health socket path");
  }
  const dir = dirname(path);
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (realpathSync(dirname(dir)) !== dirname(dir)) throw new Error("Noncanonical socket directory");
    mkdirSync(dir, { mode: 0o700 });
  }
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) {
    throw new Error("Unsafe health socket directory");
  }
  return parent;
}

// A timeout, permission error or any successful connection means leave it alone.
function refused(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const client = connect({ path });
    const finish = (stale: boolean) => { client.destroy(); resolve(stale); };
    client.once("connect", () => finish(false));
    client.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    client.setTimeout(500, () => finish(false));
  });
}

/** Publish only a listening, owner-only socket. libuv unlinks its bind path on
 * close, so never bind it directly to a name another generation may reuse. */
export async function listenPrivate(server: Server, path: string): Promise<() => void> {
  const parent = privateParent(path);
  const dir = dirname(path);
  const available = maxBytes - Buffer.byteLength(dir) - 1;
  let temporary: string;
  do {
    temporary = join(dir, randomBytes(12).toString("base64url").slice(0, available));
  } while (temporary === path);
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && (!previous.isSocket() || previous.uid !== parent.uid || !(await refused(path)))) {
    throw new Error("Health socket occupied");
  }
  if (!sameFile(parent, privateParent(path))) throw new Error("Socket directory changed");
  server.listen({ path: temporary, exclusive: true });
  await once(server, "listening");
  try {
    chmodSync(temporary, 0o600);
    const bound = lstatSync(temporary);
    if (!bound.isSocket() || bound.uid !== parent.uid || (bound.mode & 0o7777) !== 0o600) {
      throw new Error("Invalid health socket permissions");
    }
    // Serialize the compare/unlink of a crashed predecessor across concurrent restarts.
    // linkSync itself never overwrites an occupied path, even without a predecessor.
    const unlock = previous && lockfile.lockSync(path, { realpath: false, retries: 0 });
    try {
      if (!sameFile(parent, privateParent(path))) throw new Error("Socket directory changed");
      if (previous) unlinkSocket(path, previous);
      linkSync(temporary, path);
      unlinkSync(temporary);
    } finally {
      unlock?.();
    }
    // Creating and removing the temporary link changes ctime. Record it after publication.
    const owned = lstatSync(path);
    if (!sameFile(bound, owned)) throw new Error("Socket replaced");
    server.unref();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      try {
        if (sameFile(parent, lstatSync(dir))) unlinkSocket(path, owned);
      } catch { /* A lost directory or stale socket is handled at the next startup. */ }
      server.close();
      server.closeAllConnections();
    };
  } catch (error) {
    server.close();
    throw error;
  }
}
