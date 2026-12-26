'use strict';
// In-memory spatial grid: O(1) writes per ping, nearest search only visits cells in the radius.
const { cfg } = require('./core');
const CELL = 0.01, riders = new Map(), cells = new Map();
const key = (a, b) => a + ':' + b;
function km(a, b) {
  const r = Math.PI / 180, x = Math.sin((b.lat - a.lat) * r / 2), y = Math.sin((b.lng - a.lng) * r / 2);
  return 12742 * Math.asin(Math.min(1, Math.sqrt(x * x + Math.cos(a.lat * r) * Math.cos(b.lat * r) * y * y)));
}
function remove(id) {
  const p = riders.get(id); if (!p) return;
  const c = cells.get(p.cell); c.delete(id); if (!c.size) cells.delete(p.cell);
  riders.delete(id);
}
function set(id, lat, lng) {
  remove(id);
  const cell = key(Math.floor(lat / CELL), Math.floor(lng / CELL));
  riders.set(id, { lat, lng, at: Date.now(), cell });
  (cells.get(cell) || cells.set(cell, new Set()).get(cell)).add(id);
}
const online = id => { const p = riders.get(id); return p && Date.now() - p.at < cfg.offlineMs ? p : null; };
function nearest(at, radius = cfg.radiusKm) {
  const ci = Math.floor(at.lat / CELL), cj = Math.floor(at.lng / CELL);
  const di = Math.ceil(radius / 1.11) + 1, dj = Math.ceil(radius / (1.11 * Math.max(0.1, Math.cos(at.lat * Math.PI / 180)))) + 1;
  const out = [];
  for (let i = ci - di; i <= ci + di; i++) for (let j = cj - dj; j <= cj + dj; j++)
    for (const rid of cells.get(key(i, j)) || []) {
      const p = online(rid); if (!p) continue;
      const d = km(at, p); if (d <= radius) out.push({ id: rid, d });
    }
  return out.sort((a, b) => a.d - b.d);
}
const sweep = () => { for (const rid of [...riders.keys()]) if (!online(rid)) remove(rid); };
module.exports = { km, set, online, nearest, sweep };
