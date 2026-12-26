'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const PORT = 3999;
Object.assign(process.env, { BASE: 'http://localhost:' + PORT, WEBHOOK_SECRET: 'test_secret' });
const { api, pay, near } = require('../scripts/simulate');
let srv;
const sleep = ms => new Promise(r => setTimeout(r, ms));
before(async () => {
  srv = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT, DB_PATH: ':memory:', ENABLE_EVAL: 'true', OFFER_TIMEOUT_MS: '1500', ANTHROPIC_API_KEY: '' }, stdio: 'inherit' });
  for (let i = 0; i < 50; i++) { try { await fetch(process.env.BASE); return; } catch { await sleep(100); } }
});
after(() => srv.kill());
const setup = async (riders, capacity) => (await api('POST', '/api/eval/actors', null, { riders, restaurants: 1, customers: 2, near, rider_capacity: capacity })).body;
const ping = (r, d = 0) => api('POST', `/api/riders/${r.id}/location`, r.token, { lat: near.lat + d, lng: near.lng });
const offers = async r => (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const status = (t, o, s) => api('POST', `/api/orders/${o.id}/status`, t.token, { status: s });
const create = (c, rs, key) => api('POST', '/api/orders', c.token, { restaurant_id: rs.id }, { 'idempotency-key': key });

test('lifecycle: idempotency, payment, timeout, tracking, support', async () => {
  const { riders: [r1, r2], restaurants: [rs], customers: [c, other] } = await setup(2, 1);
  const o = (await create(c, rs, 'k1')).body;
  assert.equal((await create(c, rs, 'k1')).body.id, o.id);
  assert.equal((await status(rs, o, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await api('POST', '/api/payments/webhook', null, '{}', { 'x-signature': `t=1,v1=${'0'.repeat(64)}` })).status, 401);
  assert.equal((await pay(o, 'evt1')).status, 200);
  assert.equal((await pay(o, 'evt1')).body.duplicate, true);
  assert.equal((await status(rs, o, 'READY')).status, 409);
  await ping(r1); await ping(r2, 0.01);
  const ac = new AbortController();
  const stream = await fetch(`${process.env.BASE}/api/orders/${o.id}/track?token=${c.token}`, { signal: ac.signal });
  let events = '';
  (async () => { for await (const x of stream.body) events += Buffer.from(x); })().catch(() => {});
  await status(rs, o, 'ACCEPTED'); await status(rs, o, 'READY');
  await sleep(500);
  const [f1] = await offers(r1);
  assert.ok(f1, 'nearest rider is offered first');
  await sleep(1700);
  assert.equal((await api('POST', `/api/riders/${r1.id}/offers/${f1.offer_id}/accept`, r1.token)).body.error.code, 'OFFER_EXPIRED');
  const [f2] = await offers(r2);
  assert.equal((await api('POST', `/api/riders/${r2.id}/offers/${f2.offer_id}/accept`, r2.token)).status, 200);
  await ping(r2, 0.005); await sleep(100);
  assert.match(events, /event: location/);
  const ans = (await api('POST', '/api/support/ask', c.token, { question: 'where is my order?' })).body;
  assert.equal(ans.status, 'READY');
  assert.equal((await api('GET', `/api/orders/${o.id}`, other.token)).status, 403);
  await status(r2, o, 'PICKED_UP');
  assert.equal((await status(r2, o, 'DELIVERED')).body.status, 'DELIVERED');
  ac.abort();
});

test('race: 30 orders, 10 riders of capacity 2 get exactly 20 offers', async () => {
  const { riders, restaurants: [rs], customers: [c] } = await setup(10, 2);
  // keep these riders away from the previous test's riders
  const far = { lat: 35, lng: 75 };
  const { restaurants: [rs2] } = (await api('POST', '/api/eval/actors', null, { restaurants: 1, near: far })).body;
  await Promise.all(riders.map(r => api('POST', `/api/riders/${r.id}/location`, r.token, far)));
  const list = await Promise.all(Array.from({ length: 30 }, (_, i) => create(c, rs2, 'race' + i).then(x => x.body)));
  for (const o of list) { await pay(o); await status(rs2, o, 'ACCEPTED'); }
  await Promise.all(list.map(o => status(rs2, o, 'READY')));
  await sleep(600);
  const all = await Promise.all(riders.map(offers));
  assert.ok(all.every(a => a.length <= 2));
  const ids = all.flat().map(f => f.order_id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, 20);
});
