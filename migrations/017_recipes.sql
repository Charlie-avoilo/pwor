-- Receptkatalog per restaurang (POWR-19). JSON-värdet matchar DATA.recipes-formen
-- (namn → {kategori, metod, status, ym, yu, rader:[{ing,sub,mangd,enhet,not_}]}).
-- Seed i klienten används tills katalogen sparats första gången.
-- Migration 017: lämnar 015 (typdagar) och 016 (prep pågår) orörda.
create table if not exists recipe_catalog (
  restaurant_slug  text primary key references restaurant(slug) on delete cascade,
  value            jsonb not null default '{}'::jsonb,
  updated_at       timestamptz not null default now()
);
