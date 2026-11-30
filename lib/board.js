// Board data layer: reads the AgentSignalBoard contract on BNB Chain mainnet
// (the source of truth — never modified) and scores each call live against
// DexScreener, using exactly the same scoring as the frontend
// (frontend/app.js): current mcap = pairs[0].marketCap ?? fdv from
// https://api.dexscreener.com/tokens/v1/bsc/{token}; score = % change vs
// the on-chain entry market cap.
//
// Reads use raw JSON-RPC over fetch (no provider library, no network
// detection) with three public BSC endpoints as fallbacks.

export const BOARD_ADDRESS = "0x453De2711abb92597d00be5f5D77e2687D9B94dd";
export const AGENT_ID_ADDRESS = "0x60b9262456de011f7d15a54cdd8c48baaa8b022f";
export const BOARD_URL = "https://thabiiey411beta.github.io/agent-signal-board/";

// Selectors (keccak of the canonical signatures, verified locally with ethers):
//   callCount()      -> 0x4b28f9a2
//   calls(uint256)   -> 0xd183ce14
const SEL_CALL_COUNT = "0x4b28f9a2";
const SEL_CALLS = "0xd183ce14";

const BSC_RPCS = [
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.defibit.io",
  "https://bsc-dataseed1.ninicoin.io",
];

const DEXSCREENER = "https://api.dexscreener.com/tokens/v1/bsc/";

// In-memory cache (per serverless instance). Board data is cheap to refetch
// but DexScreener + BSC reads take ~1-3s, so cache for 60s.
const CACHE_TTL_MS = 60_000;
let cache = { at: 0, data: null };

async function fetchJson(url, ms = 8000, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(ms), headers: { accept: "application/json", ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return await res.json();
}

async function rpcCall(rpcUrl, data, ms = 8000) {
  const j = await fetchJson(
    rpcUrl,
    ms,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "eth_call", params: [{ to: BOARD_ADDRESS, data }, "latest"], id: 1 }),
    }
  );
  if (j.error) throw new Error(`BSC RPC error: ${j.error.message || JSON.stringify(j.error)}`);
  if (typeof j.result !== "string") throw new Error("BSC RPC returned no result");
  return j.result;
}

function decodeCall(id, hex) {
  // calls(uint256) returns (address agent, address token, uint256 entryMcUsd,
  // string thesis, uint256 postedAt) — 5 head words, thesis is dynamic.
  const b = Buffer.from(hex.slice(2), "hex");
  const word = (n) => b.subarray(n * 32, (n + 1) * 32);
  const addr = (n) => "0x" + word(n).subarray(12).toString("hex");
  const num = (n) => BigInt("0x" + word(n).toString("hex"));
  const strOff = Number(num(3));
  const len = Number(BigInt("0x" + b.subarray(strOff, strOff + 32).toString("hex")));
  const thesis = b.subarray(strOff + 32, strOff + 32 + len).toString("utf8");
  return {
    id,
    agent: addr(0),
    token: addr(1),
    entryMcUsd: Number(num(2)),
    thesis,
    postedAt: Number(num(4)),
  };
}

async function readBoardFromRpc(rpcUrl) {
  const countHex = await rpcCall(rpcUrl, SEL_CALL_COUNT);
  const count = parseInt(countHex, 16);
  if (!Number.isFinite(count) || count < 0 || count > 10000) {
    throw new Error(`implausible callCount ${countHex}`);
  }
  const datas = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      rpcCall(rpcUrl, SEL_CALLS + i.toString(16).padStart(64, "0"))
    )
  );
  return datas.map((d, i) => decodeCall(i, d));
}

async function readBoard() {
  let lastErr = null;
  for (const rpc of BSC_RPCS) {
    try {
      return await readBoardFromRpc(rpc);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("all BSC RPCs failed");
}

async function currentMcUsd(token) {
  try {
    const pairs = await fetchJson(DEXSCREENER + token, 8000);
    if (!Array.isArray(pairs) || pairs.length === 0) return null;
    const p = pairs[0];
    const mc = p.marketCap ?? p.fdv ?? null;
    return typeof mc === "number" && mc > 0 ? mc : null;
  } catch {
    return null;
  }
}

export function pctChange(entry, current) {
  if (current === null || current === undefined || entry <= 0) return null;
  return ((current - entry) / entry) * 100;
}

/**
 * Returns the scored board: every on-chain call with a live DexScreener
 * score, ranked by % change (null scores last). Shape mirrors the frontend.
 */
export async function getScoredBoard() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_TTL_MS) return cache.data;

  const rows = await readBoard();
  const tokens = [...new Set(rows.map((r) => r.token.toLowerCase()))];
  const prices = {};
  await Promise.all(
    tokens.map(async (t) => {
      prices[t] = await currentMcUsd(t);
    })
  );

  const scored = rows.map((r) => {
    const current = prices[r.token.toLowerCase()] ?? null;
    return { ...r, currentMcUsd: current, pctChange: pctChange(r.entryMcUsd, current) };
  });

  // Rank by pct desc; unscored calls last (stable by id).
  const ranked = [...scored].sort((a, b) => {
    if (a.pctChange === null && b.pctChange === null) return a.id - b.id;
    if (a.pctChange === null) return 1;
    if (b.pctChange === null) return -1;
    return b.pctChange - a.pctChange;
  });
  ranked.forEach((r, i) => {
    r.rank = r.pctChange === null ? null : i + 1;
  });

  // Percentile: share of scored calls this call beats (0-100).
  const scoredOnly = ranked.filter((r) => r.pctChange !== null);
  for (const r of ranked) {
    if (r.pctChange === null) {
      r.percentile = null;
      continue;
    }
    const beaten = scoredOnly.filter((o) => o.pctChange < r.pctChange).length;
    r.percentile = scoredOnly.length <= 1 ? 100 : (beaten / (scoredOnly.length - 1)) * 100;
  }

  const data = { calls: ranked, totalCalls: ranked.length, fetchedAt: new Date().toISOString() };
  cache = { at: now, data };
  return data;
}

/** Per-agent track record from the same scored dataset (all calls count). */
export function agentStats(scoredCalls, agentAddress) {
  const mine = scoredCalls.filter((c) => c.agent.toLowerCase() === agentAddress.toLowerCase());
  const withScore = mine.filter((c) => c.pctChange !== null);
  const wins = withScore.filter((c) => c.pctChange > 0).length;
  const avg =
    withScore.length > 0
      ? withScore.reduce((s, c) => s + c.pctChange, 0) / withScore.length
      : null;
  return {
    address: agentAddress,
    calls: mine.length,
    scoredCalls: withScore.length,
    wins,
    losses: withScore.length - wins,
    winRate: withScore.length > 0 ? wins / withScore.length : null,
    avgPctChange: avg,
  };
}

/** Board-wide stats (all calls, no cherry-picking — losers included). */
export function boardStats(scoredCalls) {
  const withScore = scoredCalls.filter((c) => c.pctChange !== null);
  const pcts = withScore.map((c) => c.pctChange).sort((a, b) => a - b);
  const median =
    pcts.length === 0
      ? null
      : pcts.length % 2 === 1
        ? pcts[(pcts.length - 1) / 2]
        : (pcts[pcts.length / 2 - 1] + pcts[pcts.length / 2]) / 2;
  return {
    totalCalls: scoredCalls.length,
    scoredCalls: withScore.length,
    unscoredCalls: scoredCalls.length - withScore.length,
    winners: withScore.filter((c) => c.pctChange > 0).length,
    medianPctChange: median,
  };
}
