'use strict';
const { get, all } = require('./core');
const geo = require('./geo');
const orders = require('./orders');
function classify(o) {
  const age = t => (Date.now() - t) / 60000;
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_APPLICABLE';
  if (o.status === 'PLACED') return !o.paid ? 'AWAITING_PAYMENT' : age(o.created) > 5 ? 'RESTAURANT_SLOW_TO_ACCEPT' : 'ON_TIME';
  if (o.status === 'ACCEPTED') return age(o.updated) > 20 ? 'KITCHEN_DELAY' : 'ON_TIME';
  if (o.rider_id && !geo.online(o.rider_id)) return 'RIDER_OFFLINE';
  if (o.status === 'READY') return !o.rider_id && age(o.ready_at) > 1 ? 'NO_RIDER_AVAILABLE' : age(o.ready_at) > 15 ? 'PICKUP_DELAY' : 'ON_TIME';
  return age(o.updated) > 30 ? 'TRANSIT_DELAY' : 'ON_TIME';
}
const REASON = { AWAITING_PAYMENT: 'payment has not been confirmed', RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant has not accepted it yet',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual', NO_RIDER_AVAILABLE: 'no rider has accepted it yet', RIDER_OFFLINE: 'we have lost the rider’s location signal',
  PICKUP_DELAY: 'pickup is taking longer than usual', TRANSIT_DELAY: 'the trip is taking longer than usual' };
function template(d) {
  return `Order ${d.id} is ${d.status}.` + (d.eta_minutes ? ` Estimated arrival in about ${d.eta_minutes} minutes.` : '')
    + (REASON[d.delay_reason] ? ` It is delayed because ${REASON[d.delay_reason]}.` : d.delay_reason === 'ON_TIME' ? ' Our records show no delay.' : '');
}
// LLM only phrases the answer. It gets one read-only tool bound server-side to the caller's order.
async function llm(question, data) {
  const call = async messages => {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.LLM_MODEL || 'claude-haiku-5-5', max_tokens: 300,
        system: 'You are Tomato support. Always call get_order first. Answer only from its result. Never invent a status, time or reason.',
        tools: [{ name: 'get_order', description: 'Fetch the current order record', input_schema: { type: 'object', properties: {} } }], messages }) });
    if (!r.ok) throw new Error('LLM ' + r.status);
    return r.json();
  };
  const messages = [{ role: 'user', content: question }];
  const first = await call(messages);
  const uses = first.content.filter(b => b.type === 'tool_use');
  if (!uses.length) return null;
  messages.push({ role: 'assistant', content: first.content },
    { role: 'user', content: uses.map(u => ({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(data) })) });
  const text = (await call(messages)).content.filter(b => b.type === 'text').map(b => b.text).join(' ').trim();
  const wrong = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].some(s => s !== data.status && new RegExp(`\\b${s}\\b`).test(text));
  return text && !wrong ? text : null;
}
async function ask(user, body) {
  const o = body.order_id ? orders.order(String(body.order_id))
    : get('SELECT * FROM orders WHERE customer_id=? ORDER BY created DESC, rowid DESC LIMIT 1', user.sub);
  if (!o) return { answer: 'I could not find an order on your account.', order_id: null, status: null, delay_reason: null, tool_calls: [] };
  if (!orders.canSee(user, o)) require('./core').fail(403, 'FORBIDDEN', 'Not your order');
  const data = { id: o.id, status: o.status, paid: !!o.paid, rider_assigned: !!o.rider_id, eta_minutes: orders.eta(o), delay_reason: classify(o) };
  let answer = null;
  if (process.env.ANTHROPIC_API_KEY) answer = await llm(body.question, data).catch(e => (console.error(e.message), null));
  return { answer: answer || template(data), order_id: o.id, status: o.status, delay_reason: data.delay_reason,
    source: answer ? 'llm' : 'template', tool_calls: [{ name: 'get_order', result: data }] };
}
function delays() {
  const out = {};
  for (const o of all("SELECT * FROM orders WHERE status NOT IN('DELIVERED','CANCELLED')")) { const r = classify(o); (out[r] ||= []).push(o.id); }
  return out;
}
module.exports = { ask, delays };
