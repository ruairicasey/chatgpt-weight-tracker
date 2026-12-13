# Waist measurements

Adds an owner-only waist circumference log alongside weight, so progress can be
tracked by tape measure as well as by the scale.

## What is implemented

- `supabase/migrations/202612130001_waist_entries.sql` creates
  `public.waist_entries` (centimetres, one per owner per Melbourne day) with the
  same authenticated-owner RLS policies as the other tracker tables. No anon
  grants and no service-role access.
- `log_waist`: date and `waistCm` (30–300). Callers convert inches first
  (1 in = 2.54 cm). Measure around the belly at navel height.
- `correct_entry` and `delete_entry` accept `kind: "waist"` with the same
  ID + expected-revision rules as other entries.
- `view_day` returns `waists` alongside weight, food, exercise and targets.
- Dashboard day view shows the day's waist under Weight, plus a "Waist trend"
  panel with a chart, the change since the first measurement and a history
  table, in centimetres and inches.

## Rollout

1. Apply the migration once to the hosted Supabase project.
2. Deploy. Reconnect or refresh the MCP connector so `log_waist` appears.

Tests are synthetic; hosted RLS behaviour is not verified by them.
