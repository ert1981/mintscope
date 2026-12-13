// x402 (USDC on Base) — port of the Python payments module (PayAI facilitator, no keys).
export const USDC: Record<string, [number, string, string]> = {
  base: [8453, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "USD Coin"],
  "base-sepolia": [84532, "0x036cbd53842c5426634e7929541ec2318f3dcf7e", "USDC"],
};
export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const NONCE_RE = /^0x[0-9a-fA-F]{64}$/;
export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
export const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";
export const PAYMENT_RESPONSE_HEADER = "PAYMENT-RESPONSE";

export class PaymentError extends Error { constructor(public status: number, public error: string) { super(error); } }

export function toBaseUnits(amount: string): string {
  if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error("invalid USDC amount");
  if (!amount.includes(".")) return String(BigInt(amount) * 1000000n);
  const [w, f] = amount.split(".");
  if (f.length > 6) throw new Error("too many decimals");
  return String(BigInt(w + f.padEnd(6, "0")));
}

export class X402Config {
  constructor(public payee: string, public priceUsdc: string, public network = "base", public maxTimeoutSeconds = 300) {}
  get amount() { return toBaseUnits(this.priceUsdc); }
  get asset() { return USDC[this.network][1]; }
  get caip2() { return "eip155:" + USDC[this.network][0]; }
  requirements(resource: string, description: string) {
    return { scheme: "exact", network: this.network, maxAmountRequired: this.amount, resource, description,
      mimeType: "application/json", payTo: this.payee, maxTimeoutSeconds: this.maxTimeoutSeconds, asset: this.asset,
      extra: { name: USDC[this.network][2], version: "2" } };
  }
  requirementsV2() {
    return { scheme: "exact", network: this.caip2, asset: this.asset, amount: this.amount, payTo: this.payee,
      maxTimeoutSeconds: this.maxTimeoutSeconds, extra: { name: USDC[this.network][2], version: "2" } };
  }
}

/** JSON with non-ASCII escaped like Python's json.dumps(ensure_ascii=True). */
export function asciiJson(o: unknown, pretty = false): string {
  const s = pretty ? JSON.stringify(o, null, 0) : JSON.stringify(o);
  return s.replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
export function encodeHeader(o: unknown): string { return btoa(asciiJson(o)); }
function b64decodeUtf8(s: string): string {
  const bin = atob(s.trim().replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
export function challenge(requirements: unknown, error = "X-PAYMENT header is required") {
  return { x402Version: 1, error, accepts: [requirements] };
}
export function decodePayment(header: unknown, maxLen = 8192): any {
  let payload: any;
  if (header && typeof header === "object") payload = header;
  else {
    if (typeof header !== "string" || header.length > maxLen) throw new PaymentError(402, "invalid_payload");
    try { payload = JSON.parse(b64decodeUtf8(header)); } catch { throw new PaymentError(402, "invalid_payload"); }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !payload.payload || typeof payload.payload !== "object" || Array.isArray(payload.payload))
    throw new PaymentError(402, "invalid_payload");
  if (payload.x402Version === 2 && (!payload.accepted || typeof payload.accepted !== "object" || Array.isArray(payload.accepted)))
    throw new PaymentError(402, "invalid_payload");
  return payload;
}
export function replayKey(payment: any, network: string, asset: string): string | null {
  const auth = (payment.payload || {}).authorization || {};
  const frm = auth.from, nonce = auth.nonce;
  if (!(typeof frm === "string" && typeof nonce === "string" && ADDRESS_RE.test(frm) && NONCE_RE.test(nonce))) return null;
  return "x402:" + network + ":" + asset + ":" + frm.toLowerCase() + ":" + nonce.toLowerCase();
}
export function paymentResponseHeader(settled: any, network: string): string {
  // Python json.dumps default separators (", ", ": ")
  const body = { success: true, transaction: settled.transaction ?? null, network: settled.network ?? network, payer: settled.payer ?? null };
  const pj = (v: unknown) => asciiJson(v);
  return btoa('{"success": true, "transaction": ' + pj(body.transaction) + ', "network": ' + pj(body.network) + ', "payer": ' + pj(body.payer) + '}');
}
function safe(text: unknown): string {
  return String(text).replace(/0x[0-9a-fA-F]{80,}/g, "0x…").split(/\s+/).filter(Boolean).join(" ").slice(0, 200);
}
function reason(d: any): string | null {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const code = d.invalidReason || d.errorReason || d.errorType || (typeof d.error === "string" ? d.error : null);
  const msg = d.invalidMessage || d.errorMessage || d.message;
  if (!code && !msg) return null;
  return safe(code && msg ? code + ": " + msg : (code || msg));
}

export class Facilitator {
  kind = "payai";
  lastSettleError: string | null = null;
  constructor(public url = "https://facilitator.payai.network", public timeoutMs = 15000, public counter?: () => void) { this.url = url.replace(/\/+$/, ""); }
  private async post(path: string, payment: any, requirements: any): Promise<[number, any, string]> {
    this.counter?.();
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await fetch(this.url + path, { method: "POST", signal: ctl.signal,
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "x402-worker/1.0" },
        body: JSON.stringify({ x402Version: payment.x402Version ?? 1, paymentPayload: payment, paymentRequirements: requirements }) });
      const text = await r.text();
      let data: any = null; try { data = JSON.parse(text); } catch { data = null; }
      return [r.status, data, safe(text)];
    } finally { clearTimeout(t); }
  }
  async verify(payment: any, requirements: any): Promise<any> {
    let status: number, data: any, text: string;
    try { [status, data, text] = await this.post("/verify", payment, requirements); }
    catch { throw new PaymentError(502, "payment_facilitator_unreachable"); }
    if (status !== 200) {
      const rsn = reason(data);
      const rejected = data && typeof data === "object" && (data.isValid === false || data.invalidReason) && status >= 400 && status < 500 && ![401, 403, 429].includes(status);
      if (rejected) throw new PaymentError(402, (rsn || "invalid_payment").slice(0, 200));
      throw new PaymentError(502, ("payment_facilitator_error: HTTP " + status + ": " + (rsn || text || "no body")).slice(0, 240));
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new PaymentError(502, "payment_facilitator_bad_response");
    if (data.isValid !== true) throw new PaymentError(402, (reason(data) || "invalid_payment").slice(0, 200));
    return data;
  }
  /** [settle response | null, retryable] */
  async settle(payment: any, requirements: any): Promise<[any, boolean]> {
    this.lastSettleError = null;
    let status: number, data: any, text: string;
    try { [status, data, text] = await this.post("/settle", payment, requirements); }
    catch (e) { this.lastSettleError = "unreachable: " + ((e as Error).name || "Error"); return [null, true]; }
    const fail = (st: number | null, t = "") => { const r = reason(data) || t || "unknown"; this.lastSettleError = st ? "HTTP " + st + ": " + r : r; };
    if (status !== 200) { fail(status, text); return [null, status === 429]; }
    if (!data || typeof data !== "object" || data.success !== true || !data.transaction) { fail(200, "no transaction"); return [null, false]; }
    return [data, false];
  }
}
