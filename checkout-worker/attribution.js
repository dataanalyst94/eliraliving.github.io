const TTL_SECONDS = 7 * 24 * 60 * 60;
const ID = /^[A-Za-z0-9._~-]{1,200}$/;
const GA_CLIENT = /^\d{1,25}\.\d{1,25}$/;
const SESSION = /^\d{1,16}$/;
const REF = /^[0-9a-f-]{36}$/i;

function limited(value, max = 120) {
  return typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}
function identifier(value, pattern = ID) {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}
function storefrontUrl(value) {
  try {
    const url = new URL(value);
    if (!["https://eliraliving.com", "https://www.eliraliving.com"].includes(url.origin)) return undefined;
    // Only the path, never a customer-supplied query string or fragment.
    if (!/^\/[A-Za-z0-9/._-]{0,250}$/.test(url.pathname)) return undefined;
    return url.origin + url.pathname;
  } catch { return undefined; }
}

export function sanitizeAttribution(raw, headers, now) {
  const consent = raw?.consent || {};
  const analytics = consent.analytics === true;
  const ads = consent.ads === true;
  const a = raw?.analytics || {};
  const m = raw?.ads || {};
  const sessionId = analytics ? identifier(a.session_id, SESSION) : undefined;
  const campaign = {};
  // Campaign values are used for internal reporting, not to override GA session attribution.
  if (analytics || ads) for (const name of ["source", "medium", "campaign", "id"]) {
    const value = limited(raw?.campaign?.[name], 100);
    if (value && /^[A-Za-z0-9 _.-]+$/.test(value) && !/@/.test(value)) campaign[name] = value;
  }
  return {
    analytics, ads,
    analyticsData: analytics ? { client_id: identifier(a.client_id, GA_CLIENT), session_id: sessionId, captured_at: now, campaign } : {},
    adsData: ads ? {
      fbp: identifier(m.fbp), fbc: identifier(m.fbc), ttp: identifier(m.ttp), ttclid: identifier(m.ttclid),
      gclid: identifier(m.gclid), gbraid: identifier(m.gbraid), wbraid: identifier(m.wbraid),
      user_agent: limited(headers.get("user-agent"), 512),
      ip: identifier(headers.get("cf-connecting-ip"), /^[0-9a-fA-F:.]{3,45}$/),
      url: storefrontUrl(raw?.url), campaign
    } : {}
  };
}

export async function saveAttribution(db, raw, headers, items, now = Math.floor(Date.now() / 1000)) {
  if (!db) return null;
  const context = sanitizeAttribution(raw, headers, now);
  const reference = crypto.randomUUID();
  await db.prepare(`INSERT INTO checkout_attribution
    (reference, created_at, expires_at, consent_analytics, consent_ads, analytics_json, ads_json, items_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(reference, now, now + TTL_SECONDS, Number(context.analytics), Number(context.ads),
      JSON.stringify(context.analyticsData), JSON.stringify(context.adsData), JSON.stringify(items)).run();
  return reference;
}

export async function revokeAttribution(db, reference, denyAnalytics, denyAds) {
  if (!db || typeof reference !== "string" || !REF.test(reference)) return;
  // A revocation can only reduce an existing grant, never introduce or restore one.
  await db.prepare(`UPDATE checkout_attribution SET
    consent_analytics = CASE WHEN ? THEN 0 ELSE consent_analytics END,
    analytics_json = CASE WHEN ? THEN '{}' ELSE analytics_json END,
    consent_ads = CASE WHEN ? THEN 0 ELSE consent_ads END,
    ads_json = CASE WHEN ? THEN '{}' ELSE ads_json END WHERE reference = ?`)
    .bind(Number(denyAnalytics), Number(denyAnalytics), Number(denyAds), Number(denyAds), reference).run();
}
