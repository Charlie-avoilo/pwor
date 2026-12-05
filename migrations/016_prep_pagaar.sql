-- POWR-22: prep-rad status empty / pågår / klar.
-- klar = checked=true (befintlig avbockning). pågår = pagaar=true && checked=false.
-- restaurant_slug redan i PK (007). Tilldelning (013) påverkas inte.
alter table prep_line_state
  add column if not exists pagaar boolean not null default false;

-- Klar vinner över pågår (historiska rader).
update prep_line_state set pagaar = false where checked = true and pagaar = true;

create index if not exists prep_line_state_pagaar_idx
  on prep_line_state (restaurant_slug, day)
  where pagaar = true and checked = false;
