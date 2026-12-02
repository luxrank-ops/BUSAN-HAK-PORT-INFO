/**
 * ⚓ 난작업 모선 입항 알림 — 보완 회귀 테스트 (2026-12-01)
 *
 * 운영자 보완 요청(4가지) + 추가 요청(태그 자동 분류)
 *  ① 등록/수정 폼 '난작업 모선' 체크박스 & '#난작업'/'#난작업 모선' 태그 정합성
 *     (본문에 '난작업은 아님'처럼 부정으로 적힌 글은 #난작업 필터에서 제외)
 *  ② 난작업 모선 입항 전날(D-1) 08:00 푸시 1회 — {선박}|{입항일}|{터미널} 단위 중복 방지
 *  ③ 모달 겹침 방지 대기 가드 · 3건 이상 '외 N건' 접기/펼치기 · '이 선박 알림 끄기'
 *  ④ 개명 선박 별칭(aliases) 매칭 · 미응답/0건 터미널 '일부 터미널 확인 불가' 안내
 *
 * 고정하는 동작
 *  - 서버: 별칭·보조 표기(호·끝자리 숫자) 매칭, 위험한 부분일치 금지
 *  - 서버: /api/nan-work-alerts 의 partial·unavailableTerminals
 *  - 서버: D-1 대상 선택·문구·발송 기록(중복 발송 없음)·미리보기 API
 *  - 화면: overlay-guard.js 대기 가드로 모달이 떠 있으면 카드를 미룸
 *  - 화면: 3건 이상이면 2건 + '외 N건' 펼치기/접기
 *  - 화면: '이 선박 알림 끄기' — 모든 항차 숨김 + '다시 켜기' 복원
 *  - 화면: 카드 하단 '일부 터미널 확인 불가'
 *  - 화면: 태그 배열·nanWork 플래그·본문 표기 → '#난작업' 정규화
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { tsImport } from 'tsx/esm/api';
import { APP_ASSET_VERSION, APP_JS_FILES, readAppFile, readAppJs, extractFunction } from './app-source.mjs';

process.env.VERCEL = '1';
process.env.NODE_ENV = 'test';

const serverModule = await tsImport('../server.ts', import.meta.url);
const {
    app,
    setFirebaseBackendOverrideForTests,
    setNanWorkScheduleFetcherForTests,
    setNanWorkPushSenderForTests,
    buildNanWorkAlerts,
    buildNanWorkShipIndex,
    matchNanWorkShip,
    nanWorkVesselNameVariants,
    selectNanWorkD1Alerts,
    buildNanWorkD1PushMessage,
    nanWorkReminderLogId,
    kstDateKeyFromMs,
    kstHourFromMs,
    runNanWorkArrivalReminders,
    NAN_WORK_TAG,
    NAN_WORK_SHIP_TAG,
    NAN_WORK_REMINDER_LOG_COLLECTION
} = serverModule;

const guardJs = readAppFile('public/js/overlay-guard.js');
const nanWorkJs = readAppFile('public/js/nan-work-alert.js');
const appJs = readAppJs();
const html = readAppFile('public/index.html');
const sw = readAppFile('public/service-worker.js');
const shipsBoardJs = readAppFile('public/js/ships-board.js');
const serverTs = readAppFile('server.ts');

const FIXED_NOW = Date.parse('2026-12-01T08:10:00+09:00');
/** KST 기준 days일 뒤 'YYYY-MM-DD HH:00' */
function kstAtFromNow(nowMs, days, hh) {
    const kst = new Date(nowMs + days * 24 * 60 * 60 * 1000 + 9 * 60 * 60 * 1000);
    return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')} ${hh}:00`;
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

/* ───────────────────────── 서버: 별칭·보조 매칭 ───────────────────────── */

test('별칭(aliases): 개명 전 이름으로 올라온 스케줄도 같은 난작업 모선으로 본다', () => {
    const ships = [{
        id: 'ship-1',
        shipName: 'HMM DAON',
        aliases: ['HMM DAONA', '한진초원'],
        nanWorkClass: null,
        summary: '',
        sourceUrl: ''
    }];
    const schedules = {
        hjnc: [
            { VSL_NM: 'HMM DAONA', ETB: '2026-12-05 10:00' },
            { VSL_NM: '한진초원호', ETB: '2026-12-06 10:00' }
        ]
    };
    const alerts = buildNanWorkAlerts(ships, schedules, { nowMs: Date.parse('2026-12-01T09:00:00+09:00') });
    assert.deepEqual(alerts.map((a) => `${a.shipName}|${a.arrivalAt}`), [
        'HMM DAON|2026-12-05 10:00',
        'HMM DAON|2026-12-06 10:00'
    ]);
    // 인덱스도 본 이름·별칭을 모두 갖습니다
    const index = buildNanWorkShipIndex(ships);
    assert.equal(matchNanWorkShip(index, 'HMM DAONA').id, 'ship-1');
    assert.equal(matchNanWorkShip(index, 'hmm-daona').id, 'ship-1');
});

test('보조 매칭: 호(號)·끝자리 항차 숫자는 같은 배, 위험한 부분일치는 하지 않는다', () => {
    const ships = [
        { id: 'a', shipName: '한진초원', aliases: [], nanWorkClass: null, summary: '', sourceUrl: '' },
        { id: 'b', shipName: 'SM MUMBAI', aliases: [], nanWorkClass: null, summary: '', sourceUrl: '' },
        { id: 'c', shipName: 'HANJIN', aliases: [], nanWorkClass: null, summary: '', sourceUrl: '' },
        { id: 'd', shipName: 'HMM DAON', aliases: [], nanWorkClass: null, summary: '', sourceUrl: '' }
    ];
    const index = buildNanWorkShipIndex(ships);
    assert.equal(matchNanWorkShip(index, '한진초원호').id, 'a');
    assert.equal(matchNanWorkShip(index, 'SM MUMBAI 2').id, 'b');
    assert.equal(matchNanWorkShip(index, '[HJNC] sm mumbai').id, 'b');
    // 두 자리 이상 숫자가 붙은 다른 배(HANJIN 3000)는 'HANJIN' 과 다른 배입니다
    assert.equal(matchNanWorkShip(index, 'HANJIN 3000'), null);
    // 이름이 한 글자만 다른 다른 배(HMM DAONA)는 별칭이 없으면 다른 배입니다
    assert.equal(matchNanWorkShip(index, 'HMM DAONA'), null);
    assert.ok(nanWorkVesselNameVariants('SM MUMBAI 2').includes('SMMUMBAI'));
    assert.ok(nanWorkVesselNameVariants('한진초원호').includes('한진초원'));
});

/* ───────────────────────── 서버: API (partial·D-1) ───────────────────────── */

function createShipsDb(docs) {
    const items = docs.map((doc, index) => ({ id: `ship${index + 1}`, ...doc }));
    return {
        collection(name) {
            assert.equal(name, 'ships');
            const matching = (field, op, value) => items.filter((item) => {
                if (field === 'nanWork') return op === '==' && item.nanWork === value;
                if (field === 'tags') return op === 'array-contains' && Array.isArray(item.tags) && item.tags.includes(value);
                return false;
            });
            return {
                where(field, op, value) {
                    const matched = matching(field, op, value);
                    return {
                        limit() {
                            return {
                                async get() {
                                    return {
                                        forEach(fn) {
                                            for (const item of matched) fn({ id: item.id, data: () => ({ ...item }) });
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
    setNanWorkPushSenderForTests(null);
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

test('GET /api/nan-work-alerts: 실패·0건 터미널을 partial·unavailableTerminals 로 알린다', async () => {
    await ensureServer();
    setFirebaseBackendOverrideForTests({
        db: createShipsDb([
            { shipName: 'SM MUMBAI', nanWork: true, nanWorkClass: 3, nanWorkSummary: '한진 비씨 옆전' },
            { shipName: 'EA GATUN', tags: [NAN_WORK_SHIP_TAG], nanWorkSummary: '롱바 삼단' }
        ])
    });
    const tomorrow = kstAtFromNow(Date.now(), 2, '20');
    setNanWorkScheduleFetcherForTests(async (terminal) => {
        if (terminal === 'dgt') return { vessels: [], stale: false, cacheSource: 'fresh' };
        if (terminal === 'hbct') throw new Error('허치슨 응답 없음');
        return {
            vessels: terminal === 'hjnc' ? [{ TERMINAL: 'HJNC', VSL_NM: 'SM MUMBAI', ETB: tomorrow, VOY_NO: 'V1' }] : [],
            stale: false,
            cacheSource: 'fresh'
        };
    });
    const body = await (await fetch(`${baseUrl}/api/nan-work-alerts`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.partial, true);
    const reasons = Object.fromEntries(body.unavailableTerminals.map((item) => [item.terminal, item.reason]));
    assert.equal(reasons.dgt, 'empty');
    assert.equal(reasons.hbct, 'fetch_failed');
    assert.equal(reasons.hjnc, undefined, '입항이 있는 터미널은 확인 불가가 아닙니다');
    assert.equal(body.alerts.length, 1);
    assert.equal(body.alerts[0].shipName, 'SM MUMBAI');
});

test('GET /api/nan-work-arrival-reminders?preview=1 — 발송 없이 내일 대상만 보여 준다', async () => {
    await ensureServer();
    setFirebaseBackendOverrideForTests({
        db: {
            collection(name) {
                if (name === 'ships') {
                    return createShipsDb([{ shipName: 'SM MUMBAI', nanWork: true }]).collection('ships');
                }
                if (name === NAN_WORK_REMINDER_LOG_COLLECTION) {
                    return { doc: () => ({ async get() { return { exists: false }; } }) };
                }
                if (name === 'user_profiles') {
                    return { async get() { return { docs: [] }; } };
                }
                throw new Error(`예상하지 못한 컬렉션: ${name}`);
            }
        }
    });
    const tomorrow = kstAtFromNow(Date.now(), 1, '10');
    const dayAfter = kstAtFromNow(Date.now(), 2, '10');
    setNanWorkScheduleFetcherForTests(async (terminal) => ({
        vessels: terminal === 'hjnc'
            ? [
                { TERMINAL: 'HJNC', VSL_NM: 'SM MUMBAI', ETB: tomorrow },
                { TERMINAL: 'HJNC', VSL_NM: 'SM MUMBAI', ETB: dayAfter }
            ]
            : [],
        stale: false,
        cacheSource: 'fresh'
    }));
    const body = await (await fetch(`${baseUrl}/api/nan-work-arrival-reminders?preview=1`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.dryRun, true);
    assert.equal(body.tomorrowKey, kstDateKeyFromMs(Date.now() + 24 * 60 * 60 * 1000));
    assert.equal(body.dueAlerts, 1, 'D-1(내일) 입항만 대상입니다');
    assert.equal(body.sent, 0);
    assert.equal(body.alerts[0].sent, false);
    assert.match(body.alerts[0].logId, /^nw_[a-f0-9]{32}$/);
});

test('GET /api/nan-work-arrival-reminders — 미리보기가 아니면 크론 인증이 필요하다', async () => {
    await ensureServer();
    const res = await fetch(`${baseUrl}/api/nan-work-arrival-reminders`);
    assert.ok([401, 503].includes(res.status), `크론 인증 없이는 막혀야 합니다(받은 상태 ${res.status})`);
});

/* ───────────────────────── 서버: D-1 중복 방지 ───────────────────────── */

test('D-1 선택·문구: 내일 입항만, 본문은 "내일 난작업 모선 {선박} ({터미널}) 입항 예정"', () => {
    const now = FIXED_NOW;
    assert.equal(kstHourFromMs(now), 8);
    assert.equal(kstDateKeyFromMs(now), '2026-12-01');
    const alerts = [
        sampleAlert({ dateKey: '2026-12-02', arrivalAt: '2026-12-02 09:00' }),
        sampleAlert({ dateKey: '2026-12-03', arrivalAt: '2026-12-03 09:00' }),
        sampleAlert({ dateKey: '2026-12-01', arrivalAt: '2026-12-01 05:00', terminal: 'pnc', terminalLabel: 'PNC' })
    ];
    const due = selectNanWorkD1Alerts(alerts, now);
    assert.deepEqual(due.map((alert) => alert.arrivalAt), ['2026-12-02 09:00']);
    const message = buildNanWorkD1PushMessage(due[0]);
    assert.equal(message.body, '내일 난작업 모선 SM MUMBAI (한진(HJNC)) 입항 예정');
    assert.match(message.title, /내일 난작업 모선 SM MUMBAI/);
    // 기록 id 는 선박·입항일·터미널 단위
    assert.equal(nanWorkReminderLogId(due[0]), nanWorkReminderLogId(sampleAlert({ dateKey: '2026-12-02', arrivalAt: '2026-12-02 09:00' })));
    assert.notEqual(nanWorkReminderLogId(due[0]), nanWorkReminderLogId(sampleAlert({ dateKey: '2026-12-02', arrivalAt: '2026-12-02 09:00', terminal: 'pnc' })));
});

test('D-1 발송: 같은 선박·입항일·터미널은 두 번 보내지 않는다(발송 기록)', async () => {
    const logs = new Set();
    const sent = [];
    const nowMs = FIXED_NOW + 60 * 1000; // KST 08:11
    const tomorrow = kstAtFromNow(nowMs, 1, '10');
    setFirebaseBackendOverrideForTests({
        db: {
            collection(name) {
                if (name === 'ships') {
                    return createShipsDb([{ shipName: 'SM MUMBAI', nanWork: true, nanWorkClass: 3 }]).collection('ships');
                }
                if (name === NAN_WORK_REMINDER_LOG_COLLECTION) {
                    return {
                        doc(id) {
                            return {
                                async get() { return { exists: logs.has(id) }; },
                                async create() {
                                    if (logs.has(id)) throw new Error('ALREADY_EXISTS: document already exists');
                                    logs.add(id);
                                }
                            };
                        }
                    };
                }
                if (name === 'user_profiles') {
                    return {
                        async get() {
                            return {
                                docs: [
                                    { id: 'u1', data: () => ({ fcmToken: 'token-1' }) },
                                    { id: 'u2', data: () => ({ fcmToken: '' }) }
                                ]
                            };
                        }
                    };
                }
                throw new Error(`예상하지 못한 컬렉션: ${name}`);
            }
        }
    });
    setNanWorkScheduleFetcherForTests(async (terminal) => ({
        vessels: terminal === 'hjnc' ? [{ TERMINAL: 'HJNC', VSL_NM: 'SM MUMBAI', ETB: tomorrow }] : [],
        stale: false,
        cacheSource: 'fresh'
    }));
    setNanWorkPushSenderForTests(async (userId, title, body) => {
        sent.push({ userId, title, body });
        return true;
    });

    const first = await runNanWorkArrivalReminders({ nowMs, force: true });
    assert.equal(first.ok, true);
    assert.equal(first.dueAlerts, 1);
    assert.equal(first.claimed, 1);
    assert.equal(first.recipients, 1, 'FCM 토큰이 있는 사용자에게만');
    assert.equal(first.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].userId, 'u1');
    assert.equal(sent[0].body, `내일 난작업 모선 SM MUMBAI (한진(HJNC)) 입항 예정`);

    const second = await runNanWorkArrivalReminders({ nowMs: nowMs + 30 * 60 * 1000, force: true });
    assert.equal(second.claimed, 0);
    assert.equal(second.alreadySent, 1);
    assert.equal(second.sent, 0);
    assert.equal(sent.length, 1, '두 번째 실행에서는 다시 보내지 않습니다');
});

test('D-1 발송: KST 08시 이전에는 아무것도 보내지 않는다', async () => {
    setFirebaseBackendOverrideForTests({ db: createShipsDb([{ shipName: 'SM MUMBAI', nanWork: true }]) });
    const early = await runNanWorkArrivalReminders({ nowMs: Date.parse('2026-12-02T07:30:00+09:00') });
    assert.equal(early.skipped, 'before_kst_08');
    assert.equal(early.sent, 0);
});

/* ───────────────────────── 화면: vm 하네스 ───────────────────────── */

function makeEl(tag) {
    const listeners = {};
    const node = {
        tagName: String(tag).toUpperCase(),
        id: '',
        className: '',
        textContent: '',
        hidden: false,
        children: [],
        attrs: {},
        parentNode: null,
        removed: false,
        style: { display: '', visibility: '', props: {}, setProperty(key, value) { this.props[key] = value; } },
        classList: {
            names: new Set(),
            add(name) { this.names.add(name); },
            remove(name) { this.names.delete(name); },
            contains(name) { return this.names.has(name); },
            toggle(name, force) {
                const next = force === undefined ? !this.names.has(name) : Boolean(force);
                if (next) this.names.add(name); else this.names.delete(name);
                return next;
            }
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
        getBoundingClientRect() { return node.rect || { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }; },
        scrollIntoView(options) { node.scrolled = options || {}; }
    };
    return node;
}

/**
 * overlay-guard.js + nan-work-alert.js 를 실제 파일 그대로 vm 에서 실행합니다.
 * opts.modals: { workLogPinModal: node } 처럼 떠 있는 모달을 넣을 수 있습니다.
 * opts.banners: 긴급 공지 배너 노드 배열
 */
function makeEnv(options) {
    const opts = options || {};
    const appended = [];
    const timers = [];
    const fetchCalls = [];
    const nodes = new Map(Object.entries(opts.modals || {}));
    const banners = opts.banners || [];
    const weather = opts.weather || [];

    const body = makeEl('body');
    body.appendChild = function (child) {
        appended.push(child);
        child.parentNode = body;
        if (child.id) nodes.set(child.id, child);
        return child;
    };
    const document = {
        readyState: 'loading',
        body,
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => nodes.get(id) || null,
        querySelector: opts.querySelector || (() => null),
        querySelectorAll: (selector) => {
            const value = String(selector);
            if (value === '.modal-overlay') return Array.from(nodes.values()).filter((node) => node.className && node.className.split(' ').includes('modal-overlay'));
            if (value === '.emergency-float') return banners;
            if (value === '.rain-float') return weather;
            return [];
        },
        addEventListener: () => {}
    };
    const storage = {
        data: Object.assign({}, opts.storage || {}),
        getItem(key) { return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : null; },
        setItem(key, value) { this.data[key] = String(value); },
        removeItem(key) { delete this.data[key]; }
    };
    const window = {
        localStorage: storage,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        fetch: (url, fetchOptions) => {
            fetchCalls.push({ url, options: fetchOptions });
            return (opts.fetch || (() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, alerts: [] }) })))();
        },
        toggleDashItem: () => {},
        switchPlanATab: () => {},
        jumpToExistingShipFromForm: () => {}
    };
    const context = vm.createContext({ window, document, AbortController, Date, Math, Number, String, Array, Object, JSON, Boolean });
    vm.runInContext(guardJs, context);
    vm.runInContext(nanWorkJs, context);
    return {
        api: window.HakportNanWorkAlert,
        guard: window.HakportOverlayGuard,
        appended,
        timers,
        fetchCalls,
        storage,
        body,
        nodes
    };
}

function allText(node) {
    if (!node) return '';
    let out = typeof node.textContent === 'string' ? node.textContent : '';
    for (const child of node.children || []) out += ' ' + allText(child);
    return out;
}

function alertsPayload(count) {
    const alerts = [];
    for (let i = 1; i <= count; i += 1) {
        alerts.push(sampleAlert({
            shipId: `s${i}`,
            shipName: `SHIP ${i}`,
            dateKey: `2026-12-0${i}`,
            arrivalAt: `2026-12-0${i} 10:00`
        }));
    }
    return { ok: true, alerts };
}

function expandAlertStack(env) {
    const wrap = env.appended[0];
    const toggle = wrap && wrap.children.find((child) => child.className.includes('nan-work-stack-toggle'));
    if (toggle && toggle.attrs['aria-expanded'] !== 'true') toggle.dispatch('click');
    return wrap;
}

/* ───────────────────────── 화면: 모달 대기 가드 ───────────────────────── */

test('대기 가드: 잠금 모달이 떠 있으면 카드를 미루고, 닫히면 그린다', async () => {
    const modal = makeEl('div');
    modal.className = 'modal-overlay';
    modal.style.display = 'flex';
    const env = makeEnv({
        modals: { workLogPinModal: modal },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(2)) })
    });
    assert.equal(env.guard.hasBlockingOverlay(), true);
    const cards = await env.api.mountNanWorkAlerts();
    assert.equal(cards.length, 0, '모달이 떠 있는 동안 카드를 그리지 않습니다');
    assert.equal(env.appended.length, 0, '스택도 만들지 않습니다');

    // 모달을 닫으면 예약된 재시도 타이머가 카드를 그립니다
    modal.style.display = 'none';
    const retry = env.timers[env.timers.length - 1];
    assert.ok(retry && retry.ms > 0, '재시도 타이머가 예약되어야 합니다');
    retry.fn();
    assert.equal(env.appended.length, 1);
    assert.equal(env.appended[0].children.length, 1, '모달이 닫힌 뒤에도 기본 접힘 요약만 표시합니다');
    assert.match(allText(env.appended[0].children[0]), /펼쳐 보기/);
});

test('대기 가드: 긴급 공지 플로팅 배너도 카드를 가리지 않는다(닫으면 표시)', async () => {
    const banner = makeEl('div');
    banner.className = 'emergency-float';
    const env = makeEnv({
        banners: [banner],
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(1)) })
    });
    assert.equal(env.guard.hasBlockingOverlay(), true);
    assert.equal((await env.api.mountNanWorkAlerts()).length, 0);
    banner.classList.add('is-hidden');
    assert.equal(env.guard.hasBlockingOverlay(), false);
    env.timers[env.timers.length - 1].fn();
    assert.equal(env.appended[0].children.length, 1);
});

test('대기 가드: 모달이 없으면 곧바로 그리고, 5분이 지나도 닫히지 않으면 건너뛴다', () => {
    const env = makeEnv();
    let ran = false;
    const immediate = env.guard.waitForClear(() => { ran = true; });
    assert.equal(immediate, true);
    assert.equal(ran, true);

    const modal = makeEl('div');
    modal.className = 'modal-overlay';
    modal.style.display = 'flex';
    const blocked = makeEnv({ modals: { migrationModal: modal } });
    let called = false;
    const scheduled = blocked.guard.waitForClear(() => { called = true; }, { delayMs: 10, maxAttempts: 2 });
    assert.equal(scheduled, false);
    assert.equal(called, false);
    // 재시도 두 번까지는 예약되고, 그 뒤로는 조용히 포기합니다
    blocked.timers.forEach((timer) => timer.fn());
    assert.equal(called, false);
    assert.ok(blocked.timers.length <= 3);
});

/* ───────────────────────── 화면: 외 N건 · 알림 끄기 · 일부 터미널 ───────────────────────── */

test('기본 접힘, 펼치면 최대 2건과 외 N건 · 목록 접기/펼치기 동작', async () => {
    const env = makeEnv({
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(4)) })
    });
    const cards = await env.api.mountNanWorkAlerts();
    assert.equal(cards.length, 0, '처음에는 카드 대신 접힌 요약 버튼만 표시');
    const wrap = env.appended[0];
    assert.equal(env.api.state.open, false, '초기값은 접힘');
    assert.equal(wrap.children.length, 1);
    assert.match(allText(wrap.children[0]), /4건 · 펼쳐 보기/);
    assert.equal(wrap.children[0].attrs['aria-expanded'], 'false');
    assert.match(wrap.children[0].children[0].className, /nan-work-stack-vessel nan-work-vessel-scene/, '접힌 알림에 좌우로 움직이는 선박 장식이 있어야 합니다');
    assert.equal(wrap.children[0].children[0].children[0].children.length, 2, '굴뚝에서 연기가 나와야 합니다');
    assert.equal(wrap.children[0].children[0].attrs['aria-hidden'], 'true');
    assert.equal(wrap.children[0].children[1].className, 'nan-work-stack-toggle-label');

    wrap.children[0].dispatch('click');
    assert.equal(env.api.state.open, true);
    assert.equal(wrap.children.length, 4, '펼치면 카드 2장 + 외 2건 + 접기 토글');
    assert.match(allText(wrap.children[2]), /외 2건/);
    assert.equal(wrap.children[2].attrs['aria-expanded'], 'false');

    wrap.children[2].dispatch('click');
    assert.equal(wrap.children.length, 6, '외 N건을 펼치면 카드 4장 + 목록 접기 + 스택 토글');
    assert.match(allText(wrap.children[4]), /접기/);
    assert.equal(wrap.children[4].attrs['aria-expanded'], 'true');

    wrap.children[5].dispatch('click');
    assert.equal(env.api.state.open, false);
    assert.equal(env.api.state.expanded, false);
    assert.equal(wrap.children.length, 1, '접으면 다시 요약 버튼만 남습니다');
});

test('이 선박 알림 끄기: 그 배의 모든 항차를 숨기고, 다시 켜기로 복원한다', async () => {
    const alerts = {
        ok: true,
        alerts: [
            sampleAlert({ shipId: 's1', shipName: 'SM MUMBAI', dateKey: '2026-12-05', arrivalAt: '2026-12-05 10:00' }),
            sampleAlert({ shipId: 's1', shipName: 'SM MUMBAI', dateKey: '2026-12-08', arrivalAt: '2026-12-08 10:00' }),
            sampleAlert({ shipId: 's2', shipName: 'EA GATUN', dateKey: '2026-12-06', arrivalAt: '2026-12-06 10:00' })
        ]
    };
    const env = makeEnv({ fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alerts) }) });
    await env.api.mountNanWorkAlerts();
    const wrap = expandAlertStack(env);
    assert.equal(wrap.children.length, 4, '카드 2장 + 외 1건 + 스택 토글');

    // 첫 카드(SM MUMBAI) 하단 '이 선박 알림 끄기'
    const firstCard = wrap.children[0];
    const foot = firstCard.children[0].children[2];
    const extra = foot.children[2];
    const mute = extra.children[1];
    assert.match(allText(mute), /이 선박 알림 끄기/);
    mute.dispatch('click');

    assert.equal(env.storage.getItem('hakport:nan-work-muted-ship:s1'), 'SM MUMBAI');
    // SM MUMBAI 두 항차가 모두 사라지고 EA GATUN 1건 + '다시 켜기' 줄만 남습니다
    assert.equal(wrap.children.length, 3, '활성 카드 + 알림 복원 줄 + 접기 토글');
    assert.equal(allText(wrap).includes('SM MUMBAI (한진(HJNC)) 입항'), false);
    const mutedBar = wrap.children[1];
    assert.match(allText(mutedBar), /다시 켜기/);
    assert.match(allText(mutedBar), /SM MUMBAI/);

    mutedBar.dispatch('click');
    assert.equal(env.storage.getItem('hakport:nan-work-muted-ship:s1'), null);
    assert.equal(wrap.children.length, 4, '복원하면 카드·외 N건·스택 토글이 다시 보입니다');
    assert.match(allText(wrap), /SM MUMBAI/);
});

test('알림 끈 선박은 다음 방문에도 카드 대신 "다시 켜기" 줄로만 보인다', async () => {
    const alerts = {
        ok: true,
        alerts: [sampleAlert({ shipId: 's1', shipName: 'SM MUMBAI', dateKey: '2026-12-05', arrivalAt: '2026-12-05 10:00' })]
    };
    const env = makeEnv({
        storage: { 'hakport:nan-work-muted-ship:s1': 'SM MUMBAI' },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alerts) })
    });
    assert.equal((await env.api.mountNanWorkAlerts()).length, 0);
    const wrap = env.appended[0];
    assert.equal(wrap.children.length, 1);
    assert.match(allText(wrap.children[0]), /다시 켜기/);
    assert.equal(env.api.isShipMuted(alerts.alerts[0]), true);
});

test('카드 하단: 일부 터미널 확인 불가 한 줄 + 어떤 터미널인지 title', async () => {
    const payload = {
        ok: true,
        partial: true,
        unavailableTerminals: [{ terminal: 'dgt', label: '동원(DGT)', reason: 'empty' }, { terminal: 'hbct', label: '허치슨(HBCT)', reason: 'fetch_failed' }],
        alerts: [sampleAlert()]
    };
    const env = makeEnv({ fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) }) });
    await env.api.mountNanWorkAlerts();
    const wrap = expandAlertStack(env);
    const card = wrap.children[0];
    const extra = card.children[0].children[2].children[2];
    const partial = extra.children[2];
    assert.match(allText(partial), /일부 터미널 확인 불가/);
    assert.match(partial.attrs.title, /동원\(DGT\)/);
    assert.match(partial.attrs.title, /허치슨\(HBCT\)/);

    // 정상 응답에는 그 줄이 없습니다
    const normal = makeEnv({ fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(1)) }) });
    await normal.api.mountNanWorkAlerts();
    const normalWrap = expandAlertStack(normal);
    const normalExtra = normalWrap.children[0].children[0].children[2].children[2];
    assert.equal(allText(normalExtra).includes('일부 터미널 확인 불가'), false);
});

test('카드를 그린 뒤 긴급 공지가 늦게 떠도 겹치지 않는다(스택 숨김 → 닫으면 다시 표시)', async () => {
    const modal = makeEl('div');
    modal.className = 'modal-overlay';
    modal.style.display = 'none';
    const env = makeEnv({
        modals: { workLogPinModal: modal },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(1)) })
    });
    await env.api.mountNanWorkAlerts();
    const wrap = env.appended[0];
    assert.equal(wrap.children.length, 1);
    assert.equal(wrap.classList.contains('nan-work-stack-blocked'), false, '모달이 없으면 그대로 보입니다');

    modal.style.display = 'flex';
    env.api.syncStackVisibility();
    assert.equal(wrap.classList.contains('nan-work-stack-blocked'), true, '모달이 떠 있으면 감춥니다');

    modal.style.display = 'none';
    env.api.syncStackVisibility();
    assert.equal(wrap.classList.contains('nan-work-stack-blocked'), false, '모달을 닫으면 바로 다시 보입니다');
    assert.equal(wrap.children.length, 1, '감출 때 카드를 지우지는 않습니다');
});

test('오늘 하루 그만 보기: 해당 알림을 빼고 다음 알림을 올려 다시 그린다', async () => {
    const env = makeEnv({
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(3)) })
    });
    await env.api.mountNanWorkAlerts();
    const wrap = expandAlertStack(env);
    assert.equal(wrap.children.length, 4, '카드 2장 + 외 1건 + 스택 토글');
    const dismissToday = wrap.children[0].children[0].children[2].children[2].children[0];
    assert.equal(dismissToday.textContent, '오늘 하루 그만 보기');
    const alert = sampleAlert({ shipId: 's1', shipName: 'SHIP 1', dateKey: '2026-12-01', arrivalAt: '2026-12-01 10:00' });
    dismissToday.dispatch('click');
    assert.equal(env.storage.getItem(env.api.dismissKey(alert)), env.api.todayKey());
    // 숨어 있던 세 번째 알림이 올라와 카드가 다시 2장이 됩니다(외 1건 버튼은 사라짐)
    assert.equal(wrap.children.length, 3, '남은 카드 2장과 목록 토글을 표시합니다');
    assert.doesNotMatch(allText(wrap), /SHIP 1/);
    assert.match(allText(wrap), /SHIP 3/);
});

test('창 닫기(X): 이번 화면에서는 카드를 숨기되 영구 그만 보기 저장은 하지 않는다', async () => {
    const env = makeEnv({
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(alertsPayload(2)) })
    });
    await env.api.mountNanWorkAlerts();
    const wrap = expandAlertStack(env);
    const card = wrap.children[0];
    const close = card.children[0].children[1].children[2];
    assert.equal(close.attrs['aria-label'], '창 닫기');
    close.dispatch('click');
    assert.equal(env.storage.getItem(env.api.dismissKey(sampleAlert({ shipId: 's1', shipName: 'SHIP 1', dateKey: '2026-12-01', arrivalAt: '2026-12-01 10:00' }))), null);
    assert.doesNotMatch(allText(wrap), /SHIP 1/);
    assert.match(allText(wrap), /SHIP 2/);
});

/* ───────────────────────── 화면: 태그 정합성 (app.js) ───────────────────────── */

function setupShipTags() {
    const context = vm.createContext({ console });
    const names = [
        'normalizeNanWorkTag', 'extractShipTags', 'hasNanWorkMention',
        'getShipDisplayName', 'getShipMemoText', 'getShipLegacyOnshoreText'
    ];
    for (const name of names) {
        const body = extractFunction(appJs, name);
        assert.ok(body, `${name} 함수를 찾지 못했습니다`);
        vm.runInContext(body + ';', context);
    }
    return vm.runInContext('({ normalizeNanWorkTag, extractShipTags, hasNanWorkMention })', context);
}

const shipTags = setupShipTags();
/** vm 컨텍스트에서 만든 배열을 이 realm 배열로 복사 — deepStrictEqual 이 프로토타입까지 보기 때문입니다. */
const plain = (list) => Array.from(list);

test('태그: nanWork 플래그·#난작업 모선·본문 난작업 모선 → 모두 #난작업 하나로 정규화', () => {
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'A', nanWork: true, tags: ['#오토콘'] })), ['#오토콘', '#난작업']);
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'B', tags: ['#난작업 모선'] })), ['#난작업']);
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'C', tags: ['#난작업'] })), ['#난작업']);
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'D', onboardFeat: '13열 비씨 / 난작업 모선' })), ['#난작업']);
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'E', onboardFeat: '#난작업 모선 입항 예정' })), ['#난작업']);
    // nanWork 플래그가 꺼져 있고 태그도 없으면 난작업이 아닙니다
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'F', onboardFeat: '평범한 3단 작업' })), []);
});

test('태그: "난작업은 아님" 같은 부정 표현만 있는 글은 #난작업 필터에서 빠진다', () => {
    const negatives = [
        '이 배는 난작업은 아님. 일반 배',
        '난작업 모선 아님',
        '난작업 아닙니다',
        '난작업 없음',
        '#난작업 아님'
    ];
    for (const text of negatives) {
        assert.equal(shipTags.hasNanWorkMention(text), false, `부정 표현을 난작업으로 보면 안 됩니다: ${text}`);
        assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'G', onboardFeat: text })), [], text);
    }
    // 부정 표현 뒤에 진짜 난작업 표기가 있으면 난작업입니다
    assert.equal(shipTags.hasNanWorkMention('난작업은 아님. 대신 옆 배가 난작업 모선임'), true);
    assert.equal(shipTags.hasNanWorkMention('난작업 모선 13척 정리'), true);
});

test('태그: 본문의 "난작업 예상·난작업임"은 작업 난이도 메모라 모선 분류가 아니다', () => {
    const notes = [
        '냉동 난간이 있어 난작업 예상',
        '구조물들 많아서 난작업임',
        '턴버클 번거롭고 난작업'
    ];
    for (const text of notes) {
        assert.equal(shipTags.hasNanWorkMention(text), false, `난이도 메모를 난작업 모선으로 보면 안 됩니다: ${text}`);
        assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'H', onboardFeat: text })), [], text);
    }
    // 해시태그는 명시적 태그이므로 인정합니다
    assert.deepEqual(plain(shipTags.extractShipTags({ shipName: 'I', onboardFeat: '작업 메모\n#난작업' })), ['#난작업']);
});

test('태그: #난작업 과 #난작업 모선 은 같은 필터·같은 저장 값', () => {
    assert.equal(shipTags.normalizeNanWorkTag('#난작업'), '#난작업');
    assert.equal(shipTags.normalizeNanWorkTag('#난작업 모선'), '#난작업');
    assert.equal(shipTags.normalizeNanWorkTag('난작업'), '#난작업');
    assert.equal(shipTags.normalizeNanWorkTag('난작업모선'), '#난작업');
    assert.equal(shipTags.normalizeNanWorkTag('#오토콘'), '');
    assert.equal(shipTags.normalizeNanWorkTag(''), '');
});

test('배선: 폼 체크박스·모선 칩·저장 nanWork·버전·가드 스크립트', () => {
    assert.ok(html.includes('id="shipNanWork"'), '등록/수정 폼 난작업 모선 체크박스');
    assert.ok(html.includes('onchange="onShipNanWorkToggle(this.checked)"'), '체크박스 핸들러');
    assert.ok(html.includes('data-filter-tag="#난작업 모선"'), '#난작업 모선 필터 칩');
    assert.ok(html.includes('data-form-tag="#난작업 모선"'), '#난작업 모선 태그 칩');
    // 난작업 모선 표시는 Firestore 직접 쓰기 대신, 비밀번호 인증 토큰을 실어 서버 경로(POST /api/nan-work-ship)로 기록합니다(2026-12-02 잠금).
    assert.match(appJs, /nanWork: Boolean\(enabled\)/, '난작업 모선 플래그는 서버 경로 페이로드로 기록');
    assert.ok(appJs.includes('const NAN_WORK_SHIP_ENDPOINT = "/api/nan-work-ship";'), '서버 기록 경로 상수');
    assert.doesNotMatch(appJs, /nanWork: nanWork,\s*timestamp/, 'Firestore 직접 쓰기에 nanWork 플래그를 싣지 않음(rules 가 차단)');
    assert.ok(appJs.includes('function isShipNanWork('), '수정 화면 체크박스 복원');
    // 새 가드 스크립트는 index.html · APP_JS_FILES · 서비스워커 · 빌드/검증 목록에 함께 있어야 합니다
    assert.ok(APP_JS_FILES.includes('public/js/overlay-guard.js'));
    assert.ok(html.includes(`<script src="./js/overlay-guard.js?v=${APP_ASSET_VERSION}"></script>`));
    assert.ok(sw.includes(`"/js/overlay-guard.js?v=${APP_ASSET_VERSION}"`));
    assert.ok(readAppFile('scripts/validate.mjs').includes("'public/js/overlay-guard.js'"));
    assert.ok(readAppFile('scripts/build-obfuscate.mjs').includes("'js/overlay-guard.js'"));
    // 가드는 날씨·난작업 카드 스크립트보다 먼저 로드됩니다
    assert.ok(html.indexOf('overlay-guard.js') < html.indexOf('rain-float.js'));
    assert.ok(html.indexOf('overlay-guard.js') < html.indexOf('nan-work-alert.js'));
    assert.ok(readAppFile('public/js/rain-float.js').includes('HakportOverlayGuard'), '날씨 카드도 같은 가드를 씁니다');
    // 난작업 안내 문구(카드 · API) 배선
    assert.ok(serverTs.includes("app.get('/api/nan-work-arrival-reminders'"));
    assert.ok(serverTs.includes('NAN_WORK_SHIP_TAG'));
    assert.ok(readAppFile('scripts/daily-inspection.mjs').includes("'GET /api/nan-work-arrival-reminders'"));
    assert.ok(shipsBoardJs.includes('extractShipTags'), '전체 목록 뷰도 같은 태그 판정을 씁니다');
});
