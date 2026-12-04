alter table user_restaurant_role drop constraint if exists user_restaurant_role_role_check;
alter table user_restaurant_role add constraint user_restaurant_role_role_check check (role in ('admin','chef','kock'));

create table if not exists audit_event (
  id               bigserial primary key,
  ts               timestamptz not null default now(),
  restaurant_slug  text not null,
  user_id          bigint,
  user_email       text not null,
  action           text not null,
  object_key       text not null,
  before_value     jsonb,
  after_value      jsonb,
  endpoint         text not null,
  meta             jsonb not null default '{}'::jsonb
);
create index if not exists audit_event_rest_ts_idx on audit_event(restaurant_slug, ts desc);
create index if not exists audit_event_user_idx on audit_event(user_email, ts desc);
create index if not exists audit_event_action_idx on audit_event(action, ts desc);
