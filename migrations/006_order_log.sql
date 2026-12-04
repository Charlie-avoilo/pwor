-- Faktiskt beställt per prepdag, leverantör och produkt (valfritt, för jämförelse mot appens underlag under testveckan).
-- antal = antal förpackningar, samma enhet som beställningsunderlaget. Inga rader = inget loggat.
create table if not exists order_log (
  day         date        not null,
  lev         text        not null,
  produkt     text        not null,
  antal       numeric     not null check (antal >= 0),
  updated_at  timestamptz not null default now(),
  primary key (day, lev, produkt)
);
