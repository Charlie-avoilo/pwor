-- Ensure kock is allowed even if an older unnamed/misnamed check constraint remained.
do $$
declare
  r record;
begin
  for r in
    select c.conname
    from pg_constraint c
    join pg_class t on c.conrelid = t.oid
    join pg_namespace n on t.relnamespace = n.oid
    where n.nspname = 'public'
      and t.relname = 'user_restaurant_role'
      and c.contype = 'c'
  loop
    execute format('alter table user_restaurant_role drop constraint %I', r.conname);
  end loop;
end $$;

alter table user_restaurant_role
  add constraint user_restaurant_role_role_check
  check (role in ('admin', 'chef', 'kock'));
