import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const { default: checkoutWorker } = await import("../checkout-worker/worker.js");
const clientSource = await readFile(new URL("../assets/js/google-reviews.js", import.meta.url), "utf8");
const sessionId = "cs_live_FixtureOnly";
const stripeSession = {
  id: sessionId,
  created: Date.parse("2026-11-27T18:00:00Z") / 1000,
  status: "complete",
  payment_status: "paid",
  customer_details: { email: "fixture@example.test", address: { country: "FI" } },
};

function workerWith(mockFetch) {
  return { async fetch(request, env) {
    const originalFetch = globalThis.fetch;
    try { globalThis.fetch = mockFetch; return await checkoutWorker.fetch(request, env); }
    finally { globalThis.fetch = originalFetch; }
  } };
}

function request(id = sessionId, origin = "https://www.eliraliving.com") {
  return new Request("https://checkout.example.test", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "google-reviews", sessionId: id }),
  });
}

test("paid order uses its shipping country, never its billing country", async () => {
  for (const shape of [
    { shipping_details: { address: { country: "CZ" } } },
    { collected_information: { shipping_details: { address: { country: "CZ" } } } },
  ]) {
    const worker = workerWith(async () => Response.json({ ...stripeSession, ...shape }));
    const response = await worker.fetch(request(), {});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), {
      orderId: sessionId, email: "fixture@example.test", deliveryCountry: "CZ", estimatedDeliveryDate: "2026-12-08",
    });
  }
});

test("no survey data for unpaid orders, missing shipping country, or invalid origin", async () => {
  const unpaid = workerWith(async () => Response.json({ ...stripeSession, payment_status: "unpaid" }));
  assert.equal((await unpaid.fetch(request(), {})).status, 404);
  const noShipping = workerWith(async () => Response.json(stripeSession));
  assert.equal((await noShipping.fetch(request(), {})).status, 422);
  assert.equal((await noShipping.fetch(request("invalid"), {})).status, 400);
  assert.equal((await noShipping.fetch(request(sessionId, "https://example.test"), {})).status, 403);
});

test("client loads Google only after validated order data and suppresses repeat render in the same tab", async () => {
  const stored = new Map();
  const seen = [];
  let fetches = 0;
  const window = { gapi: { load: (_, run) => run(), surveyoptin: { render: body => seen.push(body) } } };
  const context = {
    URLSearchParams, location: { search: "" }, window,
    sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    document: { createElement: () => ({}), head: { appendChild: () => window.renderOptIn() } },
    fetch: async () => {
      fetches++;
      return Response.json({ orderId: sessionId, email: "fixture@example.test", deliveryCountry: "CZ", estimatedDeliveryDate: "2026-12-08" });
    },
  };
  vm.runInNewContext(clientSource, context);
  assert.equal(fetches, 0);
  context.location.search = "?session_id=" + sessionId;
  await vm.runInNewContext(clientSource, context);
  // The snippet is an IIFE that starts, but does not return, its fetch chain.
  await new Promise(resolve => setImmediate(resolve));
  vm.runInNewContext(clientSource, context);
  assert.equal(fetches, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].merchant_id, 5916341725);
  assert.equal(seen[0].delivery_country, "CZ");
});
