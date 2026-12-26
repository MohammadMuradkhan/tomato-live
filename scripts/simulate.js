"use strict";

const crypto = require("node:crypto");

const BASE = process.env.BASE || "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const N = +(process.env.ORDERS || 300);
const R = +(process.env.RIDERS || 100);
const CAP = +(process.env.CAPACITY || 2);
const LIMIT_MS = 120000;

const near = { lat: 34.0837, lng: 74.7973 };

async function api(method, path, token, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method,
    body: body && (typeof body === "string" ? body : JSON.stringify(body)),
    headers: {
      ...(token && { authorization: "Bearer " + token }),
      ...headers,
    },
  });
  const data = await r.json();
  return { status: r.status, body: data };
}

function pay(o) {
  const raw = JSON.stringify({
    id: crypto.randomUUID(),
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac("sha256", SECRET)
    .update(`${t}.${raw}`)
    .digest("hex");

  return api("POST", "/api/payments/webhook", null, raw, {
    "x-signature": `t=${t},v1=${v1}`,
  });
}

async function main() {
  const setup = await api("POST", "/api/eval/actors", null, {
    riders: R,
    restaurants: 10,
    customers: 20,
    near,
    rider_capacity: CAP,
  });

  if (setup.status !== 200) throw new Error(JSON.stringify(setup.body));
  const a = setup.body;

  const active = new Map(a.riders.map((r) => [r.id, new Set()]));
  const assigned = new Map();
  const seenOffers = new Set();

  let doubleAssignments = 0;
  let capacityViolations = 0;
  let created = 0;
  let delivered = 0;
  let acceptFailures = 0;

  const ping = () =>
    Promise.all(
      a.riders.map((r) =>
        api("POST", `/api/riders/${r.id}/location`, r.token, {
          lat: near.lat + (Math.random() - 0.5) / 100,
          lng: near.lng + (Math.random() - 0.5) / 100,
        }),
      ),
    );

  await ping();
  const pinger = setInterval(ping, 5000);

  const orders = [];

  try {
    // Prepare all orders before starting the dispatch clock.
    for (let i = 0; i < N; i++) {
      const c = a.customers[i % a.customers.length];
      const rs = a.restaurants[i % a.restaurants.length];

      const response = await api(
        "POST",
        "/api/orders",
        c.token,
        { restaurant_id: rs.id },
        { "idempotency-key": `sim-${crypto.randomUUID()}` },
      );

      if (response.status !== 201) {
        throw new Error(
          "Order creation failed: " + JSON.stringify(response.body),
        );
      }

      const o = response.body;
      const payment = await pay(o);
      if (payment.status !== 200) throw new Error("Payment failed");

      for (const status of ["ACCEPTED", "READY"]) {
        const result = await api(
          "POST",
          `/api/orders/${o.id}/status`,
          rs.token,
          { status },
        );
        if (result.status !== 200) throw new Error(`Status ${status} failed`);
      }

      orders.push({ id: o.id, restaurant: rs });
      created++;
    }

    console.log("Orders ready:", created);

    const targetOrderIds = new Set(orders.map((o) => o.id));

    const started = Date.now();

    const deadline = started + LIMIT_MS;

    // Poll riders, accept offers, and deliver concurrently.
    while (assigned.size < N && Date.now() < deadline) {
      await Promise.all(
        a.riders.map(async (r) => {
          const response = await api(
            "GET",
            `/api/riders/${r.id}/offers`,
            r.token,
          );
          if (response.status !== 200) return;

          for (const f of response.body.offers || []) {
            if (
              !targetOrderIds.has(f.order_id) ||
              assigned.has(f.order_id) ||
              seenOffers.has(f.offer_id)
            )
              continue;
            seenOffers.add(f.offer_id);

            const result = await api(
              "POST",
              `/api/riders/${r.id}/offers/${f.offer_id}/accept`,
              r.token,
            );

            if (result.status !== 200) {
              acceptFailures++;
              seenOffers.delete(f.offer_id);

              console.log("ACCEPT FAILED:", {
                riderId: r.id,
                orderId: f.order_id,
                offerId: f.offer_id,
                status: result.status,
                error: result.body,
              });

              continue;
            }

            if (assigned.has(f.order_id)) {
              doubleAssignments++;
              continue;
            }

            assigned.set(f.order_id, r.id);
            const workload = active.get(r.id);
            workload.add(f.order_id);

            if (workload.size > CAP) capacityViolations++;

            // Deliver immediately to release rider capacity.
            const picked = await api(
              "POST",
              `/api/orders/${f.order_id}/status`,
              r.token,
              { status: "PICKED_UP" },
            );

            if (picked.status !== 200) continue;

            const deliveredResult = await api(
              "POST",
              `/api/orders/${f.order_id}/status`,
              r.token,
              { status: "DELIVERED" },
            );

            if (deliveredResult.status === 200) {
              workload.delete(f.order_id);
              delivered++;
            }
          }
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const elapsed = Date.now() - started;

    console.log("\nSIMULATION SUMMARY");
    console.log({
      riders: R,
      ordersCreated: created,
      assigned: assigned.size,
      delivered,
      unfinished: N - assigned.size,
      doubleAssignments,
      acceptFailures,
      capacityViolations,
      dispatchTimeSeconds: +(elapsed / 1000).toFixed(2),
      targetSeconds: 120,
      passed:
        assigned.size === N &&
        doubleAssignments === 0 &&
        acceptFailures === 0 &&
        capacityViolations === 0 &&
        elapsed <= LIMIT_MS,
    });

    if (
      assigned.size !== N ||
      doubleAssignments ||
      capacityViolations ||
      elapsed > LIMIT_MS
    ) {
      process.exitCode = 1;
    }
  } finally {
    clearInterval(pinger);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
