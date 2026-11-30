import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import middlewareDefault, { shouldRetireLegacyHost, config as middlewareConfig } from '../middleware.js';
import {
    LEGACY_CUTOVER_AT_ISO,
    LEGACY_CUTOVER_AT_MS,
    LEGACY_RETIRED_TITLE,
    LEGACY_RETIRED_MESSAGE,
    isLegacyHostname,
    isLegacyCutoverActive,
    isLegacyBlockExemptPath,
    createLegacyCutoverMiddleware
} from '../shared/legacy-cutover.mjs';
import { readAppHtml, readAppFile } from './app-source.mjs';

// 🚫 옛 주소(busan-hak-port-info.vercel.app) 서비스 종료 — 2026-12-01 00:00 KST
// - 종료 이후 옛 주소: 앱 화면·기능·API 를 전혀 쓰지 못하고 정중한 안내 문구만 보입니다.
// - 안내 화면에는 새 주소 URL·링크·닫기 버튼이 없습니다(사용자 지시 2026-11-30).
// - 새 주소(workers.dev)·비상 주소(web.app)는 종료 이후에도 그대로 동작합니다.

const BEFORE = Date.parse('2026-11-30T14:59:59.999Z');
const AT = Date.parse('2026-11-30T15:00:00.000Z');
const AFTER = Date.parse('2026-12-01T09:00:00.000Z');

const LEGACY_HOST = 'busan-hak-port-info.vercel.app';
const LEGACY_PREVIEW_HOST = 'busan-hak-port-info-git-main-luxrank.vercel.app';
const NEW_HOST = 'busan-hak-port-info.luxrank.workers.dev';

const html = readAppHtml();
const gateJs = readAppFile('public/js/legacy-cutover.js');

/* ── 1. 기준 시각·문구 ─────────────────────────────────────────────────── */
test('종료 기준은 정확히 2026-12-01 00:00 KST (UTC 2026-11-30T15:00:00Z)', () => {
    assert.equal(LEGACY_CUTOVER_AT_ISO, '2026-11-30T15:00:00Z');
    assert.equal(LEGACY_CUTOVER_AT_MS, Date.parse('2026-12-01T00:00:00+09:00'));
    assert.equal(new Date(LEGACY_CUTOVER_AT_MS).toISOString(), '2026-11-30T15:00:00.000Z');
    // Vercel 미들웨어(자체 완결 파일)가 같은 시각을 쓰는지 소스로 대조합니다.
    const middlewareSource = readFileSync(new URL('../middleware.js', import.meta.url), 'utf8');
    assert.ok(middlewareSource.includes(`'${LEGACY_CUTOVER_AT_ISO}'`), 'middleware.js 의 종료 시각이 shared 모듈과 다릅니다');
});

test('안내 문구는 정중한 두 문장만 쓴다', () => {
    assert.equal(LEGACY_RETIRED_TITLE, '이 주소는 이제 사용하지 않습니다.');
    assert.equal(LEGACY_RETIRED_MESSAGE, '변경된 새 주소로 접속해 주시기 바랍니다.');
});

/* ── 2. 호스트·경로 판정 ──────────────────────────────────────────────── */
test('옛 주소(vercel.app 운영·프리뷰)만 종료 대상이다', () => {
    assert.equal(isLegacyHostname(LEGACY_HOST), true);
    assert.equal(isLegacyHostname(LEGACY_PREVIEW_HOST), true);
    assert.equal(isLegacyHostname('BUSAN-HAK-PORT-INFO.VERCEL.APP'), true);
    assert.equal(isLegacyHostname('busan-hak-port-info.vercel.app:443'), true);
    for (const host of [NEW_HOST, 'busan-hak-port.web.app', 'localhost', '127.0.0.1:3000', '', 'notvercel.app', 'vercel.app.evil.com']) {
        assert.equal(isLegacyHostname(host), false, `${host} 는 종료 대상이 아니어야 합니다`);
    }
});

test('종료 시각 경계: 1ms 전은 통과, 정각부터 차단', () => {
    assert.equal(isLegacyCutoverActive(LEGACY_HOST, BEFORE), false);
    assert.equal(isLegacyCutoverActive(LEGACY_HOST, AT), true);
    assert.equal(isLegacyCutoverActive(LEGACY_HOST, AFTER), true);
    assert.equal(isLegacyCutoverActive(NEW_HOST, AFTER), false);
});

test('헬스체크·서버 크론만 예외로 통과한다', () => {
    assert.equal(isLegacyBlockExemptPath('/api/health'), true);
    assert.equal(isLegacyBlockExemptPath('/api/cron/daily-inspection'), true);
    assert.equal(isLegacyBlockExemptPath('/api/cron-daily-inspection'), true);
    assert.equal(isLegacyBlockExemptPath('/api/config'), false);
    assert.equal(isLegacyBlockExemptPath('/api/healthz'), false);
    assert.equal(isLegacyBlockExemptPath('/'), false);
});

/* ── 3. Express 미들웨어(서버 이중 차단) ───────────────────────────────── */
function fakeRes() {
    const res = {
        statusCode: 0,
        headers: {},
        body: undefined,
        setHeader(name, value) { res.headers[String(name).toLowerCase()] = value; },
        status(code) { res.statusCode = code; return res; },
        type(value) { res.headers['content-type'] = value; return res; },
        json(body) { res.body = body; return res; },
        send(body) { res.body = body; return res; }
    };
    return res;
}
function callGate({ host, path, now }) {
    let nextCalled = false;
    const res = fakeRes();
    const gate = createLegacyCutoverMiddleware({ now: () => now });
    gate({ headers: { host }, path }, res, () => { nextCalled = true; });
    return { nextCalled, res };
}

test('서버: 종료 전 옛 주소는 그대로 통과한다', () => {
    assert.equal(callGate({ host: LEGACY_HOST, path: '/api/config', now: BEFORE }).nextCalled, true);
});

test('서버: 종료 후 옛 주소 /api 는 410 JSON 만 돌려준다', () => {
    const { nextCalled, res } = callGate({ host: LEGACY_HOST, path: '/api/config', now: AT });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, 'legacy_address_retired');
    assert.equal(res.body.message, LEGACY_RETIRED_MESSAGE);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-hakport-legacy-cutover'], 'blocked');
});

test('서버: 종료 후 옛 주소 페이지 경로는 안내 HTML 만 돌려준다', () => {
    const { nextCalled, res } = callGate({ host: LEGACY_HOST, path: '/', now: AFTER });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 410);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.ok(res.body.includes(LEGACY_RETIRED_TITLE));
    assert.ok(res.body.includes(LEGACY_RETIRED_MESSAGE));
    assert.ok(!/https?:\/\//.test(res.body), '안내 페이지에 URL 이 남아 있습니다');
    assert.ok(!res.body.includes('workers.dev'), '안내 페이지에 새 주소가 남아 있습니다');
    assert.ok(!/<a\b/i.test(res.body), '안내 페이지에 링크가 남아 있습니다');
});

test('서버: 종료 후에도 헬스체크·크론·새 주소는 통과한다', () => {
    assert.equal(callGate({ host: LEGACY_HOST, path: '/api/health', now: AFTER }).nextCalled, true);
    assert.equal(callGate({ host: LEGACY_HOST, path: '/api/cron/daily-inspection', now: AFTER }).nextCalled, true);
    assert.equal(callGate({ host: NEW_HOST, path: '/api/config', now: AFTER }).nextCalled, true);
    assert.equal(callGate({ host: 'busan-hak-port.web.app', path: '/api/config', now: AFTER }).nextCalled, true);
    // x-forwarded-host 가 여러 홉이어도 첫 호스트로 판정합니다.
    const res = fakeRes();
    let nextCalled = false;
    createLegacyCutoverMiddleware({ now: () => AFTER })(
        { headers: { 'x-forwarded-host': `${LEGACY_HOST}, proxy.internal` }, path: '/api/config' },
        res,
        () => { nextCalled = true; }
    );
    assert.equal(nextCalled, false);
});

/* ── 4. Vercel Routing Middleware ───────────────────────────────────────── */
test('Vercel 미들웨어: matcher 는 /api 를 제외한다(서버가 410 담당)', () => {
    assert.ok(Array.isArray(middlewareConfig.matcher));
    assert.ok(middlewareConfig.matcher.every((pattern) => pattern.includes('api') === false || pattern.includes('?!api')));
});

test('Vercel 미들웨어: 종료 판정이 shared 모듈과 일치한다', () => {
    assert.equal(shouldRetireLegacyHost(LEGACY_HOST, BEFORE), false);
    assert.equal(shouldRetireLegacyHost(LEGACY_HOST, AT), true);
    assert.equal(shouldRetireLegacyHost(LEGACY_PREVIEW_HOST, AFTER), true);
    assert.equal(shouldRetireLegacyHost(NEW_HOST, AFTER), false);
    assert.equal(shouldRetireLegacyHost('busan-hak-port.web.app', AFTER), false);
});

test('Vercel 미들웨어: 검증 스위치로 안내 화면을 즉시 확인할 수 있고 앱 HTML 이 아니다', async () => {
    const request = { headers: new Headers({ 'x-forwarded-host': LEGACY_HOST, 'x-hakport-cutover-preview': '1' }) };
    const res = middlewareDefault(request);
    assert.equal(res.status, 410);
    assert.equal(res.headers.get('x-hakport-legacy-cutover'), 'blocked');
    const body = await res.text();
    assert.ok(body.includes(LEGACY_RETIRED_TITLE));
    assert.ok(body.includes(LEGACY_RETIRED_MESSAGE));
    assert.ok(!/https?:\/\//.test(body), '안내 화면에 URL 이 남아 있습니다');
    assert.ok(!body.includes('workers.dev'));
    assert.ok(!/<a\b/i.test(body), '안내 화면에 링크가 남아 있습니다');
    assert.ok(!body.includes('migrationModal'), '앱 HTML 이 섞였습니다');
});

test('Vercel 미들웨어: ?hakport-cutover=preview 로도 같은 안내 화면을 미리 확인할 수 있다', async () => {
    const request = {
        url: 'https://busan-hak-port-info.vercel.app/?hakport-cutover=preview',
        headers: new Headers({ 'x-forwarded-host': LEGACY_HOST })
    };
    const res = middlewareDefault(request);
    assert.equal(res.status, 410);
    assert.ok((await res.text()).includes(LEGACY_RETIRED_TITLE));
});

test('Vercel 미들웨어: 새 주소는 종료 후에도 그대로 통과한다', () => {
    const res = middlewareDefault({ headers: new Headers({ 'x-forwarded-host': NEW_HOST }) });
    assert.equal(res.headers.get('x-middleware-next'), '1');
});

/* ── 5. 브라우저 게이트 (js/legacy-cutover.js) ─────────────────────────── */
function runGateScript(hostname, nowMs) {
    const classes = new Set();
    const attrs = {};
    const appended = [];
    const root = {
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        appendChild: (node) => { appended.push(node); return node; }
    };
    const head = { appendChild: (node) => { appended.push(node); return node; } };
    class FakeDate extends Date {
        static now() { return nowMs; }
    }
    const sandbox = {
        window: { location: { hostname } },
        document: {
            documentElement: root,
            head,
            getElementById: () => null,
            createElement: (tag) => ({ tag, id: '', textContent: '' })
        },
        Date: FakeDate
    };
    vm.runInNewContext(gateJs, sandbox, { filename: 'legacy-cutover.js' });
    return { sandbox, classes, attrs, appended };
}

test('브라우저 게이트: 종료 전 옛 주소는 아무것도 바꾸지 않는다', () => {
    const run = runGateScript(LEGACY_HOST, BEFORE);
    assert.equal(run.sandbox.window.__HAKPORT_LEGACY_CUTOVER__, undefined);
    assert.equal(run.classes.has('legacy-cutover'), false);
    assert.equal(run.appended.length, 0);
});

test('브라우저 게이트: 종료 후 옛 주소는 앱을 가리고 안내만 남긴다', () => {
    const run = runGateScript(LEGACY_HOST, AT);
    assert.equal(run.sandbox.window.__HAKPORT_LEGACY_CUTOVER__, true);
    assert.equal(run.classes.has('legacy-cutover'), true);
    assert.equal(run.attrs['data-legacy-cutover'], '1');
    assert.equal(run.appended.length, 1);
    const css = run.appended[0].textContent;
    assert.ok(css.includes('body>*:not(#legacyCutoverBlock)'), '앱 본문을 숨기는 규칙이 없습니다');
    assert.ok(css.includes('#legacyCutoverBlock{position:fixed'), '안내 화면이 화면을 덮지 않습니다');
    assert.ok(!/workers\.dev|https?:\/\//.test(css), '차단 스타일에 새 주소가 들어 있습니다');
});

test('브라우저 게이트: 새 주소·보조 주소는 종료 후에도 그대로 동작한다', () => {
    for (const host of [NEW_HOST, 'busan-hak-port.web.app', 'localhost']) {
        const run = runGateScript(host, AFTER);
        assert.equal(run.sandbox.window.__HAKPORT_LEGACY_CUTOVER__, undefined, `${host} 가 차단되었습니다`);
        assert.equal(run.appended.length, 0);
    }
});

/* ── 6. 안내 마크업 — URL·링크·닫기 버튼 없음 ──────────────────────────── */
test('index.html 종료 안내 화면에는 앱 본문·URL·링크·닫기 버튼이 없다', () => {
    const start = html.indexOf('id="legacyCutoverBlock"');
    assert.ok(start > 0, '#legacyCutoverBlock 마크업이 없습니다');
    const end = html.indexOf('<!-- /legacyCutoverBlock -->');
    assert.ok(end > start, '안내 화면 종료 표식이 없습니다');
    const block = html.slice(start, end);

    assert.ok(block.includes('이 주소는 이제 사용하지 않습니다.'), '안내 제목이 없습니다');
    assert.ok(block.includes('변경된 새 주소로 접속해 주시기 바랍니다.'), '안내 문구가 없습니다');
    assert.ok(block.includes('hidden'), '안내 화면은 종료 전 숨김 상태로 시작해야 합니다');
    assert.ok(block.includes('role="dialog"'), '안내 화면에 role="dialog" 가 필요합니다');

    for (const forbidden of ['workers.dev', 'http', '<a ', 'href=', 'button', '✕', '닫기', 'vercel.app', 'migrationGoBtn']) {
        assert.ok(!block.includes(forbidden), `안내 화면에 '${forbidden}' 가 들어 있습니다`);
    }
});

test('종료 이후에는 앱 초기화·이전 안내가 멈춘다', () => {
    const appJs = readAppFile('public/js/app.js');
    const migrationJs = readAppFile('public/js/domain-migration.js');
    assert.ok(appJs.includes('if (window.__HAKPORT_LEGACY_CUTOVER__ === true) return;'), 'app.js 초기화 차단이 없습니다');
    assert.ok(migrationJs.includes('if (window.__HAKPORT_LEGACY_CUTOVER__ === true) return;'), 'domain-migration.js 차단이 없습니다');
    // 게이트 스크립트가 본문 스크립트보다 먼저, head 에서 로드되어야 합니다.
    assert.ok(html.indexOf('js/legacy-cutover.js') < html.indexOf('js/app.js'), '게이트 스크립트가 app.js 보다 먼저 로드되어야 합니다');
    assert.ok(html.indexOf('js/legacy-cutover.js') < html.indexOf('<body'), '게이트 스크립트는 head 에 있어야 합니다');
});

test('차단 스타일은 디자인 토큰만 쓴다(원시 색상값 없음)', () => {
    const css = readAppFile('public/css/app.css');
    const block = css.slice(css.indexOf('.legacy-cutover-block {'));
    assert.ok(block.length > 0, '종료 안내 CSS 가 없습니다');
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), '종료 안내 CSS 에 하드코딩 색상값이 있습니다');
});
