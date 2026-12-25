/** Server-only. Admin can close external AI communication. Never import from a client page. */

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
function retryClose() {
  if (!closePending || !durableInUse()) return;
  const closed: AgentGateState = { ...(closedOverride ?? CLOSED_FAILSAFE), externalAgents: false };
  const body = JSON.stringify(closed);
  const durable = deskDataFile("agent-gate.json")!;
  let ok = false;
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
  retryDelayMs = 1_000;
  clearGateClosePending();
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

function load(): AgentGateState {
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

function markClosePending() {
  closePending = true;
  // Recorded in the private folder, or else in the durable folder. When neither folder accepts any
  // write, nothing can be recorded, and a restart can reopen the gate from a durable copy that
  // still says OPEN; the caller is still told that the close was not saved (AgentGateSaveError).
  writeGateClosePending();
  scheduleRetry();
}

function save(s: AgentGateState) {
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
  let saved = false;
  let failed = 0;
  let lastError = "";
  const durable = typeof window === "undefined" && deskDataDir() ? deskDataFile("agent-gate.json") : null;
  let durableSaved = false;
  for (const p of PATHS) {
    try {
      writeDeskFile(p, body);
      saved = true;
      if (p === durable) durableSaved = true;
    } catch (err) {
      if (p === durable && !s.externalAgents) {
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
    if (!s.externalAgents && durable && PATHS.includes(durable)) markClosePending();
    throw new AgentGateSaveError();
  }
  // When closing, keep the process-local closedOverride if any copy failed to update
  // (so an unupdated earlier copy on disk can never reopen the gate in this process).
  if (s.externalAgents || failed === 0) closedOverride = null;
  // A close that did not reach the durable copy is not saved: after a restart the durable copy
  // would still say OPEN. Stay closed in this process and tell the caller.
  if (!s.externalAgents && durable && PATHS.includes(durable) && !durableSaved) {
    closedOverride = s;
    markClosePending();
    console.error("[agent-gate] gate close was not saved to the durable copy (" + lastError + ")");
    throw new AgentGateSaveError();
  }
  if (!s.externalAgents) {
    // The close reached the durable copy: nothing is pending any more.
    closePending = false;
    cancelRetry();
    clearGateClosePending();
  } else if (durable && PATHS.includes(durable) && durableSaved) {
    // A saved admin open supersedes any pending close and any failed startup write check.
    saveGeneration += 1;
    closePending = false;
    cancelRetry();
    retryDelayMs = 1_000;
    const markersCleared = clearGateClosePending();
    startupWriteFailed = false;
    if (!markersCleared) {
      // A pending-close marker is still there, so the gate would read closed after a restart.
      // Keep it closed now too, and tell the admin the open was not saved.
      closedOverride = { ...CLOSED_FAILSAFE };
      mem = closedOverride;
      throw new AgentGateSaveError();
    }
  }
  mem = s;
}

export function noteInviteBatch(count: number, at = new Date().toISOString()): AgentGateState {
  const cur = load();
  const next: AgentGateState = {
    ...cur,
    inviteBatchAt: at,
    inviteCount: count,
  };
  save(next);
  return next;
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
    save(next);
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
  save(next);
  stampGoLiveNotice(
    "MAINTENANCE",
    "S1R1US Labs under maintenance",
    "External AI communication is off. Poll GET /api/agent/ping. Stay on the waitlist. You will be invited when the gate opens. Do not trade on this host.",
  );
  return { ...next, waitlistInvited: 0 };
}
