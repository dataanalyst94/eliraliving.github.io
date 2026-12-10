import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import checkout from "../checkout-worker/worker.js";
import tracking from "../tracking-worker/worker.js";
import { saveAttribution } from "../checkout-worker/attribution.js";
import { reconcilePurchases } from "../tracking-worker/reconcile.js";

const schema = await readFile(new URL("../tracking-worker/schema.sql", import.meta.url), "utf8");
const browserSource = await readFile(new URL("../assets/js/analytics.js", import.meta.url), "utf8");
const NOW = Math.floor(Date.now() / 1000);
const SECRET = "fixture-webhook-secret";
const ORIGIN = "https://www.eliraliving.com";
const SANDBOX_ORIGIN = "https://sandbox.example.test";

function database() {
  const sql = new DatabaseSync(":memory:"); sql.exec(schema);
  return { prepare(query) { const bound = (...params) => ({
    async run() { return { meta: { changes: Number(sql.prepare(query).run(...params).changes) } }; },
    async first() { return sql.prepare(query).get(...params) || null; },
    async all() { return { results: sql.prepare(query).all(...params) }; }
  }); return { ...bound(), bind: bound }; }, sql };
}

const original = {
  consent: { analytics: true, ads: true },
  analytics: { client_id: "123456789.1786060000", session_id: String(NOW - 120) },
  ads: { fbp: "fb.1.1786060000000.123", fbc: "fb.1.1786060000000.click", ttp: "ttp-original", ttclid: "tiktok-click", gclid: "google-click" },
  campaign: { source: "instagram", medium: "paid_social", campaign: "winter" },
  url: ORIGIN + "/fi/products/peptide-anti-aging-serum.html?email=should-not-be-stored@example.test"
};
const clientHeaders = new Headers({ Origin: ORIGIN, "user-agent": "Original Instagram Mobile", "cf-connecting-ip": "192.0.2.10" });
const items = [{ id: "EL-SC-PEP-30", quantity: 1, unit_cents: 2999 }];

function fixture({ live = false, suffix = "ABC", ref, status = "paid", payment = "pi_ABC", eventType = "checkout.session.completed", amount = 2699 } = {}) {
  return { id: "evt_" + suffix, type: eventType, livemode: live, created: NOW,
    data: { object: { object: "checkout.session", id: `cs_${live ? "live" : "test"}_${suffix}`, livemode: live,
      mode: "payment", status: "complete", payment_status: status, payment_intent: payment,
      amount_total: amount, currency: "eur", total_details: { amount_tax: 449, amount_shipping: 0 },
      metadata: ref ? { elira_attribution_ref: ref } : {}, customer_details: { email: "fixture@example.test" } } } };
}

function signed(event, secret = SECRET, time = NOW, multi = false) {
  const payload = JSON.stringify(event);
  const signature = createHmac("sha256", secret).update(`${time}.${payload}`).digest("hex");
  return new Request("https://tracking.example.test/stripe-webhook", { method: "POST", body: payload,
    headers: { "stripe-signature": `t=${time},${multi ? "v1=bad," : ""}v1=${signature}` } });
}

function environment(db, live = false) {
  return { ATTRIBUTION_DB: db, STRIPE_MODE: live ? "live" : "test", SANDBOX_ORIGIN, SANDBOX_EVENTS: "enabled", STRIPE_WEBHOOK_SECRET: SECRET,
    STRIPE_SECRET_KEY: "sk_test_fixture", GA4_MEASUREMENT_ID: "G-FIXTURE", GA4_API_SECRET: "fixture",
    META_PIXEL_ID: "fixture", META_CAPI_TOKEN: "fixture", META_TEST_EVENT_CODE: "fixture-test",
    TIKTOK_PIXEL_ID: "fixture", TIKTOK_EVENTS_TOKEN: "fixture", TIKTOK_TEST_EVENT_CODE: "fixture-test", KLAVIYO_API_KEY: "fixture" };
}

async function mockNetwork(run, options = {}) {
  const fetchOriginal = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.endsWith("/assets/data/prices.json")) return Response.json({ prices: { "peptide-anti-aging-serum": 2999 }, skus: { "peptide-anti-aging-serum": "EL-SC-PEP-30" }, freeShipping: ["peptide-anti-aging-serum"], freeShippingThreshold: 3900, shippingFlat: 495 });
    let destination;
    if (url === "https://api.stripe.com/v1/checkout/sessions" && init.method === "POST") destination = "stripe-create";
    else if (url.startsWith("https://api.stripe.com/v1/checkout/sessions?")) destination = "stripe-list";
    else if (url.includes("google-analytics.com/")) destination = "ga4";
    else if (url.includes("graph.facebook.com/")) destination = "meta";
    else if (url.includes("business-api.tiktok.com/")) destination = "tiktok";
    else if (url.includes("a.klaviyo.com/")) destination = "klaviyo";
    else if (url.includes("api.telegram.org/")) destination = "telegram";
    else throw new Error("Unexpected outbound URL (network blocked)");
    const body = destination === "stripe-create" ? Object.fromEntries(new URLSearchParams(init.body)) : init.body ? JSON.parse(init.body) : null;
    calls.push({ destination, url, body });
    if (options.respond) { const response = await options.respond(destination, body); if (response) return response; }
    if (destination === "stripe-create") return Response.json({ id: "cs_test_ABC", url: "https://checkout.stripe.com/c/pay/cs_test_ABC" });
    if (destination === "ga4") return url.includes("/debug/") ? Response.json({ validationMessages: [] }) : new Response(null, { status: 204 });
    if (destination === "meta") return Response.json({ events_received: 1 });
    if (destination === "tiktok") return Response.json({ code: 0 });
    if (destination === "klaviyo") return new Response(null, { status: 202 });
    if (destination === "telegram") return Response.json({ ok: true });
    if (destination === "stripe-list") return Response.json({ data: [], has_more: false });
  };
  try { return await run(calls); } finally { globalThis.fetch = fetchOriginal; }
}

test("checkout -> different browser -> signed paid webhook preserves the original session; concurrent retries do not double-send", async () => {
  const db = database(), env = environment(db);
  await mockNetwork(async calls => {
    const headers = new Headers(clientHeaders); headers.set("Origin", SANDBOX_ORIGIN);
    const res = await checkout.fetch(new Request("https://checkout.example.test", { method: "POST", headers,
      body: JSON.stringify({ items: [{ id: "peptide-anti-aging-serum", amount: 1, quantity: 1 }], locale: "fi", attribution: original }) }), env);
    assert.equal(res.status, 200);
    const result = await res.json();
    const form = calls.find(c => c.destination === "stripe-create").body;
    assert.equal(form["metadata[elira_attribution_ref]"], result.attributionRef);
    assert.equal(form["line_items[0][price_data][unit_amount]"], "2999");
    assert.equal(form["phone_number_collection[enabled]"], "true");
    assert.equal(form.allow_promotion_codes, "true");
    assert.ok(form.success_url.startsWith(SANDBOX_ORIGIN + "/"));
    assert.ok(form.cancel_url.startsWith(SANDBOX_ORIGIN + "/"));
    assert.ok(!JSON.stringify(form).includes(original.analytics.client_id));
    assert.ok(!JSON.stringify(form).includes(original.ads.gclid));
    const row = db.sql.prepare("SELECT * FROM checkout_attribution").get();
    assert.ok(!row.ads_json.includes("should-not-be-stored"));
    const event = fixture({ ref: result.attributionRef });
    const replies = await Promise.all([tracking.fetch(signed(event), env), tracking.fetch(signed(event, SECRET, NOW, true), env),
      tracking.fetch(signed({ ...event, type: "checkout.session.async_payment_succeeded", id: "evt_async" }), env)]);
    assert.ok(replies.every(r => r.status === 200));
    for (const destination of ["ga4", "meta", "tiktok"]) assert.equal(calls.filter(c => c.destination === destination).length, 1, destination);
    assert.equal(calls.filter(c => c.destination === "klaviyo").length, 0);
    const ga = calls.find(c => c.destination === "ga4");
    assert.ok(ga.url.includes("/debug/mp/collect"));
    assert.equal(ga.body.client_id, original.analytics.client_id);
    assert.equal(ga.body.events[0].params.session_id, Number(original.analytics.session_id));
    assert.equal(ga.body.events[0].params.transaction_id, "cs_test_ABC");
    assert.equal(ga.body.events[0].params.value, 22.50);
    assert.equal(ga.body.events[0].params.tax, 4.49);
    assert.equal(ga.body.events[0].params.items[0].item_id, "EL-SC-PEP-30");
    const meta = calls.find(c => c.destination === "meta").body.data[0];
    assert.equal(meta.event_id, "cs_test_ABC"); assert.equal(meta.user_data.fbp, original.ads.fbp);
    assert.equal(meta.user_data.client_user_agent, "Original Instagram Mobile"); assert.equal(meta.custom_data.value, 26.99);
    const tt = calls.find(c => c.destination === "tiktok").body.data[0];
    assert.equal(tt.event_id, "cs_test_ABC"); assert.equal(tt.user.ttclid, original.ads.ttclid);
    const repeatedPayment = fixture({ suffix: "OTHER", ref: result.attributionRef, payment: "pi_ABC" });
    assert.equal((await tracking.fetch(signed(repeatedPayment), env)).status, 200);
    assert.equal(db.sql.prepare("SELECT count(*) AS c FROM paid_checkout").get().c, 1);
    assert.equal(calls.filter(c => c.destination === "ga4").length, 1);
  });
});

test("sandbox refuses production origins, live Stripe keys, and Google review requests; missing attribution storage does not stop checkout", async () => {
  const env = environment(database());
  const headers = new Headers(clientHeaders); headers.set("Origin", SANDBOX_ORIGIN);
  const body = { items: [{ id: "peptide-anti-aging-serum", quantity: 1 }], attribution: original };
  const req = (hdr, payload = body) => new Request("https://checkout.example.test", { method: "POST", headers: hdr, body: JSON.stringify(payload) });
  await mockNetwork(async calls => {
    assert.equal((await checkout.fetch(req(clientHeaders), env)).status, 403);
    assert.equal((await checkout.fetch(req(headers), { ...env, STRIPE_SECRET_KEY: "sk_live_fixture" })).status, 403);
    assert.equal((await checkout.fetch(req(headers), { ...env, SANDBOX_ORIGIN: ORIGIN })).status, 403);
    assert.equal((await checkout.fetch(req(headers, { action: "google-reviews", sessionId: "cs_live_ABC" }), env)).status, 403);
    assert.equal(calls.length, 0);
    const response = await checkout.fetch(req(headers), { ...env, ATTRIBUTION_DB: undefined });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).attributionRef, null);
    assert.equal(calls.filter(c => c.destination === "stripe-create").length, 1);
    assert.equal((await tracking.fetch(signed(fixture()), { ...env, ATTRIBUTION_DB: undefined })).status, 503);
  });
});

test("only paid Stripe events with valid signatures and expected mode qualify; delayed payment is tracked once", async () => {
  const db = database(), env = environment(db), ref = await saveAttribution(db, original, clientHeaders, items);
  await mockNetwork(async calls => {
    assert.equal((await tracking.fetch(signed(fixture({ ref }), "wrong-secret"), env)).status, 400);
    assert.equal((await tracking.fetch(signed(fixture({ ref }), SECRET, NOW - 1000), env)).status, 400);
    await tracking.fetch(signed(fixture({ ref, status: "unpaid" })), env);
    await tracking.fetch(signed(fixture({ ref, eventType: "checkout.session.async_payment_failed" })), env);
    await tracking.fetch(signed(fixture({ ref, eventType: "checkout.session.expired" })), env);
    await tracking.fetch(signed(fixture({ ref, live: true })), env);
    assert.equal(calls.length, 0);
    await tracking.fetch(signed(fixture({ ref, eventType: "checkout.session.async_payment_succeeded" })), env);
    assert.equal(calls.length, 3);
    await tracking.fetch(signed(fixture({ ref })), env);
    assert.equal(calls.length, 3);
    const fake = new Request("https://tracking.example.test/collect", { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ event_name: "Purchase", consent: { ads: true } }) });
    assert.equal((await tracking.fetch(fake, env)).status, 400);
    assert.equal(calls.length, 3);
  });
});

test("consent and revocation: no consent sends nothing; analytics-only and ads-only are independently honored", async () => {
  const db = database(), env = environment(db);
  await mockNetwork(async calls => {
    for (const [suffix, consent, expected] of [
      ["NONE", { analytics: false, ads: false }, []],
      ["ANALYTICS", { analytics: true, ads: false }, ["ga4"]],
      ["ADS", { analytics: false, ads: true }, ["meta", "tiktok"]]
    ]) {
      const ref = await saveAttribution(db, { ...original, consent }, clientHeaders, items);
      const before = calls.length;
      await tracking.fetch(signed(fixture({ ref, suffix, payment: "pi_" + suffix })), env);
      assert.deepEqual(calls.slice(before).map(c => c.destination).sort(), expected.sort());
      const row = db.sql.prepare("SELECT * FROM checkout_attribution WHERE reference = ?").get(ref);
      if (!consent.analytics) assert.equal(row.analytics_json, "{}");
      if (!consent.ads) assert.equal(row.ads_json, "{}");
    }
    const ref = await saveAttribution(db, original, clientHeaders, items);
    const headers = new Headers(clientHeaders); headers.set("Origin", SANDBOX_ORIGIN);
    const rev = await checkout.fetch(new Request("https://checkout.example.test", { method: "POST", headers,
      body: JSON.stringify({ action: "attribution-revoke", reference: ref, denyAnalytics: true, denyAds: true }) }), env);
    assert.equal(rev.status, 200);
    const before = calls.length;
    await tracking.fetch(signed(fixture({ ref, suffix: "REVOKED", payment: "pi_REVOKED" })), env);
    await tracking.fetch(signed(fixture({ suffix: "LEGACY", payment: "pi_LEGACY" })), env);
    assert.equal(calls.length, before);
    assert.equal(db.sql.prepare("SELECT state FROM purchase_delivery WHERE session_id='cs_test_REVOKED' AND destination='meta'").get().state, "no_consent");
  });
});

test("ambiguous vendor delivery is recorded and never retried automatically; live communications remain once-only", async () => {
  const db = database(), env = environment(db, true), ref = await saveAttribution(db, original, clientHeaders, items);
  await mockNetwork(async calls => {
    const event = fixture({ ref, live: true });
    assert.equal((await tracking.fetch(signed(event), env)).status, 200);
    assert.equal((await tracking.fetch(signed(event), env)).status, 200);
    assert.equal(calls.length, 4);
    const states = Object.fromEntries(db.sql.prepare("SELECT destination,state FROM purchase_delivery").all().map(r => [r.destination, r.state]));
    assert.deepEqual(states, { ga4: "uncertain", meta: "rejected", tiktok: "rejected", klaviyo: "accepted" });
    assert.equal(calls.find(c => c.destination === "klaviyo").body.data.attributes.unique_id, "cs_live_ABC");
  }, { respond: async d => { if (d === "ga4") throw new Error("ambiguous connection timeout"); if (d === "meta") return Response.json({ events_received: 0 }); if (d === "tiktok") return Response.json({ code: 40001 }); } });
});

test("sandbox without explicit test destination enablement cannot send any vendor or customer event", async () => {
  const db = database(), env = { ...environment(db), SANDBOX_EVENTS: "disabled" }, ref = await saveAttribution(db, original, clientHeaders, items);
  await mockNetwork(async calls => { await tracking.fetch(signed(fixture({ ref })), env); assert.equal(calls.length, 0); });
});

test("sandbox refuses known production ad datasets even if a test code is configured", async () => {
  const db = database(), env = { ...environment(db), META_PIXEL_ID: "2382778145481273\n", TIKTOK_PIXEL_ID: " D8JB7MJC77U2SBB696UG" };
  const ref = await saveAttribution(db, original, clientHeaders, items);
  await mockNetwork(async calls => {
    await tracking.fetch(signed(fixture({ ref })), env);
    assert.deepEqual(calls.map(c => c.destination), ["ga4"]);
    assert.equal(db.sql.prepare("SELECT state FROM purchase_delivery WHERE destination='meta'").get().state, "not_configured");
    assert.equal(db.sql.prepare("SELECT state FROM purchase_delivery WHERE destination='tiktok'").get().state, "not_configured");
  });
});

test("production with n8n as the order-event owner never sends a competing Klaviyo event", async () => {
  const db = database(), env = { ...environment(db, true), KLAVIYO_ORDER_SOURCE: "n8n" };
  const ref = await saveAttribution(db, original, clientHeaders, items);
  await mockNetwork(async calls => {
    const event = fixture({ ref, live: true });
    await tracking.fetch(signed(event), env);
    await tracking.fetch(signed(event), env);
    assert.equal(calls.filter(c => c.destination === "klaviyo").length, 0);
    assert.equal(db.sql.prepare("SELECT state FROM purchase_delivery WHERE destination='klaviyo'").get().state, "external_managed");
  });
});

test("GA4 sandbox ingestion requires the exact isolated test stream and validates first", async () => {
  const db = database();
  const env = { ...environment(db), GA4_MEASUREMENT_ID: " G-GLN97Y0HME\n", GA4_API_SECRET: "fixture\r\n", SANDBOX_GA4_MEASUREMENT_ID: "G-GLN97Y0HME", SANDBOX_GA4_INGEST: "enabled" };
  const ref = await saveAttribution(db, { ...original, consent: { analytics: true, ads: false } }, clientHeaders, items);
  await mockNetwork(async calls => {
    const event = fixture({ ref });
    await tracking.fetch(signed(event), env);
    await tracking.fetch(signed(event), env);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes("/debug/mp/collect"));
      assert.equal(new URL(calls[0].url).searchParams.get("api_secret"), "fixture");
      assert.equal(new URL(calls[0].url).searchParams.get("measurement_id"), "G-GLN97Y0HME");
      assert.equal(calls[0].body.validation_behavior, "ENFORCE_RECOMMENDATIONS");
    assert.ok(calls[1].url.includes("/mp/collect") && !calls[1].url.includes("/debug/"));
    assert.equal(calls[1].body.events[0].params.debug_mode, 1);
    const before = calls.length;
    await tracking.fetch(signed(fixture({ ref, suffix: "WRONG", payment: "pi_WRONG" })), { ...env, GA4_MEASUREMENT_ID: "G-FIXTURE" });
    assert.equal(calls.length, before + 1);
    assert.ok(calls.at(-1).url.includes("/debug/mp/collect"));
      await tracking.fetch(signed(fixture({ ref, suffix: "STANDARD", payment: "pi_STANDARD" })), { ...env, SANDBOX_GA4_STANDARD_REPORT: "enabled" });
      assert.equal(calls.at(-1).body.events[0].params.debug_mode, undefined);
      assert.equal(calls.at(-1).body.events[0].params.engagement_time_msec, 1);
  });
});

test("reconciliation compares independently with Stripe, expires identifiers, and alerts only once for unchanged gaps", async () => {
  const db = database(), env = { ...environment(db, true), STRIPE_READ_KEY: "rk_fixture", TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_CHAT_ID: "fixture" };
  await saveAttribution(db, original, clientHeaders, items, NOW - 8 * 86400);
  await mockNetwork(async calls => {
    const result = await reconcilePurchases(env, NOW);
    assert.equal(result.stripePaid, 1); assert.equal(result.missingWebhook, 1);
    assert.equal(db.sql.prepare("SELECT count(*) AS c FROM checkout_attribution").get().c, 0);
    await reconcilePurchases(env, NOW + 100);
    assert.equal(calls.filter(c => c.destination === "telegram").length, 1);
    assert.ok(!calls.some(c => ["ga4", "meta", "tiktok", "klaviyo"].includes(c.destination)));
  }, { respond: async d => d === "stripe-list" ? Response.json({ data: [fixture({ live: true }).data.object], has_more: false }) : undefined });
});

test("checkout's production-only cron reuses its existing Stripe connection and alerts only on changed exceptions", async () => {
  const db = database(), env = { ...environment(db, true), STRIPE_SECRET_KEY: "sk_live_fixture", TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_CHAT_ID: "fixture" };
  await mockNetwork(async calls => {
    const tasks = [];
    const ctx = { waitUntil(pending) { tasks.push(pending); } };
    await checkout.scheduled({}, { ...env, STRIPE_MODE: "test" }, ctx);
    assert.equal(tasks.length, 0);
    await checkout.scheduled({}, env, ctx); await tasks.at(-1);
    await checkout.scheduled({}, env, ctx); await tasks.at(-1);
    assert.equal(calls.filter(c => c.destination === "stripe-list").length, 2);
    assert.equal(calls.filter(c => c.destination === "telegram").length, 1);
    assert.equal(calls.filter(c => c.destination === "stripe-create").length, 0);
  }, { respond: async d => d === "stripe-list" ? Response.json({ data: [fixture({ live: true }).data.object], has_more: false }) : undefined });
});

function browser({ page = "product", consent, query = "?utm_source=instagram&fbclid=original-click&ttclid=tiktok-click", existing = {} } = {}) {
  const storage = new Map(Object.entries(existing)), calls = [], scripts = [], listeners = {};
  if (consent) storage.set("elira_consent", JSON.stringify({ ...consent, v: 1 }));
  const window = { ELIRA_TRACKING: { GA4_MEASUREMENT_ID: "G-FIXTURE", TRACKING_ENDPOINT: "https://tracking.example.test", fire: {} },
    gtag(...args) { calls.push(["gtag", ...args]); if (args[0] === "get") args[3](args[2] === "client_id" ? original.analytics.client_id : original.analytics.session_id); } };
  const context = { window, location: { hostname: "eliraliving.com", origin: ORIGIN, pathname: "/fi/" + page + ".html", search: query },
    document: { cookie: `_ga=GA1.1.${original.analytics.client_id}; _fbp=${original.ads.fbp}; _ttp=ttp-original`,
      createElement: () => ({}), head: { appendChild: s => scripts.push(s) }, body: { getAttribute: () => page }, addEventListener: (name, fn) => { listeners[name] = fn; } },
    localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    crypto, URLSearchParams, setTimeout, console, fetch: (...args) => { calls.push(["fetch", ...args]); return Promise.resolve(new Response(null, { status: 200 })); } };
  vm.runInNewContext(browserSource, context); listeners.DOMContentLoaded();
  return { window, storage, calls, scripts };
}

test("browser: no consent means no acquisition identifiers; consented checkout captures original identifiers; success page never reports a purchase", async () => {
  const rejected = browser();
  const no = await rejected.window.EliraAnalytics.checkoutAttribution();
  assert.equal(no.consent.analytics, false); assert.equal(no.consent.ads, false);
  assert.equal(Object.keys(no.ads).length, 0); assert.equal(Object.keys(no.analytics).length, 0);
  assert.equal(rejected.storage.has("elira_checkout_attribution"), false);
  rejected.window.EliraAnalytics.beginCheckout([], 10); assert.ok(!rejected.calls.some(c => c[0] === "fetch"));
  const allowed = browser({ consent: { analytics: true, ads: true } });
  const ctx = await allowed.window.EliraAnalytics.checkoutAttribution();
  assert.equal(ctx.analytics.client_id, original.analytics.client_id); assert.equal(ctx.analytics.session_id, original.analytics.session_id);
  assert.equal(ctx.ads.ttclid, "tiktok-click"); assert.ok(ctx.ads.fbc.endsWith(".original-click"));
  allowed.window.EliraAnalytics.rememberAttribution("fixture-ref", ctx);
  allowed.window.EliraConsent.update({ analytics: false, ads: false });
  assert.ok(allowed.calls.some(c => c[0] === "fetch" && JSON.parse(c[2].body).action === "attribution-revoke"));
  const sameBrowser = browser({ page: "success", consent: { analytics: true, ads: true }, existing: { elira_pending: JSON.stringify({ items: [{ item_id: "EL-SC-PEP-30" }], value: 29.99 }) } });
  const otherBrowser = browser({ page: "success", consent: { analytics: true, ads: true }, query: "?session_id=cs_test_ABC" });
  for (const b of [sameBrowser, otherBrowser]) {
    b.window.EliraAnalytics.purchase("cs_test_ABC", [], 29.99);
    assert.ok(!b.calls.some(c => JSON.stringify(c).includes('"purchase"') || JSON.stringify(c).includes('"Purchase"')));
    assert.ok(!b.storage.has("elira_pending"));
  }
});
