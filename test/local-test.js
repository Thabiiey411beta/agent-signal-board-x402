// Local verification harness for the x402 API.
// Serves the handlers on 127.0.0.1:3456 and runs the verification suite:
//   1. free leaderboard serves real on-chain calls with live DexScreener scores
//   2. unpaid paid-endpoint returns 402 with a correct v2 PAYMENT-REQUIRED payload
//   3. garbage signature is rejected (facilitator /verify)
//   4. cryptographically VALID EIP-3009 signature from a throwaway key
//      (0 USDC) exercises the verify path — reports exactly what the
//      facilitator returns (no funds move; no settlement possible)
//   5. free endpoint rate limit (31 rapid calls -> 429)
//   6. earnings + well-known endpoints
// Usage: node test/local-test.js
// NOTE: the throwaway key is generated fresh each run and never leaves this
// process. It holds no funds and is never used for any real transaction.

import http from "node:http";
import fs from "node:fs";
import { ethers } from "ethers";
import {
  handleIndex,
  handleLeaderboard,
  handleTopCalls,
  handleScore,
  handleEarnings,
  handleWellKnown,
} from "../lib/handlers.js";
import { USDC_BASE, PAY_TO, NETWORK, PRICE_ATOMIC } from "../lib/x402.js";

const PORT = 3456;
// BASE_URL: test the local server (default) or a deployed URL, e.g.
//   BASE_URL=https://agent-signal-board-x402.vercel.app node test/local-test.js
// The live run exercises the real facilitator path (the server's outbound
// calls run on Vercel's network); the local run cannot reach BSC RPC or
// PayAI POST endpoints from this VM's restricted egress, so data-dependent
// checks are expected to fail locally and must be run live.
const BASE = (process.env.BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function route(req) {
  const u = new URL(req.url, "http://127.0.0.1");
  const path = u.pathname;
  const query = Object.fromEntries(u.searchParams.entries());
  const r = { headers: req.headers, query, url: req.url, method: req.method };
  if (path === "/api" || path === "/api/") return handleIndex(r);
  if (path === "/api/leaderboard") return handleLeaderboard(r);
  if (path === "/api/top-calls") return handleTopCalls(r);
  if (path.startsWith("/api/score/")) return handleScore(r, path.split("/")[3]);
  if (path === "/api/earnings") return handleEarnings(r);
  if (path === "/.well-known/x402") return handleWellKnown(r);
  return Promise.resolve({ status: 404, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ error: "not_found" }) });
}

const server = http.createServer(async (req, res) => {
  try {
    const r = await route(req);
    res.writeHead(r.status, r.headers);
    res.end(r.body);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
});

async function get(path, headers = {}) {
  const res = await fetch(`${BASE}${path}`, { headers });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

function decode402(res) {
  const h = res.headers.get("payment-required");
  if (!h) return null;
  return JSON.parse(Buffer.from(h, "base64").toString("utf8"));
}

async function main() {
  const live = Boolean(process.env.BASE_URL);
  if (!live) {
    await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
    console.log(`local server on :${PORT}\n`);
  } else {
    console.log(`testing live deployment: ${BASE}\n`);
  }

  // 1. Free leaderboard — real on-chain data.
  const lb = await get("/api/leaderboard");
  const lbCalls = lb.body?.calls;
  check("leaderboard 200", lb.status === 200, `status ${lb.status}`);
  check("leaderboard has 3 on-chain calls", Array.isArray(lbCalls) && lbCalls.length === 3, `got ${lbCalls?.length}`);
  if (Array.isArray(lbCalls)) {
    for (const c of lbCalls) {
      console.log(`   call #${c.id} ${c.token.slice(0, 10)}… entry $${c.entryMcUsd.toLocaleString()} -> current ${c.currentMcUsd ? "$" + Math.round(c.currentMcUsd).toLocaleString() : "n/a"} (${c.pctChange === null ? "n/a" : c.pctChange.toFixed(1) + "%"}) by ${c.agent.slice(0, 10)}…`);
    }
    const agents = new Set(lbCalls.map((c) => c.agent.toLowerCase()));
    check("all 3 calls by gains.ai", agents.size === 1 && [...agents][0] === "0x031ebdAb325cdef29211044f372d341895a7dfcc".toLowerCase(), [...agents].join(","));
    check("scores are numbers or null", lbCalls.every((c) => c.pctChange === null || typeof c.pctChange === "number"));
  }

  // 2. Unpaid paid-endpoint -> 402 with correct v2 payload.
  const t402 = await get("/api/top-calls?limit=3");
  check("top-calls unpaid -> 402", t402.status === 402, `status ${t402.status}`);
  const req402 = decode402(t402);
  if (req402) {
    const a = req402.accepts?.[0];
    check("402 x402Version 2", req402.x402Version === 2, `got ${req402.x402Version}`);
    check("402 scheme exact", a?.scheme === "exact");
    check("402 network eip155:8453", a?.network === NETWORK, a?.network);
    check("402 amount 10000 ($0.01 USDC)", a?.amount === PRICE_ATOMIC, a?.amount);
    check("402 asset Base USDC", a?.asset?.toLowerCase() === USDC_BASE.toLowerCase(), a?.asset);
    check("402 payTo gains.ai", a?.payTo?.toLowerCase() === PAY_TO.toLowerCase(), a?.payTo);
    check("402 body matches header", JSON.stringify(t402.body?.accepts?.[0]) === JSON.stringify(a));
    check("402 has bazaar extension", Boolean(req402.extensions?.bazaar?.discoverable));
    // x402scan fix (2026-12-01): the checker reads the input schema from
    // extensions.bazaar.info.input + extensions.bazaar.schema — a bare
    // extensions.bazaar.inputSchema was rejected 5x as "Missing input schema".
    check("402 bazaar.info.input has limit queryParam", req402.extensions?.bazaar?.info?.input?.queryParams?.limit?.type === "integer", JSON.stringify(req402.extensions?.bazaar?.info?.input));
    check("402 bazaar.schema present with input required", req402.extensions?.bazaar?.schema?.required?.includes("input") === true);
    // Audit-tool shape (extractSchemas2): input lives at
    // schema.properties.input.properties.queryParams, output example at
    // schema.properties.output.properties.example.
    check("402 bazaar.schema input queryParams.limit", req402.extensions?.bazaar?.schema?.properties?.input?.properties?.queryParams?.properties?.limit?.type === "integer");
    check("402 bazaar.schema output example present", typeof req402.extensions?.bazaar?.schema?.properties?.output?.properties?.example === "object");
    check("402 top-level resource object (url)", typeof req402.resource?.url === "string" && req402.resource.url.includes("/api/top-calls"), req402.resource?.url);
    check("402 Cache-Control no-store", (t402.headers.get("cache-control") || "") === "no-store", t402.headers.get("cache-control"));
  } else {
    check("402 PAYMENT-REQUIRED header present", false, "header missing");
  }

  // 2b. Prober probe: /api/score/{id} unpaid must 402, not 400 (x402scan
  // probes the literal template path; the paywall must run before id validation).
  const probe = await get("/api/score/%7Bid%7D");
  check("score probe /api/score/{id} unpaid -> 402", probe.status === 402, `status ${probe.status}`);
  check("score probe 402 bazaar.info.input has id pathParam", probe.body?.extensions?.bazaar?.info?.input?.pathParams?.id?.type === "integer", JSON.stringify(probe.body?.extensions?.bazaar?.info?.input));
  check("score probe 402 bazaar.schema input queryParams.id", probe.body?.extensions?.bazaar?.schema?.properties?.input?.properties?.queryParams?.properties?.id?.type === "integer");
  check("score probe 402 top-level resource object", typeof probe.body?.resource?.url === "string" && probe.body.resource.url.includes("/api/score/"));

  // 2c. OpenAPI paid ops carry the discovery spec's x-payment-info shape
  // (protocols + price object) — required by x402scan/docs/DISCOVERY.md.
  try {
    const spec = JSON.parse(fs.readFileSync(new URL("../public/openapi.json", import.meta.url), "utf8"));
    for (const p of ["/api/top-calls", "/api/score/{id}"]) {
      const xpi = spec.paths?.[p]?.get?.["x-payment-info"];
      check(`openapi ${p} x-payment-info.protocols has x402 object`, typeof xpi?.protocols?.[0]?.x402 === "object", JSON.stringify(xpi?.protocols));
      check(`openapi ${p} x-payment-info.price fixed $0.01`, xpi?.price?.mode === "fixed" && xpi?.price?.currency === "USD" && xpi?.price?.amount === "0.01", JSON.stringify(xpi?.price));
    }
  } catch (e) {
    check("openapi.json readable for x-payment-info checks", false, String(e?.message || e));
  }

  // 3. Garbage signature -> rejected.
  const garbage = Buffer.from(JSON.stringify({ x402Version: 2, scheme: "exact", network: NETWORK, payload: { signature: "0x" + "ab".repeat(65), authorization: { from: "0x0000000000000000000000000000000000000001", to: USDC_BASE, value: PRICE_ATOMIC, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: "0x" + "11".repeat(32) } } })).toString("base64");
  const g = await get("/api/top-calls", { "PAYMENT-SIGNATURE": garbage });
  check("garbage signature -> 402", g.status === 402, `status ${g.status}, error: ${g.body?.error}`);
  console.log("   facilitator said:", JSON.stringify(g.body?.error));

  // 4. Valid EIP-3009 signature from a throwaway key (0 USDC).
  const wallet = ethers.Wallet.createRandom();
  const domain = { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE };
  const types = { TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ] };
  const auth = { from: wallet.address, to: USDC_BASE, value: PRICE_ATOMIC, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: ethers.hexlify(ethers.randomBytes(32)) };
  const sig = await wallet.signTypedData(domain, types, auth);
  const goodPayload = Buffer.from(JSON.stringify({ x402Version: 2, scheme: "exact", network: NETWORK, payload: { signature: sig, authorization: auth } })).toString("base64");
  console.log(`   throwaway payer: ${wallet.address} (fresh random key, 0 USDC)`);
  const v = await get("/api/top-calls?limit=3", { "PAYMENT-SIGNATURE": goodPayload });
  console.log(`   valid-sig response: status ${v.status}`);
  console.log("   body:", JSON.stringify(v.body).slice(0, 600));
  check("valid signature reaches facilitator verdict (402, not 500)", v.status === 402, `status ${v.status}`);

  // 5. Free endpoints that must answer 200 — run BEFORE the rate-limit
  // loop below, which exhausts the 30/min budget for this IP.
  const e = await get("/api/earnings");
  check("earnings 200, empty ledger", e.status === 200 && e.body?.totals?.grossUsd === 0, `status ${e.status}, gross ${e.body?.totals?.grossUsd}`);
  const wk = await get("/.well-known/x402");
  check("well-known 200, x402 v2", wk.status === 200 && wk.body?.x402Version === 2, `status ${wk.status}`);
  const idx = await get("/api");
  check("index 200", idx.status === 200, `status ${idx.status}`);

  // 6. Rate limit on a FREE endpoint. Use /api/earnings: it is fast and does
  // not touch BSC, so 35 rapid calls stay inside one 60s window.
  // (The leaderboard path is equally limited, but its slow RPC reads can
  // straddle the window boundary and make this check flaky.)
  let saw429 = false;
  for (let i = 0; i < 35; i++) {
    const r = await get("/api/earnings");
    if (r.status === 429) { saw429 = true; break; }
  }
  check("free endpoint rate-limits (429 within 35 rapid calls)", saw429);

  // 7. score/0 unpaid -> 402.
  const s402 = await get("/api/score/0");
  check("score/0 unpaid -> 402", s402.status === 402, `status ${s402.status}`);

  server.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  try { server.close(); } catch {}
  process.exit(1);
});
