// 운영 안정화(2026-12-07): 헬스 영속화 · 방문 통계 서버 집계 · 집계 쿼리 비용 절감 회귀 테스트
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';

process.env.VERCEL = '1';
process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret';
// /api/health 의 60초 영속 상태 캐시를 끕니다(테스트 사이 store 교체가 반영되도록).
process.env.NODE_ENV = 'test';
const mod = await tsImport('../server.ts', import.meta.url);
const { app, setFirebaseBackendOverrideForTests, evaluateAutomationHealth, automationTaskFromPath, sanitizeAppEvents, kstHourSlotFromMs } = mod;

const store = {};
const writes = [];
let countCalls = 0;
let fullGets = 0;
function docRef(col, id) {
  const key = `${col}/${id}`;
  return {
    async get() { const exists = key in store; return { id, exists, data: () => (exists ? { ...store[key] } : undefined) }; },
    async set(data) { writes.push({ key, data }); store[key] = { ...(store[key] || {}), ...data }; }
  };
}
function colRef(col) {
  const docsOf = () => Object.keys(store).filter((k) => k.startsWith(`${col}/`)).map((k) => store[k]);
  return {
    doc: (id) => docRef(col, id),
    count: () => ({ get: async () => { countCalls++; return { data: () => ({ count: docsOf().length }) }; } }),
    where: (field, op, value) => {
      assert.equal(op, '!=');
      return { count: () => ({ get: async () => { countCalls++; return { data: () => ({ count: docsOf().filter((d) => d[field] != null && d[field] !== value).length }) }; } }) };
    },
    async get() { fullGets++; const docs = docsOf().map((d, i) => ({ id: String(i), data: () => d })); return { size: docs.length, docs, forEach: (cb) => docs.forEach(cb) }; }
  };
}
const mockDb = {
  collection: colRef,
  async runTransaction(fn) {
    const sets = [];
    const tx = { get: (ref) => ref.get(), set: (ref, data) => sets.push([ref, data]) };
    const out = await fn(tx);
    for (const [ref, data] of sets) await ref.set(data);
    return out;
  }
};

let server; let baseUrl = '';
before(async () => {
  setFirebaseBackendOverrideForTests({ db: mockDb });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { setFirebaseBackendOverrideForTests(null); await new Promise((r) => server.close(r)); });

test('크론 경로 → 자동화 작업 키 매핑', () => {
  assert.equal(automationTaskFromPath('/api/cron/weekly-backup'), 'weeklyBackup');
  assert.equal(automationTaskFromPath('/api/cron-daily-inspection'), 'dailyInspection');
  assert.equal(automationTaskFromPath('/api/health'), null);
});

test('헬스 판단: 기록 없음은 unknown, 오래된 성공은 stale', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const r = evaluateAutomationHealth({
    scheduleWatcher: { lastRunAt: '2026-12-07T11:55:00Z', lastSuccessAt: '2026-12-07T11:55:00Z' },
    autoCleanup: { lastRunAt: '2026-12-05T03:00:00Z', lastSuccessAt: '2026-12-05T03:00:00Z' },
    dailyInspection: { lastRunAt: '2026-12-07T10:00:00Z', lastSuccessAt: null, lastError: 'boom' }
  }, now - 60_000, now);
  assert.equal(r.tasks.scheduleWatcher.stale, false);
  assert.ok(r.stale.includes('autoCleanup'));
  assert.ok(r.stale.includes('dailyInspection'));
  assert.ok(r.failing.includes('dailyInspection'));
  assert.ok(r.unknown.includes('weeklyBackup'));
  assert.equal(r.visitorStats.stale, false);
});

test('헬스 판단: weeklyBackup 버킷 미설정 오류만 선택(warn) 항목으로 낮춘다', () => {
  const now = Date.parse('2026-12-22T00:00:00Z');
  const ok = (iso) => ({ lastRunAt: iso, lastSuccessAt: iso, lastError: null });
  const r = evaluateAutomationHealth({
    scheduleWatcher: ok('2026-12-21T23:55:00Z'),
    autoCleanup: ok('2026-12-21T03:00:00Z'),
    dailyInspection: ok('2026-12-21T19:00:00Z'),
    weeklySelfCheck: ok('2026-12-20T20:00:00Z'),
    weeklyBackup: { lastRunAt: '2026-12-20T00:00:00Z', lastSuccessAt: null, lastError: 'persistent_backup_bucket_not_configured' }
  }, now - 60_000, now);
  assert.ok(r.stale.includes('weeklyBackup'), 'stale 목록에는 남아 있어야 합니다(가시성)');
  assert.ok(r.failing.includes('weeklyBackup'));
  assert.deepEqual(r.warn, ['weeklyBackup']);
  assert.deepEqual(r.blockingStale, [], '선택 항목은 차단 목록에서 빠져야 합니다');
  assert.equal(r.tasks.weeklyBackup.optional, true);
});

test('헬스 판단: 버킷 미설정 외 원인의 weeklyBackup 실패는 계속 차단(degraded)으로 남는다', () => {
  const now = Date.parse('2026-12-22T00:00:00Z');
  const ok = (iso) => ({ lastRunAt: iso, lastSuccessAt: iso, lastError: null });
  const r = evaluateAutomationHealth({
    scheduleWatcher: ok('2026-12-21T23:55:00Z'),
    autoCleanup: ok('2026-12-21T03:00:00Z'),
    dailyInspection: ok('2026-12-21T19:00:00Z'),
    weeklySelfCheck: ok('2026-12-20T20:00:00Z'),
    weeklyBackup: { lastRunAt: '2026-12-20T00:00:00Z', lastSuccessAt: null, lastError: 'permission_denied' }
  }, now - 60_000, now);
  assert.deepEqual(r.warn, []);
  assert.ok(r.blockingStale.includes('weeklyBackup'));
  assert.equal(r.tasks.weeklyBackup.optional, false);
});

test('/api/health: weeklyBackup 버킷 미설정만 있으면 status=healthy·warn=[weeklyBackup]', async () => {
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();
  const entry = { lastRunAt: nowIso, lastSuccessAt: nowIso, lastError: null };
  store['system_status/automation'] = {
    scheduleWatcher: entry, autoCleanup: entry, dailyInspection: entry, weeklySelfCheck: entry,
    weeklyBackup: { lastRunAt: oldIso, lastSuccessAt: null, lastError: 'persistent_backup_bucket_not_configured' }
  };
  store['visitor_stats/total'] = { ...(store['visitor_stats/total'] || {}), updatedAt: nowIso };
  const res = await fetch(`${baseUrl}/api/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, 'healthy');
  assert.deepEqual(body.persistedAutomation.warn, ['weeklyBackup']);
  assert.deepEqual(body.persistedAutomation.blockingStale, []);
  assert.ok(body.persistedAutomation.stale.includes('weeklyBackup'));
});

test('/api/health: 다른 자동화가 지연되면 여전히 degraded 로 실패 판정된다', async () => {
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
  const entry = { lastRunAt: nowIso, lastSuccessAt: nowIso, lastError: null };
  store['system_status/automation'] = {
    scheduleWatcher: { lastRunAt: oldIso, lastSuccessAt: oldIso, lastError: null },
    autoCleanup: entry, dailyInspection: entry, weeklySelfCheck: entry,
    weeklyBackup: { lastRunAt: oldIso, lastSuccessAt: null, lastError: 'persistent_backup_bucket_not_configured' }
  };
  const res = await fetch(`${baseUrl}/api/health`);
  const body = await res.json();
  assert.equal(body.status, 'degraded');
  assert.deepEqual(body.persistedAutomation.blockingStale, ['scheduleWatcher']);
});

test('/api/health 는 Firestore system_status 기록으로 상태를 판단한다', async () => {
  const iso = new Date().toISOString();
  const entry = { lastRunAt: iso, lastSuccessAt: iso, lastError: null };
  store['system_status/automation'] = { scheduleWatcher: entry, autoCleanup: entry, dailyInspection: entry, weeklyBackup: entry, weeklySelfCheck: entry };
  const res = await fetch(`${baseUrl}/api/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.persistedAutomation.stale, []);
  assert.equal(body.persistedAutomation.tasks.weeklyBackup.lastSuccessAt, iso);
});

test('인증 없는 크론 호출은 실행 기록을 남기지 않는다', async () => {
  const count = () => writes.filter((w) => w.key === 'system_status/automation').length;
  const beforeCount = count();
  const res = await fetch(`${baseUrl}/api/cron/weekly-backup`);
  assert.equal(res.status, 401);
  assert.equal(count(), beforeCount);
});

test('/api/visit 은 서버에서 total·daily 를 함께 올리고 누적 수를 돌려준다', async () => {
  store['visitor_stats/total'] = { count: 9999, unique: 100 };
  const res = await fetch(`${baseUrl}/api/visit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'ios', newDailyUnique: true, newEverUnique: true }) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.total, 10000);
  assert.equal(store['visitor_stats/total'].count, 10000);
  assert.equal(store['visitor_stats/total'].unique, 101);
  assert.equal(store[`visitor_stats/daily-${body.dateKey}`].count, 1);
  assert.equal(store[`visitor_stats/daily-${body.dateKey}`].unique, 1);
});

test('/api/app-events 는 허용 카테고리·키만 받고 잘못된 입력은 400', async () => {
  assert.deepEqual(sanitizeAppEvents({ actions: { wage_calc: 3, 'bad key!': 1 }, evil: { x: 1 }, blocks: { 'log-card': 999 } }), { actions: { wage_calc: 3 }, blocks: { 'log-card': 50 } });
  const bad = await fetch(`${baseUrl}/api/app-events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: { evil: { a: 1 } } }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(`${baseUrl}/api/app-events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: { terminals: { hjnc: 2 } } }) });
  assert.equal(ok.status, 200);
});

test('KST 시간대 슬롯', () => {
  assert.equal(kstHourSlotFromMs(Date.parse('2026-12-06T22:00:00Z')), 'h06_12'); // 07시 KST
});

test('/api/analytics-summary 는 ships·posts·work_logs 를 전체 읽지 않고 count() 집계로 센다', async () => {
  store['ships/a'] = { name: 'A' }; store['ships/b'] = { name: 'B', deletedAt: 1 };
  store['posts/p'] = { title: 'p' };
  store['work_logs/w1'] = { date: 'x' }; store['work_logs/w2'] = { date: 'y', deletedAt: 2 };
  fullGets = 0; countCalls = 0;
  const res = await fetch(`${baseUrl}/api/analytics-summary`);
  const body = await res.json();
  assert.equal(body.collections.shipsCount, 1);
  assert.equal(body.collections.workLogsCount, 1);
  assert.equal(body.collections.totalWorkLogsRawCount, 2);
  assert.equal(fullGets, 0);
  assert.ok(countCalls >= 6);
});

test('클라이언트는 visitor_stats 에 직접 쓰지 않고 규칙도 클라이언트 쓰기를 막는다', () => {
  const appJs = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  assert.equal(/collection\("visitor_stats"\)[^;]*\.(set|update)\(/.test(appJs), false);
  assert.ok(appJs.includes('/api/visit'));
  assert.ok(appJs.includes('/api/app-events'));
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  const block = rules.slice(rules.indexOf('match /visitor_stats/{statId}'), rules.indexOf('match /visitor_stats/{statId}') + 300);
  assert.ok(block.includes('allow create, update: if false;'));
});
