-- Låst ögonblicksbild av beställningsunderlaget per prepdag (POWR-28).
-- Tenant-scopad. När locked=true ska klienten visa payload i stället för live-beräkning.
-- En ny beräkning får visas utan att skriva över payload (force=false → 409 i API).
create table if not exists order_snapshot (
  restaurant_slug     text        not null,
  day                 date        not null,
  locked              boolean     not null default true,
  locked_at           timestamptz not null default now(),
  locked_by_user_id   bigint,
  locked_by_email     text        not null default '',
  unlocked_at         timestamptz,
  unlocked_by_email   text        not null default '',
  payload             jsonb       not null,
  flags               jsonb       not null default '{}'::jsonb,
  updated_at          timestamptz not null default now(),
  primary key (restaurant_slug, day)
);
create index if not exists order_snapshot_rest_locked_idx
  on order_snapshot (restaurant_slug, locked, day desc);
