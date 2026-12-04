create table if not exists restaurant (
  slug        text primary key,
  namn        text not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
insert into restaurant (slug, namn) values ('quan','Quan') on conflict (slug) do nothing;

create table if not exists app_user (
  id          bigserial primary key,
  email       text not null unique,
  namn        text not null,
  pw_salt     text not null,
  pw_hash     text not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists user_restaurant_role (
  user_id          bigint not null references app_user(id) on delete cascade,
  restaurant_slug  text not null references restaurant(slug) on delete cascade,
  role             text not null check (role in ('admin','chef')),
  created_at       timestamptz not null default now(),
  primary key (user_id, restaurant_slug)
);

create table if not exists auth_session (
  token_hash   text primary key,
  user_id      bigint not null references app_user(id) on delete cascade,
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);
create index if not exists auth_session_user_idx on auth_session(user_id);
create index if not exists auth_session_exp_idx on auth_session(expires_at);

alter table prep_line_state add column if not exists restaurant_slug text not null default 'quan';
alter table prep_line_state drop constraint if exists prep_line_state_pkey;
alter table prep_line_state add primary key (restaurant_slug, day, line_id);
create index if not exists prep_line_state_rest_day_idx on prep_line_state(restaurant_slug, day);

alter table prep_line_default add column if not exists restaurant_slug text not null default 'quan';
alter table prep_line_default drop constraint if exists prep_line_default_pkey;
alter table prep_line_default add primary key (restaurant_slug, line_id);

alter table stock_line add column if not exists restaurant_slug text not null default 'quan';
alter table stock_line drop constraint if exists stock_line_pkey;
alter table stock_line add primary key (restaurant_slug, day, ravara);

alter table ravara_setting add column if not exists restaurant_slug text not null default 'quan';
alter table ravara_setting drop constraint if exists ravara_setting_pkey;
alter table ravara_setting add primary key (restaurant_slug, ravara);

alter table order_log add column if not exists restaurant_slug text not null default 'quan';
alter table order_log drop constraint if exists order_log_pkey;
alter table order_log add primary key (restaurant_slug, day, lev, produkt);
create index if not exists order_log_rest_day_idx on order_log(restaurant_slug, day);

alter table app_config add column if not exists restaurant_slug text not null default 'quan';
alter table app_config drop constraint if exists app_config_pkey;
alter table app_config add primary key (restaurant_slug, key);
