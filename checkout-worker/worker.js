/* =========================================================================
   Elira Living — Stripe Checkout Session worker (Cloudflare Workers, free tier).

   Creates ONE Stripe Checkout Session for the whole cart so customers pay
   once. Your storefront stays on GitHub Pages; only this endpoint runs here.

   WHY A SERVER AT ALL?
   Your Stripe SECRET key can never live in the static site. This tiny worker
   holds it and talks to Stripe. It also re-prices every item server-side so a
   customer cannot tamper with prices in the browser.

   ── DEPLOY (5 min, free) ────────────────────────────────────────────────
   1. npm i -g wrangler        (one-time)
   2. wrangler login
   3. From this folder:  wrangler deploy
   4. Set your secret key:  wrangler secret put STRIPE_SECRET_KEY
   5. Optional: lock CORS to your domain:  wrangler secret put ALLOW_ORIGIN
        (e.g. https://<user>.github.io  — defaults to "*")
   6. Copy the deployed URL (https://elira-checkout.<you>.workers.dev)
      into assets/js/stripe.js → STRIPE_CONFIG.checkoutEndpoint

   ── SINGLE SOURCE OF TRUTH: prices come from the site's catalog ─────────
   The worker fetches https://www.eliraliving.com/assets/data/prices.json,
   which build.js auto-generates from assets/data/catalog.js. So you only ever
   edit ONE file (catalog.js) — the displayed price and the charged price stay
   in sync automatically, and you don't need to redeploy this worker for a
   price change (it re-reads prices.json every ~5 minutes).

   Security is unchanged: prices are fetched from OUR OWN site (server-side),
   never trusted from the customer's browser. The FALLBACK_PRICES below are
   only used if that fetch ever fails, so checkout can never break.
   ========================================================================= */

import { saveAttribution, revokeAttribution } from "./attribution.js";
import { reconcilePurchases } from "../tracking-worker/reconcile.js";

const PRICES_URL = "https://www.eliraliving.com/assets/data/prices.json";
const FALLBACK_SKUS = {
  "sensitive-moisturizing-cream": "EL-SC-CREAM-50", "radiant-glow-cleanser": "EL-SC-CLEAN-145",
  "purifying-toner": "EL-SC-TONER-200", "sensitive-scalp-shampoo": "EL-HC-SHAMP-400",
  "retinol-alternative-serum": "EL-SC-SERUM-30", "peptide-anti-aging-serum": "EL-SC-PEP-30",
  "anti-aging-duo": "EL-BND-AAD"
};

// Used only if prices.json can't be fetched (network/404). Keep roughly current.
const FALLBACK_PRICES = {
  "sensitive-moisturizing-cream": 2650,
  "radiant-glow-cleanser": 3250,
  "purifying-toner": 3050,
  "sensitive-scalp-shampoo": 2950,
  "retinol-alternative-serum": 2999,
  "peptide-anti-aging-serum": 2999
};
const FALLBACK_FREE_SHIPPING_THRESHOLD = 3900; // €39.00
const FALLBACK_SHIPPING_FLAT = 495;            // €4.95
// every product ships free
const FALLBACK_FREE_SHIPPING = ["sensitive-moisturizing-cream", "radiant-glow-cleanser", "purifying-toner", "sensitive-scalp-shampoo", "retinol-alternative-serum", "peptide-anti-aging-serum"];
const TAX_CODES = {
  "sensitive-scalp-shampoo": "txcd_32050036", // Shampoo
  default: "txcd_32050013" // Skin Care Products
};

// Fetch current pricing from the site (cached ~5 min at Cloudflare's edge).
async function loadPricing() {
  try {
    const res = await fetch(PRICES_URL, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (res.ok) {
      const d = await res.json();
      if (d && d.prices && typeof d.prices === "object") {
        return {
          prices: d.prices,
          skus: { ...FALLBACK_SKUS, ...(d.skus || {}) },
          freeThreshold: Number.isFinite(d.freeShippingThreshold) ? d.freeShippingThreshold : FALLBACK_FREE_SHIPPING_THRESHOLD,
          shippingFlat: Number.isFinite(d.shippingFlat) ? d.shippingFlat : FALLBACK_SHIPPING_FLAT,
          freeShipping: Array.isArray(d.freeShipping) ? d.freeShipping : FALLBACK_FREE_SHIPPING
        };
      }
    }
  } catch (e) { /* fall through to fallback */ }
  return { prices: FALLBACK_PRICES, skus: FALLBACK_SKUS, freeThreshold: FALLBACK_FREE_SHIPPING_THRESHOLD, shippingFlat: FALLBACK_SHIPPING_FLAT, freeShipping: FALLBACK_FREE_SHIPPING };
}

// Only our own storefront may use this endpoint from a browser.
const ALLOWED_ORIGINS = ["https://www.eliraliving.com", "https://eliraliving.com"];
const PRIMARY_ORIGIN = "https://www.eliraliving.com";
function sandboxOrigin(env) {
  try {
    const url = new URL(env.SANDBOX_ORIGIN);
    if (url.protocol !== "https:" || url.origin !== env.SANDBOX_ORIGIN || ALLOWED_ORIGINS.includes(url.origin)) return null;
    return url.origin;
  } catch { return null; }
}
function pickOrigin(request, env) {
  if (env.STRIPE_MODE === "test") return sandboxOrigin(env) || "null";
  const o = request.headers.get("Origin");
  if (o && ALLOWED_ORIGINS.includes(o)) return o;
  if (env && env.ALLOW_ORIGIN) return env.ALLOW_ORIGIN;
  return PRIMARY_ORIGIN;
}
function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

export default {
  async scheduled(_event, env, ctx) {
    if (env.STRIPE_MODE === "live") ctx.waitUntil(reconcilePurchases(env));
  },
  async fetch(request, env) {
    const origin = pickOrigin(request, env);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors(origin) });

    try {
      const sandbox = env.STRIPE_MODE === "test";
      const allowed = sandbox ? [sandboxOrigin(env)].filter(Boolean) : ALLOWED_ORIGINS;
      if (sandbox && (!allowed.includes(request.headers.get("Origin")) || !/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || ""))) {
        return json({ error: "Sandbox not configured" }, 403, origin);
      }
      const body = await request.json();
      if (body.action === "google-reviews") {
        if (sandbox || !allowed.includes(request.headers.get("Origin"))) {
          return json({ error: "Forbidden" }, 403, origin);
        }
        return await googleReviewsOrder(body.sessionId, env, origin);
      }
      if (body.action === "attribution-revoke") {
        if (!allowed.includes(request.headers.get("Origin"))) return json({ error: "Forbidden" }, 403, origin);
        await revokeAttribution(env.ATTRIBUTION_DB, body.reference, body.denyAnalytics === true, body.denyAds === true);
        return json({ ok: true }, 200, origin);
      }

      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return json({ error: "Empty cart" }, 400, origin);
      if (items.length > 50) return json({ error: "Too many items" }, 400, origin);

      const pricing = await loadPricing(); // current prices from the site catalog
      const loc = ["de", "nl", "en", "fi", "fr", "it", "cs"].includes(body.locale) ? body.locale : "en";

      const form = new URLSearchParams();
      form.append("mode", "payment");
      form.append("locale", loc);
      form.append("automatic_tax[enabled]", "true");
      // Redirect targets are built server-side from a fixed origin — never trust
      // client-supplied URLs (prevents using this endpoint as an open redirect).
      const returnOrigin = sandbox ? sandboxOrigin(env) : PRIMARY_ORIGIN;
      form.append("success_url", `${returnOrigin}/${loc}/success.html?session_id={CHECKOUT_SESSION_ID}`);
      form.append("cancel_url", `${returnOrigin}/${loc}/cancel.html`);
      form.append("billing_address_collection", "auto");
      // Ship to all 27 EU member states (same price, free delivery):
      const EU_COUNTRIES = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"];
      EU_COUNTRIES.forEach((c, i) => form.append(`shipping_address_collection[allowed_countries][${i}]`, c));
      form.append("phone_number_collection[enabled]", "true");
      form.append("allow_promotion_codes", "true");
      // Abandoned-cart recovery: let the session be recovered after it expires,
      // and expire it ~3h after creation so the recovery email goes out sooner.
      // Stripe fires `checkout.session.expired` with a recovery URL; n8n catches
      // that and sends a Klaviyo "Started Checkout" event (do NOT also enable
      // Stripe's own automatic recovery emails, to avoid double-sending).
      form.append("after_expiration[recovery][enabled]", "true");
      form.append("expires_at", String(Math.floor(Date.now() / 1000) + 3 * 60 * 60));

      let subtotal = 0;
      const attributionItems = [];
      items.forEach((it, n) => {
        // Prefer the live catalog price; fall back to the baked-in price so a
        // freshly-added product still works during the ~5-min prices.json cache window.
        const base = pricing.prices[it.id] != null ? pricing.prices[it.id] : FALLBACK_PRICES[it.id];
        if (base == null) throw new Error("Unknown product: " + it.id);
        // Price is fully server-authoritative — the client-supplied amount is
        // never trusted, so a tampered cart cannot change what is charged.
        const unit = base;
        const qty = Math.max(1, Math.min(20, parseInt(it.quantity, 10) || 1));
        subtotal += unit * qty;
        attributionItems.push({ id: pricing.skus[it.id] || it.id, quantity: qty, unit_cents: unit });

        const name = (String(it.name || it.id) + (it.variant ? ` — ${it.variant}` : "")).slice(0, 120);
        // Prefer a real Stripe Price if provided; else build price_data.
        if (it.priceId) {
          form.append(`line_items[${n}][price]`, it.priceId);
          form.append(`line_items[${n}][quantity]`, qty);
        } else {
          form.append(`line_items[${n}][price_data][currency]`, "eur");
          form.append(`line_items[${n}][price_data][tax_behavior]`, "inclusive");
          form.append(`line_items[${n}][price_data][unit_amount]`, unit);
          form.append(`line_items[${n}][price_data][product_data][name]`, name);
          form.append(`line_items[${n}][price_data][product_data][tax_code]`, TAX_CODES[it.id] || TAX_CODES.default);
          form.append(`line_items[${n}][quantity]`, qty);
        }
      });

      // Shipping (free over threshold, or if the cart has a free-shipping product)
      const hasFreeShipItem = items.some(it => (pricing.freeShipping || []).includes(it.id));
      const shipping = (hasFreeShipItem || subtotal >= pricing.freeThreshold) ? 0 : pricing.shippingFlat;
      form.append("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
      form.append("shipping_options[0][shipping_rate_data][tax_behavior]", "inclusive");
      form.append("shipping_options[0][shipping_rate_data][fixed_amount][amount]", shipping);
      form.append("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "eur");
      form.append("shipping_options[0][shipping_rate_data][display_name]", shipping === 0 ? "Free shipping" : "Standard shipping");

      // Store tracking context before redirect. Stripe only sees an opaque reference.
      // A storage outage must not prevent the purchase itself.
      let attributionRef = null;
      try {
        const raw = allowed.includes(request.headers.get("Origin")) ? body.attribution : null;
        attributionRef = await saveAttribution(env.ATTRIBUTION_DB, raw, request.headers, attributionItems);
        if (attributionRef) form.append("metadata[elira_attribution_ref]", attributionRef);
      } catch { console.warn("Attribution context unavailable; checkout continues"); }

      const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + env.STRIPE_SECRET_KEY,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: form.toString()
      });
      const session = await res.json();
      if (!res.ok) {
        console.error(session);
        return json({ error: session.error?.message || "Stripe error" }, 502, origin);
      }
      return json({ id: session.id, url: session.url, attributionRef }, 200, origin);
    } catch (err) {
      return json({ error: err.message }, 400, origin);
    }
  }
};

async function googleReviewsOrder(sessionId, env, origin) {
  if (typeof sessionId !== "string" || !/^cs_live_[A-Za-z0-9]+$/.test(sessionId)) {
    return json({ error: "Invalid checkout session" }, 400, origin);
  }

  const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY }
  });
  if (!response.ok) return json({ error: "Unable to verify checkout session" }, 502, origin);

  const session = await response.json();
  if (session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status)) {
    return json({ error: "Order is not complete" }, 404, origin);
  }

  const email = session.customer_details?.email || session.customer_email;
  const country = session.collected_information?.shipping_details?.address?.country
    || session.shipping_details?.address?.country;
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[A-Z]{2}$/.test(country || "") || country === "ZZ") {
    return json({ error: "Order details are incomplete" }, 422, origin);
  }

  return json({
    orderId: session.id,
    email,
    deliveryCountry: country,
    estimatedDeliveryDate: estimateDeliveryDate(session.created)
  }, 200, origin);
}

function estimateDeliveryDate(created) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Helsinki",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(created * 1000));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const date = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  let workingDays = 0;
  while (workingDays < 7) {
    date.setUTCDate(date.getUTCDate() + 1);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) workingDays += 1;
  }
  return date.toISOString().slice(0, 10);
}

function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(origin) }
  });
}
