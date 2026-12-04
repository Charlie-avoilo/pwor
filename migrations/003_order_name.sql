-- Vad som beställs kan skilja sig från radens namn (t.ex. raden "Skära hamachi" beställer "Hamachi").
-- '' betyder radens eget namn. Alla radtyper (uppgifter, recept, produkter) kan ha beställningsinställningar.
alter table prep_line_state   add column if not exists best_ravara text not null default '';
alter table prep_line_default add column if not exists best_ravara text not null default '';
