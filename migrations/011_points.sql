-- Experimental staff points (disabled by default via app_config.settings.pointsEnabled).
-- Tenant-scoped. Anti-gaming placeholder: unique (restaurant, user, rule_key, day).

create table if not exists points_event (
  id               bigserial primary key,
  ts               timestamptz not null default now(),
  restaurant_slug  text not null,
  user_id          bigint not null,
  user_email       text not null default '',
  points           integer not null,
  reason           text not null,
  rule_key         text not null,
  day              date not null,
  audit_event_id   bigint,
  meta             jsonb not null default '{}'::jsonb,
  constraint points_event_points_chk check (points <> 0)
);
create index if not exists points_event_rest_ts_idx
  on points_event (restaurant_slug, ts desc);
create index if not exists points_event_user_idx
  on points_event (restaurant_slug, user_id, ts desc);
-- One award per action type per user per calendar day (placeholder anti-gaming).
create unique index if not exists points_event_daily_rule_uniq
  on points_event (restaurant_slug, user_id, rule_key, day);

create table if not exists points_balance (
  restaurant_slug  text not null,
  user_id          bigint not null,
  user_email       text not null default '',
  points           integer not null default 0,
  updated_at       timestamptz not null default now(),
  primary key (restaurant_slug, user_id)
);
create index if not exists points_balance_rest_pts_idx
  on points_balance (restaurant_slug, points desc);
