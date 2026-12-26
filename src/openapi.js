'use strict';
const S = { type: 'string' }, N = { type: 'number' };
const paths = {};
function op(method, path, summary, body, open) {
  const parameters = [...path.matchAll(/\{(\w+)\}/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: S }));
  if (path === '/api/orders') parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: S });
  if (path.endsWith('webhook')) parameters.push({ name: 'X-Signature', in: 'header', required: true, schema: S });
  (paths[path] ||= {})[method] = { summary, parameters, ...(open && { security: [] }),
    ...(body && { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: body } } } } }),
    responses: { 200: { description: 'OK' }, default: { description: '{"error":{"code","message"}}' } } };
}
const loc = { type: 'object', properties: { lat: N, lng: N } };
op('post', '/api/auth/register', 'Register', { username: S, password: S, role: S, location: loc }, true);
op('post', '/api/auth/login', 'Log in', { username: S, password: S }, true);
op('post', '/api/orders', 'Create order (customer)', { restaurant_id: S, items: { type: 'array', items: { type: 'object' } }, location: loc });
op('get', '/api/orders/{id}', 'Get order');
op('post', '/api/orders/{id}/status', 'Change status', { status: S });
op('get', '/api/orders/{id}/track', 'SSE stream: snapshot, status, location (?token= allowed)');
op('post', '/api/riders/{id}/location', 'Location ping', { lat: N, lng: N });
op('get', '/api/riders/{id}/offers', 'Pending offers');
op('post', '/api/riders/{id}/offers/{offerId}/accept', 'Accept offer');
op('post', '/api/payments/webhook', 'Signed payment webhook', { id: S, type: S, data: { type: 'object' } }, true);
op('post', '/api/support/ask', 'Grounded AI support', { question: S, order_id: S });
op('get', '/api/admin/delays', 'Delay reasons (admin)');
op('post', '/api/eval/actors', 'Test actors (ENABLE_EVAL=true)', { riders: N, restaurants: N, customers: N, near: loc, rider_capacity: N }, true);
module.exports = { openapi: '3.0.3', info: { title: 'Tomato Live', version: '1.0.0' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] };
