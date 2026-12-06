-- Valfri tilldelning av preppost till en kock (POWR-23).
-- Null = otilldelad. Tilldelning påverkar inte x/checked.
alter table prep_line_state
  add column if not exists assigned_user_id bigint references app_user(id) on delete set null;

create index if not exists prep_line_state_assigned_idx
  on prep_line_state (restaurant_slug, day, assigned_user_id)
  where assigned_user_id is not null;
