# PWOR

Kitchen prep and order app for Quan. Multi-tenant auth with Postgres (`cursor-app.json` declares `database: postgres` for Cursor Apps; Vercel uses `DATABASE_URL` from Neon/Vercel Postgres).

## Local

```bash
npm install
# Export POWR_ADMIN_PASSWORD, POWR_CHEF_PASSWORD, POWR_KOCK_PASSWORD, POWR_ADMIN_PIN first (see .env.example).
npm start
```

Uses PGlite when `DATABASE_URL` is unset. Account passwords and admin PIN come only from environment variables — nothing is hardcoded in the app.

## Cursor Apps (current live)

https://powr.apps.grok.bot — platform sets `DATABASE_URL` when published with Postgres. Bind `POWR_*` secrets in Cursor before first login. Do not commit production secrets. Cursor Apps hosting can keep running alongside Vercel until cutover.

## Vercel (`www.pwor.se`)

Config: `vercel.json` + `api/index.mjs` (rewrites all routes through the Node handler in `server.mjs`).

1. Create a Vercel project linked to this GitHub repo (or `npx vercel` from a clone).
2. Add **Neon** or **Vercel Postgres** and set `DATABASE_URL` (and preferably `DATABASE_URL_UNPOOLED` for migrations).
3. Copy the same secret **names** from Cursor Secrets into Vercel Project → Settings → Environment Variables (Production + Preview as needed). Values stay in Charlie’s password manager / Cursor Secrets UI — never commit them.
4. Deploy. `npm run build` / `vercel-build` runs `scripts/migrate.mjs` when `DATABASE_URL` is present; runtime also applies pending migrations on first DB use.
5. Domains: add `www.pwor.se`, then apex redirect `pwor.se` → `www`. DNS at **one.com** — see project handoff doc for exact records after Vercel shows them.

Required env vars (checklist): see `.env.example` and the Vercel handoff in the project store.
