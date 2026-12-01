/**
 * ⚓ 난작업 모선 입항 알림 회귀 테스트 (2026-12-01)
 *
 * 운영자 요청
 *  · "라이싱작업선박정보에 난작업 태그 및 내용 추가"
 *  · "입항 스케줄에 난작업으로 분류된 선박이 올라오면 날씨 알림창과 동일한 형태로 알림창을 띄우고,
 *     그만보기 저장이 되게 하고, 해당 선박 링크를 누르면 라이싱작업선박정보의 그 선박 글로 이동"
 *
 * 고정하는 동작
 *  1) 서버: 선박명 정규화(터미널 머리말·M/V·공백·하이픈 무시)·스케줄 시각 파싱
 *  2) 서버: 난작업 모선 + 8개 터미널 스케줄 매칭 (지난 입항 유예 6시간·앞으로 7일·중복 제거·오름차순)
 *  3) 서버: GET /api/nan-work-alerts — 난작업 글만 읽고(Firestore nanWork / tags '#난작업') 본문은 내보내지 않음
 *  4) 화면: 날씨 카드(.rain-float)와 같은 카드 형태 · 문구(입항 예정 / 담당자에게 확인 바랍니다)
 *  5) 화면: 오늘 하루 그만 보기 = 한국 시간 날짜를 선박·입항일·터미널 키로 저장; 창 닫기는 새로고침 시 복원
 *  6) 화면: 카드 링크 → 선박도감 탭 + 그 선박 글 펼침(jumpToExistingShipFromForm)
 *  7) 배선: index.html 로드·서비스워커 프리캐시·빌드/검증 목록·일일점검 라우트 목록
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { tsImport } from 'tsx/esm/api';
import { APP_ASSET_VERSION, APP_JS_FILES, readAppFile } from './app-source.mjs';

process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';

const serverModule = await tsImport('../server.ts', import.meta.url);
const {
    app,
    setFirebaseBackendOverrideForTests,
    setNanWorkScheduleFetcherForTests,
    normalizeNanWorkVesselName,
    parseNanWorkScheduleTime,
    buildNanWorkAlerts,
    extractNanWorkSummaryFromFeat,
    NAN_WORK_TAG,
    NAN_WORK_TERMINAL_LABELS
} = serverModule;

const html = readAppFile('public/index.html');
const css = readAppFile('public/css/app.css');
const sw = readAppFile('public/service-worker.js');
const serverTs = readAppFile('server.ts');
const dailyInspection = readAppFile('scripts/daily-inspection.mjs');
const nanWorkJs = readAppFile('public/js/nan-work-alert.js');

/* ───────────────────────── 서버: 순수 로직 ───────────────────────── */

test('선박명 정규화: 터미널 머리말·M/V·공백·하이픈·괄호 주기를 지운다', () => {
    const same = ['NYK DANIELLA', 'nyk  daniella', '[HJNC] NYK DANIELLA', 'NYK-DANIELLA', 'M/V NYK DANIELLA'];
    for (const raw of same) {
        assert.equal(normalizeNanWorkVesselName(raw), 'NYKDANIELLA', `${raw} 정규화 실패`);
    }
    assert.equal(normalizeNanWorkVesselName('HMM DAON(한진)'), 'HMMDAON', '괄호 주기는 지우고 본 이름만 남깁니다');
    assert.equal(normalizeNanWorkVesselName('한진'), '한진');
    assert.equal(normalizeNanWorkVesselName('  '), '');
    assert.equal(normalizeNanWorkVesselName(null), '');
});

test('스케줄 시각 파싱: 날짜 키·표기·KST epoch', () => {
    const parsed = parseNanWorkScheduleTime('2026-12-05 20:00');
    assert.ok(parsed);
    assert.equal(parsed.dateKey, '2026-12-05');
    assert.equal(parsed.at, '2026-12-05 20:00');
    assert.equal(parsed.atMs, Date.parse('2026-12-05T20:00:00+09:00'));
    assert.equal(parseNanWorkScheduleTime(''), null);
    assert.equal(parseNanWorkScheduleTime('2026-12-05'), null);
    assert.equal(parseNanWorkScheduleTime(undefined), null);
});

test('매칭: 터미널이 달라도 같은 배면 알리고, 지난 입항·먼 입항은 뺀다', () => {
    const now = Date.parse('2026-12-01T19:00:00+09:00');
    const ships = [
        { id: 'doc1', shipName: 'SM MUMBAI', nanWorkClass: 3, summary: '한진 몬테비디오 비씨 옆전 사각', sourceUrl: 'https://band.us/...' },
        { id: 'doc2', shipName: 'NYK DANIELLA', nanWorkClass: 1, summary: '십이열 에이비디 싱글콘 팽팽이', sourceUrl: '' }
    ];
    const schedules = {
        hjnc: [
            { TERMINAL: 'HJNC', VSL_NM: '[HJNC] SM MUMBAI', ETB: '2026-12-05 20:00', VOY_NO: 'SMMB-2026-0017', BERTH_NO: '1B' },
            { TERMINAL: 'HJNC', VSL_NM: 'NYK DANIELLA', ETB: '2026-12-02 03:00', VOY_NO: 'ONDN-1', BERTH_NO: '2B' },
            { TERMINAL: 'HJNC', VSL_NM: 'OTHER SHIP', ETB: '2026-12-02 03:00' }
        ],
        pnc: [
            // 같은 배가 다른 터미널에도 뜨면 각각 알림(터미널 표기가 다르므로)
            { TERMINAL: 'PNC', VSL_NM: 'SM MUMBAI', ETB: '2026-12-03 08:00', VOY_NO: 'SMMB-2026-0017', BERTH_NO: 'B5' }
        ],
        bptc: [
            // 6시간 넘게 지난 입항은 알리지 않는다
            { TERMINAL: 'BPTC', VSL_NM: 'SM MUMBAI', ETB: '2026-12-01 01:00', VOY_NO: 'OLD' }
        ],
        hbct: [
            // 7일 뒤보다 먼 입항은 알리지 않는다
            { TERMINAL: 'HBCT', VSL_NM: 'NYK DANIELLA', ETB: '2026-12-20 08:00', VOY_NO: 'FAR' }
        ]
    };
    const alerts = buildNanWorkAlerts(ships, schedules, { nowMs: now, horizonDays: 7 });
    assert.deepEqual(alerts.map((a) => `${a.shipName}|${a.terminal}|${a.arrivalAt}`), [
        'NYK DANIELLA|hjnc|2026-12-02 03:00',
        'SM MUMBAI|pnc|2026-12-03 08:00',
        'SM MUMBAI|hjnc|2026-12-05 20:00'
    ]);
    assert.equal(alerts[0].terminalLabel, NAN_WORK_TERMINAL_LABELS.hjnc);
    assert.equal(alerts[0].terminalLabel, '한진(HJNC)');
    assert.equal(alerts[0].shipId, 'doc2');
    assert.equal(alerts[2].voyage, 'SMMB-2026-0017');
    assert.equal(alerts[2].berth, '1B');
    // 정규화가 같은 배를 두 번 세지 않는다
    assert.equal(new Set(alerts.map((a) => a.shipId + a.dateKey + a.terminal)).size, alerts.length);
});

test('매칭: 오늘 새벽 입항은 6시간 유예로 남기고, 난작업 글이 없으면 빈 배열', () => {
    const now = Date.parse('2026-12-01T09:00:00+09:00');
    const schedules = new Map([['hjnc', [{ VSL_NM: 'DAPHNE', ETB: '2026-12-01 05:00' }]]]);
    const today = buildNanWorkAlerts([{ id: 'd', shipName: 'DAPHNE', nanWorkClass: null, summary: '', sourceUrl: '' }], schedules, { nowMs: now });
    assert.equal(today.length, 1);
    assert.equal(today[0].arrivalAt, '2026-12-01 05:00');
    assert.deepEqual(buildNanWorkAlerts([], schedules, { nowMs: now }), []);
});

test('요약 추출: 본문의 난작업 블록에서 한 줄을 뽑는다', () => {
    const feat = '기존 메모\n\n===== 난작업 모선 (2026-12-01) =====\n[2026-12-01] 13열 비씨 배 / 20피트 센터도 삼단 로딩 시 비씨로 잡음\n출처: https://band.us/band/47480315/post/1268604825';
    assert.match(extractNanWorkSummaryFromFeat(feat), /13열 비씨 배/);
    assert.match(extractNanWorkSummaryFromFeat('난작업 모선. 사단 사단 오단 옆전'), /사단 사단 오단 옆전/);
    assert.equal(typeof extractNanWorkSummaryFromFeat(null), 'string');
});

/* ───────────────────────── 서버: API ───────────────────────── */

function createShipsDb(docs) {
    const items = docs.map((doc, index) => ({ id: `ship${index + 1}`, ...doc }));
    return {
        collection(name) {
            assert.equal(name, 'ships');
            return {
                where(field, op, value) {
                    const matched = items.filter((item) => {
                        if (field === 'nanWork') return op === '==' && item.nanWork === value;
                        if (field === 'tags') return op === 'array-contains' && Array.isArray(item.tags) && item.tags.includes(value);
                        return false;
                    });
                    return {
                        limit() {
                            return {
                                async get() {
                                    return {
                                        forEach(fn) {
                                            for (const item of matched) {
                                                fn({ id: item.id, data: () => ({ ...item }) });
                                            }
                                        }
                                    };
                                }
                            };
                        }
                    };
                }
            };
        }
    };
}

let server;
let baseUrl = '';
const sockets = new Set();

after(async () => {
    setFirebaseBackendOverrideForTests(null);
    setNanWorkScheduleFetcherForTests(null);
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

function scheduleForTodayAndLater() {
    const now = Date.now();
    const at = (days, hh) => {
        const d = new Date(now + days * 24 * 60 * 60 * 1000);
        const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
        return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')} ${hh}:00`;
    };
    return async (terminal) => ({
        vessels: terminal === 'hjnc'
            ? [{ TERMINAL: 'HJNC', VSL_NM: 'SM MUMBAI', ETB: at(2, '20'), VOY_NO: 'SMMB-2026-0017', BERTH_NO: '1B' }]
            : [],
        stale: false,
        cacheSource: 'memory-cache'
    });
}

test('GET /api/nan-work-alerts: 난작업 글만 골라 입항 알림을 돌려주고 본문은 내보내지 않는다', async () => {
    await ensureServer();
    setFirebaseBackendOverrideForTests({
        db: createShipsDb([
            { shipName: 'SM MUMBAI', nanWork: true, nanWorkClass: 3, nanWorkSummary: '한진 몬테비디오 비씨 옆전 사각', onboardFeat: '비밀 본문', password: 'x'.repeat(64) },
            { shipName: 'KASSIAKOS', tags: [NAN_WORK_TAG], nanWorkClass: 9, nanWorkSummary: '13열 비씨 배' },
            { shipName: 'MAERSK TEST', tags: ['#오토콘'], nanWorkSummary: '난작업 아님' }
        ])
    });
    setNanWorkScheduleFetcherForTests(scheduleForTodayAndLater());

    const res = await fetch(`${baseUrl}/api/nan-work-alerts`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.shipCount, 2, 'nanWork 글 + #난작업 태그 글이 모두 모여야 합니다');
    assert.equal(body.alerts.length, 1);
    const alert = body.alerts[0];
    assert.equal(alert.shipName, 'SM MUMBAI');
    assert.equal(alert.terminal, 'hjnc');
    assert.equal(alert.terminalLabel, '한진(HJNC)');
    assert.equal(alert.summary, '한진 몬테비디오 비씨 옆전 사각');
    assert.equal(alert.nanWorkClass, 3);
    assert.equal(alert.voyage, 'SMMB-2026-0017');
    // 본문·비밀번호는 절대 응답에 들어가지 않는다
    const raw = JSON.stringify(body);
    assert.doesNotMatch(raw, /비밀 본문/);
    assert.doesNotMatch(raw, new RegExp('x{64}'));
});

test('GET /api/nan-work-alerts: 난작업 글이 없으면 조용히 빈 목록', async () => {
    await ensureServer();
    setFirebaseBackendOverrideForTests({ db: createShipsDb([{ shipName: 'MAERSK TEST', tags: ['#오토콘'] }]) });
    setNanWorkScheduleFetcherForTests(async () => { throw new Error('스케줄을 부르면 안 됩니다'); });
    const body = await (await fetch(`${baseUrl}/api/nan-work-alerts`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.shipCount, 0);
    assert.deepEqual(body.alerts, []);
});

/* ───────────────────────── 화면: vm 하네스 ───────────────────────── */

function makeEl(tag) {
    const listeners = {};
    const node = {
        tagName: String(tag).toUpperCase(),
        className: '',
        textContent: '',
        children: [],
        attrs: {},
        parentNode: null,
        removed: false,
        scrolled: null,
        style: { props: {}, setProperty(key, value) { this.props[key] = value; } },
        classList: {
            names: new Set(),
            add(name) { this.names.add(name); },
            remove(name) { this.names.delete(name); },
            contains(name) { return this.names.has(name); }
        },
        setAttribute(key, value) { node.attrs[key] = String(value); },
        getAttribute(key) { return node.attrs[key]; },
        appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
        removeChild(child) {
            const index = node.children.indexOf(child);
            if (index >= 0) node.children.splice(index, 1);
            child.parentNode = null;
            return child;
        },
        addEventListener(type, fn) { listeners[type] = fn; },
        dispatch(type) { if (listeners[type]) listeners[type]({ type }); },
        remove() { node.removed = true; if (node.parentNode) node.parentNode.removeChild(node); },
        querySelector() { return null; },
        getBoundingClientRect() { return node.rect || { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }; },
        scrollIntoView(options) { node.scrolled = options || {}; }
    };
    return node;
}

function makeEnv(options) {
    const opts = options || {};
    const appended = [];
    const timers = [];
    const toggled = [];
    const tabSwitches = [];
    const jumps = [];
    const fetchCalls = [];
    const rows = new Map();

    const body = makeEl('body');
    body.appendChild = function (child) {
        appended.push(child);
        child.parentNode = body;
        return child;
    };
    const document = {
        readyState: 'loading',
        body,
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => rows.get(id) || null,
        querySelector: opts.querySelector || (() => null),
        querySelectorAll: opts.querySelectorAll || (() => []),
        addEventListener: () => {}
    };
    const storage = {
        data: Object.assign({}, opts.storage || {}),
        getItem(key) { return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : null; },
        setItem(key, value) { this.data[key] = String(value); }
    };
    const window = {
        localStorage: storage,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        fetch: (url, fetchOptions) => {
            fetchCalls.push({ url, options: fetchOptions });
            return (opts.fetch || (() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, alerts: [] }) })))();
        },
        toggleDashItem: (id) => { toggled.push(id); },
        switchPlanATab: (tab, subtab, card, extra) => { tabSwitches.push({ tab, subtab, card, extra }); },
        jumpToExistingShipFromForm: (id) => { jumps.push(id); }
    };
    const context = vm.createContext({ window, document, AbortController, Date, Math, Number, String, Array, Object, JSON });
    vm.runInContext(nanWorkJs, context);
    return {
        api: window.HakportNanWorkAlert,
        appended,
        timers,
        toggled,
        tabSwitches,
        jumps,
        fetchCalls,
        storage,
        body,
        rows
    };
}

function allText(node) {
    if (!node) return '';
    let out = typeof node.textContent === 'string' ? node.textContent : '';
    for (const child of node.children || []) out += ' ' + allText(child);
    return out;
}

function sampleAlert(over) {
    return Object.assign({
        shipId: 'ship-1',
        shipName: 'SM MUMBAI',
        nanWorkClass: 3,
        summary: '한진 몬테비디오 비씨 옆전 사각',
        sourceUrl: '',
        terminal: 'hjnc',
        terminalLabel: '한진(HJNC)',
        dateKey: '2026-12-05',
        arrivalAt: '2026-12-05 20:00',
        arrivalAtMs: 0,
        voyage: 'SMMB-2026-0017',
        berth: '1B',
        status: ''
    }, over || {});
}

test('문구: "12/05(토) 20:00 한진(HJNC) 입항 예정입니다" · 사유 한 줄 · 담당자 확인', () => {
    const { api } = makeEnv();
    const label = api.formatArrivalLabel('2026-12-05 20:00');
    assert.equal(label.dateLabel, '12/05(토)');
    assert.equal(label.timeLabel, '20:00');
    assert.equal(api.buildTitle(sampleAlert()), '12/05(토) 20:00 한진(HJNC) 입항 예정입니다');
    assert.equal(api.buildDetail(sampleAlert()), 'SM MUMBAI · 한진 몬테비디오 비씨 옆전 사각');
    assert.equal(api.buildClassLabel(sampleAlert()), '난작업 분류 3번');
    assert.equal(api.buildClassLabel(sampleAlert({ nanWorkClass: null })), '난작업 모선');
    // 사유가 길면 카드에서 자른다
    assert.ok(api.buildDetail(sampleAlert({ summary: '가'.repeat(120) })).length <= 90);

    const card = api.buildCard(sampleAlert());
    const text = allText(card);
    assert.match(text, /12\/05\(토\) 20:00 한진\(HJNC\) 입항 예정입니다/);
    assert.match(text, /SM MUMBAI/);
    assert.match(text, /담당자에게 확인 바랍니다\./);
    assert.match(text, /난작업 모선 입항 알림/);
    // 날씨 카드와 같은 형태(클래스)로 뜬다
    assert.equal(card.className, 'rain-float nan-work-float');
    assert.equal(card.children[0].className, 'rain-float-card');
    assert.match(card.children[0].children[0].className, /nan-work-card-vessel nan-work-vessel-scene/);
    assert.equal(card.children[0].children[0].attrs['aria-hidden'], 'true');
    assert.equal(card.children[0].children[0].children[0].children.length, 2, '선박 굴뚝에서 연기 두 줄기가 나와야 합니다');
});

test('창 닫기: 저장하지 않고 현재 화면에서만 닫혀 새로고침 후 다시 표시한다', () => {
    const env = makeEnv();
    const alert = sampleAlert();
    const card = env.api.buildCard(alert);
    assert.ok(!env.api.isDismissed(alert));
    const close = card.children[0].children[1].children[2];
    assert.equal(close.attrs['aria-label'], '창 닫기');
    close.dispatch('click');
    assert.equal(env.storage.getItem(env.api.dismissKey(alert)), null, '창 닫기는 영구 저장하지 않습니다');
    assert.equal(card.removed, true);
    assert.ok(!env.api.isDismissed(alert));
    assert.ok(env.api.state.closedForSession.includes(env.api.dismissKey(alert)));
    // 새로고침으로 앱 상태가 초기화되면 알림이 다시 노출됩니다.
    const refreshed = makeEnv({ storage: env.storage.data });
    assert.ok(!refreshed.api.isDismissed(alert));
    assert.equal(refreshed.api.state.closedForSession.length, 0);
});

test('오늘 하루 그만 보기: 오늘의 날짜를 선박·입항일·터미널별 키에 저장한다', () => {
    const env = makeEnv();
    const alert = sampleAlert();
    const card = env.api.buildCard(alert);
    const dismissToday = card.children[0].children[2].children[2].children[0];
    assert.equal(dismissToday.textContent, '오늘 하루 그만 보기');
    dismissToday.dispatch('click');
    assert.equal(env.storage.getItem(env.api.dismissKey(alert)), env.api.todayKey());
    assert.ok(env.api.isDismissed(alert));
    assert.ok(!env.api.isDismissed(sampleAlert({ dateKey: '2026-12-06', arrivalAt: '2026-12-06 20:00' })));
    assert.ok(!env.api.isDismissed(sampleAlert({ terminal: 'pnc', terminalLabel: 'PNC' })));
});

test('마운트: 기본 접힘, 펼치면 그만보기 한 알림을 빼고 최대 2장만 스택에 띄운다', async () => {
    const alerts = [1, 2, 3, 4].map((n) => sampleAlert({ shipId: `s${n}`, shipName: `SHIP ${n}`, dateKey: `2026-12-0${n}`, arrivalAt: `2026-12-0${n} 10:00` }));
    const dismissed = sampleAlert({ shipId: 's2', shipName: 'SHIP 2', dateKey: '2026-12-02', arrivalAt: '2026-12-02 10:00' });
    const env = makeEnv({
        storage: { [('hakport:nan-work-dismissed:' + 's2|2026-12-02|hjnc')]: 'legacy-permanent-dismissal' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, alerts }) })
    });
    assert.equal(env.api.isDismissed(dismissed), false, '기존 영구 숨김값은 새 하루 숨김 정책에서 만료된 것으로 취급합니다');
    env.storage.setItem(env.api.dismissKey(dismissed), env.api.todayKey());
    assert.ok(env.api.isDismissed(dismissed));
    const cards = await env.api.mountNanWorkAlerts();
    assert.equal(cards.length, 0, '초기에는 카드 내용을 접어 두고 요약 버튼만 보여 줍니다');
    assert.equal(env.appended.length, 1, '카드 묶음 스택 1개만 body 에 붙습니다');
    const wrap = env.appended[0];
    assert.equal(wrap.id, env.api.STACK_WRAP_ID);
    assert.equal(wrap.className, 'nan-work-stack');
    assert.equal(wrap.children.length, 1, '기본 접힘 상태에는 토글만 보입니다');
    assert.match(allText(wrap.children[0]), /난작업 모선 입항 알림 3건 · 펼쳐 보기/);
    assert.equal(wrap.children[0].attrs['aria-expanded'], 'false');

    // 요약을 누르면 카드가 펼쳐지고, 다시 누르면 기본 접힘 모양으로 돌아갑니다.
    wrap.children[0].dispatch('click');
    assert.equal(env.api.state.open, true);
    const visibleCards = wrap.children.filter((child) => child.className.includes('nan-work-float'));
    assert.equal(visibleCards.length, 2, '펼친 상태에서도 한 번에 최대 2장');
    assert.equal(wrap.children.length, 4, '카드 2장 + 외 N건 + 접기 토글');
    assert.match(allText(wrap.children[2]), /외 1건/);
    assert.doesNotMatch(allText(visibleCards[0]) + allText(visibleCards[1]), /SHIP 2/);
    wrap.children[3].dispatch('click');
    assert.equal(env.api.state.open, false);
    assert.equal(wrap.children.length, 1, '접으면 요약 버튼만 남습니다');
    assert.equal(env.fetchCalls.length, 1);
    assert.match(env.fetchCalls[0].url, /\/api\/nan-work-alerts\?days=7/);
});

test('마운트: 날씨 카드가 떠 있으면 그 높이만큼 스택을 올린다', async () => {
    const weather = makeEl('div');
    weather.className = 'rain-float';
    weather.rect = { top: 0, bottom: 155, height: 155, left: 0, right: 330, width: 330 };
    const env = makeEnv({
        querySelectorAll: (selector) => (String(selector).includes('.rain-float') ? [weather] : []),
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, alerts: [sampleAlert()] }) })
    });
    await env.api.mountNanWorkAlerts();
    const wrap = env.appended[0];
    assert.equal(wrap.style.props['--nan-work-stack'], '165px', '날씨 카드 높이 + 카드 간격');
    // 늦게 뜨는 날씨 카드를 위해 몇 번 더 재어 봅니다
    assert.ok(env.timers.length >= 3);
});

test('마운트: 실패·형식 이상·이미 뜬 카드가 있으면 조용히 아무것도 하지 않는다', async () => {
    const failed = makeEnv({ fetch: () => Promise.reject(new Error('offline')) });
    assert.equal((await failed.api.mountNanWorkAlerts()).length, 0);
    assert.equal(failed.appended.length, 0);

    const http500 = makeEnv({ fetch: () => Promise.resolve({ ok: false, status: 502, json: () => Promise.resolve({}) }) });
    assert.equal((await http500.api.mountNanWorkAlerts()).length, 0);
    assert.equal(http500.appended.length, 0);

    const garbage = makeEnv({ fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, alerts: [{ nope: 1 }, null, 'x'] }) }) });
    assert.equal((await garbage.api.mountNanWorkAlerts()).length, 0);
    assert.equal(garbage.appended.length, 0);

    const already = makeEnv({ querySelector: (selector) => (selector === '.nan-work-float' ? makeEl('div') : null) });
    assert.equal((await already.api.mountNanWorkAlerts()).length, 0);
    assert.equal(already.fetchCalls.length, 0, '이미 카드가 있으면 다시 요청하지 않습니다');
});

test('선박 링크: 선박도감 탭 이동 후 그 선박 글을 펼친다', () => {
    const env = makeEnv();
    env.rows.set('s-ship-1', makeEl('tr'));
    env.api.openNanWorkShip(sampleAlert());
    assert.equal(env.tabSwitches.length, 1);
    assert.equal(env.tabSwitches[0].tab, 'ships');
    assert.equal(env.tabSwitches[0].card, 'ship-card');
    assert.equal(env.timers.length, 1);
    env.timers[0].fn();
    assert.deepEqual(env.jumps, ['ship-1']);
    assert.ok(env.rows.get('s-ship-1').classList.contains('nan-work-focus'));
    assert.equal(env.rows.get('s-ship-1').scrolled.block, 'center');
});

/* ───────────────────────── 배선 ───────────────────────── */

test('배선: index.html 로드 · 서비스워커 프리캐시 · 빌드/검증 목록 · 일일점검 라우트', () => {
    assert.ok(APP_JS_FILES.includes('public/js/nan-work-alert.js'), 'APP_JS_FILES 에 등록되어야 합니다');
    assert.ok(html.includes(`<script src="./js/nan-work-alert.js?v=${APP_ASSET_VERSION}"></script>`), 'index.html 로드 태그');
    assert.ok(sw.includes(`"/js/nan-work-alert.js?v=${APP_ASSET_VERSION}"`), '서비스 워커 프리캐시');
    assert.ok(sw.includes(`busan-hak-port-v${APP_ASSET_VERSION}`), '서비스 워커 캐시 버전');
    assert.ok(readAppFile('scripts/validate.mjs').includes("'public/js/nan-work-alert.js'"), 'validate 필수 파일 목록');
    assert.ok(readAppFile('scripts/build-obfuscate.mjs').includes("'js/nan-work-alert.js'"), '빌드 압축 목록');
    assert.ok(serverTs.includes("app.get('/api/nan-work-alerts'"), 'API 라우트');
    assert.ok(dailyInspection.includes("'GET /api/nan-work-alerts'"), '일일점검 API 라우트 목록');
    // 스타일은 날씨 카드와 같은 클래스를 쓰고 색만 바꾼다
    assert.ok(css.includes('.nan-work-stack {'));
    assert.ok(css.includes('.nan-work-stack > .rain-float {'));
    assert.ok(css.includes('--nan-work-stack'));
    assert.match(css, /\.nan-work-stack-toggle\s*\{[^}]*width:\s*min\(198px,\s*calc\(60vw - 14\.4px\)\)[^}]*min-height:\s*90px/);
    assert.match(css, /\.nan-work-stack-toggle::after[\s\S]*?nan-work-shimmer/);
    assert.match(css, /\.nan-work-stack-toggle\s*\{[^}]*font-size:\s*var\(--fs-8\)/, '접힌 알림 문구를 더 크게 보여 줍니다');
    assert.match(css, /\.nan-work-stack-toggle-label\s*\{[^}]*nan-work-label-twinkle/);
    assert.match(css, /\.nan-work-stack-toggle-label::after[\s\S]*?nan-work-sparkle-twinkle/);
    assert.match(css, /@keyframes nan-work-vessel-sail\s*\{\s*0%\s*\{\s*left:\s*calc\(100% \+ 2\.8rem\)/);
    assert.match(css, /@keyframes nan-work-vessel-sail[\s\S]*?100%\s*\{\s*left:\s*-2\.8rem/);
    assert.match(css, /\.nan-work-vessel-scene[\s\S]*?nan-work-vessel-sail/);
    assert.match(css, /\.nan-work-smoke-puff[\s\S]*?nan-work-smoke-rise/);
    assert.match(css, /\.nan-work-float \.rain-float-card\s*\{[^}]*nan-work-card-glow/);
    assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*?nan-work-stack-toggle/);
    assert.ok(css.includes('.nan-work-focus'));
});
