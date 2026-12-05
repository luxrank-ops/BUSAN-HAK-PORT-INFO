/**
 * 🚢 누적 방문 10,000회 이벤트 홍보선(event-ship) 회귀 방지 테스트
 *
 * 2026-12-05 운영자 요청: "앱 화면에 배 모양으로 돌아다니는 플로팅을 만들고,
 * 클릭하면 간단한 내용이 보이게. 배 모양은 컨테이너선이고 이벤트 명찰을 달고
 * 굴뚝에서 연기가 나면서 앱 여기저기를 돌아다니게."
 *
 * 고정하는 동작
 *  1) 배가 화면 안쪽 항로를 돈다 — 모든 경로 지점이 화면 안(여백 포함)에 있고 2곳 이상
 *  2) 배를 누르면 이벤트 말풍선이 열리고 다시 누르면 닫힌다
 *  3) 말풍선의 '공지사항에서 자세히 보기'가 공지사항 카드(#notice-card)를 펼친다
 *  4) '이번 화면에서 숨기기'는 영구 저장 없이 이번 화면에서만 감춘다(새로고침하면 다시 표시)
 *  5) 굴뚝 연기 puff · 이벤트 명찰(반짝임) · 축포가 그림에 포함되어 있다
 *  6) 🎯 2026-12-05 운영자 요청: 누적 10,000회 달성 전에는 새로고침·재방문해도 계속 표시하고,
 *     달성하면 마지막 축포와 함께 내려가 이후 다시 뜨지 않는다(누적 방문 수 기준)
 *  7) 배선 — index.html 로드 · 서비스워커 프리캐시 · 빌드/검증 목록 · 앱 자산 버전
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
    APP_JS_FILES,
    APP_ASSET_VERSION,
    readAppFile,
    readAppHtml
} from './app-source.mjs';

const js = readAppFile('public/js/event-ship.js');
const css = readAppFile('public/css/event-ship.css');
const html = readAppHtml();
const sw = readAppFile('public/service-worker.js');

/* ── 최소 DOM 스텁 ─────────────────────────────────────────────────────────
   브라우저 없이 마운트 · 클릭 · 말풍선 · 오늘 하루 그만 보기 흐름을 검증합니다. */
function makeEl(tag) {
    const listeners = {};
    const node = {
        tagName: String(tag).toUpperCase(),
        className: '',
        textContent: '',
        hidden: false,
        children: [],
        attrs: {},
        dataset: {},
        parentNode: null,
        offsetWidth: 92,
        offsetHeight: 64,
        style: {
            // 브라우저와 같은 CSS 변수 설정 API (축포 조각이 --fx/--fy 를 씁니다)
            props: {},
            setProperty(key, value) { this.props[key] = String(value); },
            getPropertyValue(key) { return this.props[key] || ''; }
        },
        // SVG 는 읽기 전용 className 이라 setAttribute('class') 로 지정합니다(브라우저와 동일 규칙).
        get svgClass() { return node.attrs.class || ''; },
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
        dispatch(type, event) { if (listeners[type]) listeners[type](event || { type, preventDefault() {}, stopPropagation() {} }); },
        remove() { if (node.parentNode) node.parentNode.removeChild(node); },
        scrollIntoView() {},
        querySelector() { return null; }
    };
    return node;
}

function makeEnv(options) {
    const opts = options || {};
    let rafCb = null;
    const timers = [];
    const intervals = [];
    const storageData = Object.assign({}, opts.storage || {});

    const body = makeEl('body');
    const noticeCard = makeEl('div');
    noticeCard.attrs.id = 'notice-card';
    const toggleCalls = [];
    const toasts = [];
    let homeCalls = 0;

    const document = {
        readyState: 'complete',
        hidden: false,
        body,
        createElement: (tag) => makeEl(tag),
        createElementNS: (ns, tag) => makeEl(tag),
        getElementById: (id) => (id === 'notice-card' ? noticeCard : null),
        addEventListener: () => {}
    };

    const window = {
        innerWidth: 390,
        innerHeight: 844,
        localStorage: {
            getItem(key) { return Object.prototype.hasOwnProperty.call(storageData, key) ? storageData[key] : null; },
            setItem(key, value) { storageData[key] = String(value); }
        },
        matchMedia: () => ({ matches: Boolean(opts.reduceMotion) }),
        requestAnimationFrame: (fn) => { rafCb = fn; return 1; },
        cancelAnimationFrame: () => { rafCb = null; },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
        clearInterval: () => {},
        addEventListener: () => {},
        goHomeView: () => { homeCalls += 1; },
        toggleDashItem: (id) => { toggleCalls.push(id); noticeCard.classList.add('expanded'); },
        showToast: (msg) => { toasts.push(msg); }
    };

    const context = vm.createContext({ window, document, console, performance: { now: () => 0 } });
    vm.runInContext(js, context, { filename: 'event-ship.js' });

    return {
        api: window.HakportEventShip,
        window,
        document,
        body,
        noticeCard,
        toggleCalls,
        toasts,
        storageData,
        homeCalls: () => homeCalls,
        frame(ms) { if (rafCb) { const fn = rafCb; rafCb = null; fn(ms); } },
        timers,
        intervals
    };
}

function find(node, className) {
    if (!node) return null;
    const names = [String(node.className || ''), String(node.attrs && node.attrs.class || '')].join(' ');
    if (names.split(' ').includes(className)) return node;
    for (const child of node.children) {
        const hit = find(child, className);
        if (hit) return hit;
    }
    return null;
}

test('배는 화면 안쪽 항로를 돌고, 항로 지점이 2곳 이상이다', () => {
    const env = makeEnv();
    const ship = env.api.mount();
    assert.ok(ship, '배가 마운트되어야 합니다');
    const route = env.api.route();
    assert.ok(route.length >= 2, '항로 지점이 2곳 이상이어야 합니다');
    for (const point of route) {
        assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y), '항로 좌표는 숫자');
        assert.ok(point.x >= 0 && point.x <= env.window.innerWidth - 40, `x 가 화면 안: ${point.x}`);
        assert.ok(point.y >= 0 && point.y <= env.window.innerHeight - 40, `y 가 화면 안: ${point.y}`);
    }
    assert.match(ship.style.transform || '', /translate3d\(/, '위치는 transform 으로 옮깁니다(레이아웃 재계산 없음)');
});

test('컨테이너선 그림에 굴뚝 연기와 이벤트 명찰이 붙어 있다', () => {
    const env = makeEnv();
    const ship = env.api.mount();
    assert.ok(find(ship, 'event-ship-art'), '배 그림(SVG)이 있어야 합니다');
    assert.ok(find(ship, 'event-ship-smoke'), '굴뚝 연기 묶음이 있어야 합니다');
    assert.ok(find(ship, 'event-ship-smoke-puff'), '연기 puff 가 있어야 합니다');
    const badge = find(ship, 'event-ship-badge');
    assert.ok(badge, '이벤트 명찰이 있어야 합니다');
    const badgeText = find(badge, 'event-ship-badge-text');
    assert.ok(badgeText, '명찰 문구 노드가 있어야 합니다');
    assert.equal(badgeText.textContent, '🏷️ 이벤트 누적 방문 10000 회', '명찰 문구(운영자 지정)');
    assert.equal(find(badge, 'event-ship-badge-sparkle') !== null, true, '반짝임(✦) 요소');
    assert.match(css, /@keyframes event-ship-badge-shine/, '명찰 광택 애니메이션');
    assert.match(css, /@keyframes event-ship-badge-glow/, '명찰 발광(시인성) 애니메이션');
    assert.match(css, /@keyframes event-ship-badge-twinkle/, '명찰 반짝임 애니메이션');
    assert.match(css, /@keyframes event-ship-smoke-rise/, '연기가 피어오르는 애니메이션이 필요합니다');
    assert.match(css, /@keyframes event-ship-badge-swing/, '명찰이 흔들리는 애니메이션이 필요합니다');
    assert.match(css, /prefers-reduced-motion: reduce/, '움직임 최소화 설정을 존중해야 합니다');
});

test('배를 누르면 이벤트 말풍선이 열리고 다시 누르면 닫힌다', () => {
    const env = makeEnv();
    const ship = env.api.mount();
    const bubble = find(env.body, 'event-ship-bubble');
    assert.ok(bubble, '말풍선 노드가 있어야 합니다');
    assert.equal(bubble.hidden, true, '처음에는 닫혀 있어야 합니다');

    ship.dispatch('click');
    assert.equal(bubble.hidden, false, '누르면 말풍선이 열려야 합니다');
    assert.equal(env.api.isOpen(), true);

    const text = bubble.children.map((c) => c.textContent).join(' ');
    assert.match(text, /10,000/, '말풍선에 이벤트 요약이 있어야 합니다');
    assert.match(text, /시크릿/, '시크릿 기능 안내가 있어야 합니다');

    ship.dispatch('click');
    assert.equal(bubble.hidden, true, '다시 누르면 닫혀야 합니다');
    assert.equal(env.api.isOpen(), false);
});

test('말풍선 버튼은 공지사항 카드를 펼치고, 숨기기는 영구 저장 없이 이번 화면에서만 감춘다', () => {
    const env = makeEnv();
    const ship = env.api.mount();
    const bubble = find(env.body, 'event-ship-bubble');
    const cta = find(bubble, 'event-ship-bubble-cta');
    const dismiss = find(bubble, 'event-ship-bubble-dismiss');

    cta.dispatch('click');
    assert.deepEqual(env.toggleCalls, ['notice-card'], '공지사항 카드를 펼쳐야 합니다');
    assert.equal(env.homeCalls(), 1, '홈 화면으로 이동해야 합니다');

    ship.dispatch('click');
    dismiss.dispatch('click');
    assert.equal(env.api.isOpen(), false, '말풍선은 닫힙니다');
    assert.ok(!env.body.children.includes(ship), '배는 화면에서 내려갑니다');
    const persisted = Object.keys(env.storageData).filter((key) => /dismissed|goal-reached/.test(key));
    assert.deepEqual(persisted, [], '숨기기는 아무것도 저장하지 않습니다(새로고침하면 다시 표시)');
});

test('숨긴 뒤 새로고침해도 10,000회 달성 전이면 배가 다시 나타난다', () => {
    const first = makeEnv({ visitorTotal: 9420 });
    assert.ok(first.api.mount(), '처음에는 표시');
    first.api.hideForNow();
    const storage = { ...first.storageData };
    const again = makeEnv({ storage, visitorTotal: 9420 });
    assert.ok(again.api.mount(), '새로고침(재마운트)해도 목표 전에는 다시 표시되어야 합니다');
});

test('누적 10,000회에 도달하면 마지막 축포와 함께 배가 내려가고 다시 뜨지 않는다', () => {
    const env = makeEnv({ visitorTotal: 9998 });
    const ship = env.api.mount();
    const layer = find(ship, 'event-ship-burst');
    assert.ok(ship, '목표 전에는 표시');

    assert.equal(env.api.applyVisitorTotal(9999), false, '목표 전에는 퇴장하지 않습니다');
    assert.ok(env.body.children.includes(ship), '배는 계속 떠 있습니다');

    assert.equal(env.api.applyVisitorTotal(10000), true, '목표 도달을 감지합니다');
    assert.ok(layer.children.length > 0, '마지막 축포를 쏩니다');
    assert.ok(ship.classList.contains('is-goal'), '퇴장 연출 클래스가 붙습니다');
    assert.equal(env.storageData[env.api.GOAL_KEY + env.api.GOAL_COUNT], '1', '달성 상태를 기기에 저장합니다');

    const exit = env.timers.filter((t) => t.ms === 2400);
    assert.ok(exit.length >= 1, '퇴장 타이머가 예약됩니다');
    exit[exit.length - 1].fn();
    assert.ok(!env.body.children.includes(ship), '배가 화면에서 사라집니다');

    const again = makeEnv({ storage: { ...env.storageData } });
    assert.equal(again.api.mount(), null, '달성 후에는 새로고침해도 표시하지 않습니다');
});

test('앱이 방문 집계로 알려 준 누적 수도 목표 판단에 쓰인다', () => {
    const env = makeEnv();
    env.api.mount();
    env.api.applyVisitorTotal(9999);
    assert.equal(env.api.goalReachedBefore(), false, '아직 달성 전');
    env.api.observeVisitorCount({ detail: 10000 });
    assert.equal(env.api.goalReachedBefore(), true, '커스텀 이벤트로 받은 총합으로도 달성 처리');
});

test('누적 방문 수를 읽지 못하면 배를 지우지 않는다(조용한 실패)', async () => {
    const env = makeEnv({ visitorTotal: null });
    const ship = env.api.mount();
    const total = await env.api.refreshGoalState();
    assert.equal(total, null, '읽기 실패는 null');
    assert.ok(env.body.children.includes(ship), '읽기 실패 시 배는 그대로 유지됩니다');
});

test('말풍선에 목표까지의 진행률이 표시된다', () => {
    const env = makeEnv({ visitorTotal: 9500 });
    env.api.mount();
    env.api.applyVisitorTotal(9500);
    env.api.showBubble();
    const label = find(env.body, 'event-ship-bubble-progress-label');
    assert.ok(label, '진행률 문구 노드');
    assert.match(label.textContent, /9,500/, '현재 누적 수');
    assert.match(label.textContent, /10,000/, '목표 수');
    assert.match(label.textContent, /95%/, '진행률');
});

test('움직임 최소화 설정이면 제자리에 표시하고 애니메이션 프레임을 잡지 않는다', () => {
    const env = makeEnv({ reduceMotion: true });
    const ship = env.api.mount();
    assert.ok(ship.classList.contains('is-static'), '정지 상태 클래스를 붙입니다');
    assert.match(ship.style.transform || '', /translate3d\(/, '제자리 좌표는 지정되어야 합니다');
});

test('배가 돌아다니며 축포를 쏜다 — 선미에서 조각이 터지고 잠시 뒤 회수된다', async () => {
    const env = makeEnv();
    const ship = env.api.mount();
    const layer = find(ship, 'event-ship-burst');
    assert.ok(layer, '축포 레이어가 배에 붙어 있어야 합니다');
    assert.equal(env.api.burstCopy.pieces >= 8, true, '한 번에 여러 조각이 터져야 합니다');

    // 항해 중 프레임을 흘려보내면 일정 간격으로 축포가 발사됩니다.
    let fired = null;
    for (let t = 0; t <= 12000; t += 500) {
        env.frame(t);
        if (layer.children.length > 0) { fired = t; break; }
    }
    assert.ok(fired !== null, '항해 중 축포가 발사되어야 합니다');
    const burst = layer.children[0];
    assert.ok(burst.children.length > 5, '축포 조각 + 빛무리가 생성됩니다');
    assert.ok(find(burst, 'event-ship-burst-piece'), '색종이·불꽃 조각');
    assert.ok(find(burst, 'event-ship-burst-flash'), '펑 하고 번지는 빛무리');
    assert.match(css, /@keyframes event-ship-burst-fly/, '조각이 날아가는 애니메이션');

    // 회수 타이머는 window.setTimeout(가짜 시계)으로 예약됩니다 — 1.1초 예약이 걸려 있어야 합니다.
    const cleanup = env.timers.filter((t) => t.ms === 1100);
    assert.ok(cleanup.length >= 1, '축포 DOM 회수 타이머(1.1초)가 예약됩니다');
    cleanup[cleanup.length - 1].fn();
    assert.equal(layer.children.length, 0, '축포 DOM 은 회수되어야 합니다');
});

test('움직임 최소화 설정에서는 축포를 쏘지 않는다', () => {
    const env = makeEnv({ reduceMotion: true });
    const ship = env.api.mount();
    assert.equal(env.api.fireBurst(), null, '축포를 만들지 않습니다');
    const layer = find(ship, 'event-ship-burst');
    assert.equal(layer.children.length, 0);
});

test('배선: index.html 로드 · 프리캐시 · 빌드/검증 목록 · 자산 버전', () => {
    assert.ok(APP_JS_FILES.includes('public/js/event-ship.js'), 'APP_JS_FILES 에 등록되어야 합니다');
    assert.ok(html.includes(`<script src="./js/event-ship.js?v=${APP_ASSET_VERSION}"></script>`), 'index.html 로드 태그');
    assert.ok(html.includes(`<link rel="stylesheet" href="./css/event-ship.css?v=${APP_ASSET_VERSION}">`), 'index.html 스타일 링크');
    assert.ok(sw.includes(`"/js/event-ship.js?v=${APP_ASSET_VERSION}"`), '서비스 워커 프리캐시(js)');
    assert.ok(sw.includes(`"/css/event-ship.css?v=${APP_ASSET_VERSION}"`), '서비스 워커 프리캐시(css)');
    assert.ok(readAppFile('scripts/validate.mjs').includes("'public/js/event-ship.js'"), 'validate 필수 파일 목록');
    assert.ok(readAppFile('scripts/build-obfuscate.mjs').includes("'js/event-ship.js'"), '빌드 압축 목록');
});

test('index.html 에 새 플로팅 마크업이 직접 들어가지 않는다(스크립트가 그립니다)', () => {
    assert.ok(!html.includes('class="event-ship"'), '배 마크업은 event-ship.js 가 만듭니다');
    assert.ok(!html.includes('<style'), '인라인 스타일 금지');
});
