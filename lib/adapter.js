// Vercel serverless adapter: converts a handler's {status, headers, body}
// into a Node (req, res) response.
// CORS: this is a public read API (payments are signature-gated, not
// origin-gated), so any origin may call it from a browser — including the
// prompt frontend's live leaderboard and signer page. The paid endpoints
// take the PAYMENT-SIGNATURE header, so preflight must allow it.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "PAYMENT-SIGNATURE, Content-Type",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED",
  "Access-Control-Max-Age": "86400",
};

export function adapt(handler) {
  return async (req, res) => {
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    if ((req.method || "GET") === "OPTIONS") {
      res.status(204);
      res.end();
      return;
    }
    const r = await handler({
      headers: req.headers || {},
      query: req.query || {},
      url: req.url || "/",
      method: req.method || "GET",
    });
    res.status(r.status);
    for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
    res.send(r.body);
  };
}
