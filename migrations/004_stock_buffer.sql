-- Lager per prepdag och råvara (som Kalk Lager): dras av behovet innan förpackningar avrundas.
-- Fliken får vara tom, inga rader = inget lagerdrag. enhet är g, kg, dl, l, msk, st, förp osv.
create table if not exists stock_line (
  day         date        not null,
  ravara      text        not null,
  mangd       numeric     not null,
  enhet       text        not null default '',
  updated_at  timestamptz not null default now(),
  primary key (day, ravara)
);
-- Buffert i procent per råvara (gäller alla dagar). Läggs på behovet före lagerdraget.
create table if not exists ravara_setting (
  ravara      text        primary key,
  buffer_pct  numeric     not null default 0,
  updated_at  timestamptz not null default now()
);
