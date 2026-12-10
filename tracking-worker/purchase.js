const DAY = 86400;
const REF = /^[0-9a-f-]{36}$/i;
const SESSION = /^cs_(live|test)_[A-Za-z0-9]+$/;
const SITE = "https://www.eliraliving.com/";

function cents(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function parseJson(value, fallback) { try { return JSON.parse(value); } catch { return fallback; } }
function credential(value) { return typeof value === "string" ? value.trim() : ""; }

export function purchaseAmounts(session, snapshot) {
  const total = cents(session.amount_total);
  const tax = cents(session.total_details?.amount_tax);
  const shipping = Math.max(0, cents(session.shipping_cost?.amount_total ?? session.total_details?.amount_shipping) - cents(session.shipping_cost?.amount_tax));
  const net = Math.max(0, total - tax - shipping);
  const valid = (snapshot || []).filter(i => typeof i.id === "string" && Number.isSafeInteger(i.quantity) && i.quantity > 0 && cents(i.unit_cents) > 0);
  const weight = valid.reduce((sum, i) => sum + i.unit_cents * i.quantity, 0);
  let allocated = 0;
  const items = valid.map((i, n) => {
    const amount = Math.max(0, n === valid.length - 1 ? net - allocated : Math.floor(net * i.unit_cents * i.quantity / weight));
    allocated += amount;
    return { item_id: i.id, quantity: i.quantity, price: Number((amount / i.quantity / 100).toFixed(6)) };
  });
  return { total: total / 100, tax: tax / 100, shipping: shipping / 100, net: net / 100, items };
}

function paymentId(session) {
  const value = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  return typeof value === "string" && /^pi_[A-Za-z0-9]+$/.test(value) ? value : null;
}

export function eligiblePayment(event, env) {
  const s = event?.data?.object;
  const sandbox = env.STRIPE_MODE === "test";
  return ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event?.type)
    && s?.object === "checkout.session" && s.mode === "payment" && s.status === "complete"
    && s.payment_status === "paid" && SESSION.test(s.id || "")
    && s.id.startsWith(sandbox ? "cs_test_" : "cs_live_")
    && event.livemode === !sandbox && s.livemode === !sandbox
    && Number.isSafeInteger(s.amount_total) && s.amount_total >= 0;
}

async function getContext(db, session, now) {
  const ref = session.metadata?.elira_attribution_ref;
  if (typeof ref !== "string" || !REF.test(ref)) return null;
  return db.prepare("SELECT * FROM checkout_attribution WHERE reference = ? AND expires_at > ?").bind(ref, now).first();
}

async function claim(db, id, destination, state, now) {
  const result = await db.prepare(`INSERT OR IGNORE INTO purchase_delivery
    (session_id, destination, state, updated_at) VALUES (?, ?, ?, ?)`)
    .bind(id, destination, state, now).run();
  return result.meta.changes === 1;
}

async function settle(db, id, destination, state, now) {
  await db.prepare("UPDATE purchase_delivery SET state = ?, updated_at = ? WHERE session_id = ? AND destination = ?")
    .bind(state, now, id, destination).run();
}

async function deliverOnce(db, id, destination, skipState, send, now) {
  // Claim BEFORE the external request. Do not retry an ambiguous delivery after a
  // network failure or worker crash; reconciliation makes it visible instead.
  if (!(await claim(db, id, destination, skipState || "sending", now)) || skipState) return;
  let state = "uncertain";
  try { state = await send(); } catch { /* request outcome unknown */ }
  await settle(db, id, destination, state, Math.floor(Date.now() / 1000));
}

function httpState(response) { return response.ok ? "accepted" : response.status >= 500 ? "uncertain" : "rejected"; }
async function post(url, body, headers = {}) {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
}

async function sendGA4(env, p, context, sandbox) {
  const a = context.analytics;
  const params = { transaction_id: p.id, currency: p.currency, value: p.amounts.net,
    tax: p.amounts.tax, shipping: p.amounts.shipping, items: p.amounts.items };
  const sessionStart = Number(a.session_id);
  // Use real event time. Never fabricate an old session or engagement duration.
  if (sessionStart > 0 && p.time >= sessionStart && p.time <= sessionStart + DAY) params.session_id = sessionStart;
  const payload = { client_id: a.client_id, timestamp_micros: p.time * 1000000,
    consent: { ad_user_data: context.adsAllowed ? "GRANTED" : "DENIED", ad_personalization: context.adsAllowed ? "GRANTED" : "DENIED" },
    events: [{ name: "purchase", params }] };
  const endpoint = sandbox ? "debug/mp/collect" : "mp/collect";
  // Measurement Protocol can return 2xx even when a pasted secret contains trailing whitespace.
  const measurementId = credential(env.GA4_MEASUREMENT_ID);
  const url = `https://www.google-analytics.com/${endpoint}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(credential(env.GA4_API_SECRET))}`;
  const response = await post(url, sandbox ? { ...payload, validation_behavior: "ENFORCE_RECOMMENDATIONS" } : payload);
  if (!response.ok) return httpState(response);
  if (sandbox) {
    const data = await response.json();
    if (!Array.isArray(data.validationMessages) || data.validationMessages.length) {
      console.warn("GA4 sandbox validation failed", (data.validationMessages || []).map(m => ({ field: m.fieldPath, code: m.validationCode })));
      return "rejected";
    }
    // Debug validation is normally non-ingesting. An explicit, dedicated test
    // stream allowlist allows verification in DebugView without production data.
    if (env.SANDBOX_GA4_INGEST === "enabled" && measurementId === credential(env.SANDBOX_GA4_MEASUREMENT_ID) && measurementId === "G-GLN97Y0HME") {
      const testPayload = { ...payload, events: [{ name: "purchase", params: { ...params, ...(env.SANDBOX_GA4_STANDARD_REPORT === "enabled" ? {} : { debug_mode: 1 }), engagement_time_msec: 1 } }] };
      const collected = await post(url.replace("/debug/mp/collect", "/mp/collect"), testPayload);
      return httpState(collected);
    }
    return "validated";
  }
  // Measurement Protocol acknowledgement is not proof of report ingestion.
  return "accepted";
}

async function sendMeta(env, p, context, sandbox) {
  const a = context.ads;
  const user_data = { fbp: a.fbp, fbc: a.fbc, client_ip_address: a.ip, client_user_agent: a.user_agent };
  const custom_data = { currency: p.currency, value: p.amounts.total, content_type: "product",
    content_ids: p.amounts.items.map(i => i.item_id), contents: p.amounts.items.map(i => ({ id: i.item_id, quantity: i.quantity, item_price: i.price })) };
  const payload = { data: [{ event_name: "Purchase", event_time: p.time, event_id: p.id,
    action_source: "website", event_source_url: sandbox ? env.ALLOW_ORIGIN || env.SANDBOX_ORIGIN : a.url || SITE, user_data, custom_data }] };
  if (sandbox) payload.test_event_code = env.META_TEST_EVENT_CODE;
  const response = await post(`https://graph.facebook.com/v25.0/${encodeURIComponent(credential(env.META_PIXEL_ID))}/events`, payload,
    { Authorization: `Bearer ${credential(env.META_CAPI_TOKEN)}` });
  if (!response.ok) return httpState(response);
  const data = await response.json();
  return data.events_received === 1 ? "accepted" : "rejected";
}

async function sendTikTok(env, p, context, sandbox) {
  const a = context.ads;
  const payload = { event_source: "web", event_source_id: credential(env.TIKTOK_PIXEL_ID),
    data: [{ event: "Purchase", event_id: p.id, event_time: p.time,
      user: { ttclid: a.ttclid, ttp: a.ttp, ip: a.ip, user_agent: a.user_agent },
      page: { url: sandbox ? env.ALLOW_ORIGIN || env.SANDBOX_ORIGIN : a.url || SITE },
      properties: { currency: p.currency, value: p.amounts.total, content_type: "product",
        contents: p.amounts.items.map(i => ({ content_id: i.item_id, quantity: i.quantity, price: i.price })) } }] };
  if (sandbox) payload.test_event_code = env.TIKTOK_TEST_EVENT_CODE;
  const response = await post("https://business-api.tiktok.com/open_api/v1.3/event/track/", payload,
    { "Access-Token": credential(env.TIKTOK_EVENTS_TOKEN) });
  if (!response.ok) return httpState(response);
  const data = await response.json();
  return data.code === 0 ? "accepted" : "rejected";
}

export async function processPaidPurchase(event, env, sendKlaviyoOrder) {
  if (!eligiblePayment(event, env)) return { ignored: true };
  const db = env.ATTRIBUTION_DB;
  if (!db) throw new Error("Attribution database not configured");
  const s = event.data.object;
  const now = Math.floor(Date.now() / 1000);
  const time = Number.isSafeInteger(event.created) ? event.created : now;
  const sandbox = env.STRIPE_MODE === "test";
  const raw = await getContext(db, s, now);
  const context = { analyticsAllowed: raw?.consent_analytics === 1, adsAllowed: raw?.consent_ads === 1,
    analytics: parseJson(raw?.analytics_json, {}), ads: parseJson(raw?.ads_json, {}) };
  const p = { id: s.id, time, currency: String(s.currency || "eur").toUpperCase(),
    amounts: purchaseAmounts(s, parseJson(raw?.items_json, [])) };
  await db.prepare(`INSERT OR IGNORE INTO paid_checkout
    (session_id, payment_id, confirmed_at, amount_total, currency, attribution_status, consent_analytics, consent_ads)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(s.id, paymentId(s), time, s.amount_total, p.currency, raw ? "linked" : "missing", Number(context.analyticsAllowed), Number(context.adsAllowed)).run();
  // A recovered or repeated session with an already-recorded payment intent is not a new purchase.
  if (!(await db.prepare("SELECT session_id FROM paid_checkout WHERE session_id = ?").bind(s.id).first())) return { duplicate: true };

  const sandboxBlocked = sandbox && env.SANDBOX_EVENTS !== "enabled";
  const analyticsSkip = !raw ? "missing_context" : !context.analyticsAllowed ? "no_consent" : !context.analytics.client_id ? "missing_identity" : null;
  const adsSkip = !raw ? "missing_context" : !context.adsAllowed ? "no_consent" : !context.ads.user_agent ? "missing_identity" : null;
  const gaSkip = sandboxBlocked ? "sandbox_disabled" : analyticsSkip || (!credential(env.GA4_MEASUREMENT_ID) || !credential(env.GA4_API_SECRET) ? "not_configured" : null);
  const metaSkip = sandboxBlocked ? "sandbox_disabled" : adsSkip || (!credential(env.META_PIXEL_ID) || !credential(env.META_CAPI_TOKEN) || (sandbox && (!env.META_TEST_EVENT_CODE || credential(env.META_PIXEL_ID) === "2382778145481273")) ? "not_configured" : null);
  const ttSkip = sandboxBlocked ? "sandbox_disabled" : adsSkip || (!credential(env.TIKTOK_PIXEL_ID) || !credential(env.TIKTOK_EVENTS_TOKEN) || (sandbox && (!env.TIKTOK_TEST_EVENT_CODE || credential(env.TIKTOK_PIXEL_ID) === "D8JB7MJC77U2SBB696UG")) ? "not_configured" : null);
  await Promise.all([
    deliverOnce(db, p.id, "ga4", gaSkip, () => sendGA4(env, p, context, sandbox), now),
    deliverOnce(db, p.id, "meta", metaSkip, () => sendMeta(env, p, context, sandbox), now),
    deliverOnce(db, p.id, "tiktok", ttSkip, () => sendTikTok(env, p, context, sandbox), now),
    // The published n8n Orders workflow owns the localized Placed Order event.
    // Do not race it with a second payload using the same Klaviyo unique ID.
    deliverOnce(db, p.id, "klaviyo", sandbox ? "sandbox_disabled" : env.KLAVIYO_ORDER_SOURCE === "n8n" ? "external_managed" : !env.KLAVIYO_API_KEY ? "not_configured" : null, async () => {
      const result = await sendKlaviyoOrder(env, s);
      return result.skipped ? "missing_identity" : result.klaviyo >= 200 && result.klaviyo < 300 ? "accepted" : result.klaviyo >= 500 ? "uncertain" : "rejected";
    }, now)
  ]);
  return { received: true };
}
