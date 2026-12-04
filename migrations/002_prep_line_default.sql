-- Katalogstandard per produktrad (gäller alla dagar). Dagens ifyllnad i prep_line_state går före standarden
-- för rader som redan sparats den dagen; orörda rader följer alltid standarden.
create table if not exists prep_line_default (
  line_id      text        primary key,
  best_on      boolean     not null default false,   -- beställs vanligtvis
  best_lev     text        not null default '',      -- standardleverantör ('' = ej angiven)
  best_forp    text        not null default '',      -- standardförpackning, t.ex. "påse 2,5 kg"
  updated_at   timestamptz not null default now()
);
