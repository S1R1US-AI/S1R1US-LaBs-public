/** Server-only. Admin can close external AI communication. Never import from a client page. */

import { stampInvites } from "./agent-waitlist";
import { stampGoLiveNotice } from "./go-live-notices";
import {
  deskStateFallbackUntrusted,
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

// Sticky process-local closed override when a close could not be persisted (e.g. read-only disk):
// prevents a still-readable OPEN file on disk from reopening the gate in this process.
let closedOverride: AgentGateState | null = null;

function load(): AgentGateState {
  if (closedOverride) return closedOverride;
  // Fail closed whenever the private fallback folder is untrusted, even if mem cached OPEN earlier.
  if (typeof window === "undefined" && deskStateFallbackUntrusted()) {
    mem = { ...OPEN, externalAgents: false };
    return mem;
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
  for (const p of PATHS) {
    try {
      writeDeskFile(p, body);
      saved = true;
    } catch (err) {
      failed += 1;
      // Log the error type only, never the path.
      lastError = String((err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "Error");
    }
  }
  if (!saved) {
    console.error(`[agent-gate] gate change was not saved (${lastError})`);
    throw new AgentGateSaveError();
  }
  // When closing, keep the process-local closedOverride if any copy failed to update
  // (so an unupdated earlier copy on disk can never reopen the gate in this process).
  if (s.externalAgents || failed === 0) closedOverride = null;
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
