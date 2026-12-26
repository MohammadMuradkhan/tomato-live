'use strict';
const { cfg, get, all, run, tx, fail, id } = require('./core');
const geo = require('./geo');
const subs = new Map(); // orderId -> Set of SSE responses
const order = oid => get('SELECT * FROM orders WHERE id=?', oid) || fail(404, 'NOT_FOUND', 'Order not found');
const restaurantOf = o => get('SELECT lat,lng FROM users WHERE id=?', o.restaurant_id);
function eta(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const R = restaurantOf(o), rider = o.rider_id && geo.online(o.rider_id), mins = (a, b) => geo.km(a, b) * 1.3 / 20 * 60;
  let m;
  if (o.status === 'PICKED_UP') m = mins(rider || R, o);
  else {
    const prep = o.status === 'READY' ? 0 : Math.max(2, 15 - (Date.now() - o.created) / 60000);
    m = Math.max(prep, rider ? mins(rider, R) : 5) + mins(R, o);
  }
  return Math.max(1, Math.ceil(m));
}
function view(o) {
  const p = o.rider_id && geo.online(o.rider_id);
  return { id: o.id, status: o.status, total: o.total, paid: !!o.paid, customer_id: o.customer_id, restaurant_id: o.restaurant_id,
    rider_id: o.rider_id, items: JSON.parse(o.items), rider_location: p ? { lat: p.lat, lng: p.lng } : null, eta_minutes: eta(o) };
}
function publish(oid, event) {
  const set = subs.get(oid); if (!set) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(view(order(oid)))}\n\n`;
  for (const res of set) res.write(msg);
}
const enqueue = (oid, delay = 0) => run('INSERT INTO jobs VALUES(?,?) ON CONFLICT(order_id) DO UPDATE SET run_at=excluded.run_at', oid, Date.now() + delay);
// Capacity = accepted unfinished orders + pending offers, so an offer reserves a slot.
const load = rid => get(`SELECT (SELECT COUNT(*) FROM orders WHERE rider_id=? AND status NOT IN('DELIVERED','CANCELLED'))
 + (SELECT COUNT(*) FROM offers WHERE rider_id=? AND status='PENDING') n`, rid, rid).n;

function dispatch(oid) {
  tx(() => {
    const o = get('SELECT * FROM orders WHERE id=?', oid);
    run('DELETE FROM jobs WHERE order_id=?', oid);
    if (!o || o.status !== 'READY' || o.rider_id || get("SELECT 1 FROM offers WHERE order_id=? AND status='PENDING'", oid)) return;
    const tried = new Set(all('SELECT rider_id FROM offers WHERE order_id=? AND expires>?', oid, Date.now() - 60000).map(r => r.rider_id));
    for (const c of geo.nearest(restaurantOf(o))) {
      if (tried.has(c.id)) continue;
      const u = get('SELECT capacity FROM users WHERE id=?', c.id);
      if (!u || load(c.id) >= u.capacity) continue;
      run("INSERT INTO offers VALUES(?,?,?,'PENDING',?)", id('off'), oid, c.id, Date.now() + cfg.offerMs);
      return;
    }
    enqueue(oid, 2000); // nobody free: retry
  });
}
let lastSweep = 0;
function tick() {
  const now = Date.now();
  tx(() => {
    for (const f of all("SELECT * FROM offers WHERE status='PENDING' AND expires<=?", now)) {
      run("UPDATE offers SET status='EXPIRED' WHERE id=?", f.id); enqueue(f.order_id);
    }
  });
  // for (const j of all('SELECT order_id FROM jobs WHERE run_at<=? ORDER BY run_at LIMIT 100', now)) dispatch(j.order_id);
  for (const j of all('SELECT order_id FROM jobs WHERE run_at<=? ORDER BY run_at LIMIT 100', now)) dispatch(j.order_id);
  if (now - lastSweep > 5000) { geo.sweep(); lastSweep = now; }
}
function accept(riderId, offerId) {
  const oid = tx(() => {
    const f = get('SELECT * FROM offers WHERE id=? AND rider_id=?', offerId, riderId) || fail(404, 'NOT_FOUND', 'Offer not found');
    const o = order(f.order_id);
    if (f.status === 'ACCEPTED' && o.rider_id === riderId) return o.id;
    if (f.status !== 'PENDING' || f.expires <= Date.now()) fail(409, 'OFFER_EXPIRED', 'Offer is no longer available');
    if (o.status !== 'READY' || o.rider_id) fail(409, 'OFFER_UNAVAILABLE', 'Order cannot be assigned');
    run('UPDATE orders SET rider_id=?, updated=? WHERE id=?', riderId, Date.now(), o.id);
    run("UPDATE offers SET status='ACCEPTED' WHERE id=?", f.id);
    return o.id;
  });
  publish(oid, 'status');
  return view(order(oid));
}
const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'] };
function canSee(u, o) { return u.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(u.sub); }
function transition(u, oid, to) {
  tx(() => {
    const o = order(oid);
    if (!canSee(u, o)) fail(403, 'FORBIDDEN', 'Not your order');
    if (!(NEXT[o.status] || []).includes(to)) fail(409, 'ILLEGAL_TRANSITION', `Cannot move ${o.status} to ${to}`);
    const ok = u.role === 'admin' || (to === 'CANCELLED'
      ? (u.role === 'customer' && o.status === 'PLACED') || (u.role === 'restaurant' && o.status !== 'READY')
      : ['ACCEPTED', 'READY'].includes(to) ? u.role === 'restaurant' : u.role === 'rider');
    if (!ok) fail(403, 'FORBIDDEN', `${u.role} cannot set ${to} from ${o.status}`);
    if (to === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded');
    if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
    run('UPDATE orders SET status=?, updated=?, ready_at=COALESCE(?,ready_at) WHERE id=?', to, Date.now(), to === 'READY' ? Date.now() : null, oid);
    if (to === 'READY') enqueue(oid);
    if (to === 'CANCELLED') { run("UPDATE offers SET status='EXPIRED' WHERE order_id=? AND status='PENDING'", oid); run('DELETE FROM jobs WHERE order_id=?', oid); }
  });
  publish(oid, 'status');
  return view(order(oid));
}
module.exports = { subs, order, view, publish, canSee, transition, accept, tick, eta };
