# PARKED — 2026-12-25

Parked after both hackathons were lost; the announcement has been
published. The site stays live as a portfolio piece; nothing fires.

Stopped:
- Vercel cron `* * * * *` -> `/api/reconcile` (Helius + Neon) removed
  from `vercel.json`; local fork stack, pusher, and dev server already
  down (verified 2026-12-25).

Restore:
- `cp vercel.json.parked-backup vercel.json`
- `vercel --prod` (or push to `main`).

## API gate — 2026-12-25

All `/api/*` routes return `410 {"status":"parked","reason":"project parked — hackathon wind-down 2026-12-25"}` from `proxy.ts` before any handler, provider, DB, or KV call. Pages stay live; the CSP header is still set on gated responses. Set `API_PARKED=0` to disable the gate. Degradation: the UI funnels through `lib/api.ts`, where 4xx responses surface as rejected (no retry), so the parked API degrades safely. Tests: `tests/be/11-proxy-gate.test.ts`.
