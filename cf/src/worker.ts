// MintScope on Cloudflare Workers — TS port of the paid /analyze logic (app.py, providers.py, analyzer.py).
import CAP from "../captures.json";
import { X402Config, Facilitator, PaymentError, challenge, decodePayment, replayKey, encodeHeader, paymentResponseHeader, ADDRESS_RE, PAYMENT_REQUIRED_HEADER, PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER } from "./x402";

interface Env { PUBLIC_BASE_URL?: string; X402_PAY_TO?: string; PRICE_USDC?: string; OPENSEA_API_KEY?: string; STORE?: KVNamespace; FACILITATOR_URL?: string; }
const CAPS: Record<string, { status: number; headers: Record<string, string>; body: string }> = CAP as any;
const VERSION = "0.7.0";
const FREE_PER_MONTH = 3, RATE_PER_MIN = 30, MAX_LIVE_CALLS_PER_DAY = 200;
const OPENSEA = "https://api.opensea.io/api/v2";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,99}$/;
const CHAINS = new Set(["ethereum","base","polygon","arbitrum","optimism","zora","avalanche","solana","sei","ape_chain","flow","soneium","ronin","bera_chain","shape","unichain","gunzilla","abstract","animechain","hyperevm","somnia","monad","hyperliquid","megaeth","ink","robinhood","stablechain"]);
const NON_EVM = new Set(["solana"]);
const FIELDS = ["name","description","mint_price","floor_price","price_symbol","total_sales","total_volume","average_sale_price","sales_7d","volume_7d","num_owners","total_supply","created_date","safelist_status","contract_address","chain","contract_verified","website","twitter","discord","creator_address","volume_symbol","unique_item_count","no_active_listing"];

class HttpErr extends Error { constructor(public status: number, public detail: string) { super(detail); } }
class NotFound extends Error {}

function bytes(b64: string): Uint8Array { const s = atob(b64); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
function capText(k: string): string { return new TextDecoder().decode(bytes(CAPS[k].body)); }
function json(obj: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
}
// ---------- Python-compatible helpers ----------
function pyRound(x: number, n: number): number {
  const m = x * 10 ** n;
  if (Math.abs(m - Math.trunc(m)) === 0.5) { const f = Math.floor(m); return (f % 2 === 0 ? f : f + 1) / 10 ** n; }
  return Number(x.toFixed(n));
}
function pyNum(x: number | null): string { if (x === null) return "None"; return Number.isInteger(x) ? x.toFixed(1) : String(x); }
function scoreStr(x: number): string { return Number.isInteger(x) ? x.toFixed(1) : String(x); }
function utcNow(): string { return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"); }

// ---------- provider ----------
function classify(id: string): "contract" | "slug" {
  if (ADDRESS_RE.test(id)) return "contract";
  if (SLUG_RE.test(id) && !id.toLowerCase().startsWith("0x")) return "slug";
  throw new HttpErr(422, "identifier must be an OpenSea collection slug (lowercase letters, digits, '-' or '_', 2-100 chars) or a 0x-prefixed 40-hex-character contract address");
}
let liveDay = "", liveCalls = 0;
async function osGet(path: string, key: string | undefined, counter: { n: number }): Promise<any> {
  counter.n++; liveCalls++;
  let r: Response;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try { r = await fetch(OPENSEA + path, { signal: ctl.signal, headers: key ? { "x-api-key": key, accept: "application/json" } : { accept: "application/json" } }); }
  catch (e) { if ((e as Error).name === "AbortError") throw new HttpErr(504, "Data provider error: OpenSea did not respond within 15.0s"); throw new HttpErr(502, "Data provider error: Could not reach OpenSea: ConnectionError"); }
  finally { clearTimeout(t); }
  if (r.status === 404) throw new NotFound(path);
  if (r.status === 401 || r.status === 403) throw new HttpErr(502, "Data provider error: OpenSea rejected the API key (expired or invalid?)");
  if (r.status === 429) throw new HttpErr(429, "Data provider error: OpenSea rate limit reached; try again later");
  if (r.status >= 400) throw new HttpErr(502, "Data provider error: OpenSea returned HTTP " + r.status);
  let p: any; try { p = await r.json(); } catch { throw new HttpErr(502, "Data provider error: OpenSea returned a non-JSON response"); }
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new HttpErr(502, "Data provider error: OpenSea returned an unexpected JSON structure");
  return p;
}
async function fetchLive(identifier: string, chain: string, key?: string) {
  const today = utcNow().slice(0, 10); if (today !== liveDay) { liveDay = today; liveCalls = 0; }
  const required = classify(identifier) === "contract" ? 3 : 2;
  if (liveCalls + required > MAX_LIVE_CALLS_PER_DAY) throw new HttpErr(429, "Daily live-call limit would be exceeded (MINTSCOPE_MAX_LIVE_CALLS_PER_DAY).");
  const counter = { n: 0 };
  const f: any = {}; for (const k of FIELDS) f[k] = null; f._derived = {};
  const sources: string[] = [];
  let slug: any = identifier;
  try {
    if (classify(identifier) === "contract") {
      if (NON_EVM.has(chain)) throw new HttpErr(422, "contract-address lookups are not supported on " + chain + "; use the collection slug");
      const c = await osGet("/chain/" + chain + "/contract/" + identifier, key, counter);
      sources.push(OPENSEA + "/chain/" + chain + "/contract/" + identifier);
      slug = c.collection; f.contract_address = identifier; f.chain = chain;
      if (!slug || typeof slug !== "string") throw new NotFound(identifier);
    }
    const enc = encodeURIComponent(slug).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
    const col = await osGet("/collections/" + enc, key, counter); sources.push(OPENSEA + "/collections/" + enc);
    const stats = await osGet("/collections/" + enc + "/stats", key, counter); sources.push(OPENSEA + "/collections/" + enc + "/stats");
    let total = stats.total; if (total == null) total = {};
    if (typeof total !== "object" || Array.isArray(total)) throw new HttpErr(502, "Data provider error: OpenSea returned malformed collection statistics");
    if (typeof col.opensea_url === "string" && col.opensea_url.startsWith("https://")) sources.push(col.opensea_url);
    const text = (k: string) => { const v = col[k]; return typeof v === "string" && v.trim() ? v.trim() : null; };
    f.name = text("name"); f.description = text("description"); f.safelist_status = text("safelist_status");
    f.creator_address = text("owner"); f.website = text("project_url"); f.twitter = text("twitter_username");
    f.discord = text("discord_url"); f.total_supply = col.total_supply ?? null; f.unique_item_count = col.unique_item_count ?? null;
    f.created_date = text("created_date");
    const contracts = (Array.isArray(col.contracts) ? col.contracts : []).filter((c: any) => c && typeof c === "object" && !Array.isArray(c));
    if (contracts.length && !f.contract_address) {
      const a = contracts[0].address; f.contract_address = typeof a === "string" ? a.toLowerCase() : null;
      f.chain = typeof contracts[0].chain === "string" ? contracts[0].chain : null;
    }
    f.floor_price = total.floor_price ?? null; f.price_symbol = total.floor_price_symbol || null; f.volume_symbol = total.volume_symbol || null;
    f.total_sales = total.sales ?? null; f.total_volume = total.volume ?? null; f.num_owners = total.num_owners ?? null;
    for (const it of Array.isArray(stats.intervals) ? stats.intervals : []) if (it && it.interval === "seven_day") { f.sales_7d = it.sales ?? null; f.volume_7d = it.volume ?? null; }
    const ints = ["total_sales","sales_7d","num_owners","total_supply","unique_item_count"], nums = ["mint_price","floor_price","total_volume","average_sale_price","volume_7d"];
    for (const k of [...ints, ...nums]) {
      const v = f[k];
      if (v === null || v === undefined || typeof v === "boolean") { f[k] = null; continue; }
      const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
      if (!Number.isFinite(n) || n < 0) f[k] = null; else if (ints.includes(k) && !Number.isInteger(n)) f[k] = null; else f[k] = n;
    }
    if (f.floor_price === 0) { f.floor_price = null; f.price_symbol = null; f.no_active_listing = true; }
    else if (f.floor_price !== null) f.no_active_listing = false;
    if (f.total_sales && f.total_volume !== null && f.volume_symbol) {
      f.average_sale_price = f.total_volume / f.total_sales;
      f._derived.average_sale_price = "total_volume / total_sales (currency: volume_symbol)";
    }
  } catch (e) {
    if (e instanceof NotFound) throw new HttpErr(404, "Collection '" + identifier + "' was not found by the provider.");
    throw e;
  }
  return { provider: "opensea", fields: f, sources, requests_made: counter.n };
}

// ---------- analyzer ----------
const SCHEMA_VERSION = "0.3";
const WEIGHTS: Record<string, number> = { track_record: 25, artwork: 20, market_liquidity: 25, technical_risk: 20, transparency: 10 };
const DISCLAIMER = "This report is an informational analysis of publicly available (or, in demo mode, synthetic) data. It does not predict, promise or guarantee profit, price, or resale value, and it is not financial, legal or security-audit advice. Verify every fact against the linked sources before acting.";
const LIMITATIONS = ["Artwork quality and originality are not assessed automatically in this version.","Mint price and contract source-code verification are not available from the current provider unless stated.","Risk flags are heuristics, not a security audit of the smart contract.","Scoring weights are initial hypotheses that have not been validated against outcomes.","Average sale price is derived as all-time volume / all-time sales, because the provider no longer reports it.","Owners-to-supply is skipped for edition (multi-copy, e.g. ERC-1155) collections, where it is not meaningful."];
const MARKET_FIELDS: [string, string][] = [["mint_price","Announced/observed mint price."],["floor_price","Lowest active listing (ask). NOT a realized sale price. Unknown when nothing is listed."],["average_sale_price","Average realized sale price over all recorded sales (volume / sales)."],["total_sales","Number of recorded sales."],["total_volume","Total realized sales volume."],["sales_7d","Recorded sales in the last 7 days."],["volume_7d","Realized sales volume in the last 7 days."],["num_owners","Unique holder wallets."],["total_supply","Items in the collection."]];
const EVIDENCE_FIELDS = ["safelist_status","creator_address","website","twitter","discord","contract_verified"];
const SAFELIST: Record<string, number> = { verified: 85, approved: 70, requested: 40, not_requested: 35, disabled_top_trending: 20 };
function field(value: any, mode: string, note?: string, derivation?: string, unit?: string | null) {
  const status = value === null || value === undefined ? "unknown" : mode === "demo" ? "synthetic" : derivation ? "derived_from_provider" : "provider_reported";
  const out: any = { value: value ?? null, status };
  if (note) out.meaning = note;
  if (derivation && value != null) out.derivation = derivation;
  if (unit && value != null) out.unit = unit;
  return out;
}
const isEdition = (f: any) => f.total_supply != null && f.unique_item_count != null && 0 < f.unique_item_count && f.unique_item_count < f.total_supply;
const ratio = (a: any, b: any) => (a == null || b == null || b === 0 ? null : a / b);
const truthy = (v: any) => !(v === null || v === undefined || v === false || v === 0 || v === "");
function scoreComponents(f: any) {
  const comps: [string, number | null, string][] = [];
  const sl = f.safelist_status;
  if (sl in SAFELIST && typeof sl === "string") {
    let s = SAFELIST[sl]; if (f.creator_address) s = Math.min(100, s + 10);
    comps.push(["track_record", s, "safelist_status=" + sl + ", creator_known=" + (f.creator_address ? "True" : "False")]);
  } else comps.push(["track_record", null, sl == null ? "no verifiable creator/team evidence available" : "unrecognized marketplace status; not scored"]);
  comps.push(["artwork", null, "not assessed automatically in this version"]);
  const sr = ratio(f.total_sales, f.total_supply);
  if (sr !== null || f.sales_7d != null) {
    const parts: number[] = [], basis: string[] = [];
    if (sr !== null) { parts.push(Math.min(sr, 1) * 100); basis.push("sales/supply=" + sr.toFixed(2)); }
    if (f.sales_7d != null) { parts.push(Math.min(f.sales_7d / 20, 1) * 100); basis.push("sales_7d=" + f.sales_7d); }
    let s = parts.reduce((a, b) => a + b, 0) / parts.length;
    if (f.mint_price != null && f.average_sale_price != null && f.average_sale_price < f.mint_price) { s *= 0.7; basis.push("avg realized sale below mint"); }
    comps.push(["market_liquidity", pyRound(s, 1), basis.join(", ")]);
  } else comps.push(["market_liquidity", null, "no sales data available"]);
  const or = isEdition(f) ? null : ratio(f.num_owners, f.total_supply);
  if (f.contract_verified != null || or !== null) {
    let s = 100; const basis: string[] = [];
    if (f.contract_verified === false) { s -= 40; basis.push("contract source not verified"); }
    else if (f.contract_verified === true) basis.push("contract source verified");
    if (or !== null) { basis.push("owners/supply=" + or.toFixed(2)); if (or < 0.2) s -= 40; else if (or < 0.4) s -= 20; }
    comps.push(["technical_risk", Math.max(s, 0), basis.join(", ")]);
  } else comps.push(["technical_risk", null, "no contract or holder data available"]);
  const pub = ["description","website","twitter","discord"].filter((k) => truthy(f[k]));
  if (pub.length) comps.push(["transparency", pub.length * 25, "observed fields: " + pub.join(", ")]);
  else comps.push(["transparency", null, "no transparency fields available from provider"]);
  return comps.map(([name, s, basis]) => ({ name, weight: WEIGHTS[name], score: s, status: s === null ? "unknown" : "scored", basis }));
}
function riskFlags(f: any) {
  const flags: any[] = [];
  const add = (code: string, severity: string, category: string, message: string, evidence: any) => flags.push({ code, severity, category, message, evidence });
  const mint = f.mint_price, floor = f.floor_price, avg = f.average_sale_price;
  if (mint != null && floor != null && floor < mint) add("floor_below_mint", "warning", "market", "Lowest listing is below mint price (this is an ask, not a realized sale).", { floor_price: floor, mint_price: mint });
  if (mint != null && avg != null && avg < mint) add("avg_sale_below_mint", "warning", "market", "Average realized sale price is below mint price.", { average_sale_price: avg, mint_price: mint });
  if (f.no_active_listing === true) add("no_active_listing", "info", "market", "No item is currently listed for sale, so there is no floor price.", {});
  if (f.total_sales === 0) add("no_sales_recorded", "warning", "market", "No sales recorded; liquidity cannot be demonstrated.", { total_sales: 0 });
  else if (f.sales_7d != null && f.sales_7d < 5) add("low_recent_liquidity", "warning", "market", "Fewer than 5 sales in the last 7 days.", { sales_7d: f.sales_7d });
  const or = isEdition(f) ? null : ratio(f.num_owners, f.total_supply);
  if (or !== null && or < 0.4) add("owner_concentration", or < 0.2 ? "high" : "warning", "technical", "The holder-to-supply ratio is low; this is only a rough concentration proxy, not a top-holder analysis.", { num_owners: f.num_owners, total_supply: f.total_supply, ratio: pyRound(or, 3) });
  if (f.contract_verified === false) add("contract_source_unverified", "warning", "technical", "Contract source code is not verified on a block explorer; its permissions cannot be reviewed.", {});
  if (f.safelist_status === "not_requested" || f.safelist_status === "requested") add("not_marketplace_verified", "info", "credibility", "Collection is not verified by the marketplace. This alone is not evidence of wrongdoing.", { safelist_status: f.safelist_status });
  if (!["website","twitter","discord"].some((k) => truthy(f[k]))) add("no_official_links", "info", "data", "No official links were found. Missing information is not evidence of fraud.", {});
  return flags;
}
function confidence(coverage: number, missing: number) {
  const level = coverage >= 0.75 && missing <= 3 ? "high" : coverage >= 0.5 ? "medium" : "low";
  return { level, explanation: pyRound(coverage * 100, 0) + "% of the scoring weight is backed by available data; " + missing + " field(s) are unknown. Unknown components are excluded from the score and lower confidence." };
}
function buildReport(raw: any, identifier: string, idType: string, chain: string) {
  const mode = "live"; const f = raw.fields; const derived = f._derived || {};
  const fu = f.price_symbol, vu = f.volume_symbol;
  const unitFor = (k: string) => (k === "floor_price" ? fu : ["total_volume","average_sale_price","volume_7d"].includes(k) ? vu : null);
  const comps = scoreComponents(f); const scored = comps.filter((c) => c.score !== null);
  const coverage = scored.reduce((a, c) => a + c.weight, 0) / 100;
  const value = scored.length ? pyRound(scored.reduce((a, c) => a + (c.score as number) * c.weight, 0) / scored.reduce((a, c) => a + c.weight, 0), 1) : null;
  const tracked = [...MARKET_FIELDS.map((m) => m[0]), ...EVIDENCE_FIELDS, "name", "contract_address"];
  const missing = tracked.filter((k) => f[k] == null).map((k) => ({ field: k, status: "unknown" }));
  const now = utcNow();
  const market: any = {}; for (const [k, note] of MARKET_FIELDS) market[k] = field(f[k], mode, note, derived[k], unitFor(k));
  const ce: any = {}; for (const k of EVIDENCE_FIELDS) ce[k] = field(f[k], mode);
  return { report_id: "live_" + crypto.randomUUID().replace(/-/g, ""), schema_version: SCHEMA_VERSION, data_mode: mode,
    project: { identifier, identifier_type: idType, chain: f.chain || chain, provider: raw.provider, collection_name: field(f.name, mode), contract_address: field(f.contract_address, mode) },
    market, price_unit: fu, volume_unit: vu, edition_collection: isEdition(f), creator_evidence: ce, risk_flags: riskFlags(f), missing_data: missing,
    score: { value, max: 100, coverage: pyRound(coverage, 2), components: comps, note: "Analytical score from hypothesis weights; not a prediction of price or profit." },
    confidence: confidence(coverage, missing.length), sources: raw.sources || [], analyzed_at: now, data_as_of: now, limitations: LIMITATIONS, disclaimer: DISCLAIMER } as any;
}
function weaknesses(report: any) {
  const out: any[] = [];
  for (const c of report.score.components) {
    if (c.status !== "scored") out.push({ area: c.name, issue: "not scored: data unavailable", basis: c.basis });
    else if (typeof c.score === "number" && c.score < 50) out.push({ area: c.name, issue: "weak (" + scoreStr(c.score) + "/100)", basis: c.basis });
  }
  for (const fl of report.risk_flags) if (["high","medium","warning"].includes(fl.severity)) out.push({ area: fl.category || "risk", issue: fl.message, flag: fl.code });
  for (const m of report.missing_data) out.push({ area: "data", issue: m.field + " is " + (m.status || "unknown") });
  return out;
}
const fullView = (r: any) => ({ ...r, weaknesses: weaknesses(r), tier: "full" });
function freeView(report: any, left: number, price: any) {
  const p = report.project; const name = p.collection_name.value || p.identifier; const flags = report.risk_flags;
  const high = flags.filter((f: any) => f.severity === "high").length;
  const summary = name + " on " + p.chain + ": overall score " + pyNum(report.score.value) + "/100 (" + report.confidence.level + " confidence). " + flags.length + " risk flag(s) found" + (high ? ", " + high + " high severity" : "") + "; " + report.missing_data.length + " data field(s) unknown.";
  return { tier: "free", data_mode: report.data_mode, project: { identifier: p.identifier, chain: p.chain, name },
    overall_score: { value: report.score.value, max: 100, note: report.score.note }, summary, free_analyses_left: left, free_analyses_per_month: FREE_PER_MONTH,
    full_report: price, note: "Free summary: overall score and a short project summary only. The full report adds every metric with its source, all risk flags with evidence, weaknesses and missing data.",
    analyzed_at: report.analyzed_at, disclaimer: "MintScope is an analysis and risk-research tool. It is not financial advice and does not guarantee profit, price, or that a project is or is not a scam." };
}

// ---------- state (KV when bound, else per-isolate memory) ----------
const mem = new Map<string, string>();
const reports = new Map<string, any>();
async function kvGet(env: Env, k: string) { return env.STORE ? await env.STORE.get(k) : mem.get(k) ?? null; }
async function kvPut(env: Env, k: string, v: string, ttl?: number) { if (env.STORE) await env.STORE.put(k, v, ttl ? { expirationTtl: ttl } : undefined); else mem.set(k, v); }
async function kvDel(env: Env, k: string) { if (env.STORE) await env.STORE.delete(k); else mem.delete(k); }
const month = () => new Date().toISOString().slice(0, 7);
function callerIds(req: Request): string[] {
  const ids = ["ip:" + (req.headers.get("cf-connecting-ip") || "unknown")];
  const w = (req.headers.get("X-Payer-Address") || "").trim(); if (ADDRESS_RE.test(w)) ids.unshift("wallet:" + w.toLowerCase());
  return ids;
}
async function freeUsed(env: Env, req: Request) { let m = 0; for (const c of callerIds(req)) m = Math.max(m, Number((await kvGet(env, "free:" + month() + ":" + c)) || 0)); return m; }
async function consumeFree(env: Env, req: Request): Promise<number> {
  const cur = await freeUsed(env, req); if (cur >= FREE_PER_MONTH) return -1;
  for (const c of callerIds(req)) { const k = "free:" + month() + ":" + c; await kvPut(env, k, String(Number((await kvGet(env, k)) || 0) + 1), 40 * 86400); }
  return FREE_PER_MONTH - cur - 1;
}
async function reserve(env: Env, key: string) { if (await kvGet(env, key)) return false; await kvPut(env, key, "reserved"); return true; }
const hits = new Map<string, number[]>();
function allow(ip: string) { const now = Date.now(); const q = (hits.get(ip) || []).filter((t) => now - t <= 60000); if (q.length >= RATE_PER_MIN) { hits.set(ip, q); return false; } q.push(now); hits.set(ip, q); if (hits.size > 5000) hits.clear(); return true; }

// ---------- x402 ----------
function cfg(env: Env) { return new X402Config(env.X402_PAY_TO || "0x93714D5970f511Ac22f0E5635D3fBF538f717cd4", env.PRICE_USDC || "2.99", "base"); }
function base(env: Env) { return (env.PUBLIC_BASE_URL || "https://mintscope.rezamilani81.workers.dev").replace(/\/+$/, ""); }
function capturedV2(path: string): any { const h = CAPS["GET " + path].headers["payment-required"]; return JSON.parse(atob(h)); }
const DESC: Record<string, string> = { "/analyze": "MintScope full NFT risk report", "/discover": "MintScope new NFT launches, full data" };
function resourceUrl(env: Env, url: URL) { return base(env) + url.pathname + (url.search && url.search !== "?" ? url.search : ""); }
function paymentRequired(env: Env, url: URL, requirements: any, error: string) {
  const v2 = capturedV2(url.pathname); v2.error = error; v2.resource.url = requirements.resource;
  return json(challenge(requirements, error), 402, { "X-Accept-Payment": "x402", [PAYMENT_REQUIRED_HEADER]: encodeHeader(v2), "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" });
}
function paymentHeader(req: Request): [string | null, number] { const v2 = req.headers.get(PAYMENT_SIGNATURE_HEADER); if (v2) return [v2, 2]; return [req.headers.get("X-Payment"), 1]; }
async function charge(env: Env, header: any, version: number, requirements: any, produce: () => Promise<any>): Promise<any> {
  const x = cfg(env); const fac = new Facilitator(env.FACILITATOR_URL || "https://facilitator.payai.network");
  let payment: any, facReq: any, verified: any;
  try {
    payment = decodePayment(header);
    if (version === 2 || payment.x402Version === 2) {
      version = 2; facReq = x.requirementsV2(); const acc = payment.accepted || {};
      if (["scheme","network","asset","amount","payTo"].some((k) => String(acc[k] ?? "").toLowerCase() !== String((facReq as any)[k]).toLowerCase())) throw new PaymentError(402, "payment_requirements_mismatch");
    } else facReq = requirements;
    verified = await fac.verify(payment, facReq);
  } catch (e) {
    if (e instanceof PaymentError) { if (e.status === 402) return { status: "challenge", error: e.error }; throw new HttpErr(e.status, e.error); }
    throw e;
  }
  const key = replayKey(payment, x.network, x.asset);
  if (!key) return { status: "challenge", error: "invalid_payload" };
  if (!(await reserve(env, key))) return { status: "challenge", error: "payment_authorization_already_used" };
  const result = await produce(); // throws => nothing settled, reservation kept (as in the original)
  const [settled, retryable] = await fac.settle(payment, facReq);
  if (!settled) {
    if (retryable) await kvDel(env, key);
    const why = fac.lastSettleError;
    return { status: "challenge", error: why ? ("settlement_failed: " + why).slice(0, 240) : "settlement_failed" };
  }
  const tx = String(settled.transaction).slice(0, 100); const payer = String(settled.payer || verified.payer || "").slice(0, 42);
  await kvPut(env, key, "settled:" + tx);
  result.payment = { status: "settled", transaction: tx, network: settled.network ?? x.network, payer: payer || null, amount_usdc: x.priceUsdc };
  const headers: Record<string, string> = { "X-PAYMENT-RESPONSE": paymentResponseHeader(settled, x.network) };
  const receipt = { success: true, transaction: tx, network: settled.network || x.caip2, payer: payer || null };
  if (version === 2) headers[PAYMENT_RESPONSE_HEADER] = encodeHeader(receipt);
  return { status: "ok", result, headers, receipt };
}
function priceInfo(env: Env) { return { price_usdc: cfg(env).priceUsdc, network: "base", protocol: "x402", how: "Repeat the request with tier 'full': it answers HTTP 402 with x402 payment requirements; sign them and resend with the X-Payment header." }; }

// ---------- input validation (pydantic AnalyzeRequest) ----------
function parseAnalyze(body: any): { identifier: string; chain: string; mode: string; tier: string } {
  const errs: any[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpErr(422, "Input should be a valid dictionary");
  let identifier = body.identifier, chain = body.chain ?? "ethereum", mode = body.mode ?? "auto", tier = body.tier ?? "auto";
  if (typeof identifier !== "string") errs.push({ loc: ["body", "identifier"], msg: "Field required", type: "missing" });
  else if (identifier.length > 100) errs.push({ loc: ["body", "identifier"], msg: "String should have at most 100 characters", type: "string_too_long" });
  else { identifier = identifier.trim().toLowerCase(); try { classify(identifier); } catch (e) { errs.push({ loc: ["body", "identifier"], msg: "Value error, " + (e as Error).message, type: "value_error" }); } }
  if (typeof chain !== "string" || chain.length > 32) errs.push({ loc: ["body", "chain"], msg: "Input should be a valid string", type: "string_type" });
  else { chain = chain.trim().toLowerCase(); if (!CHAINS.has(chain)) errs.push({ loc: ["body", "chain"], msg: "Value error, unsupported chain; use one of: " + [...CHAINS].sort().join(", "), type: "value_error" }); }
  if (!["auto","demo","live"].includes(mode)) errs.push({ loc: ["body", "mode"], msg: "Input should be 'auto', 'demo' or 'live'", type: "literal_error" });
  if (!["auto","free","full"].includes(tier)) errs.push({ loc: ["body", "tier"], msg: "Input should be 'auto', 'free' or 'full'", type: "literal_error" });
  if (!errs.length && NON_EVM.has(chain) && classify(identifier) === "contract") errs.push({ loc: ["body"], msg: "Value error, 0x contract addresses are not valid on " + chain + "; use the collection slug", type: "value_error" });
  if (errs.length) { const e = new HttpErr(422, "validation"); (e as any).errors = errs; throw e; }
  if (mode === "demo") throw new HttpErr(409, "Server is configured for live data only (MINTSCOPE_MODE=live); demo is disabled.");
  return { identifier, chain, mode, tier };
}
function errResponse(e: unknown) {
  if (e instanceof HttpErr) return json({ detail: (e as any).errors || e.detail }, e.status);
  return json({ detail: "Internal Server Error" }, 500);
}

async function analyze(req: Request, env: Env, url: URL): Promise<Response> {
  const raw = (await req.text()).trim();
  const [hdr, version] = paymentHeader(req);
  let body: any;
  try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
  const isEmpty = !raw || (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0);
  const description = DESC["/analyze"] + " (" + cfg(env).priceUsdc + " USDC)";
  const requirements = cfg(env).requirements(resourceUrl(env, url), description);
  if (isEmpty && !hdr) return paymentRequired(env, url, requirements, "X-PAYMENT header is required");
  try {
    if (body === undefined) throw Object.assign(new HttpErr(422, "validation"), { errors: [{ loc: ["body"], msg: "JSON decode error", type: "json_invalid" }] });
    const b = parseAnalyze(body);
    if (!allow(req.headers.get("cf-connecting-ip") || "unknown")) throw new HttpErr(429, "Local usage limit: " + RATE_PER_MIN + " analyses per minute.");
    const idType = classify(b.identifier);
    const build = async () => { const r = buildReport(await fetchLive(b.identifier, b.chain, env.OPENSEA_API_KEY), b.identifier, idType, b.chain); reports.set(r.report_id, r); if (reports.size > 200) reports.delete(reports.keys().next().value as string); return r; };
    if (b.tier === "full" || (b.tier === "auto" && hdr)) {
      if (!hdr) return paymentRequired(env, url, requirements, "X-PAYMENT header is required");
      const out = await charge(env, hdr, version, requirements, async () => fullView(await build()));
      if (out.status === "challenge") return paymentRequired(env, url, requirements, out.error);
      return json(out.result, 200, out.headers);
    }
    const msg = "Free tier used up: " + FREE_PER_MONTH + " analyses per month. Full reports cost " + cfg(env).priceUsdc + " USDC.";
    if ((await freeUsed(env, req)) >= FREE_PER_MONTH) return paymentRequired(env, url, requirements, msg);
    const report = await build();
    const left = await consumeFree(env, req);
    if (left < 0) return paymentRequired(env, url, requirements, msg);
    return json(freeView(report, left, priceInfo(env)));
  } catch (e) { return errResponse(e); }
}

// ---------- MCP ----------
function textResult(obj: any, meta?: any) { const r: any = { content: [{ type: "text", text: JSON.stringify(obj) }], structuredContent: obj, isError: false }; if (meta) r._meta = meta; return r; }
function errorResult(message: string, details?: any) { const o: any = { error: message }; if (details !== undefined) o.details = details; return { content: [{ type: "text", text: JSON.stringify(o) }], structuredContent: o, isError: true }; }
function prResult(pr: any) { return { content: [{ type: "text", text: JSON.stringify(pr) }], structuredContent: pr, isError: true }; }
function mcpPR(env: Env, tool: string, path: string, error: string) {
  const v2 = capturedV2(path); return prResult({ x402Version: 2, error, resource: { url: "mcp://tool/" + tool, description: v2.resource.description, mimeType: "application/json" }, accepts: [cfg(env).requirementsV2()] });
}
async function mcpAnalyze(env: Env, req: Request, args: any, meta: any) {
  if (!allow(req.headers.get("cf-connecting-ip") || "unknown")) return errorResult("Local usage limit: " + RATE_PER_MIN + " requests per minute.");
  let b: any;
  try { const a: any = {}; for (const k of ["identifier","chain","tier"]) if (k in args) a[k] = args[k]; b = parseAnalyze(a); }
  catch (e) { if (e instanceof HttpErr && (e as any).errors) return errorResult("Invalid arguments", JSON.stringify((e as any).errors).slice(0, 500)); return errorResult((e as Error).message); }
  const idType = classify(b.identifier);
  const build = async () => buildReport(await fetchLive(b.identifier, b.chain, env.OPENSEA_API_KEY), b.identifier, idType, b.chain);
  const payment = meta["x402/payment"];
  const description = DESC["/analyze"] + " (" + cfg(env).priceUsdc + " USDC)";
  const requirements = cfg(env).requirements(base(env) + "/analyze", description);
  const paid = async (pay: any, error = "Payment required") => {
    if (!pay) return mcpPR(env, "analyze_nft_collection", "/analyze", error);
    if (typeof pay !== "object" || Array.isArray(pay)) return mcpPR(env, "analyze_nft_collection", "/analyze", "invalid_payload");
    try {
      const out = await charge(env, pay, pay.x402Version === 2 ? 2 : 1, requirements, async () => fullView(await build()));
      if (out.status === "challenge") return mcpPR(env, "analyze_nft_collection", "/analyze", out.error);
      return textResult(out.result, { "x402/payment-response": out.receipt });
    } catch (e) { return errorResult(e instanceof HttpErr ? e.detail : "internal error"); }
  };
  try {
    if (b.tier === "full" || (b.tier === "auto" && payment)) return await paid(payment);
    const msg = "Free tier used up: " + FREE_PER_MONTH + " per month. Full results cost " + cfg(env).priceUsdc + " USDC.";
    if ((await freeUsed(env, req)) >= FREE_PER_MONTH) return await paid(null, msg);
    const raw = await build(); const left = await consumeFree(env, req);
    if (left < 0) return await paid(null, msg);
    return textResult(freeView(raw, left, priceInfo(env)));
  } catch (e) { return errorResult(e instanceof HttpErr ? e.detail : "internal error"); }
}
async function mcp(req: Request, env: Env): Promise<Response> {
  const raw = await req.text();
  const err = (id: any, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (raw.length > 65536) return json(err(null, -32600, "Request too large"), 413);
  let msg: any; try { msg = JSON.parse(raw || "null"); } catch { return json(err(null, -32700, "Parse error"), 400); }
  if (Array.isArray(msg)) return json(err(null, -32600, "JSON-RPC batching is not supported"), 400);
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return json(err(null, -32600, "Invalid Request"), 400);
  if (!("method" in msg) || !("id" in msg)) return new Response(null, { status: 202 });
  const id = msg.id, method = msg.method, params = msg.params || {};
  if (typeof params !== "object" || Array.isArray(params)) return json(err(id, -32602, "params must be an object"));
  if (method === "initialize") {
    const V = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
    const init = JSON.parse(capText("POST /mcp tools/list")); // serverInfo/instructions come from the captured server
    return json({ jsonrpc: "2.0", id, result: { protocolVersion: V.includes(params.protocolVersion) ? params.protocolVersion : V[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "mintscope", title: "MintScope", version: VERSION }, instructions: init.instructions || "Evidence-based NFT collection analysis (OpenSea data). Free summaries; full reports are paid per call with x402 (USDC on Base)." } });
  }
  if (method === "ping") return json({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") { const c = JSON.parse(capText("POST /mcp tools/list")); return json({ jsonrpc: "2.0", id, result: c.result }); }
  if (method === "tools/call") {
    const args = params.arguments || {}, meta = params._meta || {};
    if (typeof args !== "object" || typeof meta !== "object") return json(err(id, -32602, "arguments and _meta must be objects"));
    if (params.name === "analyze_nft_collection") return json({ jsonrpc: "2.0", id, result: await mcpAnalyze(env, req, args, meta) });
    if (params.name === "discover_new_nft_collections") return json({ jsonrpc: "2.0", id, result: errorResult("discover_new_nft_collections is not available on this host yet (the on-chain scan needs more requests than Cloudflare Workers Free allows). Nothing was charged.") });
    return json(err(id, -32602, "Unknown tool: " + params.name));
  }
  if (method === "resources/list" || method === "prompts/list") { const k = method.split("/")[0]; return json({ jsonrpc: "2.0", id, result: { [k]: [] } }); }
  return json(err(id, -32601, "Method not found: " + method));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url); const p = url.pathname; const m = req.method;
    try {
      if (p === "/health" && (m === "GET" || m === "HEAD")) return json({ status: "ok", version: VERSION, configured_mode: "live", live_data_available: true, default_effective_mode: "live", paid_execution: true, paid_routes: { "/analyze": true, "/discover": false, "mcp:analyze_nft_collection": true, "mcp:discover_new_nft_collections": false }, opensea_api_key: !!env.OPENSEA_API_KEY, host: "cloudflare-workers" });
      if (p === "/analyze" && (m === "GET" || m === "HEAD")) {
        if (paymentHeader(req)[0]) return json({ detail: "Use POST /analyze with a JSON body; the payment was not used or charged." }, 405, { Allow: "POST" });
        return paymentRequired(env, url, cfg(env).requirements(resourceUrl(env, url), DESC["/analyze"] + " (" + cfg(env).priceUsdc + " USDC)"), "X-PAYMENT header is required");
      }
      if (p === "/analyze" && m === "POST") return await analyze(req, env, url);
      if (p === "/discover" && (m === "GET" || m === "HEAD" || m === "POST")) {
        if (paymentHeader(req)[0]) return json({ detail: "The new-collections scan is not available on this host yet; the payment was not used or charged." }, 503);
        if (m === "POST") return json({ detail: "The new-collections scan is not available on this host yet (it needs more upstream requests than Cloudflare Workers Free allows). Nothing was charged." }, 503);
        return paymentRequired(env, url, cfg(env).requirements(resourceUrl(env, url), DESC["/discover"] + " (" + cfg(env).priceUsdc + " USDC)"), "X-PAYMENT header is required");
      }
      if (p === "/mcp" && m === "POST") return await mcp(req, env);
      if (p === "/mcp") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (p.startsWith("/reports/") && m === "GET") { const r = reports.get(p.slice(9)); return r ? json(r) : json({ detail: "Report not found." }, 404); }
      const c = CAPS[(m === "HEAD" ? "GET" : m) + " " + p];
      if (c && (m === "GET" || m === "HEAD")) return new Response(m === "HEAD" ? null : bytes(c.body), { status: c.status, headers: c.headers });
      return json({ detail: "Not Found" }, 404);
    } catch (e) { return errResponse(e); }
  },
};
