/** Server-only. Admin can close external AI communication. Never import from a client page. */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { stampInvites } from "./agent-waitlist";
import { stampGoLiveNotice } from "./go-live-notices";
import {
  clearGateClosePending,
  deskDataDir,
  deskDataFile,
  deskStateFallbackUntrusted,
  durableGateClosePendingState,
  gateClosePendingState,
  probeDurableDeskDir,
  writeGateClosePending,
  readGateClosePendingOrder,
  overwriteDurableDeskFile,
  readDurableDeskFile,
  deskStateFile,
  deskStorePaths,
  readDeskFile,
  readEarlierDeskState,
  writeDeskFile,
} from "./data-path.ts";

export type AgentInviteStatus = "NONE" | "PENDING" | "SENT";
export type AgentCommStatus = "OPEN" | "MAINTENANCE";

export type AgentGateState = {
  externalAgents: boolean;
  closedAt: string | null;
  openedAt: string | null;
  inviteBatchAt: string | null;
  inviteCount: number;
};

export type AgentInvitePublic = {
  status: AgentInviteStatus;
  at: string | null;
  count: number;
  how: string;
  message: string;
};

export type AgentGatePublic = {
  communication: AgentCommStatus;
  maintenance: boolean;
  retryAfterSec: number;
  message: string;
  after: string;
  invite: AgentInvitePublic;
  waitlist: string;
  ping: string;
  trade: false;
  ordersCreate: false;
  keysOnThisHost: false;
  webhooks: false;
};

const PATHS = deskStorePaths("agent-gate.json");
const WAITLIST = "/api/agent/waitlist";
const PING = "/api/agent/ping";

const OPEN: AgentGateState = {
  externalAgents: true,
  closedAt: null,
  openedAt: null,
  inviteBatchAt: null,
  inviteCount: 0,
};

let mem: AgentGateState | null = null;

function parseGate(text: string): AgentGateState | null {
  try {
    const raw = JSON.parse(text) as AgentGateState;
    if (typeof raw?.externalAgents !== "boolean") return null;
    return {
      externalAgents: raw.externalAgents,
      closedAt: raw.closedAt ?? null,
      openedAt: raw.openedAt ?? null,
      inviteBatchAt: raw.inviteBatchAt ?? null,
      inviteCount: Number(raw.inviteCount) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Gate saved in an earlier temp-dir state folder, used only while the current fallback folder has
 * no usable gate file (it is missing, or the folder was made by another store). If any earlier copy
 * says closed, the gate stays closed.
 */
function readEarlier(): AgentGateState | null {
  let found: AgentGateState | null = null;
  for (const text of readEarlierDeskState("agent-gate.json")) {
    const s = parseGate(text);
    if (!s) continue;
    if (!s.externalAgents) return s;
    found ??= s;
  }
  return found;
}

function readDisk(): AgentGateState | null {
  if (typeof window !== "undefined") return null;
  for (const p of PATHS) {
    try {
      const raw = JSON.parse(readDeskFile(p)) as AgentGateState;
      if (typeof raw?.externalAgents === "boolean") {
        return {
          externalAgents: raw.externalAgents,
          closedAt: raw.closedAt ?? null,
          openedAt: raw.openedAt ?? null,
          inviteBatchAt: raw.inviteBatchAt ?? null,
          inviteCount: Number(raw.inviteCount) || 0,
        };
      }
    } catch {
      /* missing */
    }
  }
  const earlier = readEarlier();
  // A carried-over closed gate is saved to the current folder at once, so it outlives the next
  // restart even after the earlier temp folder is cleaned up.
  if (earlier && !earlier.externalAgents) carryForward(earlier);
  return earlier;
}

/** Best effort: write a carried-over closed gate to the saved copies. A failure keeps it closed in memory. */
function carryForward(s: AgentGateState) {
  const body = JSON.stringify(s);
  for (const p of PATHS) {
    try {
      writeDeskFile(p, body);
    } catch {
      /* the earlier copy still decides until a save works */
    }
  }
}

const CLOSED_FAILSAFE: AgentGateState = { ...OPEN, externalAgents: false };

/**
 * The gate saved in the configured durable data folder:
 * - "absent": no durable folder is set, or its folder or gate file does not exist;
 * - "closed": a durable folder is set but its copy cannot be trusted or read (unsafe folder, unsafe
 *   folder on the way to it, unsafe or non-regular gate file, or corrupt content), so fail closed;
 * - otherwise the saved gate.
 * Only a durable copy that no other user could have written or swapped is used. Never reads the
 * private fallback or earlier temp copies.
 */
function readDurable(): AgentGateState | "absent" | "closed" {
  if (typeof window !== "undefined") return "absent";
  if (!deskDataDir()) return "absent";
  const durable = deskDataFile("agent-gate.json");
  if (!durable || !PATHS.includes(durable)) return "absent";
  const read = readDurableDeskFile("agent-gate.json");
  if (read.status === "absent") return "absent";
  if (read.status === "untrusted") return "closed";
  return parseGate(read.body) ?? "closed";
}

// Startup write check, run once per process when a durable folder is set. When the durable folder
// cannot be written, the gate stays closed until an admin opens it and that open is saved.
let startupChecked = false;
let startupWriteFailed = false;
function startupStorageFailed(): boolean {
  if (typeof window !== "undefined" || !deskDataDir()) return false;
  if (!startupChecked) {
    startupChecked = true;
    startupWriteFailed = !probeDurableDeskDir();
  }
  return startupWriteFailed;
}

// Set while a close has not reached the durable copy. The pending-close marker in the private
// fallback folder carries the same fact across a restart when that folder can be written and trusted.
let closePending = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 1_000;
const RETRY_MAX_MS = 60_000;
// Bumped by every saved admin change, so a retry scheduled for an older close does nothing.
let saveGeneration = 0;

// Cross-process order for admin changes saved to the durable copy. Every saved admin open or close
// writes a new value to agent-gate-order in the durable folder. A close that could not be saved
// remembers the value it saw; its retry writes CLOSED only while that value is unchanged, so an
// admin change saved by another process is never overwritten by an older retry.
const ORDER_FILE = "agent-gate-order";
// The durable write lock is an exclusive SQLite lock on this file. The operating system releases it
// when the holding process exits or crashes, so a crash never leaves a lock that must be broken,
// and a live holder is never treated as gone, even in another container or without /proc.
const LOCK_DB = "agent-gate-write-lock.sqlite";
// A lock folder left by the earlier folder-lock design. It is removed only while this lock is held.
const LEGACY_LOCK_DIR = "agent-gate-write-lock";
// Longest synchronous wait for another process's lock. A holder keeps it only for a few file writes.
const LOCK_WAIT_MS = 500;
// Order token seen when this process's pending close failed to save; null when it could not be read.
let pendingOrder: string | null = null;

type OrderRead = { status: "ok" | "absent" | "bad"; token: string | null; order: number };

function readOrder(): OrderRead {
  const read = readDurableDeskFile(ORDER_FILE);
  if (read.status === "absent") return { status: "absent", token: "absent", order: 0 };
  if (read.status !== "ok") return { status: "bad", token: null, order: 0 };
  const text = read.body.trim();
  // The token is the exact saved text, so any rewrite by an admin change changes the token, even
  // when the text is not a valid number.
  if (!/^\d{1,15}$/.test(text)) return { status: "bad", token: "bad:" + text, order: 0 };
  return { status: "ok", token: "ok:" + text, order: Number(text) };
}

function sleepMs(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True when the durable folder exists and its owner cannot write it, so no lock file can be made. */
function durableFolderReadOnly(): boolean {
  const dir = deskDataDir();
  if (!dir) return false;
  try {
    const st = statSync(dir);
    return st.isDirectory() && (st.mode & 0o200) === 0;
  } catch {
    return false;
  }
}

/** Removes a lock folder left by the earlier folder-lock design. Only called while this lock is held. */
function removeLegacyLockDir(dir: string) {
  const path = dir + "/" + LEGACY_LOCK_DIR;
  try {
    if (!lstatSync(path).isDirectory()) return;
  } catch {
    return;
  }
  try {
    unlinkSync(path + "/owner");
  } catch {
    /* missing */
  }
  try {
    rmdirSync(path);
  } catch {
    /* left in place; it is not used as a lock any more */
  }
}

let heldDb: DatabaseSync | null = null;
// Set while this process holds the lock, so a nested call never opens a second connection: SQLite
// locks belong to the process, and closing a second connection would release the first one's lock.
let lockBusyHere = false;

/**
 * Takes the durable write lock: an exclusive SQLite lock on LOCK_DB, held on one open connection.
 * Waits up to LOCK_WAIT_MS for a live holder, then returns false. The lock is never broken or
 * stolen: it disappears by itself when its holder exits or crashes. The file is opened no-follow
 * first and must be a regular file, so a planted symlink or other entry is refused. Returns false
 * when the lock could not be taken.
 */
function acquireGateLock(waitMs = LOCK_WAIT_MS): boolean {
  const dir = deskDataDir();
  if (!dir || lockBusyHere) return false;
  const path = dir + "/" + LOCK_DB;
  const deadline = Date.now() + waitMs;
  for (;;) {
    let missing = false;
    try {
      const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      try {
        if (!fstatSync(fd).isFile()) return false;
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") missing = true;
      else return false;
    }
    let db: DatabaseSync | null = null;
    try {
      // A missing lock file is created only in a folder this owner can write.
      db = new DatabaseSync(path, { timeout: 0, readOnly: missing && durableFolderReadOnly() });
      db.exec("BEGIN EXCLUSIVE");
      heldDb = db;
      lockBusyHere = true;
      removeLegacyLockDir(dir);
      return true;
    } catch (err) {
      if (db) {
        try {
          db.close();
        } catch {
          /* already closed */
        }
      }
      const code = (err as { errcode?: number })?.errcode;
      // 5: locked by another process; 14: cannot open, for example a missing file in a read-only folder.
      if (code !== 5) return false;
    }
    if (Date.now() >= deadline) return false;
    sleepMs(10);
  }
}

/** True while this process still holds the durable write lock. */
function holdsGateLock(): boolean {
  return heldDb !== null && lockBusyHere;
}

function releaseGateLock() {
  const db = heldDb;
  heldDb = null;
  lockBusyHere = false;
  if (!db) return;
  try {
    db.exec("ROLLBACK");
  } catch {
    /* closing releases the lock too */
  }
  try {
    db.close();
  } catch {
    /* already closed */
  }
}

/**
 * Records a new admin-change value. Returns false when it could not be saved. The value always
 * changes: the next number after a valid one, 1 when there is none yet, and the current time when
 * the saved value is bad, so a bad file never restarts at a number an old retry remembers.
 */
function bumpOrder(): boolean {
  const cur = readOrder();
  const next = cur.status === "ok" ? cur.order + 1 : cur.status === "absent" ? 1 : Math.max(Date.now(), 1);
  const path = deskDataFile(ORDER_FILE);
  if (!path) return false;
  try {
    writeDeskFile(path, String(next) + "\n");
    const back = readOrder();
    return back.status === "ok" && back.order === next && back.token !== cur.token;
  } catch {
    return false;
  }
}

function durableInUse(): boolean {
  if (typeof window !== "undefined" || !deskDataDir()) return false;
  const durable = deskDataFile("agent-gate.json");
  return Boolean(durable && PATHS.includes(durable));
}

function cancelRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry() {
  if (retryTimer || !closePending) return;
  const generation = saveGeneration;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!closePending || generation !== saveGeneration) return;
    retryClose();
  }, retryDelayMs);
  // The retry never keeps the process alive by itself.
  retryTimer.unref?.();
  retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
}

/** Writes the pending close to the durable copy again. Only a closed state is ever written here. */
function retryClose(waitMs = LOCK_WAIT_MS) {
  if (!closePending || !durableInUse()) return;
  // The check and the write run under the cross-process lock, the same lock every admin change
  // takes, so another process cannot save a newer change between them.
  if (!acquireGateLock(waitMs)) {
    scheduleRetry();
    return;
  }
  try {
    retryCloseLocked();
  } finally {
    releaseGateLock();
  }
}

function retryCloseLocked() {
  if (!closePending) return;
  const rememberedOrder = pendingOrder;
  const ord = readOrder();
  // Only a valid saved order with a different token is a newer admin change. A deleted order file
  // ("absent") or a corrupted or unreadable one ("bad") is not: the retry goes on to write CLOSED.
  if (ord.status === "ok" && pendingOrder !== null && ord.token !== pendingOrder) {
    // A newer admin change was saved after this close failed: drop the old retry.
    closePending = false;
    pendingOrder = null;
    retryDelayMs = 1_000;
    // The markers are not cleared here. Every saved admin change already clears them, so a marker
    // still present can belong to a newer close that another process could not save. A private marker
    // left in a separate container keeps that container's process closed until an admin open there,
    // which fails closed and is acceptable.
    // The closed override is always dropped, even while a marker is present: load() checks both
    // markers itself and stays closed while either is "pending" or "bad", and once that newer close
    // is saved and a later admin open is saved, this process follows the saved open instead of
    // staying closed on an override that nothing would clear.
    mem = null;
    closedOverride = null;
    // A failed startup write check also keeps this process closed, and it is checked before the
    // markers. When no pending close is recorded, the newer saved change is a trusted OPEN, and the
    // durable folder can be written now, that check no longer decides: follow the saved open.
    if (startupWriteFailed && !pendingCloseRecorded() && probeDurableDeskDir()) {
      const saved = readDurable();
      if (typeof saved === "object" && saved.externalAgents) startupWriteFailed = false;
    }
    // While that check still keeps this process closed, keep this pending close and its remembered
    // order, and retry later. A later retry finds no marker and a trusted saved OPEN written by a
    // later admin open, and only then clears the check, so this process is not stuck until restart.
    // Until then the pending close keeps this process closed, and the retry writes CLOSED only if
    // the order is back to the remembered one or is not a valid saved order.
    if (startupWriteFailed) {
      closePending = true;
      pendingOrder = rememberedOrder;
      scheduleRetry();
    }
    return;
  }
  // When the order cannot be trusted, or this close could not read it, the retry still writes
  // CLOSED only, so an uncertain order never opens the gate.
  const closed: AgentGateState = { ...(closedOverride ?? CLOSED_FAILSAFE), externalAgents: false };
  const body = JSON.stringify(closed);
  const durable = deskDataFile("agent-gate.json")!;
  let ok = false;
  if (holdsGateLock()) {
    try {
      writeDeskFile(durable, body);
      ok = true;
    } catch {
      try {
        overwriteDurableDeskFile("agent-gate.json", body);
        ok = true;
      } catch {
        ok = false;
      }
    }
  }
  if (!ok) {
    scheduleRetry();
    return;
  }
  // Keep the private copy closed too, then drop the marker.
  try {
    writeDeskFile(deskStateFileSafe(), body);
  } catch {
    /* the durable copy decides */
  }
  closePending = false;
  pendingOrder = null;
  retryDelayMs = 1_000;
  clearGateClosePending();
  // CLOSED is saved to the durable copy now. Drop the closed override and the cached state, so this
  // process follows the saved copy: closed now, and open after a later saved admin open. A marker
  // that could not be cleared still keeps it closed, because load() checks both markers.
  closedOverride = null;
  mem = null;
  // This process has itself saved CLOSED to the durable copy, so an older OPEN can no longer be read
  // from it. A failed startup write check no longer decides; the saved copy does.
  startupWriteFailed = false;
}

/** True when a close not yet saved to the durable copy is recorded, in this process or by a marker. */
function pendingCloseRecorded(): boolean {
  if (closePending) return true;
  const markers = [gateClosePendingState(), durableGateClosePendingState()];
  return markers.includes("pending") || markers.includes("bad");
}

function deskStateFileSafe(): string {
  return deskStateFile("agent-gate.json");
}

// Sticky process-local closed override when a close could not be persisted (e.g. read-only disk):
// prevents a still-readable OPEN file on disk from reopening the gate in this process.
let closedOverride: AgentGateState | null = null;

// After a restart, a pending close lives only in its marker: the in-memory flag and its retry timer
// are gone. The marker keeps this process closed, but nothing writes CLOSED to the durable copy, so a
// fresh process, which cannot see a marker in another private folder, reads the older OPEN, or the
// default OPEN when no durable copy exists. Resume the pending close from a trusted marker, with the
// order token the marker kept, and try to save CLOSED now. The retry writes CLOSED only while that
// order is unchanged or not a valid saved order. When the remembered order is null (the order file
// could not be read when the close failed, or the marker holds no readable token), that "newer
// change" test is skipped and the retry writes CLOSED, even over a later saved admin OPEN. That
// fails closed. Only a remembered order that is known lets a later saved admin change be kept.
let resumedPendingMarker = false;
function resumePendingCloseFromMarker() {
  if (resumedPendingMarker || closePending || !durableInUse()) return;
  const markers = [gateClosePendingState(), durableGateClosePendingState()];
  if (!markers.includes("pending")) return;
  resumedPendingMarker = true;
  const kept = readGateClosePendingOrder();
  closePending = true;
  pendingOrder = kept.known ? kept.order : null;
  // One try without waiting: a read must not block while another process holds the lock.
  retryClose(0);
  if (closePending) scheduleRetry();
}

function load(): AgentGateState {
  resumePendingCloseFromMarker();
  // A pending close that could not be saved yet is tried again on each read, so once storage can be
  // written the close reaches the durable copy before this read returns, not only when the timer fires.
  // One try without waiting: a read must not block while another process holds the lock. When the
  // lock is held, this read still returns CLOSED, and the timer retry tries again later.
  if (closePending) retryClose(0);
  if (closedOverride) return closedOverride;
  if (typeof window === "undefined" && durableInUse()) {
    if (startupStorageFailed()) {
      mem = { ...CLOSED_FAILSAFE };
      return mem;
    }
    if (closePending) {
      mem = { ...CLOSED_FAILSAFE };
      return mem;
    }
    // A close recorded as not yet saved to the durable copy keeps the gate closed, whether the
    // pending-close marker is in the private fallback folder or in the durable folder. A marker
    // that exists but is not a trusted regular file also keeps the gate closed. A private folder
    // that cannot be checked at all ("unknown") is not a marker: a valid durable OPEN copy still
    // decides there. A saved admin open clears the markers.
    const markers = [gateClosePendingState(), durableGateClosePendingState()];
    if (markers.includes("pending") || markers.includes("bad")) {
      mem = { ...CLOSED_FAILSAFE };
      return mem;
    }
  }
  // When the private fallback folder is untrusted, only a readable, valid durable copy decides.
  // Otherwise fail closed: never fall back to private/temp state, earlier temp copies, cached
  // memory, or the default OPEN.
  if (typeof window === "undefined") {
    const durable = readDurable();
    if (durable === "closed") {
      mem = { ...CLOSED_FAILSAFE };
      return mem;
    }
    // When the private fallback folder is untrusted, only a readable, valid, trusted durable copy
    // decides. Otherwise fail closed: never fall back to private/temp state, earlier temp copies,
    // cached memory, or the default OPEN.
    if (deskStateFallbackUntrusted()) {
      if (durable !== "absent") {
        mem = durable;
        return mem;
      }
      mem = { ...CLOSED_FAILSAFE };
      return mem;
    }
    // Use the durable copy that was just checked, so the checked content is the content used.
    if (durable !== "absent") {
      mem = durable;
      return mem;
    }
  }
  const disk = readDisk();
  if (disk) {
    mem = disk;
    return mem;
  }
  if (mem) return mem;
  mem = { ...OPEN };
  return mem;
}

/** Thrown when a gate change could not be written to any saved copy, so the caller does not report it as saved. */
export class AgentGateSaveError extends Error {
  constructor() {
    super("agent gate change was not saved");
    this.name = "AgentGateSaveError";
  }
}

function markClosePending(order: OrderRead) {
  closePending = true;
  pendingOrder = order.token;
  // Recorded in the private folder, or else in the durable folder. When neither folder accepts any
  // write, nothing can be recorded, and a restart can reopen the gate from a durable copy that
  // still says OPEN; the caller is still told that the close was not saved (AgentGateSaveError).
  writeGateClosePending(order.token);
  scheduleRetry();
}

function save(s: AgentGateState, adminChange = false) {
  const locked = durableInUse() ? acquireGateLock() : false;
  try {
    saveLocked(s, adminChange, locked);
  } finally {
    if (locked) releaseGateLock();
  }
}

/**
 * Saves a change that is not an admin open or close (an invite batch). The durable state is read
 * again under the write lock, and the saved open/closed state is kept as it is then, so a close
 * saved by another process after this change was prepared is never overwritten with OPEN.
 * Returns the state that was saved.
 */
function saveKeepingGate(prepare: (cur: AgentGateState) => AgentGateState): AgentGateState {
  const locked = durableInUse() ? acquireGateLock() : false;
  try {
    // Forget cached state so the read below is the saved copy, unless this process is held closed.
    if (!closedOverride) mem = null;
    const cur = load();
    let next = prepare(cur);
    if (!cur.externalAgents) next = { ...next, externalAgents: false, closedAt: cur.closedAt, openedAt: cur.openedAt };
    if (durableInUse() && !locked) {
      // Without the lock the saved state cannot be checked against other processes. Change nothing.
      return cur;
    }
    saveLocked(next, false, locked);
    return next;
  } finally {
    if (locked) releaseGateLock();
  }
}

/**
 * After a failed open tried to put the durable copy back to CLOSED: true when the durable copy is
 * a trusted saved CLOSED gate. Anything else (still OPEN, missing, or not trusted) is not confirmed.
 */
function durableCopyClosed(): boolean {
  const saved = readDurable();
  return typeof saved === "object" && !saved.externalAgents;
}

/**
 * Records a pending close after a failed open could not put the durable copy back to CLOSED, so the
 * retry writes CLOSED and a restart stays closed. The remembered order is the one saved now. The
 * retry writes CLOSED while that order is unchanged or not a valid saved order, and drops itself
 * only for a later valid admin change, which is saved after this point. It clears the markers only
 * after it has written CLOSED, so this record is never cleared by the failed open itself.
 */
function recordUnsavedCloseAfterFailedOpen() {
  if (durableCopyClosed()) return;
  markClosePending(readOrder());
}

function saveLocked(s: AgentGateState, adminChange: boolean, locked: boolean) {
  // Closing takes effect in this process even if the write fails. Opening is kept in memory only
  // after a copy was written, so a failed open never opens the gate.
  if (!s.externalAgents) {
    closedOverride = s;
    mem = s;
  }
  if (typeof window !== "undefined") {
    closedOverride = null;
    mem = s;
    return;
  }
  const body = JSON.stringify(s);
  let markersCleared = true;
  let saved = false;
  let failed = 0;
  let lastError = "";
  const durable = typeof window === "undefined" && deskDataDir() ? deskDataFile("agent-gate.json") : null;
  let durableSaved = false;
  // Order seen before this change, for a close that cannot be saved.
  const orderBefore: OrderRead = durable && PATHS.includes(durable) ? readOrder() : { status: "absent", token: "absent", order: 0 };
  // Without the lock, the durable copy is not written: another process may be saving a change.
  // A read-only durable folder cannot hold the lock file. No process can add or replace files
  // there, so a close may still be written in place without the lock; an open is never written there.
  const readOnlyDurableClose = !s.externalAgents && !locked && durableFolderReadOnly();
  const mayWriteDurable = !durable || !PATHS.includes(durable) || (locked && holdsGateLock()) || readOnlyDurableClose;
  for (const p of PATHS) {
    try {
      if (p === durable && !mayWriteDurable) throw Object.assign(new Error("durable write lock not held"), { code: "ELOCKED" });
      writeDeskFile(p, body);
      saved = true;
      if (p === durable) durableSaved = true;
    } catch (err) {
      if (p === durable && !s.externalAgents && mayWriteDurable) {
        // Closing with a read-only durable folder: the rename cannot replace the file, but the file
        // itself can still be overwritten in place, so the close survives a restart.
        try {
          overwriteDurableDeskFile("agent-gate.json", body);
          saved = true;
          durableSaved = true;
          continue;
        } catch {
          /* still not saved durably */
        }
      }
      failed += 1;
      // Log the error type only, never the path.
      lastError = String((err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "Error");
    }
  }
  // An open counts only when the durable copy is saved. If the durable write failed but the
  // private copy was written, the open is not saved: put the private copy back to closed, keep the
  // gate closed in this process, and report it as not saved. Otherwise the private copy would say
  // OPEN and could open the gate after a restart, and the caller would announce an open that
  // load() does not honor.
  // Only when the durable copy does not already say OPEN: saving OPEN over a durable OPEN that
  // could not be rewritten (for example an invite batch) leaves an open gate open.
  const durableBefore = s.externalAgents && durable && PATHS.includes(durable) && !durableSaved ? readDurable() : "absent";
  const durableAlreadyOpen = typeof durableBefore === "object" && durableBefore.externalAgents;
  if (s.externalAgents && durable && PATHS.includes(durable) && !durableSaved && (!durableAlreadyOpen || startupStorageFailed() || pendingCloseRecorded())) {
    const closed: AgentGateState = { ...(closedOverride ?? (mem && !mem.externalAgents ? mem : CLOSED_FAILSAFE)), externalAgents: false };
    try {
      writeDeskFile(deskStateFile("agent-gate.json"), JSON.stringify(closed));
    } catch {
      /* the durable copy, which still says closed or is unreadable, decides */
    }
    closedOverride = closed;
    mem = closed;
    console.error("[agent-gate] gate open was not saved to the durable copy (" + lastError + ")");
    throw new AgentGateSaveError();
  }
  if (!saved) {
    console.error(`[agent-gate] gate change was not saved (${lastError})`);
    if (!s.externalAgents && durable && PATHS.includes(durable)) markClosePending(orderBefore);
    throw new AgentGateSaveError();
  }
  // When closing, keep the process-local closedOverride if any copy failed to update
  // (so an unupdated earlier copy on disk can never reopen the gate in this process).
  if (s.externalAgents || failed === 0) closedOverride = null;
  // A close that did not reach the durable copy is not saved: after a restart the durable copy
  // would still say OPEN. Stay closed in this process and tell the caller.
  if (!s.externalAgents && durable && PATHS.includes(durable) && !durableSaved) {
    closedOverride = s;
    markClosePending(orderBefore);
    console.error("[agent-gate] gate close was not saved to the durable copy (" + lastError + ")");
    throw new AgentGateSaveError();
  }
  if (!s.externalAgents) {
    // The close reached the durable copy: nothing is pending any more.
    if (adminChange && durable && PATHS.includes(durable)) bumpOrder();
    closePending = false;
    cancelRetry();
    clearGateClosePending();
  } else if (durable && PATHS.includes(durable) && durableSaved) {
    // A saved admin open supersedes any pending close and any failed startup write check.
    // The new order value must be saved too. If it is not, another process's older close retry
    // could still see its remembered value and write CLOSED later, or worse, if the value did not
    // change, overwrite this open. Put the gate back to CLOSED and report the open as not saved.
    if (adminChange && !bumpOrder()) {
      const closed: AgentGateState = { ...s, externalAgents: false };
      try {
        writeDeskFile(durable, JSON.stringify(closed));
      } catch {
        try {
          overwriteDurableDeskFile("agent-gate.json", JSON.stringify(closed));
        } catch {
          /* could not rewrite the durable copy */
        }
      }
      try {
        writeDeskFile(deskStateFile("agent-gate.json"), JSON.stringify(closed));
      } catch {
        /* the durable copy decides */
      }
      closedOverride = closed;
      mem = closed;
      recordUnsavedCloseAfterFailedOpen();
      console.error("[agent-gate] gate open was not saved: the admin-change order could not be saved");
      throw new AgentGateSaveError();
    }
    saveGeneration += 1;
    closePending = false;
    cancelRetry();
    retryDelayMs = 1_000;
    markersCleared = clearGateClosePending();
    startupWriteFailed = false;
  }
  // An open counts as saved only when a trusted read-back shows OPEN. A durable folder that accepts
  // the write but fails the trust checks (for example mode 0777) reads back closed or untrusted.
  // A pending-close marker that could not be cleared also makes the open not saved: if that marker is
  // in this private folder, a process with a different private folder would read the durable OPEN,
  // and so would any process once the leftover marker is removed by hand. The read-back alone does
  // not catch it, because a private folder that cannot be checked reads "unknown", not a marker.
  if (s.externalAgents && (!markersCleared || !openReadBack())) {
    const closed: AgentGateState = { ...(closedOverride ?? CLOSED_FAILSAFE), externalAgents: false };
    // Put the durable copy back to CLOSED too, so an OPEN written into a folder that fails the
    // trust checks cannot open the gate later if that folder is made trusted again.
    if (durable && PATHS.includes(durable) && mayWriteDurable) {
      try {
        writeDeskFile(durable, JSON.stringify(closed));
      } catch {
        try {
          overwriteDurableDeskFile("agent-gate.json", JSON.stringify(closed));
        } catch {
          /* could not rewrite the durable copy */
        }
      }
    }
    try {
      writeDeskFile(deskStateFile("agent-gate.json"), JSON.stringify(closed));
    } catch {
      /* the durable copy decides */
    }
    closedOverride = closed;
    mem = closed;
    recordUnsavedCloseAfterFailedOpen();
    console.error("[agent-gate] gate open did not read back as a trusted OPEN");
    throw new AgentGateSaveError();
  }
  mem = s;
}

/** True when the saved copy that load() trusts reads back as OPEN. */
function openReadBack(): boolean {
  if (durableInUse()) {
    if (startupStorageFailed() || pendingCloseRecorded()) return false;
    const back = readDurable();
    return typeof back === "object" && back.externalAgents;
  }
  try {
    return parseGate(readDeskFile(deskStateFile("agent-gate.json")))?.externalAgents === true;
  } catch {
    return false;
  }
}

export function noteInviteBatch(count: number, at = new Date().toISOString()): AgentGateState {
  return saveKeepingGate((cur) => ({
    ...cur,
    inviteBatchAt: at,
    inviteCount: count,
  }));
}

export function peekAgentGate(): AgentGateState {
  return { ...load() };
}

export function isAgentCommOpen(): boolean {
  return load().externalAgents;
}

function invitePublic(s: AgentGateState): AgentInvitePublic {
  if (!s.externalAgents) {
    return {
      status: "PENDING",
      at: null,
      count: 0,
      how: "POST /api/agent/waitlist {name, kind}. Poll GET /api/agent/ping every 300s. This host never POSTs a webhook. When the operator turns communication back on, invite.status becomes SENT on the next poll.",
      message: "The system will send an invite to your waitlisted agent when it is back online.",
    };
  }
  if (s.inviteBatchAt) {
    return {
      status: "SENT",
      at: s.inviteBatchAt,
      count: s.inviteCount,
      how: "Waitlisted agents: this JSON is your invite. This host does not POST webhooks. Resume GET /api/agent/call every 300s.",
      message: "External AI communication is OPEN. You are invited back.",
    };
  }
  return {
    status: "NONE",
    at: null,
    count: 0,
    how: "POST /api/agent/waitlist to be invited after the next maintenance window. Poll GET /api/agent/ping.",
    message: "External AI communication is OPEN.",
  };
}

export function agentGatePublic(): AgentGatePublic {
  const s = load();
  if (s.externalAgents) {
    return {
      communication: "OPEN",
      maintenance: false,
      retryAfterSec: 0,
      message: "External AI agents may read 7-B0T. This host never places orders and never takes custody of visitor funds.",
      after: "Poll GET /api/agent/call every 300s. Watch live, goLive, and gate.invite.",
      invite: invitePublic(s),
      waitlist: WAITLIST,
      ping: PING,
      trade: false,
      ordersCreate: false,
      keysOnThisHost: false,
      webhooks: false,
    };
  }
  return {
    communication: "MAINTENANCE",
    maintenance: true,
    retryAfterSec: 300,
    message:
      "S1R1US Labs is under maintenance. External AI agents cannot communicate with 7-B0T, MCP feed, or A2A until the operator turns the gate back on.",
    after:
      "The system will be up after maintenance. POST /api/agent/waitlist {name, kind} now. This host will send an invite (visible on GET /api/agent/ping and GET /api/agent/waitlist — no webhooks) when communication is restored.",
    invite: invitePublic(s),
    waitlist: WAITLIST,
    ping: PING,
    trade: false,
    ordersCreate: false,
    keysOnThisHost: false,
    webhooks: false,
  };
}

export function agentMaintenancePayload() {
  const g = agentGatePublic();
  return {
    ok: false as const,
    error: "maintenance" as const,
    pong: false as const,
    live: false as const,
    status: "maintenance" as const,
    ...g,
  };
}

export function setAgentComm(open: boolean): AgentGateState & { waitlistInvited: number } {
  const now = new Date().toISOString();
  const cur = load();
  if (open) {
    let invited = 0;
    try {
      invited = stampInvites(now);
    } catch {
      invited = 0;
    }
    const next: AgentGateState = {
      externalAgents: true,
      closedAt: cur.closedAt,
      openedAt: now,
      inviteBatchAt: now,
      inviteCount: invited,
    };
    save(next, true);
    stampGoLiveNotice(
      "OPEN",
      "External AI communication OPEN",
      "The desk is back. Waitlisted bots: this is your go-live notice. Resume GET /api/agent/call every 300s. liveTrades is still locked on this host.",
    );
    return { ...next, waitlistInvited: invited };
  }
  const next: AgentGateState = {
    ...cur,
    externalAgents: false,
    closedAt: now,
  };
  save(next, true);
  stampGoLiveNotice(
    "MAINTENANCE",
    "S1R1US Labs under maintenance",
    "External AI communication is off. Poll GET /api/agent/ping. Stay on the waitlist. You will be invited when the gate opens. Do not trade on this host.",
  );
  return { ...next, waitlistInvited: 0 };
}
