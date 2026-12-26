"use strict";

const crypto = require("node:crypto");

const BASE = process.env.BASE || "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const N = +(process.env.ORDERS || 200);
const R = +(process.env.RIDERS || 100);
const CAP = +(process.env.CAPACITY || 2);
const HOLD_MS = +(process.env.HOLD_MS || 3000);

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

function pay(o, eventId = crypto.randomUUID()) {
  const raw = JSON.stringify({
    id: eventId,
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
  const a = (
    await api("POST", "/api/eval/actors", null, {
      riders: R,
      restaurants: 10,
      customers: 20,
      near,
      rider_capacity: CAP,
    })
  ).body;

  const active = new Map(a.riders.map((r) => [r.id, new Set()]));
  const done = new Map();

  let peak = 0;
  let doubleAssignments = 0;
  let capacityViolations = 0;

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

  const made = [];

  try {
    for (let i = 0; i < N; i++) {
      const c = a.customers[i % 20];
      const rs = a.restaurants[i % 10];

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
      if (payment.status !== 200) {
        throw new Error("Payment failed: " + JSON.stringify(payment.body));
      }

      for (const status of ["ACCEPTED", "READY"]) {
        const result = await api(
          "POST",
          `/api/orders/${o.id}/status`,
          rs.token,
          { status },
        );

        if (result.status !== 200) {
          throw new Error(`Status ${status} failed for ${o.id}`);
        }
      }

      made.push({ id: o.id, restaurant: rs });
    }

    console.log("Created orders:", made.length);

    const deadline = Date.now() + 120000;

    const acceptedOrders = new Map();

    for (const r of a.riders) {
      acceptedOrders.set(r.id, []);
    }

    // Phase 1: Accept offers without delivering orders.
    while (done.size < N && Date.now() < deadline) {
      await Promise.all(
        a.riders.map(async (r) => {
          const response = await api(
            "GET",
            `/api/riders/${r.id}/offers`,
            r.token,
          );

          if (response.status !== 200) return;

          for (const f of response.body.offers || []) {
            if (done.has(f.order_id)) continue;

            const res = await api(
              "POST",
              `/api/riders/${r.id}/offers/${f.offer_id}/accept`,
              r.token,
            );

            if (res.status !== 200) continue;

            if (done.has(f.order_id)) {
              doubleAssignments++;
              throw new Error("DOUBLE ASSIGNMENT: " + f.order_id);
            }

            done.set(f.order_id, r.id);

            const workload = acceptedOrders.get(r.id);
            workload.push(f.order_id);

            peak = Math.max(peak, workload.length);

            console.log("Accepted:", {
              orderId: f.order_id,
              riderId: r.id,
              activeOrders: workload.length,
            });

            if (workload.length > r.capacity) {
              capacityViolations++;
              throw new Error("CAPACITY EXCEEDED: " + r.id);
            }
          }
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Phase 2: Deliver accepted orders.
    for (const r of a.riders) {
      for (const orderId of acceptedOrders.get(r.id)) {
        const picked = await api(
          "POST",
          `/api/orders/${orderId}/status`,
          r.token,
          { status: "PICKED_UP" },
        );

        if (picked.status !== 200) {
          throw new Error("PICKED_UP failed: " + orderId);
        }

        const delivered = await api(
          "POST",
          `/api/orders/${orderId}/status`,
          r.token,
          { status: "DELIVERED" },
        );

        if (delivered.status !== 200) {
          throw new Error("DELIVERED failed: " + orderId);
        }
      }
    }
  } finally {
    clearInterval(pinger);
  }

  const unfinished = N - done.size;

  console.log("\nSIMULATION SUMMARY");
  console.log({
    ordersCreated: made.length,
    assigned: done.size,
    unfinished,
    doubleAssignments,
    capacityViolations,
    peakConcurrentOrdersPerRider: peak,
    configuredCapacity: CAP,
  });

  if (unfinished > 0 || capacityViolations > 0 || doubleAssignments > 0) {
    process.exitCode = 1;
  }
}

module.exports = { api, pay, near };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
