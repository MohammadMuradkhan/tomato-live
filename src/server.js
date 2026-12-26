'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { cfg, get, run, tx, ApiError, fail, id } = require('./core');
const geo = require('./geo');
const orders = require('./orders');
const support = require('./support');
const spec = require('./openapi');

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = (key, s, enc) => crypto.createHmac('sha256', key).update(s).digest(enc);
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function sign(u) {
  const s = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: u.id, role: u.role, exp: Math.floor(Date.now() / 1000) + 7 * 86400 });
  return s + '.' + mac(cfg.jwt, s, 'base64url');
}
function auth(token, ...roles) {
  const [h, p, s] = String(token || '').split('.');
  if (!s || !safeEq(Buffer.from(s).toString(), mac(cfg.jwt, h + '.' + p, 'base64url'))) fail(401, 'UNAUTHORIZED', 'Missing or invalid token');
  const u = JSON.parse(Buffer.from(p, 'base64url'));
  if (u.exp * 1000 < Date.now()) fail(401, 'UNAUTHORIZED', 'Token expired');
  if (roles.length && !roles.includes(u.role)) fail(403, 'FORBIDDEN', 'Role not allowed');
  return u;
}
const hashPass = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const invalid = m => fail(400, 'VALIDATION_ERROR', m);
const str = (v, name) => (typeof v === 'string' && v.trim() && v.length <= 500 ? v.trim() : invalid(name + ' must be a non-empty string'));
function point(v) {
  const ok = v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180;
  return ok ? { lat: v.lat, lng: v.lng } : invalid('lat and lng must be valid coordinates');
}
function addUser(role, username, password, at, capacity = 2) {
  const u = { id: id(role.slice(0, 4)), role };
  run('INSERT INTO users VALUES(?,?,?,?,?,?,?)', u.id, username, password ? hashPass(password) : null, role, capacity, at?.lat ?? null, at?.lng ?? null);
  return u;
}
const HOME = { lat: 34.0837, lng: 74.7973 };
function seed() {
  const demo = (role, pass) => { if (pass && !get('SELECT 1 FROM users WHERE username=?', 'demo_' + role)) addUser(role, 'demo_' + role, pass, HOME); };
  for (const r of ['customer', 'restaurant', 'rider']) demo(r, process.env.DEMO_PASSWORD);
  demo('admin', process.env.ADMIN_PASSWORD);
}

function createOrder(u, key, body) {
  if (!key || key.length > 200) invalid('Idempotency-Key header is required');
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(() => {
    const prior = get('SELECT * FROM orders WHERE customer_id=? AND idem=?', u.sub, key);
    if (prior) {
      if (prior.hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', 'Key was used with a different body');
      return [200, orders.view(prior)];
    }
    const rid = str(body.restaurant_id ?? body.restaurantId, 'restaurant_id');
    const R = get("SELECT * FROM users WHERE id=? AND role='restaurant'", rid) || invalid('Unknown restaurant_id');
    const items = body.items ?? [{ name: 'item', qty: 1, price: 100 }];
    if (!Array.isArray(items) || !items.length || items.length > 50) invalid('items must be a list of 1 to 50 entries');
    let total = 0;
    for (const i of items) {
      const qty = i?.qty ?? i?.quantity ?? 1, price = i?.price ?? 100;
      if (!Number.isInteger(qty) || qty < 1 || qty > 100 || !Number.isFinite(price) || price <= 0) invalid('invalid item qty or price');
      total += qty * price;
    }
    const me = get('SELECT lat,lng FROM users WHERE id=?', u.sub);
    const at = body.location ? point(body.location) : me?.lat != null ? me : R;
    const oid = id('ord'), now = Date.now();
    run("INSERT INTO orders(id,customer_id,restaurant_id,status,total,items,lat,lng,idem,hash,created,updated) VALUES(?,?,?,'PLACED',?,?,?,?,?,?,?,?)",
      oid, u.sub, rid, Math.round(total * 100) / 100, JSON.stringify(items), at.lat, at.lng, key, hash, now, now);
    return [201, orders.view(orders.order(oid))];
  });
}
function webhook(header, raw) {
  if (!cfg.hook) fail(503, 'NOT_CONFIGURED', 'Webhook secret is not set');
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m || !safeEq(m[2], mac(cfg.hook, `${m[1]}.${raw}`, 'hex'))) fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  if (Math.abs(Date.now() / 1000 - m[1]) > 300) fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
  const ev = parse(raw);
  str(ev.id, 'id');
  if (ev.type !== 'payment.succeeded') return { received: true, ignored: true };
  const out = tx(() => {
    if (get('SELECT 1 FROM events WHERE id=?', ev.id)) return { received: true, duplicate: true };
    const o = orders.order(str(ev.data?.order_id, 'data.order_id'));
    if (ev.data.amount !== o.total) fail(400, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    run('INSERT INTO events VALUES(?,?)', ev.id, Date.now());
    run('UPDATE orders SET paid=1 WHERE id=?', o.id);
    return { received: true, order_id: o.id };
  });
  if (out.order_id) orders.publish(out.order_id, 'status');
  return out;
}
function actors(body) {
  if (!cfg.evalOn) fail(404, 'NOT_FOUND', 'Not found');
  const near = point(body.near ?? HOME), cap = body.rider_capacity ?? 2;
  if (!Number.isInteger(cap) || cap < 1 || cap > 10) invalid('rider_capacity must be 1 to 10');
  const jitter = () => ({ lat: near.lat + (Math.random() - 0.5) / 200, lng: near.lng + (Math.random() - 0.5) / 200 });
  const make = (role, n = 0) => {
    if (!Number.isInteger(n) || n < 0 || n > 500) invalid(role + ' count must be 0 to 500');
    return Array.from({ length: n }, () => {
      const u = addUser(role, null, null, jitter(), cap);
      return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: cap }) };
    });
  };
  return tx(() => ({ riders: make('rider', body.riders), restaurants: make('restaurant', body.restaurants), customers: make('customer', body.customers) }));
}
const hits = new Map();
function limit(k, max) {
  const now = Date.now();
  let h = hits.get(k);
  if (!h || now - h.at > 10000) hits.set(k, h = { at: now, n: 0 });
  if (++h.n > max) fail(429, 'RATE_LIMITED', 'Too many requests');
}
function parse(raw) {
  let v;
  try { v = raw ? JSON.parse(raw) : {}; } catch { invalid('Body must be valid JSON'); }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : invalid('Body must be a JSON object');
}
async function read(req) {
  const chunks = []; let n = 0;
  for await (const c of req) { if ((n += c.length) > 65536) fail(413, 'TOO_LARGE', 'Body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString();
}
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

async function route(req, res) {
  const url = new URL(req.url, 'http://x'), path = url.pathname.replace(/\/$/, '') || '/', M = req.method;
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  const is = (method, re) => M === method && re.exec(path);
  const body = async () => parse(await read(req));
  let m;
  if (is('GET', /^\/(health)?$/)) return send(res, 200, { ok: true, docs: '/docs' });
  if (is('GET', /^\/openapi\.json$/)) return send(res, 200, spec);
  if (is('GET', /^\/docs$/)) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<!doctype html><title>Tomato Live API</title><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"><div id="d"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#d"})</script>');
  }
  if (is('POST', /^\/api\/payments\/webhook$/)) return send(res, 200, webhook(req.headers['x-signature'], await read(req)));
  if (is('POST', /^\/api\/eval\/actors$/)) return send(res, 200, actors(await body()));
  if (is('POST', /^\/api\/auth\/(register|login)$/)) {
    limit('ip:' + req.socket.remoteAddress, 100);
    const b = await body(), username = str(b.username, 'username'), password = str(b.password, 'password');
    if (path.endsWith('register')) {
      if (!['customer', 'restaurant', 'rider'].includes(b.role)) invalid('role must be customer, restaurant or rider');
      if (password.length < 8) invalid('password needs at least 8 characters');
      if (get('SELECT 1 FROM users WHERE username=?', username)) fail(409, 'USERNAME_TAKEN', 'Username taken');
      const u = addUser(b.role, username, password, b.location ? point(b.location) : HOME);
      return send(res, 201, { id: u.id, token: sign(u) });
    }
    const u = get('SELECT * FROM users WHERE username=?', username);
    if (!u?.pass || !safeEq(hashPass(password, u.pass.split(':')[0]), u.pass)) fail(401, 'UNAUTHORIZED', 'Wrong credentials');
    return send(res, 200, { id: u.id, token: sign(u) });
  }
  // EventSource cannot send headers, so tracking also accepts ?token=
  if ((m = is('GET', /^\/api\/orders\/([\w-]+)\/track$/))) {
    const u = auth(token || url.searchParams.get('token')), o = orders.order(m[1]);
    if (!orders.canSee(u, o)) fail(403, 'FORBIDDEN', 'Not your order');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    res.write(`event: snapshot\ndata: ${JSON.stringify(orders.view(o))}\n\n`);
    const set = orders.subs.get(o.id) || orders.subs.set(o.id, new Set()).get(o.id);
    set.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), 15000);
    return res.on('close', () => { clearInterval(beat); set.delete(res); if (!set.size) orders.subs.delete(o.id); });
  }
  const u = auth(token);
  limit(u.sub, 300);
  const need = (...r) => auth(token, ...r);
  const own = rid => { need('rider'); if (rid !== u.sub) fail(403, 'FORBIDDEN', 'Not your rider account'); };
  if (is('POST', /^\/api\/orders$/)) { need('customer'); return send(res, ...createOrder(u, req.headers['idempotency-key'], await body())); }
  if ((m = is('GET', /^\/api\/orders\/([\w-]+)$/))) {
    const o = orders.order(m[1]);
    const offered = u.role === 'rider' && get("SELECT 1 FROM offers WHERE order_id=? AND rider_id=? AND status='PENDING'", o.id, u.sub);
    if (!orders.canSee(u, o) && !offered) fail(403, 'FORBIDDEN', 'Not your order');
    return send(res, 200, orders.view(o));
  }
  if ((m = is('POST', /^\/api\/orders\/([\w-]+)\/status$/))) return send(res, 200, orders.transition(u, m[1], str((await body()).status, 'status')));
  if ((m = is('POST', /^\/api\/riders\/([\w-]+)\/location$/))) {
    own(m[1]); const p = point(await body()); geo.set(u.sub, p.lat, p.lng);
    for (const o of require('./core').all("SELECT id FROM orders WHERE rider_id=? AND status NOT IN('DELIVERED','CANCELLED')", u.sub)) orders.publish(o.id, 'location');
    return send(res, 200, { ok: true });
  }
  if ((m = is('GET', /^\/api\/riders\/([\w-]+)\/offers$/))) {
    own(m[1]);
    return send(res, 200, { offers: require('./core').all("SELECT id offer_id, order_id, expires expires_at FROM offers WHERE rider_id=? AND status='PENDING' AND expires>?", u.sub, Date.now()) });
  }
  if ((m = is('POST', /^\/api\/riders\/([\w-]+)\/offers\/([\w-]+)\/accept$/))) { own(m[1]); return send(res, 200, orders.accept(u.sub, m[2])); }
  if (is('POST', /^\/api\/support\/ask$/)) {
    need('customer', 'admin'); const b = await body(); str(b.question, 'question');
    return send(res, 200, await support.ask(u, b));
  }
  if (is('GET', /^\/api\/admin\/delays$/)) { need('admin'); return send(res, 200, support.delays()); }
  fail(404, 'NOT_FOUND', 'Route not found');
}
const server = http.createServer((req, res) => route(req, res).catch(e => {
  const known = e instanceof ApiError;
  if (!known) console.error(e);
  if (res.headersSent) return res.end();
  send(res, known ? e.status : 500, { error: { code: known ? e.code : 'INTERNAL', message: known ? e.message : 'Internal error' } });
}));
seed();
// The worker drains the durable job queue, outside any HTTP request.
setInterval(() => { try { orders.tick(); } catch (e) { console.error(e); } }, 200);
setInterval(() => hits.clear(), 60000);
server.listen(cfg.port, () => console.log('listening on ' + cfg.port));
