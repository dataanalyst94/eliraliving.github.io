const DAY = 86400;
const PROBLEMS = ["missing_context", "missing_identity", "not_configured", "rejected", "uncertain", "sending"];

export async function reconcilePurchases(env, now = Math.floor(Date.now() / 1000)) {
  const db = env.ATTRIBUTION_DB;
  if (!db) throw new Error("Attribution database not configured");
  // Delete browser identifiers and original cart context once no longer needed.
  await db.prepare("DELETE FROM checkout_attribution WHERE expires_at <= ?").bind(now).run();
  const since = Math.max(now - 30 * DAY, Number(env.ATTRIBUTION_ROLLOUT_AT) || now - 30 * DAY);
  const rows = (await db.prepare("SELECT session_id FROM paid_checkout WHERE confirmed_at >= ?").bind(since).all()).results;
  const seen = new Set(rows.map(row => row.session_id));
  const missing = [];
  let stripeCount = null;
  let stripeStatus = "not_configured";
  // Reuse the Checkout Worker's existing Stripe connection strictly for GETs.
  // No second copy of the payment credential or extra Stripe access is needed.
  const stripeKey = env.STRIPE_READ_KEY?.trim() || (/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY?.trim() || "") ? env.STRIPE_SECRET_KEY.trim() : "");
  if (stripeKey && env.STRIPE_MODE !== "test") {
    stripeCount = 0;
    stripeStatus = "checked";
    let cursor;
    try {
      for (let page = 0; page < 20; page++) {
        const params = new URLSearchParams({ limit: "100", "created[gte]": String(since) });
        if (cursor) params.set("starting_after", cursor);
        const response = await fetch(`https://api.stripe.com/v1/checkout/sessions?${params}`, { headers: { Authorization: `Bearer ${stripeKey}` }, signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error("Stripe reconciliation unavailable");
        const batch = await response.json();
        if (!Array.isArray(batch.data)) throw new Error("Invalid Stripe response");
        for (const s of batch.data) {
          if (!s.livemode || s.mode !== "payment" || s.status !== "complete" || s.payment_status !== "paid") continue;
          stripeCount++;
          if (!seen.has(s.id)) missing.push(s.id);
        }
        if (!batch.has_more) break;
        cursor = batch.data.at(-1)?.id;
        if (!cursor || page === 19) throw new Error("Stripe reconciliation truncated");
      }
    } catch { stripeStatus = "unavailable"; stripeCount = null; missing.length = 0; }
  }
  // Consent refusals are expected and not reported as a delivery failure.
  const problems = (await db.prepare(`SELECT d.session_id, d.destination, d.state FROM purchase_delivery d
    JOIN paid_checkout p ON p.session_id = d.session_id
    WHERE p.confirmed_at >= ? AND d.state IN (${PROBLEMS.map(() => "?").join(",")})`)
    .bind(since, ...PROBLEMS).all()).results.filter(r => r.destination !== "klaviyo" || r.state !== "not_configured");
  const unresolved = stripeStatus !== "checked" || missing.length > 0 || problems.length > 0;
  const signature = JSON.stringify([stripeStatus, missing.sort(), problems.map(p => `${p.session_id}:${p.destination}:${p.state}`).sort()]);
  const last = await db.prepare("SELECT signature FROM reconciliation_state WHERE name = 'daily'").first();
  const result = { stripeStatus, stripePaid: stripeCount, ledgerPaid: rows.length, missingWebhook: missing.length,
    deliveryProblems: problems.length, unresolved };
  console.log("Purchase reconciliation", result);
  // No repeated all-clear notifications. Send only a new/changed exception.
  if (unresolved && signature !== last?.signature && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.STRIPE_MODE !== "test") {
    const counts = {};
    for (const p of problems) counts[`${p.destination} (${p.state})`] = (counts[`${p.destination} (${p.state})`] || 0) + 1;
    const lines = ["ELIRA TRACKING CHECK", `Stripe check: ${stripeStatus}`, `Stripe paid: ${stripeCount ?? "not verified"}`,
      `Paid webhook records: ${rows.length}`, `Missing webhook records: ${missing.length}`,
      ...Object.entries(counts).map(([key, count]) => `${key}: ${count}`), "Consent declines are excluded. No purchases were replayed."];
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: lines.join("\n") }), signal: AbortSignal.timeout(8000)
    });
    if (!response.ok || !(await response.json()).ok) throw new Error("Tracking reconciliation notification failed");
  }
  if (!unresolved || (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)) {
    await db.prepare("INSERT INTO reconciliation_state (name, signature) VALUES ('daily', ?) ON CONFLICT(name) DO UPDATE SET signature = excluded.signature").bind(signature).run();
  }
  return result;
}
