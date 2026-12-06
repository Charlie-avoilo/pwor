-- Mallar för typdagar (POWR-33). Tenant-scopade namngivna snapshots av prep-X/satser/göra-text.
-- Applicering till en dag får inte skriva över chef-ifyllnad utan explicit force (jfr Admin «Satser brukar vara»).
-- Migration 015: lämnar 013 (POWR-23 assign) och 014 (POWR-28 order snapshot) orörda.
create table if not exists day_template (
  id               bigserial primary key,
  restaurant_slug  text not null references restaurant(slug) on delete cascade,
  namn             text not null,
  created_by       bigint references app_user(id) on delete set null,
  created_email    text not null default '',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (restaurant_slug, namn)
);
create index if not exists day_template_rest_idx on day_template (restaurant_slug, lower(namn));

create table if not exists day_template_line (
  template_id  bigint not null references day_template(id) on delete cascade,
  line_id      text not null,
  x            boolean not null default false,
  sats         numeric,
  gor          text not null default '',
  kommentar    text not null default '',
  primary key (template_id, line_id)
);
create index if not exists day_template_line_tpl_idx on day_template_line (template_id);
