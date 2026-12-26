# Tomato Live
Order dispatch and live tracking backend. Node 22.13+, zero npm dependencies.

## Run
    cp .env.example .env    # edit values
    node --env-file=.env src/server.js
    npm test
    WEBHOOK_SECRET=<same as server> ORDERS=300 npm run simulate

API docs: `/docs` (OpenAPI JSON at `/openapi.json`).

## Test logins
`demo_customer`, `demo_restaurant`, `demo_rider` use `DEMO_PASSWORD`; `demo_admin` uses `ADMIN_PASSWORD`.
Share the deployed values with evaluators.

## Request shapes
- Order: `{"restaurant_id","items":[{"name","qty","price"}],"location":{"lat","lng"}}` (items, location optional)
- Status: `{"status":"ACCEPTED"}` · Location: `{"lat","lng"}` · Support: `{"question","order_id"?}`
- Errors: `{"error":{"code","message"}}`
- Tracking: SSE events `snapshot`, `status`, `location`, each the full order with `eta_minutes`.

## Feature status
| Item | Status |
|---|---|
| M1–M6 | Done |
| M7 support | Done; LLM path needs an API key and is not covered by tests |
| G1 race test, G2 simulator | Done |
| Rate limiting (bonus) | Done |
| Batching, surge (bonus) | Not built |

## AI usage log
| Date | Tool | Used for | What I checked or changed |
|---|---|---|---|
| 21 Dec | Claude | Initial code, tests, docs | _fill in_ |
