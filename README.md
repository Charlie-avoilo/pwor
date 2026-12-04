# Powr

Kitchen prep and order app for Quan. Multi-tenant auth with managed Postgres on Cursor publish-app hosting (`cursor-app.json` declares `database: postgres`).

## Local

```bash
npm install
npm start
```

Uses PGlite when `DATABASE_URL` is unset. Default seeded test accounts stay as in code.

## Publish

Platform sets `DATABASE_URL` when published with Postgres. Do not commit production secrets.
