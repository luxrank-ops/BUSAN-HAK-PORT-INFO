// 2026-12-07 점검(audit/2026-12-07) 회귀 테스트: 방문 집계 KST 기준 · 이벤트 묶음 전송 · 서비스워커 캐시
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readAppFile } from './app-source.mjs';

function extractFunction(src, name) {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} 함수를 찾지 못했습니다`);
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error(`${name} 함수 끝을 찾지 못했습니다`);
}

test('방문 집계 날짜·시간대 키는 기기 시간대와 무관하게 KST 기준이다', () => {
    const app = readAppFile('public/js/app.js');
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext([
        extractFunction(app, 'toKstShiftedDate'),
        extractFunction(app, 'getVisitorDateKey'),
        extractFunction(app, 'detectVisitorHourSlot')
    ].join('\n'), ctx);
    // 2026-12-06T15:30Z = KST 12-07 00:30
    const d = new Date(Date.UTC(2026, 11, 6, 15, 30));
    assert.equal(ctx.getVisitorDateKey(d), '2026-12-07');
    assert.equal(ctx.detectVisitorHourSlot(d), 'h00_06');
    assert.equal(ctx.getVisitorDateKey(new Date(Date.UTC(2026, 11, 7, 14, 59))), '2026-12-07');
    assert.equal(ctx.detectVisitorHourSlot(new Date(Date.UTC(2026, 11, 7, 9, 0))), 'h18_24');
});

test('trackAppEvent 는 클릭마다 쓰지 않고 모아서 increment(n) 으로 한 번에 쓴다', () => {
    const app = readAppFile('public/js/app.js');
    const block = app.slice(app.indexOf('const APP_EVENT_FLUSH_MS'), app.indexOf('const STATS_BLOCK_META'));
    const writes = [];
    let timers = 0;
    const ctx = {
        db: { collection: (c) => ({ doc: (id) => ({ set: (payload) => { writes.push({ id, payload }); return Promise.resolve(); } }) }) },
        firebase: { firestore: { FieldValue: { increment: (n) => ({ inc: n }), serverTimestamp: () => 'ts' } } },
        setTimeout: () => { timers += 1; return 1; },
        clearTimeout: () => {},
        window: { addEventListener() {} },
        document: { addEventListener() {}, visibilityState: 'visible' },
        Date
    };
    vm.createContext(ctx);
    vm.runInContext([extractFunction(app, 'toKstShiftedDate'), extractFunction(app, 'getVisitorDateKey'), block].join('\n'), ctx);
    ctx.trackAppEvent('blocks', 'wage-card');
    ctx.trackAppEvent('blocks', 'wage-card');
    ctx.trackAppEvent('terminals', 'hjnc');
    assert.equal(writes.length, 0, '즉시 쓰지 않아야 합니다');
    assert.equal(timers, 1, '타이머는 한 번만 잡습니다');
    ctx.flushAppEvents();
    assert.equal(writes.length, 2, 'total · daily 문서에 한 번씩');
    const total = writes.find(w => w.id === 'total').payload;
    assert.deepEqual(JSON.parse(JSON.stringify(total.blocks)), { 'wage-card': { inc: 2 } });
    assert.deepEqual(JSON.parse(JSON.stringify(total.terminals)), { hjnc: { inc: 1 } });
    ctx.flushAppEvents();
    assert.equal(writes.length, 2, '빈 묶음은 쓰지 않습니다');
});

test('방문자 배지 폴백은 경량 /api/visitor-badge 를 먼저 쓴다', () => {
    const app = readAppFile('public/js/app.js');
    const fn = extractFunction(app, 'fallbackLoadVisitorBadgeFromServer');
    assert.ok(fn.indexOf('/api/visitor-badge') >= 0 && fn.indexOf('/api/visitor-badge') < fn.indexOf('/api/analytics-summary'));
});

test('서비스워커: 응답 복제는 put 전에 만들고, 화면 요청에 타임아웃 폴백이 있으며, 버전 자산은 재요청하지 않는다', () => {
    const sw = readAppFile('public/service-worker.js');
    assert.equal(/copy\.clone\(\)/.test(sw), false, 'put 으로 넘긴 응답을 다시 clone 하면 안 됩니다');
    assert.match(sw, /const NAV_TIMEOUT_MS = \d+;/);
    assert.match(sw, /url\.searchParams\.has\("v"\)/);
});
