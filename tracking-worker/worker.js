/* =========================================================================
   ELIRA LIVING — Server-side tracking Worker (Cloudflare Workers, free tier).

   Two jobs:
   1) POST /collect       — consented non-purchase browser events to Meta CAPI.
   2) POST /stripe-webhook — signed, paid Stripe Checkout events only; server-only
                            purchases to GA4, Meta and TikTok via a D1 ledger.
   3) Scheduled reconciliation — compare Stripe paid checkouts with the ledger.

   ── SECRETS (wrangler secret put …) ──────────────────────────────────────
     META_PIXEL_ID          Meta Pixel ID (numeric)
     META_CAPI_TOKEN        Meta Conversions API access token
     GA4_MEASUREMENT_ID     "G-XXXXXXXXXX"
     GA4_API_SECRET         GA4 Measurement Protocol API secret
     STRIPE_WEBHOOK_SECRET  "whsec_…" (only for /stripe-webhook)
     ALLOW_ORIGIN           e.g. https://eliraliving.com  (defaults to *)
     KLAVIYO_API_KEY        "pk_…" Klaviyo PRIVATE key (optional; enables the
                            server-side "Placed Order" event → post-purchase flow)
   ========================================================================= */

import { processPaidPurchase } from "./purchase.js";
import { reconcilePurchases } from "./reconcile.js";

const KLAVIYO_REVISION = "2025-01-15";

const META_VER = "v25.0";

/* ---- helpers ----------------------------------------------------------- */
const ALLOWED_ORIGINS = ["https://www.eliraliving.com", "https://eliraliving.com"];
const PRIMARY_ORIGIN = "https://www.eliraliving.com";
function pickOrigin(request, env) {
  const o = request.headers.get("Origin");
  if (o && ALLOWED_ORIGINS.includes(o)) return o;
  if (env && env.ALLOW_ORIGIN) return env.ALLOW_ORIGIN;
  return PRIMARY_ORIGIN;
}
function cors(origin) {
  return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" };
}
// constant-time comparison of two hex strings (avoids signature timing leaks)
function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const ALLOWED_EVENTS = new Set(["AddToCart", "InitiateCheckout", "ViewContent", "PageView"]);
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
}
const enc = new TextEncoder();
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hmacSha256Hex(secret, payload) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/* ---- Meta Conversions API --------------------------------------------- */
async function sendMeta(env, e) {
  if (!env.META_PIXEL_ID || !env.META_CAPI_TOKEN) return { skipped: "meta" };
  const user_data = {};
  if (e.ip) user_data.client_ip_address = e.ip;
  if (e.ua) user_data.client_user_agent = e.ua;
  if (e.fbp) user_data.fbp = e.fbp;
  if (e.fbc) user_data.fbc = e.fbc;
  if (e.email) user_data.em = [await sha256Hex(String(e.email).trim().toLowerCase())];

  const data = [{
    event_name: e.event_name, event_time: e.event_time || Math.floor(Date.now() / 1000),
    event_id: e.event_id, action_source: "website", event_source_url: e.url,
    user_data,
    custom_data: {
      currency: e.currency || "EUR", value: e.value,
      content_type: "product",
      content_ids: e.content_ids || [],
      contents: (e.contents || []).map(c => ({ id: c.id, quantity: c.quantity, item_price: c.item_price })),
      content_name: e.content_name
    }
  }];
  const res = await fetch(`https://graph.facebook.com/${META_VER}/${env.META_PIXEL_ID}/events?access_token=${env.META_CAPI_TOKEN}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data })
  });
  return { meta: res.status, body: res.ok ? "ok" : await res.text() };
}

/* ---- Klaviyo (server-side "Placed Order" event) ----------------------- */
async function sendKlaviyoOrder(env, s) {
  if (!env.KLAVIYO_API_KEY) return { skipped: "klaviyo" };
  const email = s.customer_details && s.customer_details.email;
  if (!email) return { skipped: "klaviyo (no email)" };
  const value = (s.amount_total || 0) / 100;
  const body = {
    data: {
      type: "event",
      attributes: {
        properties: { OrderId: s.id, Source: "Stripe", "$value": value },
        metric: { data: { type: "metric", attributes: { name: "Placed Order" } } },
        profile: { data: { type: "profile", attributes: { email } } },
        value,
        value_currency: (s.currency || "eur").toUpperCase(),
        unique_id: s.id,
        time: new Date().toISOString()
      }
    }
  };
  const res = await fetch("https://a.klaviyo.com/api/events/", {
    method: "POST",
    headers: {
      Authorization: `Klaviyo-API-Key ${env.KLAVIYO_API_KEY}`,
      revision: KLAVIYO_REVISION,
      "Content-Type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify(body)
  });
  return { klaviyo: res.status, body: res.ok ? "ok" : await res.text() };
}

/* ---- routes ------------------------------------------------------------ */
async function handleCollect(request, env, origin) {
  if (!ALLOWED_ORIGINS.includes(request.headers.get("Origin"))) return json({ error: "forbidden" }, 403, origin);
  const b = await request.json();
  // Never accept a browser-supplied Purchase (including an old cached storefront).
  if (!ALLOWED_EVENTS.has(b.event_name)) return json({ error: "invalid event" }, 400, origin);
  if (env.STRIPE_MODE === "test") return json({ ok: true, skipped: "sandbox browser mirror disabled" }, 200, origin);
  if (b.consent?.ads !== true) return json({ ok: true, skipped: "no ad consent" }, 200, origin);
  if (Array.isArray(b.contents) && b.contents.length > 50) b.contents = b.contents.slice(0, 50);
  if (Array.isArray(b.content_ids) && b.content_ids.length > 50) b.content_ids = b.content_ids.slice(0, 50);
  const e = {
    event_name: b.event_name, event_id: b.event_id, event_time: b.event_time,
    url: b.event_source_url || b.page_location, value: b.value, currency: b.currency || "EUR",
    content_ids: b.content_ids, contents: b.contents, content_name: b.content_name,
    transaction_id: b.transaction_id,
    client_id: b.client_id, fbp: b.fbp, fbc: b.fbc,
    ip: request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for"),
    ua: request.headers.get("user-agent")
  };
  // GA4 browser funnel events are already sent directly. Mirroring would double count.
  const meta = await sendMeta(env, e);
  return json({ ok: true, meta: meta.meta || meta.skipped }, 200, origin);
}

async function handleStripeWebhook(request, env, origin) {
  // Fail CLOSED: without a configured signing secret we cannot trust the payload,
  // so we refuse it. This prevents anyone forging a "paid order" to trigger fake
  // Klaviyo "Placed Order" emails / Meta Purchases.
  if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: "webhook not configured" }, 503, origin);
  const sig = request.headers.get("stripe-signature") || "";
  const payload = await request.text();
  const parts = sig.split(",").map(p => p.trim().split("="));
  const timestamp = parts.find(p => p[0] === "t")?.[1];
  const signatures = parts.filter(p => p[0] === "v1").map(p => p[1]);
  if (!/^\d+$/.test(timestamp || "") || !signatures.length) return json({ error: "bad signature" }, 400, origin);
  // replay protection: reject events whose timestamp is more than 5 min off
  const skew = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (!Number.isFinite(skew) || Math.abs(skew) > 300) return json({ error: "stale event" }, 400, origin);
  const expected = await hmacSha256Hex(env.STRIPE_WEBHOOK_SECRET, `${timestamp}.${payload}`);
  if (!signatures.some(value => timingSafeEqualHex(value, expected))) return json({ error: "bad signature" }, 400, origin);
  const event = JSON.parse(payload);
  try {
    await processPaidPurchase(event, env, sendKlaviyoOrder);
  } catch {
    // Only retry durable-state failures. Vendor requests are guarded by the ledger.
    return json({ error: "purchase processing temporarily unavailable" }, 503, origin);
  }
  return json({ received: true }, 200, origin);
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(reconcilePurchases(env));
  },
  async fetch(request, env) {
    const origin = pickOrigin(request, env);
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    try {
      if (request.method === "POST" && pathname.endsWith("/collect")) return await handleCollect(request, env, origin);
      if (request.method === "POST" && pathname.endsWith("/stripe-webhook")) return await handleStripeWebhook(request, env, origin);
      return json({ error: "not found" }, 404, origin);
    } catch (err) {
      return json({ error: err.message }, 400, origin);
    }
  }
};
