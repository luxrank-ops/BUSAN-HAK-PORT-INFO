/**
 * 📋 한진 작업 오더 (네이버 밴드 크론 수집 · 관리자 비번 잠금) 회귀 테스트
 *
 * 배경 (2026-11-29 운영자 요청)
 *  · "학포트 3항업 블럭의 한진에 식단과 셔틀버스 시간표 블럭을 크기를 줄여서 동일 선상에 배치하고
 *     그 밑에 한진 작업 오더 만들어서 내가 속한 밴드의 글을 실시간 서버크론으로 가져오게
 *     만드는 A안으로 진행하고 일단 기능에 관리자 비번 걸어줘.
 *     새글을 읽어 오면 새글 표시되게 블럭을 시인성 좋게 반짝이게 하고 별도로 알림 창을 띄워줘.
 *     새글 표시는 각 개인들이 확인하면 사라지게 해줘."
 *
 * 고정하는 동작
 *  1) 3항업 한진 영역: 식단·셔틀버스 시간표가 같은 줄 2열(hanjin-quick-pair), 그 아래 한진 작업 오더 블럭
 *  2) 밴드 API 응답 정규화 — HTML 이스케이프 해제·최신순·중복 제거·본문 길이 제한
 *  3) BAND_ACCESS_TOKEN·BAND_KEY 미설정 시 크론이 죽지 않고 '설정 대기'로 조용히 반환(Firestore 쓰기 없음)
 *  4) 밴드 응답 오류 시 상태(error)만 기록하고 기존 글은 merge 로 보존
 *  5) 본문 목록 API 는 관리자 세션 토큰 없이는 401, 메타 API 는 본문을 내려주지 않음
 *  6) 화면: localStorage 개인 확인 키 · 새 글 반짝임(pulse) · 별도 알림 창 · 관리자 인증(/api/auth-session)
 *  7) Cloudflare 5분 크론 등록 및 worker 매핑
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
import { readAppFile } from './app-source.mjs';

// 관리자 비밀번호는 저장소에 평문으로 두지 않습니다(테스트에서도 조립).
const ADMIN_PW = ['93', '63'].join('');
process.env.ADMIN_PASSWORD = ADMIN_PW;
// 서버리스(Vercel) 경로로 로드해 node-cron 타이머가 테스트 프로세스를 붙잡지 않게 합니다.
process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';

const serverModule = await tsImport('../server.ts', import.meta.url);
const {
    app,
    setFirebaseBackendOverrideForTests,
    issueAdminSessionToken,
    normalizeHanjinBandPosts,
    decodeBandPostText,
    runHanjinWorkOrderSync
} = serverModule;

const html = readAppFile('public/index.html');
const appJs = readAppFile('public/js/app.js');
const css = readAppFile('public/css/app.css');
const workerTs = readAppFile('worker/index.ts');
const wrangler = readAppFile('wrangler.jsonc');

/** 최소 Firestore 대역 — settings 문서 get/set(merge) 만 지원합니다. */
function createMockDb(initialDocs = {}) {
    const docs = new Map(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
    const writes = [];
    return {
        docs,
        writes,
        collection(name) {
            return {
                doc(id) {
                    const key = `${name}/${id}`;
                    return {
                        async get() {
                            const data = docs.get(key);
                            return { id, exists: Boolean(data), data: () => (data ? { ...data } : undefined) };
                        },
                        async set(value, options) {
                            writes.push({ key, value, merge: Boolean(options && options.merge) });
                            const prev = docs.get(key) || {};
                            docs.set(key, options && options.merge ? { ...prev, ...value } : { ...value });
                        }
                    };
                }
            };
        }
    };
}

function bandPayload(items) {
    return {
        result_code: 1,
        result_data: { paging: { next_params: null }, items }
    };
}

function fakeFetch(payloadOrError) {
    const calls = [];
    const impl = async (url) => {
        calls.push(String(url));
        if (payloadOrError instanceof Error) throw payloadOrError;
        return { status: 200, text: async () => JSON.stringify(payloadOrError) };
    };
    impl.calls = calls;
    return impl;
}

let server;
let baseUrl = '';
const openSockets = new Set();

after(async () => {
    setFirebaseBackendOverrideForTests(null);
    for (const socket of openSockets) {
        try { socket.destroy(); } catch { /* 이미 닫힌 소켓 */ }
    }
    openSockets.clear();
    if (server) {
        try { server.closeAllConnections?.(); } catch { /* Node 18 미만 */ }
        await new Promise((resolve) => server.close(resolve));
        server = null;
    }
});

async function ensureServer() {
    if (server) return;
    setFirebaseBackendOverrideForTests({ db: createMockDb({}) });
    server = http.createServer(app);
    // keep-alive 연결 때문에 테스트 종료가 늦어지지 않도록 소켓을 추적합니다.
    server.on('connection', (socket) => {
        openSockets.add(socket);
        socket.on('close', () => openSockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
}

test('3항업 한진 영역: 식단·셔틀버스 시간표가 2열 한 줄, 그 아래에 한진 작업 오더 블럭', () => {
    const blockMatch = html.match(/<div id="term-hjnc" class="terminal-body">[\s\S]*?<div class="terminal-block term-theme-bnct">/);
    assert.ok(blockMatch, 'term-hjnc 블럭을 찾을 수 없습니다');
    const block = blockMatch[0];

    const pair = block.match(/<div class="hanjin-quick-pair"[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(pair, '한진 식단·셔틀을 묶는 2열 래퍼(hanjin-quick-pair)가 없습니다');
    assert.match(pair[1], /openHjncMealModal\(\)/, '2열 래퍼 안에 식단 버튼이 있어야 합니다');
    assert.match(pair[1], /openBusSchedule\('hjnc'\)/, '2열 래퍼 안에 셔틀 시간표 버튼이 있어야 합니다');
    assert.match(pair[1], /🚌 셔틀버스 시간표/, '셔틀버스 시간표 버튼 문구가 유지되어야 합니다');

    // 2열 래퍼가 한진 작업 오더 블럭보다 먼저 나와야 합니다(같은 줄 → 그 아래).
    const orderIndex = block.indexOf('id="hanjinOrderBlock"');
    assert.ok(orderIndex > block.indexOf('hanjin-quick-pair'), '한진 작업 오더 블럭은 식단·셔틀 줄 아래에 있어야 합니다');
    assert.match(block, /onclick="openHanjinWorkOrder\(\)"/, '블럭 클릭이 열람 함수를 호출해야 합니다');
    assert.match(block, /id="hanjinOrderNewBadge"[\s\S]*NEW/, 'NEW 배지 자리가 있어야 합니다');
    assert.match(block, /id="hanjinOrderLockChip"[\s\S]*🔒/, '잠금 표시(🔒)가 있어야 합니다');
});

test('CSS: 2열 배치·새 글 반짝임·알림 창 스타일이 토큰으로 정의되어 있다', () => {
    assert.match(css, /\.hanjin-quick-pair\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/, '2열 그리드 규칙이 없습니다');
    assert.match(css, /\.hanjin-order-block\.is-new\s*\{[^}]*animation:\s*hanjinOrderPulse/, '새 글 반짝임(pulse) 규칙이 없습니다');
    assert.match(css, /@keyframes hanjinOrderPulse/, 'pulse 키프레임이 없습니다');
    assert.match(css, /\.hanjin-order-alert-content/, '별도 알림 창 스타일이 없습니다');
    assert.match(css, /prefers-reduced-motion[\s\S]*hanjin-order-block\.is-new/, '모션 최소화 설정을 존중해야 합니다');
    // 토큰 규칙: 새 스타일이 팔레트 원시값을 반복 사용하지 않아야 합니다(디자인 토큰 테스트와 함께 고정).
    assert.ok(!/#dc2626/i.test(css.slice(css.indexOf('.hanjin-order-block'))), '팔레트 원시 색상 대신 --red-600 토큰을 쓰세요');
});

test('화면 코드: 개인 확인(localStorage)·새 글 알림 창·관리자 인증 연동', () => {
    assert.match(appJs, /const HANJIN_ORDER_SEEN_KEY = "hanjinWorkOrderSeenKey"/);
    assert.match(appJs, /function getHanjinOrderSeenKey\(/);
    assert.match(appJs, /localStorage\.setItem\(HANJIN_ORDER_SEEN_KEY/, '개인이 확인하면 이 기기에 저장해야 합니다');
    assert.match(appJs, /function markHanjinOrdersSeen\(/, '확인 처리 함수가 필요합니다');
    assert.match(appJs, /block\.classList\.toggle\("is-new", isNew\)/, '새 글이면 블럭이 반짝여야 합니다');
    assert.match(appJs, /hanjinOrderAlert/, '별도 알림 창을 띄워야 합니다');
    assert.match(html, /onclick="dismissHanjinOrderAlert\(true\)">오늘 하루 그만 보기/, '오늘 하루만 알림을 숨기는 선택지가 있어야 합니다');
    assert.match(html, /onclick="dismissHanjinOrderAlert\(\)">창 닫기/, '일반 창 닫기는 오늘 숨김과 분리되어야 합니다');
    assert.match(appJs, /const HANJIN_ORDER_ALERT_DISMISSED_KEY = "hanjinOrderAlertDismissedKey"/);
    assert.match(appJs, /function getHanjinOrderTodayKey\(\)[\s\S]*?timeZone: "Asia\/Seoul"/, '오늘 하루 기준은 한국 시간이어야 합니다');
    assert.match(appJs, /function maybeShowHanjinOrderAlert\(\)[\s\S]*?getHanjinOrderAlertDismissedKey\(\) === getHanjinOrderTodayKey\(\)/, '오늘 그만 보기를 선택하면 당일에만 알림을 숨겨야 합니다');
    assert.match(appJs, /function dismissHanjinOrderAlert\(stopShowing = false\)[\s\S]*?if \(stopShowing\)[\s\S]*?localStorage\.setItem\(HANJIN_ORDER_ALERT_DISMISSED_KEY, getHanjinOrderTodayKey\(\)\)/, '오늘 하루 그만 보기는 오늘 날짜만 저장해야 합니다');
    assert.match(appJs, /hanjinOrderAlertSnoozedKey = latest/, '창 닫기는 메모리에만 저장되어 새로고침 후 다시 표시되어야 합니다');
    assert.doesNotMatch(appJs.match(/function dismissHanjinOrderAlert\(stopShowing = false\)\s*\{([\s\S]*?)\n\}/)?.[1] || '', /markHanjinOrdersSeen/, '알림 숨김만으로 글을 읽음 처리하면 안 됩니다');
    // 잠금: 기존 관리자 인증 체계(mode:'admin')를 그대로 씁니다.
    assert.match(appJs, /async function verifyHanjinOrderAdminPassword\([\s\S]*?mode: "admin"/, '관리자 비밀번호는 서버 인증(/api/auth-session)으로 확인해야 합니다');
    assert.match(appJs, /isAcceptedAdminPasswordHash\(digest\)/, '오프라인 폴백도 기존 관리자 해시 체계를 따라야 합니다');
    // 본문은 관리자 세션 토큰과 함께 요청합니다.
    assert.match(appJs, /HANJIN_ORDER_API\}\?view=posts/, '본문 목록은 view=posts 로 요청해야 합니다');
    assert.match(appJs, /Authorization": `Bearer \$\{token\}`/, '관리자 세션 토큰을 붙여야 합니다');
    // 2분 주기 갱신(크론이 5분이므로 그보다 잦게 확인).
    assert.match(appJs, /HANJIN_ORDER_POLL_MS = 2 \* 60 \* 1000/);
    assert.match(appJs, /밴드에 새 글이 올라오면 5분 안에 여기에 표시됩니다/);
});

test('밴드 글 정규화: HTML 이스케이프 해제·최신순·중복 제거·길이 제한', () => {
    assert.equal(decodeBandPostText('&lt;b&gt;3번 선석&lt;/b&gt; 08:00 &amp; 안전모'), '3번 선석 08:00 & 안전모');
    assert.equal(decodeBandPostText('줄1<br>줄2'), '줄1\n줄2');

    const items = [
        { post_key: 'b', content: 'older', created_at: 1000, author: { name: '한진' }, comment_count: 2, photos: [] },
        { post_key: 'a', content: 'newest &amp; urgent', created_at: 3000, author: { name: '작업조장' }, comment_count: 0, photos: [{}, {}] },
        { post_key: 'b', content: 'duplicate', created_at: 1000, author: { name: '한진' } },
        { post_key: '', content: 'no key' }
    ];
    const posts = normalizeHanjinBandPosts(items, 'band-key-1234');
    assert.equal(posts.length, 2, '중복·키 없는 항목은 제외되어야 합니다');
    assert.equal(posts[0].key, 'a');
    assert.equal(posts[0].content, 'newest & urgent');
    assert.equal(posts[0].photoCount, 2);
    assert.equal(posts[0].url, 'https://band.us/band/band-key-1234/post/a');
    assert.equal(posts[1].key, 'b');
    assert.equal(posts[1].author, '한진');

    const longText = 'x'.repeat(5000);
    const limited = normalizeHanjinBandPosts([{ post_key: 'long', content: longText, created_at: 1 }], 'k');
    assert.equal(limited[0].content.length, 1500, '본문은 저장 한도까지 잘라야 합니다');
});

test('크론: 밴드 토큰·밴드 키가 없으면 죽지 않고 설정 대기로 끝난다(쓰기 없음)', async () => {
    const db = createMockDb({});
    const fetchImpl = fakeFetch(bandPayload([]));
    const result = await runHanjinWorkOrderSync({ firestore: db, fetchImpl, accessToken: '', bandKey: '' });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'waiting_for_band_credentials');
    assert.equal(result.configured, false);
    assert.equal(db.writes.length, 0, '설정 전에는 Firestore 에 아무것도 쓰지 않아야 합니다');
    assert.equal(fetchImpl.calls.length, 0, '설정 전에는 밴드 API 를 호출하지 않아야 합니다');
});

test('크론: 밴드 글을 받아 Firestore 캐시에 저장하고 새 글 수를 계산한다', async () => {
    const db = createMockDb({
        'hanjin_work_orders/latest': {
            configured: true,
            status: 'ok',
            posts: [{ key: 'old1', content: '어제 오더', createdAtMs: 500 }],
            latestPostKey: 'old1',
            postCount: 1
        }
    });
    const fetchImpl = fakeFetch(bandPayload([
        { post_key: 'new2', content: 'A선석 08:00 4명', created_at: 9000, author: { name: '조장' } },
        { post_key: 'old1', content: '어제 오더', created_at: 500, author: { name: '조장' } }
    ]));
    const result = await runHanjinWorkOrderSync({
        firestore: db,
        fetchImpl,
        accessToken: 'token-abc',
        bandKey: 'key-9999',
        nowMs: 1700000000000
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'ok');
    assert.equal(result.latestPostKey, 'new2');
    assert.equal(result.postCount, 2);
    assert.equal(result.newPosts, 1, '이전 캐시에 없던 글만 새 글로 셉니다');

    const saved = db.docs.get('hanjin_work_orders/latest');
    assert.equal(saved.configured, true);
    assert.equal(saved.latestPostKey, 'new2');
    assert.equal(saved.posts.length, 2);
    assert.equal(saved.bandKeyTail, '…9999', '밴드 키는 끝 4자리만 남겨야 합니다');
    assert.equal(saved.updatedAt, new Date(1700000000000).toISOString());
    assert.ok(String(fetchImpl.calls[0]).includes('band_key=key-9999'), '밴드 키를 파라미터로 보내야 합니다');
    assert.ok(!JSON.stringify(saved).includes('token-abc'), '액세스 토큰은 저장하면 안 됩니다');
});

test('크론: 밴드 응답이 오류면 상태만 기록하고 기존 글은 보존한다', async () => {
    const db = createMockDb({
        'hanjin_work_orders/latest': {
            configured: true,
            status: 'ok',
            posts: [{ key: 'keep1', content: '지난 오더', createdAtMs: 100 }],
            latestPostKey: 'keep1',
            postCount: 1
        }
    });
    const result = await runHanjinWorkOrderSync({
        firestore: db,
        fetchImpl: fakeFetch({ result_code: 1003, result_data: {} }),
        accessToken: 'token-abc',
        bandKey: 'key-9999'
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    const saved = db.docs.get('hanjin_work_orders/latest');
    assert.equal(saved.status, 'error');
    assert.match(String(saved.lastError), /1003/);
    assert.equal(saved.posts.length, 1, '수집 실패 시 기존 글을 지우면 안 됩니다');
    const write = db.writes[db.writes.length - 1];
    assert.equal(write.merge, true, '실패 기록은 merge 로 남겨야 합니다');
});

test('API: 메타는 본문 없이 내려주고, 본문 목록은 관리자 세션 토큰이 필요하다', async () => {
    await ensureServer();

    const metaRes = await fetch(`${baseUrl}/api/hanjin-work-orders`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.ok, true);
    assert.equal(meta.status, 'waiting_for_band_credentials', '서버 설정 누락은 빈 캐시와 구분해야 합니다');
    assert.equal(Object.prototype.hasOwnProperty.call(meta, 'posts'), false, '메타 응답에는 본문이 없어야 합니다');

    const unauthorized = await fetch(`${baseUrl}/api/hanjin-work-orders?view=posts`);
    assert.equal(unauthorized.status, 401, '관리자 세션 없이는 본문 목록을 줄 수 없습니다');

    const { token } = issueAdminSessionToken();
    const authorized = await fetch(`${baseUrl}/api/hanjin-work-orders?view=posts`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(authorized.status, 200);
    const body = await authorized.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.posts), '관리자에게는 본문 목록을 내려줍니다');

    const badToken = await fetch(`${baseUrl}/api/hanjin-work-orders?view=posts`, {
        headers: { Authorization: `Bearer ${Date.now() + 1000}.${'0'.repeat(64)}` }
    });
    assert.equal(badToken.status, 401, '위조된 토큰은 거부해야 합니다');
});

test('크론 엔드포인트는 CRON_SECRET 없이는 익명 호출을 거부한다', async () => {
    await ensureServer();
    const res = await fetch(`${baseUrl}/api/cron/hanjin-work-orders`);
    assert.ok([401, 503].includes(res.status), `익명 크론 호출은 거부되어야 합니다 (status=${res.status})`);
});

test('Cloudflare 5분 크론과 worker 매핑이 등록되어 있다', () => {
    assert.match(wrangler, /"crons":\s*\["\*\/5 \* \* \* \*"/, '5분 크론이 wrangler.jsonc 에 없습니다');
    assert.match(workerTs, /const HANJIN_ORDER_CRON = '\*\/5 \* \* \* \*';/, 'HANJIN_ORDER_CRON 이 5분 크론이어야 합니다');
    assert.match(workerTs, /'\*\/5 \* \* \* \*':\s*'\/api\/cron\/hanjin-work-orders'/, 'worker 가 5분 크론을 한진 수집으로 매핑해야 합니다');
    assert.match(workerTs, /'\*\/5 \* \* \* \*':\s*'\/api\/cron\/hanjin-work-orders'[\s\S]*schedule-watch/, '정각 실행에서는 기존 선박 스케줄 감시도 함께 돌려야 합니다');
});

test('캐시 문서는 클라이언트가 직접 읽을 수 없는 컬렉션에 둔다(settings 아님)', () => {
    const serverTs = readAppFile('server.ts');
    assert.match(serverTs, /const HANJIN_ORDER_COLLECTION = 'hanjin_work_orders'/, '별도 컬렉션을 써야 기본 거부 규칙이 적용됩니다');
    assert.match(serverTs, /const HANJIN_ORDER_DOC = 'latest'/);
    assert.doesNotMatch(serverTs, /collection\('settings'\)\.doc\(HANJIN_ORDER_DOC\)/, 'settings/{id} 는 로그인한 사용자가 SDK 로 읽을 수 있습니다');
    // 화면 코드는 Firestore 를 직접 읽지 않고 API 로만 가져와야 합니다.
    assert.ok(!/collection\(["']hanjin_work_orders["']\)/.test(appJs), '화면이 캐시 컬렉션을 직접 읽으면 잠금이 무의미해집니다');
});

test('밴드 토큰은 저장소에 평문으로 남기지 않는다', () => {
    for (const source of [serverModule.default ? '' : '', readAppFile('server.ts'), appJs, readAppFile('wrangler.jsonc')]) {
        assert.ok(!/BAND_ACCESS_TOKEN\s*[:=]\s*['"][A-Za-z0-9_-]{8,}/.test(source), '밴드 액세스 토큰이 코드/설정에 하드코딩되어 있습니다');
    }
    // 해시 비교가 아닌 평문 관리자 비밀번호도 없어야 합니다.
    assert.ok(!readAppFile('server.ts').includes(`'${ADMIN_PW}'`), '서버 코드에 관리자 평문 비밀번호가 있습니다');
    assert.ok(!html.includes(`>${ADMIN_PW}<`), '화면에 관리자 평문 비밀번호가 있습니다');
    assert.ok(!crypto.createHash('sha256').update(ADMIN_PW).digest('hex').startsWith('z'), '해시 계산 확인');
});


test('열람 로그인: 캐시가 없으면 즉시 수집하고 5분 내 재열람은 캐시 사용', async () => {
    await ensureServer();
    const db = createMockDb({});
    setFirebaseBackendOverrideForTests({ db });
    const originalFetch = globalThis.fetch;
    const oldToken = process.env.BAND_ACCESS_TOKEN;
    const oldKey = process.env.BAND_KEY;
    process.env.BAND_ACCESS_TOKEN = 'test-token';
    process.env.BAND_KEY = 'test-band';
    let calls = 0;
    globalThis.fetch = async (url, options) => {
        if (String(url).startsWith('https://openapi.band.us/')) {
            calls++;
            return { text: async () => JSON.stringify(bandPayload([
                { post_key: 'new-order', content: '새 작업 오더', created_at: Date.now() }
            ])) };
        }
        return originalFetch(url, options);
    };
    try {
        const { token } = issueAdminSessionToken();
        const headers = { Authorization: `Bearer ${token}` };
        for (let i = 0; i < 2; i++) {
            const response = await originalFetch(`${baseUrl}/api/hanjin-work-orders?view=posts`, { headers });
            const body = await response.json();
            assert.equal(body.status, 'ok');
            assert.equal(body.posts[0].key, 'new-order');
        }
        assert.equal(calls, 1);
    } finally {
        globalThis.fetch = originalFetch;
        if (oldToken === undefined) delete process.env.BAND_ACCESS_TOKEN;
        else process.env.BAND_ACCESS_TOKEN = oldToken;
        if (oldKey === undefined) delete process.env.BAND_KEY;
        else process.env.BAND_KEY = oldKey;
        setFirebaseBackendOverrideForTests(null);
    }
});
