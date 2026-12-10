/**
 * 일일 기능 점검 — wrangler.jsonc 파싱 회귀 방지 테스트 (2026-11-30)
 *
 * 배경
 *   daily-inspection.mjs 가 정규식으로 JSONC 주석을 지우면서, wrangler.jsonc 의
 *   문자열 안 와일드카드 경로(run_worker_first) 부터 5분 간격 크론 표기 사이를
 *   블록 주석으로 오인해 설정을 통째로 지웠습니다.
 *   → 2026-11-30 04:00 KST 점검이 'wrangler.jsonc crons: 파싱 실패' 로 FAIL,
 *     GitHub Actions 는 점검 step 에서 멈춰 규칙 테스트·보고서 커밋까지 건너뛰었습니다.
 *
 * 이 파일이 지키는 것
 *  1. 공용 파서(scripts/lib/jsonc.mjs)가 실제 wrangler.jsonc 를 온전히 읽는다
 *  2. 문자열 안의 와일드카드·5분 크론 표기를 주석으로 오인하지 않는다
 *  3. 일일 점검의 '배포 설정 → wrangler.jsonc' 항목이 실제로 PASS 다
 *  4. 두 스크립트가 같은 공용 파서를 쓰고, 정규식 방식으로 되돌아가지 않는다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseJsonc, stripJsoncComments } from './lib/jsonc.mjs';
import { runInspection } from './daily-inspection.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('공용 JSONC 파서가 wrangler.jsonc 를 온전히 읽는다', () => {
  const wrangler = parseJsonc(read('wrangler.jsonc'));

  // 버그 당시 사라졌던 두 값 — 문자열 안의 와일드카드 경로와 크론 표기
  assert.deepEqual(
    wrangler.assets?.run_worker_first,
    ['/api/*'],
    'run_worker_first 의 "/api/*" 가 주석으로 오인되어 사라졌습니다'
  );
  const crons = wrangler.triggers?.crons ?? [];
  // 2026-12-10: 5분 밴드 수집 크론을 없애고 매시간 '5 * * * *' 로 돌아갔습니다(파서 검증 대상도 이 값).
  assert.ok(crons.includes('5 * * * *'), "매시간 크론 '5 * * * *' 이 파싱되지 않았습니다");
  assert.ok(crons.includes('0 19 * * *'), "일일 점검 크론 '0 19 * * *' 이 파싱되지 않았습니다");
  assert.ok(wrangler.vars?.FIREBASE_PROJECT_ID, '주석 뒤 설정(vars)까지 읽혀야 합니다');
});

test('JSONC 파서는 문자열 안의 슬래시 조합을 주석으로 지우지 않는다', () => {
  const source = [
    '{',
    '  // 줄 주석은 지운다',
    '  "assets": { "run_worker_first": ["/api/*"] },',
    '  "triggers": { "crons": ["*/5 * * * *", "0 19 * * *"] }, /* 블록 주석도 지운다 */',
    '  "url": "https://busan-hak-port-info.luxrank.workers.dev/api/*",',
    '  "escaped": "따옴표 \\" 뒤 슬래시 // 는 문자열",',
    '  "last": true',
    '}',
  ].join('\n');

  const parsed = parseJsonc(source);
  assert.deepEqual(parsed.assets.run_worker_first, ['/api/*']);
  assert.deepEqual(parsed.triggers.crons, ['*/5 * * * *', '0 19 * * *']);
  assert.equal(parsed.url, 'https://busan-hak-port-info.luxrank.workers.dev/api/*');
  assert.equal(parsed.escaped, '따옴표 " 뒤 슬래시 // 는 문자열');
  assert.equal(parsed.last, true);
  assert.equal(stripJsoncComments(source).includes('줄 주석은 지운다'), false);
});

test('일일 점검의 wrangler.jsonc 항목이 FAIL 없이 PASS 다', async () => {
  const result = await runInspection(new Date());
  const wranglerChecks = result.checks.filter(
    (c) => c.name.includes('wrangler.jsonc') || c.name.includes('worker scheduled')
  );

  assert.ok(wranglerChecks.length >= 2, 'wrangler.jsonc/worker scheduled 점검 항목이 사라졌습니다');
  for (const check of wranglerChecks) {
    assert.equal(check.status, 'PASS', `[${check.name}] ${check.detail}`);
  }
  const daily = wranglerChecks.find((c) => c.name.includes('crons 일일 점검'));
  assert.ok(daily, "'wrangler.jsonc crons 일일 점검' 항목이 필요합니다");
  assert.match(daily.detail, /0 19 \* \* \*/);
});

test('방문 집계·이벤트·배지 API가 일일 점검 경로에 포함되어 있다', async () => {
  const result = await runInspection(new Date());
  const expectedRoutes = [
    'POST /api/visit',
    'POST /api/app-events',
    'GET /api/visitor-badge'
  ];
  for (const route of expectedRoutes) {
    const check = result.checks.find((item) => item.category === 'API 라우트' && item.name === route);
    assert.ok(check, `${route} 점검 항목이 없습니다`);
    assert.equal(check.status, 'PASS', `${route}: ${check.detail}`);
  }
});

test('두 스크립트는 같은 공용 파서를 쓰고 정규식 주석 제거로 되돌아가지 않는다', () => {
  const inspection = read('scripts/daily-inspection.mjs');
  const cronTest = read('scripts/workers-cron.test.mjs');

  assert.match(inspection, /import\s+\{\s*parseJsonc\s*\}\s+from\s+'\.\/lib\/jsonc\.mjs'/, '일일 점검은 공용 파서를 임포트해야 합니다');
  assert.match(cronTest, /import\s+\{\s*parseJsonc\s*\}\s+from\s+'\.\/lib\/jsonc\.mjs'/, '크론 테스트도 공용 파서를 임포트해야 합니다');
  // 문자열과 주석을 구분하지 못하는 정규식 주석 제거 금지
  assert.doesNotMatch(inspection, /replace\(\s*\/\\\*\[\\s\\S\]\*\?\\\*\\\//, '정규식 주석 제거가 되살아났습니다');
  assert.doesNotMatch(cronTest, /function parseJsonc\(/, '파서를 다시 복제하지 마세요(공용 modules 사용)');
});
