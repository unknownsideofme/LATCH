const FAILOVER_STATUSES = new Set([402, 502, 503, 504, 403]);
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

async function isRenderSuspended(res) {
  // Render explicitly sends 'x-render-routing: suspend' when a service is suspended
  if (res.headers.get("x-render-routing") === "suspend") return true;
  if (FAILOVER_STATUSES.has(res.status)) return true;
  
  // Render returns 403 or HTML error pages when a project is suspended/exceeds quota
  if (res.status === 403) {
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      try {
        const text = await res.clone().text();
        if (text.toLowerCase().includes("suspended")) {
          return true;
        }
      } catch (e) {}
    }
  }
  return false;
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
      const timeoutMs = Number(env.TIMEOUT_MS || env.TIMEOUT || 9000);
      const now = Date.now();

      // Prioritize healthy backends
      let candidates = backends.filter((b) => (downUntil.get(b) || 0) < now);
      if (candidates.length === 0) candidates = backends;

      const url = new URL(request.url);
      const method = request.method;

      // Endpoint to inspect which backend is active right now
      if (
        method === "GET" &&
        (url.pathname === "/proxy/active" ||
          url.pathname === "/active-server" ||
          url.pathname === "/active")
      ) {
        for (const base of backends) {
          try {
            const probeRes = await fetch(base, {
              method: "GET",
              signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
            });
            const isDown = await isRenderSuspended(probeRes);
            if (!isDown) {
              return new Response(
                JSON.stringify({
                  active: base,
                  hostname: new URL(base).hostname,
                  status: "online",
                  statusCode: probeRes.status,
                  timestamp: new Date().toISOString(),
                }),
                {
                  status: 200,
                  headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-store, no-cache, must-revalidate",
                  },
                }
              );
            }
          } catch (e) {
            downUntil.set(base, now + COOLDOWN_MS);
          }
        }

        return new Response(
          JSON.stringify({
            error: "No active Render services available at the moment.",
            backends,
            timestamp: new Date().toISOString(),
          }),
          {
            status: 503,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*",
            },
          }
        );
      }

      // Buffer body once so POST/PUT requests can be retried on backend B if A fails
      let requestBody = null;
      if (!["GET", "HEAD"].includes(method)) {
        requestBody = await request.arrayBuffer();
      }

      // Try backends in order
      for (const base of candidates) {
        try {
          const res = await sendRequest(base, url, method, request.headers, requestBody, timeoutMs);

          // If backend is suspended (402/403/HTML) or down (502/503/504), failover to next backend
          const suspendedOrDown = await isRenderSuspended(res);
          if (!suspendedOrDown) {
            const responseHeaders = new Headers(res.headers);
            responseHeaders.set("x-served-by", new URL(base).hostname);
            responseHeaders.set("x-active-backend", base);
            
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