-- Session epoch for signed auth tokens: logout-all / password change bumps this
-- so older bearer tokens stop verifying without relying on auth_session rows
-- (auth_session alone breaks when the runtime falls back to ephemeral PGlite).
alter table app_user add column if not exists session_ver text not null default '0';
