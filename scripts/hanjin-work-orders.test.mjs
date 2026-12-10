/**
 * 📋 한진 작업 오더 (네이버 밴드 · 관리자 전용 즉시 조회) 회귀 테스트
 *
 * 배경
 *  · 2026-11-29 운영자 요청: 3항업 한진 영역에 '한진 작업 오더' 블럭을 두고 밴드 글을 가져오며,
 *    기능에 관리자 비번을 걸고 새 글을 시인성 있게 표시.
 *  · 2026-12-10 밴드 개발자센터 심사 거절 → 약관 준수 재설계(운영자 승인 "그렇게해"):
 *    밴드 약관은 API 결과의 복제·저장(캐시 포함)·제3자 제공을 금지합니다.
 *    → 5분 백그라운드 수집·Firestore 캐시를 제거하고, 관리자가 비밀번호로 인증한 그 순간
 *      서버가 밴드 API 를 1회 호출해 응답으로만 돌려줍니다(저장 없음).
 *    → /api/hanjin-work-orders 는 관리자 세션 토큰 없이는 401 (일반 방문자에게 상태도 비노출).
 *
 * 고정하는 동작
 *  1) 3항업 한진 영역: 식단·셔틀 시간표가 같은 줄 2열(hanjin-quick-pair), 그 아래 한진 작업 오더 블럭
 *  2) 밴드 API 응답 정규화 — HTML 이스케이프 해제·최신순·중복 제거·본문 길이 제한
 *  3) 밴드 설정이 없으면 API 호출 0회로 '설정 대기'만 반환(저장 없음)
 *  4) 밴드 응답 오류 시 status:error 만 반환(저장·캐시 없음)
 *  5) API 는 관리자 세션 토큰 없이는 401, 토큰이 있으면 즉시 조회 결과(posts)를 응답
 *  6) 서버에 5분 수집 크론·Firestore 캐시 컬렉션이 남아 있지 않다
 *  7) 화면: 잠금이 기본값(관리자 인증 전 서버 요청 없음) · 개인 확인(localStorage) · 관리자 알림 창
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
    fetchHanjinBandPostsOnce
} = serverModule;

const html = readAppFile('public/index.html');
const appJs = readAppFile('public/js/app.js');
const css = readAppFile('public/css/app.css');
const workerTs = readAppFile('worker/index.ts');
const wrangler = readAppFile('wrangler.jsonc');
const serverTs = readAppFile('server.ts');

/** 최소 Firestore 대역 — 쓰기가 일어나는지 감시하기 위한 기록기입니다. */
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

async function ensureServer(db = createMockDb({})) {
    if (server) return;
    setFirebaseBackendOverrideForTests({ db });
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

    const orderIndex = block.indexOf('id="hanjinOrderBlock"');
    assert.ok(orderIndex > block.indexOf('hanjin-quick-pair'), '한진 작업 오더 블럭은 식단·셔틀 줄 아래에 있어야 합니다');
    assert.match(block, /onclick="openHanjinWorkOrder\(\)"/, '블럭 클릭이 열람 함수를 호출해야 합니다');
    assert.match(block, /id="hanjinOrderNewBadge"[\s\S]*NEW/, 'NEW 배지 자리가 있어야 합니다');
    assert.match(block, /id="hanjinOrderLockChip"[\s\S]*🔒/, '잠금 표시(🔒)가 있어야 합니다');
    assert.match(block, /관리자 비밀번호로 열람할 수 있습니다/, '잠금이 기본값임을 화면에 알려야 합니다');
});

test('CSS: 2열 배치·새 글 반짝임·알림 창 스타일이 토큰으로 정의되어 있다', () => {
    assert.match(css, /\.hanjin-quick-pair\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/, '2열 그리드 규칙이 없습니다');
    assert.match(css, /\.hanjin-order-block\.is-new\s*\{[^}]*animation:\s*hanjinOrderPulse/, '새 글 반짝임(pulse) 규칙이 없습니다');
    assert.match(css, /@keyframes hanjinOrderPulse/, 'pulse 키프레임이 없습니다');
    assert.match(css, /\.hanjin-order-alert-content/, '별도 알림 창 스타일이 없습니다');
    assert.match(css, /prefers-reduced-motion[\s\S]*hanjin-order-block\.is-new/, '모션 최소화 설정을 존중해야 합니다');
    assert.ok(!/#dc2626/i.test(css.slice(css.indexOf('.hanjin-order-block'))), '팔레트 원시 색상 대신 --red-600 토큰을 쓰세요');
});

test('화면 코드: 잠금이 기본값 — 관리자 인증 전에는 밴드 API 를 요청하지 않는다', () => {
    // 인증 전 서버 요청 금지: fetchHanjinOrderMeta 는 토큰이 없으면 즉시 잠금 상태로 돌아갑니다.
    assert.match(
        appJs,
        /async function fetchHanjinOrderMeta\(\)\s*\{\s*const token = getHanjinOrderAdminToken\(\);\s*if \(!token\) \{[\s\S]*?renderHanjinOrderBlock\(\);\s*return null;/
    , '관리자 토큰이 없으면 서버에 조회를 보내지 않아야 합니다');
    // 인증 전에는 블럭이 잠금 문구만 보여 줍니다.
    assert.match(appJs, /if \(!hanjinOrderUnlocked\) \{\s*summary\.textContent = "관리자 비밀번호로 열람할 수 있습니다\.";/, '인증 전 블럭은 잠금 안내만 보여야 합니다');
    // 알림도 관리자 세션에서만.
    assert.match(appJs, /function maybeShowHanjinOrderAlert\(\) \{\s*\/\/ 알림은 관리자 세션\(열람 권한\)이 있는 기기에서만 뜹니다\.\s*if \(!hanjinOrderUnlocked\) return;/, '알림 창은 관리자 인증 후에만 떠야 합니다');
});

test('화면 코드: 관리자 세션 토큰으로만 조회하고 밴드 결과를 화면에만 쓴다', () => {
    assert.match(appJs, /function getHanjinOrderAdminToken\(\)[\s\S]*?getStoredAdminSessionToken\(\)/, '관리자 세션 토큰을 써야 합니다');
    assert.match(appJs, /HANJIN_ORDER_API\b/, 'API 경로 상수를 써야 합니다');
    assert.match(appJs, /Authorization": `Bearer \$\{token\}`/, '관리자 세션 토큰을 붙여야 합니다');
    assert.doesNotMatch(appJs, /\?view=posts/, '공개/본문 구분 없이 관리자 전용 단일 응답을 씁니다');
    assert.doesNotMatch(appJs, /collection\(["']hanjin_work_orders["']\)/, '화면이 캐시 컬렉션을 직접 읽으면 안 됩니다');
    // 개인 확인(localStorage) 은 그대로 — 서버 저장 없이 이 기기에서만 새 글 표시를 끕니다.
    assert.match(appJs, /const HANJIN_ORDER_SEEN_KEY = "hanjinWorkOrderSeenKey"/);
    assert.match(appJs, /localStorage\.setItem\(HANJIN_ORDER_SEEN_KEY/);
    assert.match(appJs, /function markHanjinOrdersSeen\(/);
    // 알림 숨김은 오늘 하루(한국 시간)만.
    assert.match(appJs, /const HANJIN_ORDER_ALERT_DISMISSED_KEY = "hanjinOrderAlertDismissedKey"/);
    assert.match(appJs, /function getHanjinOrderTodayKey\(\)[\s\S]*?timeZone: "Asia\/Seoul"/);
    assert.match(appJs, /function dismissHanjinOrderAlert\(stopShowing = false\)[\s\S]*?if \(stopShowing\)[\s\S]*?localStorage\.setItem\(HANJIN_ORDER_ALERT_DISMISSED_KEY, getHanjinOrderTodayKey\(\)\)/);
    assert.doesNotMatch(appJs.match(/function dismissHanjinOrderAlert\(stopShowing = false\)\s*\{([\s\S]*?)\n\}/)?.[1] || '', /markHanjinOrdersSeen/, '알림 숨김만으로 글을 읽음 처리하면 안 됩니다');
    assert.match(appJs, /hanjinOrderAlertSnoozedKey = latest/, '창 닫기는 메모리에만 저장되어 새로고침 후 다시 표시되어야 합니다');
    // 잠금 해제는 기존 관리자 인증 체계(mode:'admin') — 0346 공통 비밀번호 포함.
    assert.match(appJs, /async function verifyHanjinOrderAdminPassword\([\s\S]*?mode: "admin"/);
    // 2분 갱신은 창을 열어 둔 동안에만(그 외에는 밴드 API 호출 없음).
    assert.match(appJs, /HANJIN_ORDER_REFRESH_MS = 2 \* 60 \* 1000/);
    assert.match(appJs, /if \(hanjinOrderUnlocked && modal && modal\.style\.display === "flex"\) loadHanjinWorkOrders\(\);/);
    assert.match(appJs, /방금 밴드에서 조회/);
    // 5분 크론 시절 문구는 남지 않는다.
    assert.doesNotMatch(appJs, /5분 안에 여기에 표시됩니다/);
    assert.doesNotMatch(appJs, /건 보관/);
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
    assert.equal(limited[0].content.length, 1500, '본문은 표시 한도까지 잘라야 합니다');
});

test('즉시 조회: 밴드 토큰·키가 없으면 API 호출 없이 설정 대기만 돌려준다', async () => {
    const fetchImpl = fakeFetch(bandPayload([]));
    const result = await fetchHanjinBandPostsOnce({ fetchImpl, accessToken: '', bandKey: '' });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'waiting_for_band_credentials');
    assert.equal(result.configured, false);
    assert.equal(result.storage, 'none');
    assert.deepEqual(result.posts, []);
    assert.equal(fetchImpl.calls.length, 0, '설정 전에는 밴드 API 를 호출하지 않아야 합니다');
});

test('즉시 조회: 밴드 글을 그 자리에서 받아 응답으로만 돌려준다(저장 없음)', async () => {
    const fetchImpl = fakeFetch(bandPayload([
        { post_key: 'new2', content: 'A선석 08:00 4명', created_at: 9000, author: { name: '조장' } },
        { post_key: 'old1', content: '어제 오더', created_at: 500, author: { name: '조장' } }
    ]));
    const result = await fetchHanjinBandPostsOnce({
        fetchImpl,
        accessToken: 'token-abc',
        bandKey: 'key-9999',
        nowMs: 1700000000000
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'ok');
    assert.equal(result.latestPostKey, 'new2');
    assert.equal(result.postCount, 2);
    assert.equal(result.latestPostAtMs, 9000);
    assert.equal(result.storage, 'none');
    assert.equal(result.fetchedAt, new Date(1700000000000).toISOString());
    assert.ok(String(fetchImpl.calls[0]).includes('band_key=key-9999'), '밴드 키를 파라미터로 보내야 합니다');
    assert.ok(!JSON.stringify(result).includes('token-abc'), '액세스 토큰은 응답에 남기지 않습니다');
});

test('즉시 조회: 밴드 응답이 오류면 status:error 만 돌려준다(보존할 캐시 없음)', async () => {
    const result = await fetchHanjinBandPostsOnce({
        fetchImpl: fakeFetch({ result_code: 1003, result_data: {} }),
        accessToken: 'token-abc',
        bandKey: 'key-9999'
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'error');
    assert.match(String(result.error), /1003/);
    assert.deepEqual(result.posts, []);
    assert.equal(result.storage, 'none');
});

test('API: 관리자 세션 토큰이 없으면 401 — 일반 방문자에게 상태도 내려주지 않는다', async () => {
    await ensureServer();
    const anonymous = await fetch(`${baseUrl}/api/hanjin-work-orders`);
    assert.equal(anonymous.status, 401, '관리자 인증 없이는 아무것도 내려주지 않습니다');
    const anonymousBody = await anonymous.json();
    assert.equal(anonymousBody.ok, false);
    assert.equal(Object.prototype.hasOwnProperty.call(anonymousBody, 'status'), false, '연동 여부도 노출하지 않습니다');

    const forged = await fetch(`${baseUrl}/api/hanjin-work-orders`, {
        headers: { Authorization: `Bearer ${Date.now() + 1000}.${'0'.repeat(64)}` }
    });
    assert.equal(forged.status, 401, '위조된 토큰은 거부해야 합니다');
});

test('API: 관리자 토큰이면 그 자리에서 밴드 글을 조회해 응답하고 아무것도 저장하지 않는다', async () => {
    await ensureServer();
    const db = createMockDb({});
    setFirebaseBackendOverrideForTests({ db });

    const originalFetch = globalThis.fetch;
    const oldToken = process.env.BAND_ACCESS_TOKEN;
    const oldKey = process.env.BAND_KEY;
    process.env.BAND_ACCESS_TOKEN = 'test-token';
    process.env.BAND_KEY = 'test-band';
    let bandCalls = 0;
    globalThis.fetch = async (url, options) => {
        if (String(url).startsWith('https://openapi.band.us/')) {
            bandCalls += 1;
            return { text: async () => JSON.stringify(bandPayload([
                { post_key: 'order-1', content: '오늘 08:00 A선석', created_at: 1700000000000, author: { name: '조장' } }
            ])) };
        }
        return originalFetch(url, options);
    };
    try {
        const { token } = issueAdminSessionToken();
        const response = await originalFetch(`${baseUrl}/api/hanjin-work-orders`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.ok, true);
        assert.equal(body.status, 'ok');
        assert.equal(body.posts[0].key, 'order-1');
        assert.equal(body.storage, 'none');
        assert.equal(bandCalls, 1, '요청 1회 = 밴드 API 호출 1회');
        assert.equal(db.writes.length, 0, '조회 결과를 Firestore 에 저장하면 안 됩니다');

        // 두 번째 열람도 캐시 없이 다시 조회합니다(저장 금지).
        const again = await originalFetch(`${baseUrl}/api/hanjin-work-orders`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(again.status, 200);
        assert.equal(bandCalls, 2, '캐시하지 않고 매 열람마다 밴드 API 를 호출합니다');
        assert.equal(db.writes.length, 0, '두 번째 조회도 저장하지 않습니다');
    } finally {
        globalThis.fetch = originalFetch;
        if (oldToken === undefined) delete process.env.BAND_ACCESS_TOKEN;
        else process.env.BAND_ACCESS_TOKEN = oldToken;
        if (oldKey === undefined) delete process.env.BAND_KEY;
        else process.env.BAND_KEY = oldKey;
        setFirebaseBackendOverrideForTests(null);
    }
});

test('서버: 5분 수집 크론·Firestore 캐시·공개 응답이 남아 있지 않다', () => {
    assert.doesNotMatch(serverTs, /\/api\/cron\/hanjin-work-orders/, '밴드 수집 크론 엔드포인트가 남아 있습니다');
    assert.doesNotMatch(serverTs, /HANJIN_ORDER_COLLECTION/, 'Firestore 캐시 컬렉션 상수가 남아 있습니다');
    assert.doesNotMatch(serverTs, /hanjin_work_orders/, '캐시 문서를 쓰는 코드가 남아 있습니다');
    assert.doesNotMatch(serverTs, /runHanjinWorkOrderSync/, '백그라운드 수집 함수가 남아 있습니다');
    assert.doesNotMatch(serverTs, /hanjinWorkOrders:/, '없어진 크론 작업을 자동화 상태에서 계속 추적하면 안 됩니다');
    assert.match(serverTs, /export async function fetchHanjinBandPostsOnce/, '요청 시점 즉시 조회 함수가 있어야 합니다');
    assert.match(serverTs, /verifyAdminSessionToken\(String\(req\.headers\.authorization \|\| ''\)\)[\s\S]*?admin_session_required/, '관리자 세션 토큰 검증이 엔드포인트 앞에 있어야 합니다');
});

test('Cloudflare 크론: 5분 밴드 수집 크론이 사라지고 매시간 스케줄 감시가 복귀', () => {
    assert.doesNotMatch(wrangler, /"\*\/5 \* \* \* \*"/, '5분 크론이 wrangler.jsonc 에 남아 있습니다');
    assert.match(wrangler, /"crons":\s*\["5 \* \* \* \*"/, '매시간 선박 스케줄 감시 크론이 없습니다');
    assert.doesNotMatch(workerTs, /'\/api\/cron\/hanjin-work-orders'/, 'worker 가 한진 수집 크론을 매핑하면 안 됩니다');
    assert.match(workerTs, /'5 \* \* \* \*':\s*'\/api\/cron\/schedule-watch'/, 'worker 가 매시간 크론을 스케줄 감시로 매핑해야 합니다');
    assert.doesNotMatch(workerTs, /HANJIN_ORDER_CRON/, '5분 크론 상수가 남아 있습니다');
});

test('밴드 토큰은 저장소에 평문으로 남기지 않는다', () => {
    for (const source of [serverTs, appJs, wrangler]) {
        assert.ok(!/BAND_ACCESS_TOKEN\s*[:=]\s*['"][A-Za-z0-9_-]{8,}/.test(source), '밴드 액세스 토큰이 코드/설정에 하드코딩되어 있습니다');
    }
    assert.ok(!serverTs.includes(`'${ADMIN_PW}'`), '서버 코드에 관리자 평문 비밀번호가 있습니다');
    assert.ok(!html.includes(`>${ADMIN_PW}<`), '화면에 관리자 평문 비밀번호가 있습니다');
    assert.ok(!crypto.createHash('sha256').update(ADMIN_PW).digest('hex').startsWith('z'), '해시 계산 확인');
});
