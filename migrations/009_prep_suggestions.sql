-- Kockens förslag till preplistan (förslag, inte slutgiltig dagsstatus).
-- Tenant-scopad. En öppen (pending) rad per användare + dag + line_id.
create table if not exists prep_suggestion (
  id               bigserial primary key,
  restaurant_slug  text        not null,
  target_day       date        not null,
  line_id          text        not null,
  x                boolean     not null default true,
  sats             numeric,
  gor              text        not null default '',
  kommentar        text        not null default '',
  status           text        not null default 'pending',
  suggested_by     bigint,
  suggested_email  text        not null default '',
  suggested_at     timestamptz not null default now(),
  decided_by       bigint,
  decided_email    text        not null default '',
  decided_at       timestamptz,
  decision_note    text        not null default '',
  constraint prep_suggestion_status_chk check (status in ('pending', 'accepted', 'rejected'))
);
create index if not exists prep_suggestion_day_idx
  on prep_suggestion (restaurant_slug, target_day, status);
create index if not exists prep_suggestion_user_day_idx
  on prep_suggestion (restaurant_slug, suggested_by, target_day);
create unique index if not exists prep_suggestion_pending_uniq
  on prep_suggestion (restaurant_slug, target_day, line_id, suggested_by)
  where status = 'pending';
