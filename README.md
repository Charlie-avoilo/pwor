# Powr

Kitchen prep and order app for Quan. Multi-tenant auth with managed Postgres on Cursor publish-app hosting (`cursor-app.json` declares `database: postgres`).

## Local

```bash
npm install
# Export POWR_ADMIN_PASSWORD, POWR_CHEF_PASSWORD, POWR_KOCK_PASSWORD, POWR_ADMIN_PIN first (see .env.example).
npm start
```

Uses PGlite when `DATABASE_URL` is unset. Account passwords and admin PIN come only from environment variables — nothing is hardcoded in the app.

## Publish

Platform sets `DATABASE_URL` when published with Postgres. Bind `POWR_ADMIN_PASSWORD`, `POWR_CHEF_PASSWORD`, `POWR_KOCK_PASSWORD`, `POWR_ADMIN_PIN`, and preferably `POWR_SECRET` as Cursor app secrets before first login. Do not commit production secrets.
