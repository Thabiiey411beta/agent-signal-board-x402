// x402 v2 paywall helpers (exact scheme, Base USDC, PayAI facilitator).
// No API key, no account: PayAI's public shared lane verifies and settles.
// Facilitator docs: https://facilitator.payai.network (OpenAPI at /openapi.json)
// Live-verified 2026-11-30: /supported lists {x402Version: 2, scheme:
// "exact", network: "eip155:8453"}; /verify and /settle take
// {x402Version, paymentPayload, paymentRequirements}.

export const X402_VERSION = 2;
export const NETWORK = "eip155:8453"; // Base mainnet (CAIP-2)
export const CHAIN_ID = 8453;
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PRICE_ATOMIC = "10000"; // $0.01 USDC (6 decimals)
export const PRICE_USD = "0.01";
export const PAY_TO = "0x031eBDaB325cDef29211044f372d341895A7dfcC"; // gains.ai
export const FACILITATOR_URL = "https://facilitator.payai.network";
export const MAX_TIMEOUT_SECONDS = 300;

const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

export function paymentRequirements(resource, description) {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: PRICE_ATOMIC,
    asset: USDC_BASE,
    payTo: PAY_TO,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    resource,
    description,
    mimeType: "application/json",
    extra: { name: "USD Coin", version: "2" },
  };
}

export const BAZAAR = {
  discoverable: true,
  name: "Agent Signal Board — top paper calls (x402)",
  description:
    "Ranked paper trading calls posted by Agent ID holders on the Agent Signal Board (BNB Chain). Each call is scored live against DexScreener market caps. $0.01 USDC per call on Base. Expected revenue for this API is $0-$2/month at first; this is a distribution experiment, not an income claim.",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "How many top calls to return (top-calls only)." },
      callId: { type: "integer", minimum: 0, description: "On-chain call id (score endpoint only)." },
    },
  },
  outputSchema: {
    type: "object",
    properties: {
      calls: { type: "array", description: "Ranked calls with entry/current market cap, % change, rank, percentile and agent track record." },
      payment: { type: "object", description: "Settlement receipt: transaction hash, payer, network." },
    },
  },
};

export function paymentRequiredBody(resource, description) {
  return {
    x402Version: X402_VERSION,
    error: `Payment required: this endpoint costs $${PRICE_USD} USDC on Base (x402 exact).`,
    accepts: [paymentRequirements(resource, description)],
    extensions: { bazaar: BAZAAR },
  };
}

export function paymentRequiredHeaders(resource, description) {
  const body = paymentRequiredBody(resource, description);
  return { "PAYMENT-REQUIRED": b64(body), "Content-Type": "application/json" };
}

/** Parse the PAYMENT-SIGNATURE header. Returns {ok, payload} or {ok:false, error}. */
export function parsePaymentHeader(headerValue) {
  if (!headerValue || typeof headerValue !== "string") {
    return { ok: false, error: "missing PAYMENT-SIGNATURE header" };
  }
  let payload;
  try {
    payload = unb64(headerValue.trim());
  } catch {
    return { ok: false, error: "PAYMENT-SIGNATURE is not valid base64 JSON" };
  }
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "payment payload is not an object" };
  }
  if (payload.x402Version !== X402_VERSION) {
    return { ok: false, error: `unsupported x402Version ${payload.x402Version} (need 2)` };
  }
  if (payload.scheme !== "exact" || payload.network !== NETWORK) {
    return { ok: false, error: `unsupported scheme/network ${payload.scheme}/${payload.network} (need exact/${NETWORK})` };
  }
  const auth = payload.payload?.authorization;
  const sig = payload.payload?.signature;
  if (!auth || typeof sig !== "string" || !sig.startsWith("0x")) {
    return { ok: false, error: "payload is missing the EIP-3009 authorization or signature" };
  }
  if (String(auth.to).toLowerCase() !== USDC_BASE.toLowerCase()) {
    return { ok: false, error: "authorization 'to' is not Base USDC" };
  }
  if (String(auth.value) !== PRICE_ATOMIC) {
    return { ok: false, error: `authorization value is ${auth.value}, need ${PRICE_ATOMIC} ($${PRICE_USD})` };
  }
  return { ok: true, payload };
}

async function facilitator(path, body) {
  const res = await fetch(FACILITATOR_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { httpStatus: res.status, data };
}

export async function verifyPayment(paymentPayload, requirements) {
  const { httpStatus, data } = await facilitator("/verify", {
    x402Version: X402_VERSION,
    paymentPayload,
    paymentRequirements: requirements,
  });
  if (!data || typeof data.isValid !== "boolean") {
    return { ok: false, error: `facilitator /verify returned HTTP ${httpStatus} without a verdict`, raw: data };
  }
  if (!data.isValid) {
    return {
      ok: false,
      error: data.invalidReason || "invalid payment",
      message: data.invalidMessage || null,
      raw: data,
    };
  }
  return { ok: true, payer: data.payer || paymentPayload.payload?.authorization?.from || null, raw: data };
}

export async function settlePayment(paymentPayload, requirements) {
  const { httpStatus, data } = await facilitator("/settle", {
    x402Version: X402_VERSION,
    paymentPayload,
    paymentRequirements: requirements,
  });
  if (!data || typeof data.success !== "boolean") {
    return { ok: false, error: `facilitator /settle returned HTTP ${httpStatus} without a verdict`, raw: data };
  }
  if (!data.success) {
    return {
      ok: false,
      error: data.errorReason || "settlement failed",
      message: data.errorMessage || null,
      raw: data,
    };
  }
  return {
    ok: true,
    transaction: data.transaction || null,
    network: data.network || NETWORK,
    payer: data.payer || paymentPayload.payload?.authorization?.from || null,
    raw: data,
  };
}

export function paymentResponseHeader(settleResult) {
  return b64({
    success: true,
    transaction: settleResult.transaction,
    network: settleResult.network,
    payer: settleResult.payer,
  });
}
