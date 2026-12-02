-- SMD-10 (E2-1): migration pipeline baseline.
-- Intentionally creates no schema objects. Tables arrive only after the E2-2 design review.
-- Convention: every migration is wrapped in a transaction so a failure leaves no partial schema.
begin;

select 1;

commit;
