-- Version 002: allow the ledger to record actual provider overcharges.
-- Keep individual non-negative checks; remove only aggregate held+spent<=budget checks.
do $migration$
declare legacy record;
begin
  for legacy in
    select conname
    from pg_constraint
    where conrelid = 'agents'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%held%'
      and pg_get_constraintdef(oid) ilike '%spent%'
      and pg_get_constraintdef(oid) ilike '%budget%'
  loop
    execute format('alter table agents drop constraint %I', legacy.conname);
  end loop;
end;
$migration$;
