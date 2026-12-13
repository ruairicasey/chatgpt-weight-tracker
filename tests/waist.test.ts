import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { trackerApi, LogWaist, CorrectEntry, DeleteEntry } from '../packages/mcp/src/tracker';
import { waistTrend, waistLabel } from '../apps/web/lib/weight-trend';

const owner = '00000000-0000-4000-8000-000000000001';
const env = {
  SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic000000000000',
};

test('waist inputs are strict, bounded and cannot carry an owner ID', () => {
  assert.equal(LogWaist.parse({ date: '2026-12-13', waistCm: 101.6 }).waistCm, 101.6);
  for (const invalid of [
    { date: '2026-12-13', waistCm: 29.9 },
    { date: '2026-12-13', waistCm: 300.1 },
    { date: '2026-02-30', waistCm: 100 },
    { date: '2026-12-13' },
    { date: '2026-12-13', waistCm: 100, owner_id: owner },
  ]) assert.equal(LogWaist.safeParse(invalid).success, false, JSON.stringify(invalid));
});

test('waist corrections only use the waist field; deletes accept the waist kind', () => {
  const id = randomUUID();
  assert.equal(CorrectEntry.safeParse({ kind: 'waist', id, expectedRevision: 1, waistCm: 99 }).success, true);
  assert.equal(CorrectEntry.safeParse({ kind: 'waist', id, expectedRevision: 1 }).success, false);
  assert.equal(CorrectEntry.safeParse({ kind: 'waist', id, expectedRevision: 1, weightKg: 90 }).success, false);
  assert.equal(CorrectEntry.safeParse({ kind: 'weight', id, expectedRevision: 1, weightKg: 90, waistCm: 99 }).success, false);
  assert.equal(DeleteEntry.safeParse({ kind: 'waist', id, expectedRevision: 1 }).success, true);
});

test('waist CRUD uses the owner bearer and owner-scoped filters; view_day returns the measurement', async () => {
  const token = 'synthetic.owner.token';
  const calls: Array<{ method: string; url: URL; body: Record<string, unknown> | null }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${token}`);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (method !== 'POST') assert.equal(url.searchParams.get('owner_id'), `eq.${owner}`);
    calls.push({ method, url, body });
    if (url.pathname.endsWith('waist_entries') && method === 'GET') return Response.json([{ id: 'w', waist_cm: 101.6 }]);
    if (method === 'POST') return Response.json([{ id: 'w', revision: 1 }]);
    if (method === 'PATCH') return Response.json([{ id: 'w', revision: 2 }]);
    if (method === 'DELETE') return Response.json([{ id: 'w' }]);
    return Response.json([]);
  };
  const api = trackerApi(env, token, owner, fetcher);
  await api.logWaist({ date: '2026-12-13', waistCm: 101.6 });
  assert.ok(calls[0]!.url.pathname.endsWith('/rest/v1/waist_entries'));
  assert.deepEqual(calls[0]!.body, { owner_id: owner, entry_date: '2026-12-13', waist_cm: 101.6 });

  const day = await api.viewDay('2026-12-13');
  assert.deepEqual(day.waists, [{ id: 'w', waist_cm: 101.6 }]);

  const id = randomUUID();
  await api.correct({ kind: 'waist', id, expectedRevision: 1, waistCm: 100 });
  const patch = calls.find(call => call.method === 'PATCH')!;
  assert.ok(patch.url.pathname.endsWith('waist_entries'));
  assert.equal(patch.body?.waist_cm, 100);
  assert.equal(patch.body?.revision, 2);

  await api.remove({ kind: 'waist', id, expectedRevision: 2 });
  assert.ok(calls.find(call => call.method === 'DELETE')!.url.pathname.endsWith('waist_entries'));
});

test('waist trend reports first-to-last change and needs two days for a chart', () => {
  assert.deepEqual(waistTrend([]), { points: [], change: null, chart: null });
  const single = waistTrend([{ entry_date: '2026-12-06', waist_cm: 101.6 }]);
  assert.equal(single.change, null);
  assert.equal(single.chart, null);
  const trend = waistTrend([
    { entry_date: '2026-12-13', waist_cm: 100.6 },
    { entry_date: '2026-12-06', waist_cm: 101.6 },
  ]);
  assert.equal(trend.points[0]!.date, '2026-12-06');
  assert.equal(trend.change!.spanDays, 7);
  assert.ok(Math.abs(trend.change!.cm + 1) < 1e-9);
  assert.equal(trend.chart!.dots.length, 2);
  assert.equal(waistLabel(101.6), '101.6 cm (40.0 in)');
});

test('waist migration is owner-scoped with RLS, one entry per day and no anon grants', () => {
  const sql = readFileSync(new URL('../supabase/migrations/202612130001_waist_entries.sql', import.meta.url), 'utf8');
  assert.match(sql, /alter table public\.waist_entries enable row level security/);
  assert.match(sql, /alter table public\.waist_entries force row level security/);
  assert.match(sql, /revoke all on public\.waist_entries from anon/);
  assert.match(sql, /unique \(owner_id, entry_date\)/);
  for (const action of ['select', 'insert', 'update', 'delete']) assert.ok(sql.includes(`create policy waist_owner_${action}`));
  assert.doesNotMatch(sql, /service_role|security definer/i);
});
