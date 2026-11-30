// Tiny in-memory rate limiter for the FREE endpoints (per serverless
// instance — good enough for v1; paid endpoints are throttled by the $0.01
// payment itself). 30 requests per IP per minute; 429 with Retry-After.

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const buckets = new Map(); // ip -> { windowStart, count }

export function rateLimit(req) {
  const fwd = req.headers?.["x-forwarded-for"];
  const ip = (typeof fwd === "string" ? fwd.split(",")[0] : req.headers?.["x-real-ip"] || "unknown").trim();
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.windowStart >= WINDOW_MS) {
    b = { windowStart: now, count: 0 };
    buckets.set(ip, b);
  }
  b.count += 1;
  if (b.count > MAX_PER_WINDOW) {
    const retryAfter = Math.ceil((b.windowStart + WINDOW_MS - now) / 1000);
    return { limited: true, retryAfter };
  }
  return { limited: false, remaining: MAX_PER_WINDOW - b.count };
}
