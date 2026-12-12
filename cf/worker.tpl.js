const CAP = __CAPTURES__;
const PAID = ["/analyze","/discover"];
const SERVICE = "MintScope";
function b64(s) { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function out(c, method) {
  const h = new Headers(c.headers); h.set("x-served-by", "cloudflare-workers");
  return new Response(method === "HEAD" ? null : b64(c.body), { status: c.status, headers: h });
}
function json(status, obj) { return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } }); }
export default {
  async fetch(req) {
    const url = new URL(req.url); const m = req.method === "HEAD" ? "GET" : req.method; const p = url.pathname.replace(/\/+$/, "") || "/";
    if (PAID.includes(p)) {
      if (req.headers.get("payment-signature") || req.headers.get("x-payment"))
        return json(503, { error: "paid_execution_unavailable", detail: SERVICE + " is being moved to a new host. The paid report is not available yet. Your payment was NOT verified or settled, so you were not charged." });
      const c = CAP["GET " + p] || CAP["POST " + p];
      if (c && c.status === 402) return out(c, req.method);
    }
    if (p === "/health") {
      const c = CAP["GET /health"]; const body = JSON.parse(new TextDecoder().decode(b64(c.body)));
      return json(200, { ...body, live_data_available: false, default_effective_mode: "demo", host: "cloudflare-workers", paid_execution: false });
    }
    if (m === "POST" && p === "/mcp") {
      let msg = {}; try { msg = await req.json(); } catch {}
      const c = CAP["POST /mcp tools/list"];
      if (msg && msg.method === "tools/list" && c) { const body = JSON.parse(new TextDecoder().decode(b64(c.body))); body.id = msg.id ?? null; return json(200, body); }
      return json(503, { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32000, message: "Tool calls are temporarily unavailable on this host; nothing was charged." } });
    }
    const c = CAP[m + " " + p];
    if (c) return out(c, req.method);
    return json(404, { detail: "Not Found" });
  },
};
