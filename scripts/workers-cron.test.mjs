import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ⏰ Cloudflare Workers Cron Trigger 회귀 방지 (2026-11-23)
// 배경: GitHub Actions 예약 실행이 2026-08-27 이후 '느린 레인'으로 밀려 매시간 크론이
//       7~8시간 간격(하루 3회)으로만 돌았습니다. 매시간 선박 스케줄 감시의 주 경로를
//       Cloudflare Cron Trigger '5 * * * *' 로 옮기고, worker/index.ts 의 scheduled
//       핸들러가 그 문자열을 /api/cron/* 로 매핑합니다.
//       → wrangler.jsonc 의 크론과 worker 매핑 표가 어긋나면 조용히 실행되지 않으므로 여기서 고정합니다.

const ROOT = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), 'utf8');

/**
 * 주석을 제거해 JSONC 를 JSON 으로 파싱합니다.
 * 2026-11-29: 문자열 안의 슬래시-별 조합(예: /api 의 와일드카드 경로)과
 * 크론 표기의 별-슬래시 조합(예: 10분 간격 크론)을 정규식이 주석으로 오인해 JSON 이 깨졌습니다.
 * 그래서 문자열 상태를 추적하는 작은 스캐너로 바꿉니다(설정 파일 한정, 이스케이프 처리 포함).
 */
function parseJsonc(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

const wrangler = parseJsonc(read('wrangler.jsonc'));
const worker = read('worker/index.ts');
const crons = wrangler.triggers?.crons ?? [];

test('wrangler.jsonc 에 5분 크론(*/5 * * * *)이 등록되어 있다', () => {
  // 2026-11-29: Cloudflare Free 플랜의 크론 5개 제한 때문에 기존 매시간 '5 * * * *' 을
  //   5분 크론으로 합쳤습니다. 정각(:00 UTC) 실행에서 기존 선박 스케줄 감시도 함께 돕니다.
  assert.ok(crons.includes('*/5 * * * *'), "5분 크론 '*/5 * * * *' 이 없습니다");
  assert.ok(!crons.includes('*/10 * * * *'), "이전 10분 크론 '*/10 * * * *' 이 남아 있습니다");
  assert.ok(!crons.includes('5 * * * *'), "합쳐진 '5 * * * *' 크론이 남아 있습니다");
  assert.ok(crons.length <= 5, 'Cloudflare Workers Free 플랜은 계정당 Cron Trigger 5개까지입니다');
});

test('기존 매일·매주 크론 4종은 그대로 유지된다', () => {
  for (const cron of ['0 3 * * *', '0 0 * * SUN', '0 19 * * *', '0 20 * * SUN']) {
    assert.ok(crons.includes(cron), `${cron} 크론이 사라졌습니다`);
  }
});

test('일일 점검 크론은 Cloudflare 단독 — vercel.json 에 중복 등록하지 않는다', () => {
  // 2026-11-27: vercel.json crons 와 wrangler triggers.crons 가 같은 '0 19 * * *' 로
  //   동시에 돌면서 매일 04:00:09·04:01:02 에 같은 점검 메일이 2통 발송됐습니다.
  const vercel = JSON.parse(read('vercel.json'));
  const paths = (vercel.crons ?? []).map((c) => c.path);
  assert.ok(
    !paths.includes('/api/cron/daily-inspection'),
    'vercel.json 에 일일 점검 크론이 있으면 Cloudflare 크론과 함께 메일이 2통 발송됩니다'
  );
  assert.ok(crons.includes('0 19 * * *'), 'Cloudflare 쪽 일일 점검 크론은 유지되어야 합니다');
});

test('worker scheduled 핸들러가 모든 크론을 /api/cron/* 로 매핑한다', () => {
  const table = worker.slice(worker.indexOf('const CRON_TASKS'), worker.indexOf('}', worker.indexOf('const CRON_TASKS')));
  for (const cron of crons) {
    assert.ok(table.includes(`'${cron}'`), `CRON_TASKS 에 '${cron}' 매핑이 없습니다`);
  }
  assert.match(table, /'\*\/5 \* \* \* \*':\s*'\/api\/cron\/hanjin-work-orders'/, '5분 크론은 한진 작업 오더 수집을 호출해야 합니다');
  assert.match(worker, /'\/api\/cron\/schedule-watch'/, '정각 실행에서 선박 스케줄 감시도 함께 호출해야 합니다');
});

test('선박 스케줄 감시 워크플로는 대상 URL 을 저장소 variable 로 덮어쓸 수 있다', () => {
  const workflow = read('.github/workflows/cron-schedule-watch.yml');
  // 2026-11-23: GitHub App 에 workflows 권한이 없어 워크플로 파일 자체는 앱이 수정할 수 없습니다.
  // 전환은 저장소 variable SCHEDULE_WATCH_URL 로 하고, 파일 기본값은 보조 트리거용으로 남겨 둡니다.
  assert.match(workflow, /APP_URL: \$\{\{ vars\.SCHEDULE_WATCH_URL \|\| 'https:\/\/busan-hak-port-info\.vercel\.app' \}\}/,
    'SCHEDULE_WATCH_URL variable 로 대상 URL 을 바꿀 수 있어야 합니다');
});

test('정적 호스팅 클라이언트의 폴백 API 주소도 workers.dev 를 가리킨다', () => {
  // GitHub Pages 등 정적 호스팅에서 앱을 열면 이 주소로 API 를 호출합니다.
  // vercel.app 이 2026-12-20 종료되므로 폴백이 옛 주소를 가리키면 그때부터 로그인·기록이 끊깁니다.
  const appJs = read('public/js/app.js');
  assert.match(appJs, /const FALLBACK_PRODUCTION_API_ORIGIN = "https:\/\/busan-hak-port-info\.luxrank\.workers\.dev";/);
});

test('주간 자가 점검 워크플로도 대상 URL 을 variable 로 덮어쓸 수 있다', () => {
  const workflow = read('.github/workflows/weekly-self-check.yml');
  assert.match(workflow, /SELF_CHECK_BASE_URL: \$\{\{ vars\.SELF_CHECK_BASE_URL \|\| 'https:\/\/busan-hak-port-info\.vercel\.app' \}\}/);
});
