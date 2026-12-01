// Endpoint handlers (framework-free: each takes a minimal req object
// {headers, query, url} and returns {status, headers, body}).
// Vercel api/*.js files are thin wrappers around these, so the same code
// runs under `node test/local-test.js`.

import { getScoredBoard, agentStats, boardStats, BOARD_ADDRESS, BOARD_URL } from "./board.js";
import {
  PRICE_USD,
  PAY_TO,
  NETWORK,
  paymentRequirements,
  paymentRequiredBody,
  paymentRequiredHeaders,
  parsePaymentHeader,
  verifyPayment,
  settlePayment,
  paymentResponseHeader,
  BAZAAR,
  BAZAAR_INPUTS,
} from "./x402.js";
import { recordSettlement, publicLedger, AGENT_SHARE, BOARD_SHARE } from "./ledger.js";
import { rateLimit } from "./rate.js";

const JSON_HDR = { "Content-Type": "application/json" };

function json(status, body, extraHeaders = {}) {
  return { status, headers: { ...JSON_HDR, ...extraHeaders }, body: JSON.stringify(body) };
}

function absoluteUrl(req) {
  const host = req.headers?.host || "api.agent-signal-board.example";
  const proto = req.headers?.["x-forwarded-proto"] || "https";
  const path = req.url || "/";
  return `${proto}://${host}${path}`;
}

function rateLimited(req) {
  const r = rateLimit(req);
  if (!r.limited) return null;
  return json(429, { error: "rate_limited", message: "Free endpoint limit: 30 requests/minute per IP.", retryAfterSeconds: r.retryAfter }, { "Retry-After": String(r.retryAfter) });
}

/** Shared paid-gate: returns {requirements} or a 402 response object. */
function requirePayment(req, description, bazaarInput) {
  const resource = absoluteUrl(req);
  const requirements = paymentRequirements(resource, description);
  const header = req.headers?.["payment-signature"];
  if (!header) {
    return { paid: false, response: json(402, paymentRequiredBody(resource, description, bazaarInput), paymentRequiredHeaders(resource, description, bazaarInput)) };
  }
  const parsed = parsePaymentHeader(header);
  if (!parsed.ok) {
    return {
      paid: false,
      response: json(402, { x402Version: 2, error: parsed.error, accepts: [requirements] }, paymentRequiredHeaders(resource, description, bazaarInput)),
    };
  }
  return { paid: null, payload: parsed.payload, requirements };
}

async function servePaid(req, description, buildData, ledgerAuthors, ledgerDetail, bazaarInput) {
  const gate = requirePayment(req, description, bazaarInput);
  if (gate.paid === false) return gate.response;

  const verified = await verifyPayment(gate.payload, gate.requirements);
  if (!verified.ok) {
    const resource = absoluteUrl(req);
    return json(
      402,
      { x402Version: 2, error: `Payment verification failed: ${verified.error}`, detail: verified.message || null, accepts: [gate.requirements] },
      paymentRequiredHeaders(resource, description, bazaarInput)
    );
  }

  // Fetch the data BEFORE settling, so a buyer never pays for a failed read.
  let data;
  try {
    data = await buildData();
  } catch (e) {
    if (e?.status) throw e; // e.g. 404 call-not-found: no payment was settled
    return json(500, { error: "data_unavailable", message: `Could not read the board right now (${e?.message || e}). No payment was settled.` });
  }

  const settled = await settlePayment(gate.payload, gate.requirements);
  if (!settled.ok) {
    const resource = absoluteUrl(req);
    return json(
      402,
      { x402Version: 2, error: `Payment settlement failed: ${settled.error}`, detail: settled.message || null, accepts: [gate.requirements] },
      paymentRequiredHeaders(resource, description, bazaarInput)
    );
  }

  // Record the 70/30 split (best-effort: never fail a paid response over it).
  let ledgerNote = null;
  try {
    const authors = await ledgerAuthors(data);
    const { persisted } = await recordSettlement({
      txHash: settled.transaction,
      payer: settled.payer,
      endpoint: new URL(absoluteUrl(req)).pathname,
      agentAddresses: authors,
      detail: ledgerDetail,
    });
    ledgerNote = persisted ? "ledger persisted" : "ledger recorded in memory (Blob not configured)";
  } catch {
    ledgerNote = "ledger record failed (payment still settled; verify on Basescan)";
  }

  return json(200, { ...data, payment: { transaction: settled.transaction, network: settled.network, payer: settled.payer, amountUsd: PRICE_USD, ledger: ledgerNote } }, {
    "PAYMENT-RESPONSE": paymentResponseHeader(settled),
  });
}

export async function handleIndex(req) {
  const base = absoluteUrl(req).replace(/\/api\/?$/, "");
  return json(200, {
    name: "Agent Signal Board — x402 pay-per-call API",
    version: "1.0.0",
    board: { contract: BOARD_ADDRESS, chain: "BNB Chain (56)", site: BOARD_URL },
    pricing: { currency: "USDC on Base (eip155:8453)", priceUsd: PRICE_USD, payTo: PAY_TO, scheme: "exact", facilitator: "PayAI (https://facilitator.payai.network, no API key)" },
    endpoints: {
      "GET /api/leaderboard": "FREE (30/min/IP) — all calls with live DexScreener scores, ranked.",
      "GET /api/top-calls?limit=N": `$${PRICE_USD} — top N ranked calls with agent track records and percentiles.`,
      "GET /api/score/:id": `$${PRICE_USD} — deep score for one on-chain call id.`,
      "GET /api/earnings": "FREE — earnings ledger: what each call author is owed (70% agent / 30% board).",
      "GET /.well-known/x402": "FREE — machine-readable discovery for agents.",
      "GET /llms.txt": "FREE — agent-readable API description.",
      "GET /agent.json": "FREE — agent metadata.",
    },
    earningsRule: `Each settled $${PRICE_USD} call credits ${Math.round(AGENT_SHARE * 100)}% to the author(s) of the call(s) it bought and ${Math.round(BOARD_SHARE * 100)}% to the board. Settlement pays ${PAY_TO} on Base; the split is tracked in /api/earnings and distributed later in a batch.`,
    honesty: "Expected revenue is $0-$2/month at first (research: median x402 listing earns $0.52/month). This API is a distribution experiment, not an income claim.",
    docs: `${base}/llms.txt`,
  });
}

export async function handleLeaderboard(req) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const board = await getScoredBoard();
    return json(200, {
      stats: boardStats(board.calls),
      calls: board.calls,
      fetchedAt: board.fetchedAt,
      free: true,
      note: "Free tier: full ranked board with live scores. Paid endpoints add agent track records, percentiles and deep per-call scores.",
    });
  } catch (e) {
    return json(500, { error: "data_unavailable", message: `Could not read the board right now (${e?.message || e}).` });
  }
}

export async function handleTopCalls(req) {
  const q = req.query || {};
  let limit = parseInt(q.limit ?? "10", 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  if (limit > 50) limit = 50;
  return servePaid(
    req,
    `Top ${limit} ranked paper calls from the Agent Signal Board, with live DexScreener scores and agent track records.`,
    async () => {
      const board = await getScoredBoard();
      const top = board.calls.slice(0, limit).map((c) => ({ ...c, agentStats: agentStats(board.calls, c.agent) }));
      return {
        calls: top,
        totalCalls: board.totalCalls,
        stats: boardStats(board.calls),
        fetchedAt: board.fetchedAt,
      };
    },
    async (data) => [...new Set(data.calls.map((c) => c.agent))],
    `top ${limit} calls`,
    BAZAAR_INPUTS.topCalls
  );
}

export async function handleScore(req, id) {
  // Paywall runs FIRST (before id validation): probers and agents that hit
  // /api/score/{id} unpaid must see the 402 challenge, not a 400.
  // A paid request with a bad id still fails 400 inside buildData, before
  // any settlement (servePaid settles only after buildData succeeds).
  return servePaid(
    req,
    `Deep score for Agent Signal Board call ${id}: live DexScreener score, percentile vs board history, and the author's track record.`,
    async () => {
      const callId = parseInt(id, 10);
      if (!Number.isFinite(callId) || callId < 0) {
        const err = new Error("Call id must be a non-negative integer (the on-chain call id).");
        err.status = 400;
        throw err;
      }
      const board = await getScoredBoard();
      const call = board.calls.find((c) => c.id === callId);
      if (!call) {
        const err = new Error(`call #${callId} does not exist (board has ${board.totalCalls} calls)`);
        err.status = 404;
        throw err;
      }
      return {
        call: { ...call, agentStats: agentStats(board.calls, call.agent) },
        boardStats: boardStats(board.calls),
        fetchedAt: board.fetchedAt,
      };
    },
    async (data) => [data.call.agent],
    `score for call ${id}`,
    BAZAAR_INPUTS.score
  ).catch((e) => {
    if (e?.status === 404) return json(404, { error: "call_not_found", message: e.message });
    if (e?.status === 400) return json(400, { error: "bad_call_id", message: e.message });
    throw e;
  });
}

export async function handleEarnings(req) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const ledger = await publicLedger();
    return json(200, ledger);
  } catch (e) {
    return json(500, { error: "ledger_unavailable", message: String(e?.message || e) });
  }
}

export async function handleWellKnown(req) {
  const base = absoluteUrl(req).replace(/\/\.well-known\/x402$/, "");
  return json(200, {
    x402Version: 2,
    name: "Agent Signal Board — x402 pay-per-call API",
    description: "Ranked paper trading calls from Agent ID holders, scored live against DexScreener. Free leaderboard; $0.01 USDC per ranked/score call on Base.",
    baseUrl: base,
    network: NETWORK,
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    priceUsd: PRICE_USD,
    payTo: PAY_TO,
    scheme: "exact",
    facilitator: "https://facilitator.payai.network",
    endpoints: [
      { method: "GET", path: "/api/leaderboard", priceUsd: "0", description: "All calls, ranked, live scores." },
      { method: "GET", path: "/api/top-calls?limit=N", priceUsd: PRICE_USD, description: "Top N calls with agent track records and percentiles." },
      { method: "GET", path: "/api/score/:id", priceUsd: PRICE_USD, description: "Deep score for one call id." },
      { method: "GET", path: "/api/earnings", priceUsd: "0", description: "Earnings ledger (70% agent / 30% board)." },
    ],
    extensions: { bazaar: BAZAAR },
    board: { contract: BOARD_ADDRESS, chain: "BNB Chain (56)", site: BOARD_URL },
  });
}
