'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const env = process.env;
const cfg = {
  port: +(env.PORT || 3000), db: env.DB_PATH || 'tomato.db',
  jwt: env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
  hook: env.WEBHOOK_SECRET || '', evalOn: env.ENABLE_EVAL === 'true',
  offerMs: +(env.OFFER_TIMEOUT_MS || 30000), offlineMs: +(env.OFFLINE_MS || 60000),
  radiusKm: +(env.DISPATCH_RADIUS_KM || 5),
};
const db = new DatabaseSync(cfg.db);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE, pass TEXT, role TEXT NOT NULL, capacity INT DEFAULT 2, lat REAL, lng REAL);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, customer_id TEXT, restaurant_id TEXT, rider_id TEXT, status TEXT, total REAL, items TEXT,
 lat REAL, lng REAL, paid INT DEFAULT 0, idem TEXT, hash TEXT, created INT, updated INT, ready_at INT, UNIQUE(customer_id,idem));
CREATE TABLE IF NOT EXISTS offers(id TEXT PRIMARY KEY, order_id TEXT, rider_id TEXT, status TEXT, expires INT);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON offers(order_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id,status);
CREATE INDEX IF NOT EXISTS offers_due ON offers(status,expires);
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id,status);
CREATE TABLE IF NOT EXISTS jobs(order_id TEXT PRIMARY KEY, run_at INT);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, at INT);`);
const cache = new Map();
const stmt = s => cache.get(s) || cache.set(s, db.prepare(s)).get(s);
const get = (s, ...a) => stmt(s).get(...a), all = (s, ...a) => stmt(s).all(...a), run = (s, ...a) => stmt(s).run(...a);
// Callback must stay synchronous: that is what makes dispatch decisions atomic.
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const fail = (s, c, m) => { throw new ApiError(s, c, m); };
const id = p => p + '_' + crypto.randomBytes(9).toString('hex');
module.exports = { cfg, db, get, all, run, tx, ApiError, fail, id };
