/* =========================================================================
   ELIRA LIVING — Analytics layer.
   • Pushes GA4 e-commerce events to dataLayer (for GTM).
   • Fires GA4 + Meta Pixel + TikTok Pixel + Google Ads DIRECTLY when each
     platform's `fire` mode is "direct" (works without GTM tag config).
   • Mirrors consented non-purchase events to Meta CAPI.
   • Purchases are emitted only by the signed Stripe payment webhook.
   • GDPR: Consent Mode v2 default DENIED. Meta/TikTok load only after ads
     consent. Call EliraConsent.update({analytics:true, ads:true}) from a CMP.
     On localhost (DEBUG) consent is auto-granted for testing.
   ========================================================================= */
(function () {
  "use strict";
  const CFG = window.ELIRA_TRACKING || {};
  const CAT = window.CATALOG, C = window.CONTENT, LANG = window.LANG || "en";
  const CUR = CFG.currency || "EUR";
  const FIRE = CFG.fire || {};
  const KLAVIYO = CFG.KLAVIYO || null;
  const DEBUG = (CFG.DEBUG === null || CFG.DEBUG === undefined)
    ? /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) : !!CFG.DEBUG;

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = window.gtag || gtag;
  const dl = (o) => window.dataLayer.push(o);
  const log = (...a) => { if (DEBUG) console.log("%c[Elira Analytics]", "color:#C8A24E;font-weight:bold", ...a); };
  const uuid = () => (crypto && crypto.randomUUID) ? crypto.randomUUID()
    : "xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx".replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
  const cookie = (n) => { const m = document.cookie.match("(^|;)\\s*" + n + "\\s*=\\s*([^;]+)"); return m ? m.pop() : ""; };
  const gaClientId = () => { const m = cookie("_ga"); return m ? m.split(".").slice(-2).join(".") : ""; };
  let consentState = { analytics: false, ads: false };
  const ATTRIBUTION_KEY = "elira_checkout_attribution";
  const REF_KEY = "elira_pending_attribution_refs";
  const WEEK = 7 * 86400 * 1000;
  function stored(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } }
  function store(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} }
  function clear(key) { try { localStorage.removeItem(key); } catch {} }
  function captureCampaign() {
    if (!consentState.analytics && !consentState.ads) { clear(ATTRIBUTION_KEY); return {}; }
    let prior = stored(ATTRIBUTION_KEY, {});
    if (!prior.ts || Date.now() - prior.ts > WEEK) prior = {};
    const search = new URLSearchParams(location.search);
    const campaign = { ...(prior.campaign || {}) };
    const click = consentState.ads ? { ...(prior.click || {}) } : {};
    for (const k of ["source", "medium", "campaign", "id"]) {
      const value = search.get("utm_" + k);
      if (value && /^[A-Za-z0-9 _.-]{1,100}$/.test(value)) campaign[k] = value;
    }
    if (consentState.ads) {
      for (const k of ["fbclid", "ttclid", "gclid", "gbraid", "wbraid"]) {
        const value = search.get(k);
        if (value && /^[A-Za-z0-9._~-]{1,200}$/.test(value)) { click[k] = value; if (k === "fbclid") click.fbclid_at = Date.now(); }
      }
    }
    const value = { ts: prior.ts || Date.now(), campaign, click, url: prior.url || location.origin + location.pathname };
    store(ATTRIBUTION_KEY, value);
    return value;
  }
  function gaField(field) {
    return new Promise(resolve => {
      let done = false;
      const finish = value => { if (!done) { done = true; resolve(value || ""); } };
      setTimeout(() => finish(""), 350);
      try { if (CFG.GA4_MEASUREMENT_ID) window.gtag("get", CFG.GA4_MEASUREMENT_ID, field, finish); else finish(""); }
      catch { finish(""); }
    });
  }
  async function checkoutAttribution() {
    const campaign = captureCampaign();
    let client = "", session = "";
    if (consentState.analytics) [client, session] = await Promise.all([gaField("client_id"), gaField("session_id")]);
    const analytics = consentState.analytics, ads = consentState.ads;
    const click = ads ? campaign.click || {} : {};
    const fbc = ads ? (cookie("_fbc") || (click.fbclid && click.fbclid_at ? `fb.1.${click.fbclid_at}.${click.fbclid}` : "")) : "";
    return { consent: { analytics, ads }, analytics: analytics ? { client_id: String(client || gaClientId()), session_id: String(session || "") } : {},
      ads: ads ? { fbp: cookie("_fbp"), fbc, ttp: cookie("_ttp"), ttclid: click.ttclid, gclid: click.gclid, gbraid: click.gbraid, wbraid: click.wbraid } : {},
      campaign: (analytics || ads) ? campaign.campaign : {}, url: (analytics || ads) ? campaign.url : undefined };
  }
  function rememberAttribution(reference, original) {
    if (!reference || (!original?.consent?.analytics && !original?.consent?.ads)) return;
    const refs = stored(REF_KEY, []).filter(r => Date.now() - r.ts < WEEK);
    refs.push({ reference, ts: Date.now() }); store(REF_KEY, refs.slice(-20));
    if ((original.consent.analytics && !consentState.analytics) || (original.consent.ads && !consentState.ads)) revokePending(consentState);
  }
  function revokePending(state) {
    if (state.analytics && state.ads) return;
    const refs = stored(REF_KEY, []).filter(r => Date.now() - r.ts < WEEK);
    for (const r of refs) {
      try { fetch(CFG.CHECKOUT_ENDPOINT || "https://elira-checkout.elira-living.workers.dev", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "attribution-revoke", reference: r.reference, denyAnalytics: !state.analytics, denyAds: !state.ads }), keepalive: true }).catch(() => {}); } catch {}
    }
    // Keep opaque references for any remaining grant, to permit later revocation.
    if (!state.analytics && !state.ads) clear(REF_KEY);
  }
  const loadScript = (src, cb) => { const s = document.createElement("script"); s.async = true; s.src = src; if (cb) s.onload = cb; document.head.appendChild(s); return s; };

  /* ---- platform loaders (idempotent) ---------------------------------- */
  const loaded = { googleScript: false, ga4: false, ads: false, meta: false, tiktok: false, klaviyo: false };

  function loadGoogle() {
    const id = CFG.GA4_MEASUREMENT_ID, ads = CFG.GOOGLE_ADS_ID;
    if (FIRE.ga4 !== "direct" && FIRE.googleAds !== "direct") return;
    if (!id && !ads) return;
    if (!consentState.analytics && !consentState.ads) return;
    if (!loaded.googleScript) { loaded.googleScript = true; loadScript("https://www.googletagmanager.com/gtag/js?id=" + (id || ads)); gtag("js", new Date()); }
    if (!loaded.ga4 && consentState.analytics && id && FIRE.ga4 === "direct") { loaded.ga4 = true; gtag("config", id); }
    if (!loaded.ads && consentState.ads && ads && FIRE.googleAds === "direct") { loaded.ads = true; gtag("config", ads); }
    log("Google tag loaded", id, ads);
  }
  function loadMeta() {
    if (loaded.meta || FIRE.meta !== "direct" || !CFG.META_PIXEL_ID) return;
    loaded.meta = true;
    !function (f, b, e, v, n, t, s) { if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) }; if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = "2.0"; n.queue = []; t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s) }(window, document, "script", "https://connect.facebook.net/en_US/fbevents.js");
    window.fbq("init", CFG.META_PIXEL_ID);
    window.fbq("track", "PageView");
    log("Meta Pixel loaded", CFG.META_PIXEL_ID);
  }
  function loadTikTok() {
    if (loaded.tiktok || FIRE.tiktok !== "direct" || !CFG.TIKTOK_PIXEL_ID) return;
    loaded.tiktok = true;
    !function (w, d, t) { w.TiktokAnalyticsObject = t; var ttq = w[t] = w[t] || []; ttq.methods = ["page", "track", "identify", "instances", "debug", "on", "off", "once", "ready", "alias", "group", "enableCookie", "disableCookie", "holdConsent", "revokeConsent", "grantConsent"]; ttq.setAndDefer = function (t, e) { t[e] = function () { t.push([e].concat(Array.prototype.slice.call(arguments, 0))) } }; for (var i = 0; i < ttq.methods.length; i++) ttq.setAndDefer(ttq, ttq.methods[i]); ttq.instance = function (t) { for (var e = ttq._i[t] || [], n = 0; n < ttq.methods.length; n++) ttq.setAndDefer(e, ttq.methods[n]); return e }; ttq.load = function (e, n) { var r = "https://analytics.tiktok.com/i18n/pixel/events.js", o = n && n.partner; ttq._i = ttq._i || {}; ttq._i[e] = []; ttq._i[e]._u = r; ttq._t = ttq._t || {}; ttq._t[e] = +new Date; ttq._o = ttq._o || {}; ttq._o[e] = n || {}; n = document.createElement("script"); n.type = "text/javascript"; n.async = !0; n.src = r + "?sdkid=" + e + "&lib=" + t; e = document.getElementsByTagName("script")[0]; e.parentNode.insertBefore(n, e) }; ttq.load(CFG.TIKTOK_PIXEL_ID); ttq.page(); }(window, document, "ttq");
    log("TikTok Pixel loaded", CFG.TIKTOK_PIXEL_ID);
  }
  function loadAdPixels() { loadMeta(); loadTikTok(); }
  // Klaviyo onsite tracking (cookie-based → consent-gated). Enables anonymous
  // "Started Checkout" + later identity-stitching for the abandoned-cart flow.
  function loadKlaviyo() {
    if (loaded.klaviyo || !KLAVIYO || !KLAVIYO.SITE_ID) return;
    loaded.klaviyo = true;
    window.klaviyo = window.klaviyo || [];
    loadScript("https://static.klaviyo.com/onsite/js/klaviyo.js?company_id=" + encodeURIComponent(KLAVIYO.SITE_ID));
    log("Klaviyo onsite loaded", KLAVIYO.SITE_ID);
  }

  /* ---- Consent Mode v2 ------------------------------------------------- */
  const CONSENT_VERSION = 1;
  const Consent = {
    update(state, persist) {
      const s = state || {};
      consentState = { analytics: s.analytics === true, ads: s.ads === true };
      gtag("consent", "update", {
        analytics_storage: s.analytics ? "granted" : "denied",
        ad_storage: s.ads ? "granted" : "denied",
        ad_user_data: s.ads ? "granted" : "denied",
        ad_personalization: s.ads ? "granted" : "denied"
      });
      if (persist !== false) { try { localStorage.setItem("elira_consent", JSON.stringify({ analytics: !!s.analytics, ads: !!s.ads, v: CONSENT_VERSION, ts: Date.now() })); } catch (e) {} }
      if (s.analytics || s.ads) loadGoogle();
      if (s.ads) loadAdPixels();
      if (window.fbq) window.fbq("consent", s.ads ? "grant" : "revoke");
      if (window.ttq && typeof window.ttq[s.ads ? "grantConsent" : "revokeConsent"] === "function") window.ttq[s.ads ? "grantConsent" : "revokeConsent"]();
      captureCampaign();
      if (persist !== false) revokePending(consentState);
      if (s.analytics || s.ads) loadKlaviyo();
      log("consent updated", s, persist === false ? "(not persisted)" : "");
    },
    saved() { try { const s = JSON.parse(localStorage.getItem("elira_consent")); return (s && s.v === CONSENT_VERSION) ? s : null; } catch (e) { return null; } },
    load() {
      const s = this.saved(); if (s) this.update(s, false);
    },
    open() { /* replaced by the consent banner once loaded */ }
  };
  window.EliraConsent = Consent;

  /* ---- item helpers --------------------------------------------------- */
  const product = (id) => CAT ? CAT.getProduct(id) : null;
  const pname = (id) => (C && C.products[id] && C.products[id].name) || id;
  const pimg = (id) => {
    const localized = CAT && CAT.productImage ? CAT.productImage(id, LANG) : "";
    if (localized) return localized;
    const p = product(id);
    return p && p.image ? p.image : "";
  };
  const catLabel = (p) => (C && C.ui["cat." + p.category]) || p.category;
  function item(id, qty) {
    const p = product(id); if (!p) return { item_id: id, quantity: qty || 1 };
    return { item_id: p.sku || p.id, item_name: pname(id), item_category: catLabel(p), price: +(p.price / 100).toFixed(2), quantity: qty || 1 };
  }
  const valueOf = (items) => +items.reduce((n, i) => n + (i.price || 0) * (i.quantity || 1), 0).toFixed(2);
  const contentIds = (items) => items.map(i => i.item_id);
  const metaContents = (items) => items.map(i => ({ id: i.item_id, quantity: i.quantity, item_price: i.price }));
  const ttContents = (items) => items.map(i => ({ content_id: i.item_id, content_name: i.item_name, quantity: i.quantity, price: i.price }));

  /* ---- platform fire -------------------------------------------------- */
  function fireGA4(name, value, items, txid) {
    if (!consentState.analytics || FIRE.ga4 !== "direct" || !window.gtag || !CFG.GA4_MEASUREMENT_ID) return;
    const params = { currency: CUR, value: value, items: items, send_to: CFG.GA4_MEASUREMENT_ID };
    if (txid) params.transaction_id = txid;
    window.gtag("event", name, params);
  }
  function fireMeta(metaName, value, items, eventId) {
    if (!consentState.ads || FIRE.meta !== "direct" || !window.fbq) return;
    window.fbq("track", metaName, { value: value, currency: CUR, content_type: "product", content_ids: contentIds(items), contents: metaContents(items), content_name: items.map(i => i.item_name).join(", ") }, { eventID: eventId });
  }
  function fireTikTok(ttName, value, items) {
    if (!consentState.ads || FIRE.tiktok !== "direct" || !window.ttq) return;
    window.ttq.track(ttName, { value: value, currency: CUR, content_type: "product", contents: ttContents(items) });
  }
  /* ---- dataLayer (GTM) ------------------------------------------------- */
  function ecom(event, items, value, extra) {
    if (!consentState.analytics && !consentState.ads) return null;
    dl({ ecommerce: null });
    const eid = (extra && extra.event_id) || uuid();
    dl({ event, ecommerce: Object.assign({ currency: CUR, value, items }, extra || {}), event_id: eid });
    log(event, { value, items, event_id: eid });
    return eid;
  }

  /* ---- server mirror (Meta CAPI + GA4 MP via Worker) ----------------- */
  function server(name, eventId, value, items, extra) {
    if (!consentState.ads || !CFG.TRACKING_ENDPOINT || name === "Purchase") return;
    const body = Object.assign({
      event_name: name, event_id: eventId, event_time: Math.floor(Date.now() / 1000),
      event_source_url: location.origin + location.pathname, currency: CUR, value,
      contents: metaContents(items), content_ids: contentIds(items), content_name: items.map(i => i.item_name).join(", "),
      consent: { ads: true }, fbp: cookie("_fbp"), fbc: cookie("_fbc"), language: LANG
    }, extra || {});
    try { fetch(CFG.TRACKING_ENDPOINT.replace(/\/$/, "") + "/collect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true }).then(() => log("→ server", name)).catch(() => {}); } catch (e) {}
  }

  const NAMES = {
    view_item: { meta: "ViewContent", tt: "ViewContent" },
    add_to_cart: { meta: "AddToCart", tt: "AddToCart" },
    begin_checkout: { meta: "InitiateCheckout", tt: "InitiateCheckout" },
    purchase: { meta: "Purchase", tt: "CompletePayment" }
  };

  function track(ga4Event, items, value, extra) {
    if (ga4Event === "purchase" || (!consentState.analytics && !consentState.ads)) return null;
    const eid = ecom(ga4Event, items, value, extra);
    const txid = extra && extra.transaction_id;
    fireGA4(ga4Event, value, items, txid);
    fireMeta(NAMES[ga4Event].meta, value, items, eid);
    fireTikTok(NAMES[ga4Event].tt, value, items);
    server(NAMES[ga4Event].meta, eid, value, items, txid ? { transaction_id: txid } : null);
    return eid;
  }

  /* ---- Klaviyo "Started Checkout" (abandoned-cart trigger) ------------ */
  function klaviyoCartProps(cartItems, valueCents) {
    const origin = location.origin, v = +(valueCents / 100).toFixed(2);
    const items = (cartItems || []).map(i => {
      const image = pimg(i.id);
      return {
        product_name: i.name || pname(i.id),
        quantity: i.qty || 1,
        price: ((i.unitPrice || 0) / 100).toFixed(2),
        url: origin + "/" + LANG + "/products/" + i.id + ".html",
        image_url: image ? origin + image : ""
      };
    });
    return { "$value": v, value: v, CheckoutURL: origin + "/" + LANG + "/cart.html", ItemNames: items.map(i => i.product_name), items: items };
  }
  function klaviyoTrack(metric, props, email, name) {
    if (!KLAVIYO || !KLAVIYO.SITE_ID) return;
    // Onsite (anonymous, cookie-stitched) — fires only if consent loaded klaviyo.js
    if (window.klaviyo && typeof window.klaviyo.push === "function") {
      if (email) { const id = { "$email": email }; if (name) id["$first_name"] = name; window.klaviyo.push(["identify", id]); }
      window.klaviyo.push(["track", metric, props]);
    }
    // With a volunteered email, also send via the public client API so the event
    // reliably attaches to that profile (works even without cookie consent).
    if (email) {
      const profileAttrs = name ? { email: email, first_name: name } : { email: email };
      const body = { data: { type: "event", attributes: {
        metric: { data: { type: "metric", attributes: { name: metric } } },
        profile: { data: { type: "profile", attributes: profileAttrs } },
        value: props.value, properties: props
      } } };
      try {
        fetch("https://a.klaviyo.com/client/events/?company_id=" + encodeURIComponent(KLAVIYO.SITE_ID), {
          method: "POST", headers: { "Content-Type": "application/json", revision: KLAVIYO.REVISION || "2025-01-15" },
          body: JSON.stringify(body), keepalive: true
        }).catch(() => {});
      } catch (e) {}
    }
    log("Klaviyo", metric, email ? "(email)" : "(onsite)");
  }

  /* ---- extra GA4 funnel + engagement events (dataLayer + direct GA4) --- */
  function ecomFire(name, items, value) {
    if (!consentState.analytics) return;
    ecom(name, items, value);
    fireGA4(name, value, items);
  }
  function ga4List(name, items, listName) {
    if (!consentState.analytics) return;
    dl({ ecommerce: null });
    dl({ event: name, ecommerce: { item_list_name: listName, items } });
    if (FIRE.ga4 === "direct" && window.gtag && CFG.GA4_MEASUREMENT_ID)
      window.gtag("event", name, { item_list_name: listName, items, send_to: CFG.GA4_MEASUREMENT_ID });
    log(name, listName, items.length + " items");
  }

  /* ---- public API ----------------------------------------------------- */
  const A = {
    viewItem(id) { const it = [item(id, 1)]; track("view_item", it, valueOf(it)); },
    // mid-funnel GA4 ecommerce — completes the view→list→cart→checkout→purchase funnel
    viewItemList(ids, listName) { const items = (ids || []).map((id, i) => Object.assign(item(id, 1), { index: i, item_list_name: listName })); if (items.length) ga4List("view_item_list", items, listName); },
    selectItem(id, listName) { const it = [Object.assign(item(id, 1), { item_list_name: listName })]; ga4List("select_item", it, listName); },
    viewCart(lines) { const items = (lines || []).map(l => item(l.id, l.qty || 1)); ecomFire("view_cart", items, valueOf(items)); },
    removeFromCart(id, qty) { const it = [item(id, qty || 1)]; ecomFire("remove_from_cart", it, valueOf(it)); },
    // newsletter / lead — GA4 sign_up + Meta Lead + TikTok SubmitForm for ad optimisation
    signUp(method) {
      const m = method || "newsletter";
      if (consentState.analytics && FIRE.ga4 === "direct" && window.gtag && CFG.GA4_MEASUREMENT_ID) window.gtag("event", "sign_up", { method: m, send_to: CFG.GA4_MEASUREMENT_ID });
      if (consentState.analytics || consentState.ads) dl({ event: "sign_up", method: m });
      if (consentState.ads && FIRE.meta === "direct" && window.fbq) window.fbq("track", "Lead", { content_name: m });
      if (consentState.ads && FIRE.tiktok === "direct" && window.ttq) window.ttq.track("SubmitForm", {});
      log("sign_up", m);
    },
    addToCart(id, qty) { const it = [item(id, qty || 1)]; track("add_to_cart", it, valueOf(it)); },
    beginCheckout(items, value) {
      track("begin_checkout", items, value);
    },
    // Klaviyo abandoned-cart trigger. cartItems = raw cart lines; valueCents = total in cents.
    startedCheckout(cartItems, valueCents, email, name) { try { klaviyoTrack("Started Checkout", klaviyoCartProps(cartItems, valueCents), email || "", name || ""); } catch (e) {} },
    identifyEmail(email, name) { try { if (email && window.klaviyo && typeof window.klaviyo.push === "function") { const id = { "$email": email }; if (name) id["$first_name"] = name; window.klaviyo.push(["identify", id]); } } catch (e) {} },
    checkoutAttribution, rememberAttribution,
    purchase() { /* Payment confirmation belongs to the Stripe webhook. */ }
  };
  window.EliraAnalytics = A;

  /* ---- auto-fire per page --------------------------------------------- */
  document.addEventListener("DOMContentLoaded", () => {
    Consent.load();
    if (window.ELIRA_PAGE && window.ELIRA_PAGE.type === "product") A.viewItem(window.ELIRA_PAGE.id);
    if (document.body.getAttribute("data-page") === "success") {
      clear("elira_pending"); // Remove obsolete legacy snapshots without reporting a purchase.
    }
  });

  log("loaded · DEBUG=" + DEBUG + " · GTM=" + (CFG.GTM_ID || "(off)") + " · fire=" + JSON.stringify(FIRE) + " · server=" + (CFG.TRACKING_ENDPOINT || "(off)"));
})();
