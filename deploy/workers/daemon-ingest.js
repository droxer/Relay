const reportPath = /^\/api\/v1\/daemon-nodes\/[^/]+\/(events|reports)$/;

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    if (incoming.host !== env.RELAY_API_HOST) return new Response(null, { status: 404 });
    if (request.method !== "POST" || !reportPath.test(incoming.pathname)) {
      return fetch(request);
    }

    try {
      const target = new URL(env.RELAY_INGEST_ORIGIN);
      if (target.protocol !== "https:" || target.host === incoming.host || !env.RELAY_INGEST_EDGE_SECRET?.trim()) {
        return unavailable();
      }
      target.pathname = incoming.pathname;
      target.search = incoming.search;
      const upstream = new Request(target, request);
      const headers = upstream.headers;
      headers.set("X-Relay-Edge", env.RELAY_INGEST_EDGE_SECRET);
      headers.delete("Cookie");
      headers.delete("Host");
      // A daemon following a 307 or 308 could resend the report to another origin.
      const response = await fetch(new Request(upstream, { redirect: "manual" }));
      return response.status >= 300 && response.status < 400 ? unavailable() : response;
    } catch {
      return unavailable();
    }
  },
};

// Let the daemon replay from its outbox without sending the backlog to the API.
function unavailable() {
  return new Response(null, { status: 503, headers: { "Retry-After": "1", "Cache-Control": "no-store" } });
}
