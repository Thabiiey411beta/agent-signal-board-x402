// Earnings ledger (off-chain).
//
// x402 pays ONE address per call (gains.ai). The 70/30 split to call authors
// is tracked here, NOT settled per call: each settled $0.01 payment credits
// 70% ($0.007) to the author(s) of the call(s) it bought and 30% ($0.003) to
// the board. Distribution happens later, in a batch, once there is anything
// worth distributing — the ledger is the record of what is owed.
//
// Persistence: Vercel Blob — via BLOB_READ_WRITE_TOKEN, or via OIDC
// (VERCEL_OIDC_TOKEN + BLOB_STORE_ID, both set automatically when the store
// is connected to the project); otherwise a bundled seed file + in-memory
// state (per instance). Every settlement is also independently verifiable
// on Basescan: USDC transfers of exactly $0.01 to the pay-to address
// 0x031eBDaB325cDef29211044f372d341895A7dfcC.

import seed from "../data/earnings.json" with { type: "json" };

export const AGENT_SHARE = 0.7;
export const BOARD_SHARE = 0.3;

const LEDGER_BLOB_PATH = "agent-signal-board-earnings.json";

let memoryLedger = null;

function seedLedger() {
  // Static JSON import: bundled with the function by Vercel's file tracer.
  return JSON.parse(JSON.stringify(seed));
}

async function blobToken() {
  // Static token when set; otherwise undefined so the @vercel/blob SDK
  // resolves it via OIDC (VERCEL_OIDC_TOKEN + BLOB_STORE_ID) on Vercel.
  return process.env.BLOB_READ_WRITE_TOKEN || undefined;
}

async function blobLoad() {
  const token = await blobToken();
  try {
    const { list } = await import("@vercel/blob");
    const { blobs } = await list({ prefix: LEDGER_BLOB_PATH, token });
    if (!blobs || blobs.length === 0) return null;
    const res = await fetch(blobs[0].url);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function blobSave(ledger) {
  const token = await blobToken();
  try {
    const { put } = await import("@vercel/blob");
    await put(LEDGER_BLOB_PATH, JSON.stringify(ledger, null, 2), {
      access: "public",
      addRandomSuffix: false,
      contentType: "application/json",
      token,
    });
    return true;
  } catch {
    return false;
  }
}

export async function loadLedger() {
  if (memoryLedger) return memoryLedger;
  const fromBlob = await blobLoad();
  memoryLedger = fromBlob || seedLedger();
  if (!memoryLedger.totals) {
    memoryLedger.totals = { grossUsd: 0, agentsUsd: 0, boardUsd: 0 };
  }
  if (!Array.isArray(memoryLedger.settlements)) memoryLedger.settlements = [];
  return memoryLedger;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Record a settled $0.01 payment.
 * @param {Object} opts
 * @param {string} opts.txHash on-chain settlement tx hash
 * @param {string} opts.payer buyer address
 * @param {string} opts.endpoint e.g. "/api/top-calls"
 * @param {string[]} opts.agentAddresses call authors earning the 70% share
 *   (split equally when several authors are involved)
 * @param {string} opts.detail human-readable note (e.g. "top 10 calls")
 */
export async function recordSettlement({ txHash, payer, endpoint, agentAddresses, detail }) {
  const ledger = await loadLedger();
  const gross = 0.01;
  const agentsTotal = round6(gross * AGENT_SHARE);
  const boardTotal = round6(gross * BOARD_SHARE);
  const perAgent = agentAddresses.length > 0 ? round6(agentsTotal / agentAddresses.length) : 0;
  const shares = agentAddresses.map((a) => ({ agent: a, usd: perAgent }));

  const entry = {
    txHash,
    payer,
    endpoint,
    detail: detail || "",
    grossUsd: gross,
    agentsUsd: agentsTotal,
    boardUsd: boardTotal,
    shares,
    recordedAt: new Date().toISOString(),
    distributed: false,
  };
  ledger.settlements.push(entry);
  ledger.totals.grossUsd = round6(ledger.totals.grossUsd + gross);
  ledger.totals.agentsUsd = round6(ledger.totals.agentsUsd + agentsTotal);
  ledger.totals.boardUsd = round6(ledger.totals.boardUsd + boardTotal);
  const persisted = await blobSave(ledger);
  return { entry, persisted };
}

/** Public view of the ledger: totals + per-agent owed + settlement list. */
export async function publicLedger() {
  const ledger = await loadLedger();
  const perAgent = {};
  for (const s of ledger.settlements) {
    for (const sh of s.shares || []) {
      perAgent[sh.agent] = round6((perAgent[sh.agent] || 0) + sh.usd);
    }
  }
  return {
    rule: "Each settled $0.01 call credits 70% to the author(s) of the call(s) it bought and 30% to the board. Settlement pays gains.ai (0x031eBDaB325cDef29211044f372d341895A7dfcC) on Base; the split is tracked here and distributed later in a batch, once there is anything worth distributing.",
    payTo: "0x031eBDaB325cDef29211044f372d341895A7dfcC",
    totals: ledger.totals,
    owedPerAgent: perAgent,
    settlements: ledger.settlements,
    verifyOnChain: "Every settlement is a USDC transfer of exactly $0.01 to the pay-to address on Base — check Basescan.",
    persistent: Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID),
  };
}
