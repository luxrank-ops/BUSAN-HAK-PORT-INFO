/**
 * /api/terminal-schedule 방어 회귀 테스트 (2026-12-26)
 *
 * 고정하는 동작
 *  1) 지원하지 않는 터미널·잘못된 날짜는 400 으로 거절하고 수집기를 부르지 않는다.
 *  2) 수집 결과 0척(정상 빈 응답)은 200 · ok:true · empty:true 로 구분한다.
 *  3) 상위 수집 실패는 빠른 실패에 한해 1회 재시도하고, 끝내 실패하면 503 · ok:false ·
 *     terminal_schedule_unavailable 로 응답하며 내부 오류 문구(error.message)를 싣지 않는다.
 *  4) 1차 실패가 일시적이면 재시도에서 복구한다.
 *  5) 수집 실패 시 이전 메모리 캐시(stale)로 폴백하고, 같은 요청에 합류한 동시 요청도
 *     같은 폴백을 받는다(합류 요청만 오류로 새지 않는다).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');

process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';

const {
    app,
    setTerminalScheduleFetcherForTests,
    resetTerminalScheduleStateForTests,
    expireTerminalScheduleCacheForTests
} = await tsImport('../server.ts', import.meta.url);

const RANGE = 'startDate=2027-01-05&endDate=2027-01-07';
const vessel = { TERMINAL: 'HJNC', VSL_NM: 'TEST VESSEL', ETB: '2027-01-06 08:00' };

let server;
let baseUrl = '';
const sockets = new Set();

after(async () => {
    setTerminalScheduleFetcherForTests(null);
    resetTerminalScheduleStateForTests();
    for (const socket of sockets) {
        try { socket.destroy(); } catch { /* 이미 닫힌 소켓 */ }
    }
    sockets.clear();
    if (server) {
        try { server.closeAllConnections?.(); } catch { /* Node 18 미만 */ }
        await new Promise((resolve) => server.close(resolve));
        server = null;
    }
});

async function ensureServer() {
    if (server) return;
    server = http.createServer(app);
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
}

test('지원하지 않는 터미널·잘못된 날짜는 400 으로 거절한다', async () => {
    await ensureServer();
    resetTerminalScheduleStateForTests();
    let calls = 0;
    setTerminalScheduleFetcherForTests(async () => {
        calls += 1;
        return [vessel];
    });

    const badTerminal = await fetch(`${baseUrl}/api/terminal-schedule?terminal=bct&${RANGE}`);
    assert.equal(badTerminal.status, 400);
    const badTerminalBody = await badTerminal.json();
    assert.equal(badTerminalBody.ok, false);
    assert.equal(badTerminalBody.error, 'unsupported_terminal');
    assert.ok(badTerminalBody.supported.includes('hjnc'));

    const badDate = await fetch(`${baseUrl}/api/terminal-schedule?terminal=hjnc&date=2027-13-99x`);
    assert.equal(badDate.status, 400);
    assert.equal((await badDate.json()).error, 'invalid_date');

    const impossibleDate = await fetch(`${baseUrl}/api/terminal-schedule?terminal=hjnc&startDate=2027-02-31&endDate=2027-03-02`);
    assert.equal(impossibleDate.status, 400);
    assert.equal((await impossibleDate.json()).error, 'invalid_date_range');

    const oneSided = await fetch(`${baseUrl}/api/terminal-schedule?terminal=hjnc&startDate=2027-01-05`);
    assert.equal(oneSided.status, 400);
    assert.equal((await oneSided.json()).error, 'invalid_date_range');

    const tooWide = await fetch(`${baseUrl}/api/terminal-schedule?terminal=hjnc&startDate=2027-01-01&endDate=2027-06-01`);
    assert.equal(tooWide.status, 400);
    assert.equal((await tooWide.json()).error, 'invalid_date_range');

    const badRange = await fetch(
        `${baseUrl}/api/terminal-schedule?terminal=hjnc&startDate=2027-01-07&endDate=2027-01-05`
    );
    assert.equal(badRange.status, 400);
    assert.equal((await badRange.json()).error, 'invalid_date_range');

    assert.equal(calls, 0, '입력이 잘못되면 터미널 수집기를 호출하면 안 됩니다');
});

test('수집 결과 0척인 정상 빈 응답은 200·ok:true·empty:true 로 구분한다', async () => {
    await ensureServer();
    resetTerminalScheduleStateForTests();
    setTerminalScheduleFetcherForTests(async () => []);

    const res = await fetch(`${baseUrl}/api/terminal-schedule?terminal=hjnc&${RANGE}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.empty, true);
    assert.equal(body.total, 0);
    assert.deepEqual(body.vessels, []);
    assert.equal(body.stale, false);
    assert.equal(body.cacheSource, 'fresh');
});

test('상위 수집이 계속 실패하면 503·ok:false 로 응답하고 내부 오류 문구를 노출하지 않는다(재시도 1회)', async () => {
    await ensureServer();
    resetTerminalScheduleStateForTests();
    let calls = 0;
    setTerminalScheduleFetcherForTests(async () => {
        calls += 1;
        throw new Error('upstream-internal-detail-should-not-leak');
    });

    const res = await fetch(`${baseUrl}/api/terminal-schedule?terminal=bnct&${RANGE}`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('retry-after'), '5');
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'terminal_schedule_unavailable');
    assert.equal(body.retryable, true);
    assert.equal(body.empty, false);
    assert.equal(body.total, 0);
    assert.deepEqual(body.vessels, []);
    assert.ok(!text.includes('upstream-internal-detail'), '내부 오류 문구가 응답으로 새면 안 됩니다');
    assert.equal(calls, 2, '빠른 실패는 1회 재시도해야 합니다');
});

test('1차 수집이 일시적으로 실패하면 재시도에서 복구한다', async () => {
    await ensureServer();
    resetTerminalScheduleStateForTests();
    let calls = 0;
    setTerminalScheduleFetcherForTests(async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient upstream blip');
        return [vessel];
    });

    const res = await fetch(`${baseUrl}/api/terminal-schedule?terminal=dgt&${RANGE}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.empty, false);
    assert.equal(body.total, 1);
    assert.equal(body.vessels[0].VSL_NM, 'TEST VESSEL');
    assert.equal(calls, 2);
});

test('상위 수집기는 비정상 HTTP 응답을 빈 목록이 아니라 수집 오류로 던진다(assertUpstreamOk)', () => {
    assert.match(serverSource, /function assertUpstreamOk\(/);
    for (const call of [
        /assertUpstreamOk\(pageRes, 'hjnc'/,
        /assertUpstreamOk\(dataRes, 'hjnc'/,
        /assertUpstreamOk\(pageRes, 'bnct'/,
        /assertUpstreamOk\(dataRes, 'bnct'/,
        /assertUpstreamOk\(pageRes, 'dgt'/,
        /assertUpstreamOk\(dataRes, 'dgt'/,
        /assertUpstreamOk\(pageRes, 'pnc'/,
        /assertUpstreamOk\(pageRes, tid, 'vslScheduleList'\)/,
        /assertUpstreamOk\(res, 'bptc'/,
        /assertUpstreamOk\(res, 'hbct'/
    ]) {
        assert.match(serverSource, call);
    }
});

test('수집 실패 시 이전 캐시로 폴백하고, 동시에 합류한 요청도 같은 폴백을 받는다', async () => {
    await ensureServer();
    resetTerminalScheduleStateForTests();
    setTerminalScheduleFetcherForTests(async () => [vessel]);
    const seeded = await fetch(`${baseUrl}/api/terminal-schedule?terminal=pnc&${RANGE}`);
    assert.equal(seeded.status, 200);

    expireTerminalScheduleCacheForTests('pnc', '2027-01-05', '2027-01-07');
    setTerminalScheduleFetcherForTests(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw new Error('terminal site down');
    });

    const [a, b] = await Promise.all([
        fetch(`${baseUrl}/api/terminal-schedule?terminal=pnc&${RANGE}`),
        new Promise((resolve) => setTimeout(resolve, 40)).then(() =>
            fetch(`${baseUrl}/api/terminal-schedule?terminal=pnc&${RANGE}`)
        )
    ]);
    for (const res of [a, b]) {
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(body.stale, true);
        assert.equal(body.cacheSource, 'stale-memory');
        assert.equal(body.vessels[0].VSL_NM, 'TEST VESSEL');
        assert.equal(body.empty, false);
    }
});
