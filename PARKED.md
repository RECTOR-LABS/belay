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
