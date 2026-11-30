// Vercel serverless adapter: converts a handler's {status, headers, body}
// into a Node (req, res) response.
export function adapt(handler) {
  return async (req, res) => {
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
