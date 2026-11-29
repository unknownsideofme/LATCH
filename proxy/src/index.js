const FAILOVER_STATUSES = new Set([502, 503, 504]);
const COOLDOWN_MS = 60_000; // 1 minute cooldown for failed backends
const downUntil = new Map();

async function sendRequest(base, url, method, headers, body, timeoutMs) {
  const targetUrl = new URL(url.pathname + url.search, base).toString();
  
  // Create a clean request
  const forwardHeaders = new Headers(headers);
  forwardHeaders.delete("host"); // Let fetch set the host to onrender.com

  return fetch(targetUrl, {
    method,
    headers: forwardHeaders,
    body: body,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export default {
  async fetch(request, env) {
    try {
      if (!env || !env.BACKENDS) {
        return new Response(
          JSON.stringify({
            error: "BACKENDS environment variable is not configured on Cloudflare Worker.",
            hint: "Set BACKENDS under Workers & Pages -> Settings -> Variables and Secrets (comma-separated URLs).",
          }),
          {
            status: 500,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          }
        );
      }

      const backends = env.BACKENDS.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
      const timeoutMs = Number(env.TIMEOUT_MS || 9000);
      const now = Date.now();

      // Prioritize healthy backends
      let candidates = backends.filter((b) => (downUntil.get(b) || 0) < now);
      if (candidates.length === 0) candidates = backends;

      const url = new URL(request.url);
      const method = request.method;

      // Buffer body once so POST/PUT requests can be retried on backend B if A fails
      let requestBody = null;
      if (!["GET", "HEAD"].includes(method)) {
        requestBody = await request.arrayBuffer();
      }

      // Try backends in order
      for (const base of candidates) {
        try {
          const res = await sendRequest(base, url, method, request.headers, requestBody, timeoutMs);

          // If backend returned a bad gateway / service unavailable (Render SLA off), mark it down and failover
          if (!FAILOVER_STATUSES.has(res.status)) {
            const responseHeaders = new Headers(res.headers);
            responseHeaders.set("x-served-by", new URL(base).hostname);
            
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers: responseHeaders,
            });
          }
        } catch (err) {
          // Network timeout / connection refused
        }

        // Mark this backend as down for the cooldown period
        downUntil.set(base, now + COOLDOWN_MS);
      }

      return new Response(
        JSON.stringify({ error: "All server instances are currently offline or sleeping." }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }
      );
    } catch (unexpectedErr) {
      return new Response(
        JSON.stringify({
          error: "Proxy encountered an unexpected error",
          message: unexpectedErr.message,
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  },
};