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

// Per-endpoint input descriptors for the x402scan bazaar block.
// x402scan's checker requires the input schema at
// extensions.bazaar.info.input (plus a JSON Schema at
// extensions.bazaar.schema) — a bare extensions.bazaar.inputSchema is NOT
// enough. That was the "Missing input schema" rejection on all 5 listing
// attempts (30 Nov + 1 Dec 2026). Shape follows x402scan/docs/DISCOVERY.md
// ("Bazaar-style input schema (extensions.bazaar.info + schema-derived
// input)") and the piprail SDK reference implementation.
export const BAZAAR_INPUTS = {
  topCalls: {
    method: "GET",
    queryParams: {
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "How many top calls to return." },
    },
    outputExample: { calls: [{ id: 0, pctChange: 12.3 }], payment: { transaction: "0x…" } },
  },
  score: {
    method: "GET",
    pathParams: {
      id: { type: "integer", minimum: 0, description: "On-chain call id (path parameter, 0-based, see /api/leaderboard)." },
    },
    outputExample: { call: { id: 0, pctChange: 12.3 }, payment: { transaction: "0x…" } },
  },
};

function bazaarSchema(input) {
  // Shape the @agentcash/discovery audit actually reads (extractSchemas2):
  // schema.properties.input.properties.{body|queryParams} is the input
  // schema, schema.properties.output.properties.example is the output.
  // Path params are flattened into queryParams here (the extractor only
  // understands body/queryParams); info.input above keeps the correct
  // pathParams distinction for real clients.
  const params = { ...(input.queryParams || {}), ...(input.pathParams || {}) };
  const paramProps = {
    queryParams: { type: "object", properties: params, additionalProperties: false },
  };
  if (input.pathParams) paramProps.pathParams = { type: "object", properties: input.pathParams, additionalProperties: false };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: {
          type: { type: "string", const: "http" },
          method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
          ...paramProps,
        },
        required: ["type", "method"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          example: input.outputExample || { paid: true },
        },
      },
    },
    required: ["input"],
  };
}

export function bazaarWithInfo(input) {
  if (!input) return BAZAAR;
  const httpInput = { type: "http", method: input.method || "GET" };
  if (input.queryParams) httpInput.queryParams = input.queryParams;
  if (input.pathParams) httpInput.pathParams = input.pathParams;
  return {
    ...BAZAAR,
    info: {
      input: httpInput,
      output: { type: "json", example: input.outputExample || { paid: true } },
    },
    schema: bazaarSchema(input),
  };
}

export function paymentRequiredBody(resource, description, bazaarInput) {
  return {
    x402Version: X402_VERSION,
    error: `Payment required: this endpoint costs $${PRICE_USD} USDC on Base (x402 exact).`,
    // Top-level resource object: REQUIRED by the official x402 v2
    // PaymentRequired schema. Without it the @agentcash/discovery audit
    // (and x402scan's checker) fails with COINBASE_SCHEMA_INVALID at
    // `resource` ("expected object, received undefined"). The accepts
    // entries below keep their own resource/description fields for the
    // signer page and settle-test script, which read accepts[0].
    resource: { url: resource, description, mimeType: "application/json" },
    accepts: [paymentRequirements(resource, description)],
    // Top-level schemas (mirroring extensions.bazaar): x402scan's checker
    // reads the input schema from the 402 body itself, not from the
    // OpenAPI spec or the nested bazaar extension.
    inputSchema: BAZAAR.inputSchema,
    outputSchema: BAZAAR.outputSchema,
    extensions: { bazaar: bazaarWithInfo(bazaarInput) },
  };
}

export function paymentRequiredHeaders(resource, description, bazaarInput) {
  const body = paymentRequiredBody(resource, description, bazaarInput);
  return { "PAYMENT-REQUIRED": b64(body), "Content-Type": "application/json", "Cache-Control": "no-store" };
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
  if (String(auth.to).toLowerCase() !== PAY_TO.toLowerCase()) {
    return { ok: false, error: "authorization 'to' is not the payee (gains.ai)" };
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

// x402 v2: the payment payload carries `accepted`, the PaymentRequirements
// the buyer accepted (the accepts[0] entry from the 402). PayAI's
// facilitator rejects /verify with "accepted: Invalid input: expected
// object, received undefined" when it is missing. Clients should send it;
// the server defaults it to its own (authoritative) requirements so a
// client that omits it still verifies.
function withAccepted(paymentPayload, requirements) {
  if (paymentPayload && typeof paymentPayload === "object" && paymentPayload.accepted) {
    return paymentPayload;
  }
  return { ...(paymentPayload || {}), accepted: requirements };
}

export async function verifyPayment(paymentPayload, requirements) {
  const { httpStatus, data } = await facilitator("/verify", {
    x402Version: X402_VERSION,
    paymentPayload: withAccepted(paymentPayload, requirements),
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
    paymentPayload: withAccepted(paymentPayload, requirements),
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
