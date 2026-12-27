/**
 * Test-only redirect for saved desk files. Server-only.
 *
 * Only when NODE_ENV is "test" and the test set DESK_TEST_DATA_DIR are the
 * shared files swapped for a file of the same name inside that private folder.
 * Every other run, including production, uses the normal paths unchanged.
 */
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export function testDataDir(): string {
  if (typeof process === "undefined" || process.env?.NODE_ENV !== "test") return "";
  const dir = process.env.DESK_TEST_DATA_DIR?.trim() ?? "";
  return dir.startsWith("/") ? dir.replace(/\/+$/, "") : "";
}

export function dataPaths(paths: string[]): string[] {
  const dir = testDataDir();
  if (!dir || !paths.length) return paths;
  const base = paths[0]!.slice(paths[0]!.lastIndexOf("/") + 1);
  return [`${dir}/${base}`];
}

export function dataPath(path: string): string {
  return dataPaths([path])[0]!;
}

/** Name of the host's private env setting that holds the durable desk data folder. */
export const dataDirSetting = "S1R1US_DATA_DIR";

/** Folder name for the private fallback state directory inside the app working directory. */
export const DESK_STATE_DIR_NAME = "s1r1us-desk-state";

/**
 * The one accessor for the durable desk data folder. Read from the host's private env on every
 * call, with no built-in folder. Unset, relative, or containing ".." returns null, and callers then
 * keep only the private state copy (fail closed: never write a durable copy to a guessed folder).
 */
export function deskDataDir(): string | null {
  if (typeof process === "undefined" || !process.env) return null;
  const raw = process.env[dataDirSetting]?.trim() ?? "";
  if (!raw.startsWith("/")) return null;
  const dir = raw.replace(/\/+$/, "");
  if (!dir || dir.split("/").includes("..")) return null;
  return dir;
}

/** Durable copy of one desk file inside the data folder, or null when the folder is not set. */
export function deskDataFile(name: string): string | null {
  const dir = deskDataDir();
  return dir ? `${dir}/${storeFileName(name)}` : null;
}

/** deskDataFile with the test-only redirect applied (null when neither folder is set). */
export function deskDataPath(name: string): string | null {
  const test = testDataDir();
  return test ? `${test}/${storeFileName(name)}` : deskDataFile(name);
}

/** Returns the path, or throws when the data folder is not set, so the caller's catch skips the read or write. */
export function requireDataFile(path: string | null): string {
  if (!path) throw new Error("desk data folder is not set");
  return path;
}

function storeFileName(name: string): string {
  const base = String(name ?? "")
    .trim()
    .split(/[/\\]/)
    .pop() ?? "";
  if (!base || base === "." || base === ".." || !/^[A-Za-z0-9._-]+$/.test(base)) {
    throw new Error("invalid desk file name");
  }
  return base;
}

let fixedStateDir: string | undefined;

/**
 * Absolute path of the private fallback state directory (not created yet).
 * It is one fixed folder inside the app working directory, not in the shared temp dir, so every
 * process started from the same working directory finds the state saved by the process before it.
 * The working directory is fixed on the first call. The folder and its parent keep their own
 * safety checks (see deskStateParentIsSafe).
 */
export function deskStateDir(): string {
  if (!fixedStateDir) fixedStateDir = join(resolve("."), DESK_STATE_DIR_NAME);
  return fixedStateDir;
}

/**
 * True only when the folder that holds the fallback state directory is a real directory (not a
 * symlink) that no group or other user can write. In a folder others can write, another user could
 * plant or swap the state folder between processes, so the fallback is not trusted there.
 */
export function deskStateParentIsSafe(): boolean {
  let st;
  try {
    st = lstatSync(dirname(deskStateDir()));
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const uid = processUid();
  if (uid !== undefined && st.uid !== uid && st.uid !== 0) return false;
  return (st.mode & 0o022) === 0;
}

/** Private fallback copy of one desk file, inside the state directory. */
export function deskStateFile(name: string): string {
  return join(deskStateDir(), storeFileName(name));
}

/**
 * Create or reuse the private state directory. Refuses a symlink, a non-directory,
 * a folder owned by anyone else, or a folder with any group or other access.
 */
export function ensureDeskStateDir(): string {
  if (!deskStateParentIsSafe()) {
    throw new Error("desk state parent folder is not private");
  }
  const dir = deskStateDir();
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // No chmod here: it would follow a symlink planted after the ENOENT. The checks below refuse a
    // symlink first, then repair only missing owner bits on the real directory.
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("desk state folder is not a real directory");
  }
  const uid = processUid();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error("desk state folder has the wrong owner");
  }
  if ((st.mode & 0o077) !== 0) {
    // Group or other access means files may already have been planted: refuse, never repair.
    throw new Error("desk state folder has the wrong mode");
  }
  if ((st.mode & 0o777) !== 0o700) {
    // Only owner bits are missing (for example a strict umask): restore 0700.
    chmodSync(dir, 0o700);
    st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      throw new Error("desk state folder has the wrong mode");
    }
  }
  return dir;
}

/** Saved-file list for one desk file: the durable copy first when set, then the private state copy. */
export function deskStoreFiles(name: string): string[] {
  const file = storeFileName(name);
  const durable = deskDataFile(file);
  const fallback = deskStateFile(file);
  return durable ? [durable, fallback] : [fallback];
}

/** deskStoreFiles with the test-only redirect applied. */
export function deskStorePaths(name: string): string[] {
  return dataPaths(deskStoreFiles(name));
}

/** Folder that holds a saved file (for mkdir before a write). */
export function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "/";
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Write a desk file by writing a sibling temp file at mode 0600, then renaming.
 * Refuses to write when the target is a symlink. When the target lives in the
 * private state directory, that directory is created and checked first.
 */
export function writeDeskFile(path: string, body: string | Buffer): void {
  if (!path || path.includes("\0")) throw new Error("invalid desk file path");
  const dir = parentDir(path);
  if (inDeskStateDir(path)) {
    ensureDeskStateDir();
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (isSymlink(path)) throw new Error("refusing to write through a symlink");
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    if (isSymlink(tmp)) throw new Error("refusing to write through a symlink");
    fd = openSync(tmp, "wx", 0o600);
    const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    let off = 0;
    while (off < buf.length) {
      off += writeSync(fd, buf, off, buf.length - off);
    }
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;
    if (isSymlink(path)) throw new Error("refusing to write through a symlink");
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* missing */
    }
    throw err;
  }
}

function processUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** True when the path is the private state directory or a file inside it. */
function inDeskStateDir(path: string): boolean {
  const dir = deskStateDir();
  return path === dir || parentDir(path) === dir || path.startsWith(`${dir}/`);
}

/**
 * Read-side check of the private state directory. Creates and changes nothing.
 * True only for a real directory (not a symlink) owned by this process with mode exactly 0700.
 * Any other state, including a missing folder, is false, so readers skip the fallback copy.
 */
export function deskStateDirIsSafe(): boolean {
  if (!deskStateParentIsSafe()) return false;
  let st;
  try {
    st = lstatSync(deskStateDir());
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const uid = processUid();
  if (uid !== undefined && st.uid !== uid) return false;
  return (st.mode & 0o777) === 0o700;
}

const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/**
 * The one reader for saved desk files. Throws (so the caller's catch skips this path) when:
 * - the path is in the private state directory and that directory fails deskStateDirIsSafe(),
 * - the file is a symlink (opened with no-follow),
 * - the opened file is not a regular file, or, inside the state directory, not owned by this process.
 * The body is read from the same open handle that was checked.
 */
export function readDeskFile(path: string): string {
  if (!path || path.includes("\0")) throw new Error("invalid desk file path");
  const stateCopy = inDeskStateDir(path);
  if (stateCopy && !deskStateDirIsSafe()) throw new Error("desk state folder failed its safety check");
  // Read-only open; the 0600 mode would only apply if a file were ever created here.
  const fd = openSync(path, READ_FLAGS, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("desk file is not a regular file");
    const uid = processUid();
    if (stateCopy && uid !== undefined && st.uid !== uid) throw new Error("desk state file has the wrong owner");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** True when readDeskFile would read this path (used for presence-only flags). */
export function deskFileReadable(path: string): boolean {
  try {
    readDeskFile(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the private fallback folder exists but cannot be trusted: its parent fails
 * deskStateParentIsSafe(), or the folder itself exists and fails deskStateDirIsSafe().
 * A missing folder is not untrusted; it only means nothing was saved yet.
 */
export function deskStateFallbackUntrusted(): boolean {
  if (!deskStateParentIsSafe()) return true;
  try {
    lstatSync(deskStateDir());
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
  return !deskStateDirIsSafe();
}

/** True for a real directory (not a symlink) owned by this process with no group or other access. */
function privateDirOk(path: string): boolean {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const uid = processUid();
  if (uid !== undefined && st.uid !== uid) return false;
  return (st.mode & 0o077) === 0;
}

/**
 * Earlier private state folders in the temp dir, read only, never written or created:
 * the fixed folder used before the per-process folders, then each per-process folder
 * (a private parent folder named with the state folder name plus a random suffix, holding the
 * state folder). Only folders that pass the private-folder checks are listed.
 */
function earlierStateDirs(): string[] {
  const root = tmpdir().replace(/\/+$/, "") || "/";
  const out: string[] = [];
  const fixed = join(root, DESK_STATE_DIR_NAME);
  if (privateDirOk(fixed)) out.push(fixed);
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (!name.startsWith(`${DESK_STATE_DIR_NAME}-`) || name.length <= DESK_STATE_DIR_NAME.length + 1) continue;
    const parent = join(root, name);
    if (!privateDirOk(parent)) continue;
    const inner = join(parent, DESK_STATE_DIR_NAME);
    if (privateDirOk(inner)) out.push(inner);
  }
  return out;
}

/** Read one file in an earlier state folder from a no-follow handle, only if it is a regular file owned by this process. */
function readEarlierFile(path: string): { body: string; mtimeMs: number; path: string } | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, READ_FLAGS, 0o600);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const uid = processUid();
    if (uid !== undefined && st.uid !== uid) return null;
    if ((st.mode & 0o022) !== 0) return null;
    return { body: readFileSync(fd, "utf8"), mtimeMs: st.mtimeMs, path };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Bodies of one desk file saved in the earlier temp-dir state folders, ordered newest-first by
 * file mtime (with deterministic lexical path tie-break), for carrying saved state over to the
 * fixed fallback folder. Empty in tests that use the test redirect, and whenever the current
 * fallback folder exists but fails its safety checks (an unsafe folder is never bypassed).
 * A safe current folder does not hide the earlier copies: callers ask only after the current
 * folder gave no usable copy of this file, so another store creating the folder first changes nothing.
 */
export function readEarlierDeskState(name: string): string[] {
  if (testDataDir()) return [];
  const file = storeFileName(name);
  try {
    lstatSync(deskStateDir());
    // The current folder exists: an unsafe one (symlink, wrong owner, loose mode) is never bypassed.
    if (!deskStateDirIsSafe()) return [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return [];
  }
  if (!deskStateParentIsSafe()) return [];
  const entries: { body: string; mtimeMs: number; path: string }[] = [];
  for (const dir of earlierStateDirs()) {
    const entry = readEarlierFile(join(dir, file));
    if (entry !== null) entries.push(entry);
  }
  entries.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.path.localeCompare(a.path)));
  return entries.map((e) => e.body);
}

/** True when a folder other users cannot write into, or a sticky folder (such as /tmp) they can. */
function parentFolderSafeFromOthers(st: { isSymbolicLink(): boolean; isDirectory(): boolean; mode: number; uid: number }): boolean {
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if ((st.mode & 0o022) === 0) return true;
  return (st.mode & 0o1000) !== 0;
}

/** True when st is owned by this process's user or by root (always true where there is no uid). */
function ownedByUsOrRoot(st: { uid: number }): boolean {
  const uid = processUid();
  return uid === undefined || st.uid === uid || st.uid === 0;
}

/** True when one folder on the way is a real directory owned by this process or root and safe from others' writes. */
function ancestorOk(path: string): boolean {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  return parentFolderSafeFromOthers(st) && ownedByUsOrRoot(st);
}

/**
 * Checks every folder on the way to dir, starting at "/". Each must be a real directory owned by
 * this process's user or root, and must not be writable by group or others unless it is sticky
 * (such as /tmp). Every folder is checked both as named and, when a symlink is on the way, as it
 * really is, so a symlink cannot hide a folder that other users can write or swap. Anything
 * uncertain is false.
 */
function ancestorsSafe(dir: string): boolean {
  const parts = resolve(dir).split("/").filter(Boolean);
  let cur = "/";
  for (let i = 0; ; i += 1) {
    if (!ancestorOk(cur)) return false;
    let real;
    try {
      real = realpathSync(cur);
    } catch {
      return false;
    }
    if (real !== cur) {
      const realParts = real.split("/").filter(Boolean);
      let r = "/";
      for (const part of realParts) {
        if (!ancestorOk(r)) return false;
        r = r === "/" ? "/" + part : r + "/" + part;
      }
    }
    if (i >= parts.length) return true;
    cur = cur === "/" ? "/" + parts[i] : cur + "/" + parts[i];
  }
}

const DIR_READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

export type DurableRead = { status: "absent" } | { status: "untrusted" } | { status: "ok"; body: string };

/**
 * Reads the durable copy of one desk file only when no other user could have written or swapped it:
 * - the durable folder is a real directory (opened no-follow, so not a symlink) owned by this
 *   process's user or root, with no group or other write;
 * - every folder above it is safe from other users' writes (see ancestorsSafe);
 * - the file is a regular file (opened no-follow, so not a symlink) owned by this process's user or
 *   root, with no group or other write.
 * "absent" means no durable folder is set or the folder or file does not exist. Anything else that
 * fails, including a corrupt or unreadable entry, is "untrusted", and the caller must fail closed.
 */
export function readDurableDeskFile(name: string): DurableRead {
  const dir = deskDataDir();
  if (!dir) return { status: "absent" };
  const path = deskDataFile(name)!;
  // Open the folder once, no-follow and only if it is a directory, and check it through that
  // handle. There is no separate check of the path before the open, so nothing can change between
  // a check and the open. A missing folder is "absent"; a symlink (ENOTDIR with no-follow and
  // O_DIRECTORY), a non-directory, or any other failure is "untrusted".
  let dfd: number | undefined;
  let fd: number | undefined;
  try {
    try {
      dfd = openSync(dir, DIR_READ_FLAGS, 0o600);
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "absent" } : { status: "untrusted" };
    }
    const d1 = fstatSync(dfd);
    if (!d1.isDirectory() || !ownedByUsOrRoot(d1) || (d1.mode & 0o022) !== 0) return { status: "untrusted" };
    if (!ancestorsSafe(dir)) return { status: "untrusted" };
    try {
      fd = openSync(path, READ_FLAGS, 0o600);
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "absent" } : { status: "untrusted" };
    }
    const f1 = fstatSync(fd);
    if (!f1.isFile() || !ownedByUsOrRoot(f1) || (f1.mode & 0o022) !== 0) return { status: "untrusted" };
    const body = readFileSync(fd, "utf8");
    // Check again after the read, so a swap during the read is not trusted.
    const d2 = fstatSync(dfd);
    const f2 = fstatSync(fd);
    const now = lstatSync(dir);
    if (now.isSymbolicLink() || now.dev !== d2.dev || now.ino !== d2.ino) return { status: "untrusted" };
    if (d2.uid !== d1.uid || (d2.mode & 0o7777) !== (d1.mode & 0o7777)) return { status: "untrusted" };
    if (f2.uid !== f1.uid || (f2.mode & 0o022) !== 0) return { status: "untrusted" };
    if (!ancestorsSafe(dir)) return { status: "untrusted" };
    return { status: "ok", body };
  } catch {
    return { status: "untrusted" };
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (dfd !== undefined) closeSync(dfd);
  }
}

/**
 * Last resort for a close: overwrite the existing durable file in place when the temp-file-and-rename
 * write failed, for example because the durable folder is read-only. Needs write access to the file
 * only, not to its folder. Opens no-follow, and writes only a regular file owned by this process's
 * user (or, when running as root, by root). Never creates a file. Throws when it cannot.
 */
export function overwriteDurableDeskFile(name: string, body: string): void {
  const path = requireDataFile(deskDataFile(name));
  // Open the file once, no-follow, check it and make it writable through that handle, then get a
  // writable handle to the same opened file through /proc/self/fd. The path is never opened a
  // second time, so a swap of the path after the check cannot redirect the write.
  const rfd = openSync(path, READ_FLAGS, 0o600);
  let fd: number;
  let checked: { dev: number; ino: number; uid: number };
  try {
    const st = fstatSync(rfd);
    checked = { dev: st.dev, ino: st.ino, uid: st.uid };
    if (!st.isFile()) throw new Error("desk file is not a regular file");
    const uid = processUid();
    if (uid !== undefined && st.uid !== uid) throw new Error("durable desk file has the wrong owner");
    const mode = st.mode & 0o777;
    if ((mode & 0o200) === 0) fchmodSync(rfd, mode | 0o200);
    fd = openSync("/proc/self/fd/" + rfd, fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0), 0o600);
  } finally {
    closeSync(rfd);
  }
  try {
    // The write handle must be the same file, with the same owner, that was checked.
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("desk file is not a regular file");
    if (st.dev !== checked.dev || st.ino !== checked.ino || st.uid !== checked.uid) {
      throw new Error("durable desk file changed after it was checked");
    }
    const buf = Buffer.from(body, "utf8");
    // Empty the file first, so a crash at any later point leaves an empty or cut-off file, which
    // reads as corrupt and keeps the gate closed, never the old content.
    ftruncateSync(fd, 0);
    fsyncSync(fd);
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off, off);
    ftruncateSync(fd, buf.length);
    fsyncSync(fd);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

const PROBE_BYTES = Buffer.from("probe\n", "utf8");

function probeName(): string {
  return ".desk-write-probe." + process.pid + "." + randomBytes(6).toString("hex");
}

function writeProbeFile(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "wx", 0o600);
    let off = 0;
    while (off < PROBE_BYTES.length) off += writeSync(fd, PROBE_BYTES, off, PROBE_BYTES.length - off);
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      /* missing */
    }
  }
}

/**
 * Startup write check for the durable data folder. Writes and fsyncs a few real bytes to a new
 * probe file in the folder (creating the folder when missing), removes the probe file, and returns
 * true only when all of that worked. Returns true when no durable folder is set. Never touches a
 * saved desk file.
 */
export function probeDurableDeskDir(): boolean {
  const dir = deskDataDir();
  if (!dir) return true;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeProbeFile(join(dir, probeName()));
    return true;
  } catch {
    return false;
  }
}

/** Name of the marker that records a gate close not yet saved to the durable copy. */
export const GATE_CLOSE_PENDING = "agent-gate-close-pending";

export type GateClosePendingState = "pending" | "bad" | "none" | "unknown";

/**
 * Records that a gate close was not saved to the durable copy. Writes the marker in the private
 * fallback folder first; when that folder cannot be written or is not trusted, writes the same
 * marker in the durable folder instead, if that folder accepts new files. Returns false when
 * neither folder took the marker.
 */
export function writeGateClosePending(order: string | null = null): boolean {
  // The marker also keeps the order token seen when the close failed, so a process that restarts
  // before the close is saved can tell a later saved admin change from the order it remembers.
  const body = "pending\n" + JSON.stringify(order) + "\n";
  let recorded = false;
  try {
    writeDeskFile(deskStateFile(GATE_CLOSE_PENDING), body);
    recorded = true;
  } catch {
    /* the private folder did not take it */
  }
  // Also record it in the durable folder when that folder accepts new files, so other processes and
  // a fresh process, which cannot see this private folder, stay closed until the close is saved.
  const durable = deskDataFile(GATE_CLOSE_PENDING);
  if (!durable) return recorded;
  try {
    writeDeskFile(durable, body);
    // Only a marker that reads back as a trusted regular file counts as recorded.
    if (durableGateClosePendingState() === "pending") recorded = true;
  } catch {
    /* the durable folder did not take it */
  }
  return recorded;
}

function removeMarker(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return true;
    if (code === "EISDIR" || code === "EPERM") {
      // A marker that is a folder: remove it only when it is empty. Anything else stays, and the
      // caller reports that the marker could not be cleared.
      try {
        rmdirSync(path);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * Removes the pending-close marker from the private fallback folder and from the durable folder.
 * Returns true when no marker is left in either place.
 */
export function clearGateClosePending(): boolean {
  const priv = removeMarker(deskStateFile(GATE_CLOSE_PENDING));
  const durable = deskDataFile(GATE_CLOSE_PENDING);
  const dur = durable ? removeMarker(durable) : true;
  return priv && dur;
}

/**
 * The marker in the private fallback folder:
 * - "pending": the marker exists in a trusted private fallback folder as a regular file owned by
 *   this process;
 * - "bad": the marker exists in a trusted private fallback folder but is not a trusted regular
 *   file (a symlink, a folder, another owner), so it cannot be ruled out as a recorded close;
 * - "none": a trusted folder has no marker, or no fallback folder exists yet and its parent is safe;
 * - "unknown": the private folder itself cannot be checked safely (untrusted folder or parent).
 */
export function gateClosePendingState(): GateClosePendingState {
  if (!deskStateDirIsSafe()) {
    // No fallback folder yet means no marker was ever written there.
    try {
      lstatSync(deskStateDir());
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && deskStateParentIsSafe()) return "none";
    }
    return "unknown";
  }
  const path = deskStateFile(GATE_CLOSE_PENDING);
  let fd: number | undefined;
  try {
    fd = openSync(path, READ_FLAGS, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return "none";
    // ELOOP: the marker is a symlink. Anything else that stops the open is treated the same way.
    return "bad";
  }
  try {
    const st = fstatSync(fd);
    const uid = processUid();
    if (!st.isFile() || (uid !== undefined && st.uid !== uid)) return "bad";
    return "pending";
  } catch {
    return "bad";
  } finally {
    closeSync(fd);
  }
}

/**
 * The marker in the durable folder, with the same folder and file checks as the durable gate copy:
 * - "pending": a trusted regular marker file;
 * - "bad": something exists at the marker path but is not a trusted regular file, or the durable
 *   folder fails its checks while the marker may be there;
 * - "none": no durable folder is set, or the folder or the marker does not exist.
 */
export function durableGateClosePendingState(): GateClosePendingState {
  const dir = deskDataDir();
  if (!dir) return "none";
  const read = readDurableDeskFile(GATE_CLOSE_PENDING);
  if (read.status === "ok") return "pending";
  if (read.status === "absent") return "none";
  try {
    lstatSync(join(dir, GATE_CLOSE_PENDING));
    return "bad";
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      // The folder failed its checks but holds no marker: the durable gate copy itself reads as
      // untrusted there, so the gate is already closed.
      return "none";
    }
    return "bad";
  }
}

/**
 * The order token kept in a pending-close marker: the private marker first, then the durable one.
 * known is false when no marker holds a readable token (an older marker, or none).
 */
export function readGateClosePendingOrder(): { known: boolean; order: string | null } {
  const parse = (body: string) => {
    const lines = body.split("\n");
    if (lines[0] !== "pending" || lines.length < 2 || lines[1] === "") return { known: false, order: null };
    try {
      const v = JSON.parse(lines[1]);
      if (v === null || typeof v === "string") return { known: true, order: v };
    } catch {
      /* unreadable token */
    }
    return { known: false, order: null };
  };
  if (gateClosePendingState() === "pending") {
    try {
      const r = parse(readDeskFile(deskStateFile(GATE_CLOSE_PENDING)));
      if (r.known) return r;
    } catch {
      /* fall through to the durable marker */
    }
  }
  if (durableGateClosePendingState() === "pending") {
    const read = readDurableDeskFile(GATE_CLOSE_PENDING);
    if (read.status === "ok") return parse(read.body);
  }
  return { known: false, order: null };
}
