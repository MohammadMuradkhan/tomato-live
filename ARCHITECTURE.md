# Architecture
```mermaid
flowchart LR
  C[Customer] --> API
  R[Rider] -->|pings, accept| API
  P[Payment mock] -->|signed webhook| API
  API --> DB[(SQLite: orders, offers, jobs)]
  API --> G[In-memory geo grid]
  W[Dispatch worker 200ms] --> DB
  W --> G
  API -->|SSE| C
```
## Data model
users(role, capacity, location) · orders(status, paid, rider_id, idempotency key) · offers(PENDING/ACCEPTED/EXPIRED, expires) · jobs(dispatch queue) · events(webhook ids)

## Double assignment and capacity
- Every dispatch and accept decision is a synchronous `BEGIN IMMEDIATE` transaction with no `await` inside.
- A partial unique index allows one pending offer per order.
- A pending offer counts against capacity, so accepting can never exceed it.

## Late accept
The accept checks `status='PENDING' AND expires > now`, so it gets 409 `OFFER_EXPIRED` even if the worker has not expired it yet. The order goes to the next rider; the same rider may be retried after 60s.

## Location writes
A ping updates a hash map and a grid cell: O(1), no disk write. 100 riders is 20 writes/s; 10,000 riders is 2,000/s.

## Trade-offs
- Single instance. Positions and SSE subscribers live in memory; riders reappear on their next ping after a restart. To scale out: Redis GEO, pub/sub for SSE, Postgres with row locks.
- Item prices come from the client because the brief defines no menu. A real system prices server-side.
- ETA is straight-line distance × 1.3 at 20 km/h, plus a prep estimate.
- The LLM only phrases answers from a server-scoped tool result; on error or a wrong status word, a template is used.
