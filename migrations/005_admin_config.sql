-- Adminsidans inställningar som ersätter de inbyggda startvärdena när de finns:
--  'layout'    = preplistans sektioner och rader (ordning, namn, typ, placering på sida 1/2)
--  'suppliers' = leverantörer med kontaktuppgifter och beställ-senast-tid
-- Tomt = appen använder startlistan som följer med appen.
create table if not exists app_config (
  key         text        primary key,
  value       jsonb       not null,
  updated_at  timestamptz not null default now()
);
-- Standard för satser på en receptrad (visas som tips, aldrig förifyllt).
alter table prep_line_default add column if not exists sats numeric;
