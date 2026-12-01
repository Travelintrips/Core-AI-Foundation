import { type Stats, constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, normalize, isAbsolute } from "node:path";

export const GPT02_HANDOFF_DIR = "/var/lib/gpt02-custody-handoff-dev";
const FILE = "mailbox-v1.json";
const MAX_BYTES = 16384;

export interface CustodyHandoffStore {
  load(): unknown;
  save(state: unknown): void;
}

function unsafe(): never { throw new Error("CUSTODY_HANDOFF_STORE_UNAVAILABLE"); }
function missing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

/** Only the isolated DEV API gets the separately provisioned private state
 * mount. No path from a request or environment. No secret/credential files.
 * Test-only options are supplied by the synthetic test fixture, never HTTP. */
export function createCustodyHandoffFileStore(
  directory = GPT02_HANDOFF_DIR,
  { uid = 0, gid = 0, allowStickyAncestor = false } = {},
): CustodyHandoffStore {
  function trustedDirectory(path: string, leaf: boolean) {
    const s = lstatSync(path);
    if (!s.isDirectory() || s.isSymbolicLink()) unsafe();
    if (leaf) {
      if (s.uid !== uid || s.gid !== gid || (s.mode & 0o777) !== 0o700) unsafe();
    } else {
      if (s.uid !== 0 && s.uid !== uid) unsafe();
      if ((s.mode & 0o022) !== 0 && !(allowStickyAncestor && s.uid === 0 && (s.mode & 0o1000) !== 0)) unsafe();
    }
    return s;
  }
  function withDirectory<T>(action: (fd: number, base: string, check: () => void) => T): T {
    if (!isAbsolute(directory) || normalize(directory) !== directory || directory === "/") unsafe();
    for (let p = directory;;p = dirname(p)) {
      trustedDirectory(p, p === directory);
      if (p === "/") break;
    }
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const before = fstatSync(fd);
      const check = () => {
        const current = trustedDirectory(directory, true);
        if (!before.isDirectory() || before.dev !== current.dev || before.ino !== current.ino ||
            before.uid !== uid || before.gid !== gid || (before.mode & 0o777) !== 0o700) unsafe();
      };
      check();
      return action(fd, "/proc/self/fd/" + fd, check);
    } finally { closeSync(fd); }
  }
  function validateFile(s: Stats, size?: number) {
    if (!s.isFile() || s.uid !== uid || s.gid !== gid || s.nlink !== 1 ||
        (s.mode & 0o777) !== 0o600 || s.size < 1 || s.size > MAX_BYTES ||
        (size !== undefined && s.size !== size)) unsafe();
  }
  function read(base: string): unknown {
    let fd: number;
    try { fd = openSync(join(base, FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (e) { if (missing(e)) return null; throw e; }
    try {
      const before = fstatSync(fd);
      validateFile(before);
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        const n = readSync(fd, bytes, total, bytes.length - total, null);
        if (!n) break;
        total += n;
      }
      const after = fstatSync(fd);
      validateFile(after, total);
      if (total !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) unsafe();
      const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0,total)));
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) unsafe();
      return decoded;
    } finally { closeSync(fd); }
  }
  return {
    load() {
      try { return withDirectory((_fd, base) => read(base)); }
      catch { return unsafe(); }
    },
    save(state) {
      try {
        withDirectory((dirFd, base, check) => {
          // Reject existing corrupt, symlink, special, or non-private objects.
          read(base);
          const bytes = Buffer.from(JSON.stringify(state) + "\n");
          if (bytes.length < 1 || bytes.length > MAX_BYTES) unsafe();
          const tmp = join(base, "." + FILE + "." + randomUUID() + ".tmp");
          let fd: number | undefined, owned = false;
          try {
            fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            owned = true;
            fchmodSync(fd, 0o600);
            writeFileSync(fd, bytes);
            fsyncSync(fd);
            validateFile(fstatSync(fd), bytes.length);
            closeSync(fd); fd = undefined;
            check();
            read(base);
            renameSync(tmp, join(base, FILE));
            owned = false;
            fsyncSync(dirFd);
          } finally {
            if (fd !== undefined) closeSync(fd);
            if (owned) { try { unlinkSync(tmp); } catch {} }
          }
        });
      } catch { unsafe(); }
    },
  };
}
