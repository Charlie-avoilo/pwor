-- En rad per (prepdag, radens id på ifyllnadsarket). Själva arket (rubriker, radnamn) är fast i appen,
-- här sparas bara kökschefens och kockens ifyllnad.
create table if not exists prep_line_state (
  day          date        not null,
  line_id      text        not null,
  x            boolean     not null default false,   -- Göra ny
  sats         numeric,                              -- receptrader: antal satser
  gor          text        not null default '',      -- fri text under Göra ny (övriga rader)
  kommentar    text        not null default '',
  best_on      boolean     not null default false,   -- raden beställs
  best_lev     text        not null default '',      -- leverantör ('' = ej angiven)
  best_forp    text        not null default '',      -- förpackning, t.ex. "påse 2,5 kg"
  best_antal   numeric     not null default 0,       -- antal förpackningar
  checked      boolean     not null default false,   -- kockens avbockning
  updated_at   timestamptz not null default now(),
  primary key (day, line_id)
);
create index if not exists prep_line_state_day_idx on prep_line_state (day);
