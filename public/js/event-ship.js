// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/* 🚢 누적 방문 10,000회 이벤트 홍보선 (2026-12-05 운영자 요청)
   - 앱 화면 여기저기를 떠다니는 작은 컨테이너선(플로팅)을 띄웁니다.
   - 배에는 이벤트 명찰("🎉 누적 10,000")이 달려 있고, 굴뚝에서는 연기가 피어오릅니다.
   - 배를 누르면 간단한 이벤트 안내 말풍선이 뜨고, 버튼을 누르면 공지사항 카드를 엽니다.
   - 2026-12-05 운영자 요청: "누적 방문 10,000회 달성까지는 사라지지 않고, 새로고침·재방문해도 계속 보이게.
     10,000회 달성 후에는 사라지게."
     · 표시 여부를 '누적 방문자 수(visitor_stats/total)'로 판단합니다.
       - 누적 < 10,000 : 항상 표시(새로고침·재방문·다음 날 모두 다시 나타남 · '하루 숨기기' 없음)
       - 누적 ≥ 10,000 : 달성! 🎆 마지막 축포를 쏘고 화면에서 내려가며, 이후 다시 뜨지 않습니다(기기 저장).
     · 6시간마다 다시 확인하되, 그 사이에도 앱의 방문자 수 갱신(trackVisitorSession)이
       총합을 넘겨 주면 즉시 축포와 함께 퇴장합니다. 읽기 실패 시에는 배를 그대로 유지합니다(조용한 실패).
   - 동작 방식
     · 위치는 CSS transform 으로만 옮깁니다(레이아웃 재계산 없음 · 저사양 기기 배려).
     · 항로(waypoint)를 천천히 오가며, 도착 지점마다 잠깐 멈춰 내용을 볼 시간을 줍니다.
     · 탭이 백그라운드로 내려가면 애니메이션을 멈춥니다(배터리·발열 절약).
     · prefers-reduced-motion 사용자에게는 움직이지 않고 한 자리에만 표시합니다.
   - 겹침 방지: 모달·긴급 공지가 떠 있는 동안은 숨겼다가, 닫히면 다시 나타납니다
     (overlay-guard.js 의 HakportOverlayGuard 를 1순위로 사용하고, 없으면 자체 판정).
   - 공지사항 카드(#notice-card)는 이벤트 본문을 담은 공지 게시글을 펼치는 입구입니다.
   - 전역 함수/변수는 window.HakportEventShip 하나만 노출합니다(onclick 인라인 핸들러 없음).
*/
(function () {
    'use strict';

    /* ── 문구 ───────────────────────────────────────────────────────────── */
    var COPY = {
        aria: '누적 방문 10,000회 기념 이벤트 배 — 눌러서 내용 보기',
        eyebrow: '누적 방문 10,000회 돌파',
        title: '🎉 10,000번째 방문자 이벤트',
        body: '평소 운영자만 쓸 수 있는 🔐 시크릿 기능을 일정 기간 열어 드립니다.',
        note: '신청은 필요 없습니다. 10,000번째 접속이 확인되면 운영자가 직접 안내드립니다.',
        cta: '📢 공지사항에서 자세히 보기',
        dismiss: '이번 화면에서 숨기기',
        progressEmpty: '누적 방문 확인 중…',
        progressUnknown: '누적 방문 확인 중… (10,000회 달성 시 자동 종료)',
        progressAria: '이벤트 목표 달성 진행률',
        close: '이벤트 배 닫기',
        badge: '🏷️ 이벤트 누적 방문 10000 회',
        badgeSparkle: '✦',
        shipLabel: 'EVENT',
        hint: '🚢 배를 눌러 보세요'
    };

    /* ── 설정 ───────────────────────────────────────────────────────────── */
    var BUBBLE_SEEN_KEY = 'hakport:event-ship-hinted';    // 첫 방문에 말풍선을 살짝 보여 주기 위한 키
    var SPEED_PX_PER_SEC = 74;      // 순항 속도
    var WAYPOINT_STOP_MS = 2100;    // 항로 지점마다 잠깐 정박
    var OVERLAY_POLL_MS = 1200;     // 모달 겹침 확인 주기
    var HINT_SHOW_MS = 4200;        // 첫 방문 힌트 말풍선 유지 시간
    var NOTICE_CARD_ID = 'notice-card';
    /* 🎯 목표 누적 방문 수 — 이 숫자에 도달하면 배가 마지막 축포를 쏘고 사라집니다. */
    var GOAL_COUNT = 10000;
    /* 기기 저장 키 — 목표 달성 뒤에는 새로고침해도 배가 다시 뜨지 않습니다. */
    var GOAL_KEY = 'hakport:event-ship-goal-reached:';
    /* 누적 방문자 수를 다시 읽는 간격(6시간) — 목표 전에는 계속 표시합니다. */
    var COUNT_REFRESH_MS = 6 * 60 * 60 * 1000;
    /* 새 방문이 집계되면 앱이 총합을 알려 줍니다(window.HakportEventShip.observeVisitorCount). */
    var VISITOR_EVENT = 'hakport:visitor-count';
    /* 화면 비율 기준 항로 — 상단 헤더/배지, 하단 내비게이션을 피해 지나갑니다. */
    var ROUTE_RATIO = [
        { x: 0.14, y: 0.16 },
        { x: 0.64, y: 0.22 },
        { x: 0.30, y: 0.58 },
        { x: 0.70, y: 0.66 }
    ];
    /* 아주 좁은 화면에서는 배가 화면을 다 가리지 않도록 항로를 줄입니다. */
    var MOBILE_ROUTE_RATIO = [
        { x: 0.18, y: 0.20 },
        { x: 0.52, y: 0.52 },
        { x: 0.28, y: 0.72 }
    ];

    /* ── 상태 ───────────────────────────────────────────────────────────── */
    var root = null;        // 배 컨테이너 (.event-ship)
    var bubble = null;      // 말풍선 (.event-ship-bubble)
    var bubbleOpen = false;
    var mounted = false;
    var destroyed = false;
    var rafId = 0;
    var lastFrameAt = 0;
    var paused = false;
    var hiddenByOverlay = false;
    var route = [];
    var routeIndex = 0;
    var pos = { x: 0, y: 0 };
    var travel = null;      // { from, to, startAt, durationMs }
    var stopUntil = 0;
    var overlayTimer = 0;
    var hintTimer = 0;
    var size = { width: 92, height: 64 };
    var lastViewport = { w: 0, h: 0 };
    var lastVisitorTotal = null;   // 마지막으로 읽은 누적 방문자 수
    var goalCelebrated = false;    // 10,000 달성 연출을 이미 했는지
    var goalTimer = 0;             // 누적 방문자 수 재확인 타이머
    var countListenerBound = false; // 방문 집계 훅·커스텀 이벤트 구독 여부

    function now() {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }

    /** KST(한국 시간) 기준 오늘 날짜 키 — '오늘 하루 그만 보기' 판정 */
    function kstTodayKey() {
        var d = new Date();
        var kst = new Date(d.getTime() + (9 * 60 * 60 * 1000));
        var y = kst.getUTCFullYear();
        var m = String(kst.getUTCMonth() + 1).padStart(2, '0');
        var day = String(kst.getUTCDate()).padStart(2, '0');
        return y + '-' + m + '-' + day;
    }

    function storage() {
        try {
            return window.localStorage || null;
        } catch (e) {
            return null; // 프라이빗 모드 등 저장소 차단 환경
        }
    }

    /** 목표(10,000) 달성 후에는 이 기기에서 배를 다시 띄우지 않습니다(새로고침·재방문 포함). */
    function goalReachedBefore() {
        var s = storage();
        if (!s) return false;
        try {
            return s.getItem(GOAL_KEY + GOAL_COUNT) === '1';
        } catch (e) {
            return false;
        }
    }

    function rememberGoalReached() {
        var s = storage();
        if (!s) return;
        try {
            s.setItem(GOAL_KEY + GOAL_COUNT, '1');
        } catch (e) { /* 저장 실패해도 이번 화면에서는 내립니다 */ }
    }

    /**
     * 누적 방문자 수 읽기 — 1순위 앱의 Firestore(db), 2순위 /api/visitor-stats.
     * 읽지 못하면 null 을 돌려주고, 호출부는 '상태 유지'로 처리합니다(배가 갑자기 사라지지 않게).
     */
    function readVisitorTotal() {
        if (typeof window.getHakportVisitorTotal === 'function') {
            try {
                var local = Number(window.getHakportVisitorTotal());
                if (Number.isFinite(local) && local > 0) return Promise.resolve(local);
            } catch (e) { /* 아래 온라인 조회로 */ }
        }
        // app.js 의 전역 db 는 top-level const 라 window 프로퍼티가 아닙니다 — 식별자로 직접 확인합니다.
        var viaDb = (function () {
            try {
                if (typeof db === 'undefined' || !db || typeof db.collection !== 'function') return null;
                return db.collection('visitor_stats').doc('total').get().then(function (snap) {
                    var data = snap && typeof snap.exists === 'boolean' && snap.exists && snap.data ? snap.data() : null;
                    var count = data ? Number(data.count) : NaN;
                    return Number.isFinite(count) ? count : null;
                });
            } catch (e) {
                return null;
            }
        })();
        if (viaDb) return viaDb.catch(function () { return null; });
        if (typeof window.fetch !== 'function') return Promise.resolve(null);
        return window.fetch('/api/visitor-stats', { headers: { Accept: 'application/json' } })
            .then(function (resp) { return resp && resp.ok ? resp.json() : null; })
            .then(function (body) {
                var count = body ? Number(body.total || body.count || (body.totalVisitor && body.totalVisitor.count)) : NaN;
                return Number.isFinite(count) ? count : null;
            })
            .catch(function () { return null; });
    }

    /** 목표 달성 처리 — 마지막 축포를 쏘고, 안내 뒤에 배를 내리며, 이 기기에서 다시 띄우지 않습니다. */
    function celebrateGoal() {
        if (goalCelebrated) return;
        goalCelebrated = true;
        rememberGoalReached();
        if (root) {
            // 마지막 불꽃놀이(움직임 최소화 설정에서는 건너뜀)
            fireBurst();
            for (var i = 0; i < 3; i += 1) {
                window.setTimeout(function () { if (root) fireBurst(); }, 260 + i * 300);
            }
            root.classList.add('is-goal');
            if (bubbleOpen) hideBubble();
        }
        if (typeof window.showToast === 'function') {
            window.showToast('🎉 누적 방문 10,000회 달성! 참여해 주셔서 감사합니다.');
        }
        window.setTimeout(function () {
            if (!destroyed) unmount();
        }, 2400);
    }

    /** 방문자 총합 하나를 받아 표시/퇴장을 판단합니다. */
    function applyVisitorTotal(total) {
        var count = Number(total);
        if (!Number.isFinite(count) || count < 0) return false;
        lastVisitorTotal = count;
        if (count >= GOAL_COUNT) {
            celebrateGoal();
            return true;
        }
        // 아직 목표 전 — 도달할 때까지 배는 계속 떠 있습니다.
        if (goalCelebrated) {
            goalCelebrated = false; // (통계가 초기화된 예외 상황) 다시 표시
        }
        return false;
    }

    /** 앱이 새 방문을 집계한 뒤 호출할 수 있는 공개 훅(선택). */
    function observeVisitorCount(eventOrTotal) {
        var detail = eventOrTotal && typeof eventOrTotal === 'object' && 'detail' in eventOrTotal ? eventOrTotal.detail : eventOrTotal;
        applyVisitorTotal(detail);
    }

    function refreshGoalState() {
        return readVisitorTotal().then(function (total) {
            if (destroyed) return null;
            if (total === null) return null;      // 읽기 실패 → 지금 상태 유지(배를 지우지 않음)
            applyVisitorTotal(total);
            return total;
        });
    }

    function reduceMotion() {
        try {
            return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (e) {
            return false;
        }
    }

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    /* ── 그림 ───────────────────────────────────────────────────────────── */
    /**
     * 컨테이너선 SVG — 갑판 위 컨테이너 3단, 선교, 굴뚝.
     * 굴뚝 연기는 CSS(.event-ship-smoke*)로 따로 그려서 가볍게 유지합니다.
     */
    function buildShipSvg() {
        var svgNs = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('class', 'event-ship-art');
        svg.setAttribute('viewBox', '0 0 120 78');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');

        function part(tag, attrs) {
            var node = document.createElementNS(svgNs, tag);
            Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
            svg.appendChild(node);
            return node;
        }

        /* 선체 */
        part('path', {
            d: 'M6 52 H114 L104 68 Q102 72 96 72 H20 Q14 72 12 68 Z',
            fill: '#0b2a5b', stroke: '#061a3a', 'stroke-width': '2', 'stroke-linejoin': 'round'
        });
        /* 흘수선 */
        part('path', { d: 'M10 62 H112', stroke: '#2563eb', 'stroke-width': '2.5', 'stroke-linecap': 'round', opacity: '0.85' });
        /* 갑판 */
        part('rect', { x: '14', y: '47', width: '94', height: '6', rx: '2', fill: '#1e3a8a' });

        /* 컨테이너 3 + 2 + 1 (적재 형태) */
        var colors = ['#f97316', '#0ea5e9', '#22c55e'];
        for (var i = 0; i < 3; i += 1) {
            part('rect', { x: String(20 + i * 16), y: '33', width: '14', height: '14', rx: '1.6', fill: colors[i], stroke: '#0b2a5b', 'stroke-width': '1.2' });
            part('path', { d: 'M' + (23 + i * 16) + ' 34.5 V45.5 M' + (28 + i * 16) + ' 34.5 V45.5', stroke: 'rgba(255,255,255,0.75)', 'stroke-width': '1' });
        }
        for (var j = 0; j < 2; j += 1) {
            part('rect', { x: String(24 + j * 16), y: '19', width: '14', height: '13', rx: '1.6', fill: j ? '#facc15' : '#38bdf8', stroke: '#0b2a5b', 'stroke-width': '1.2' });
        }
        part('rect', { x: '40', y: '6', width: '14', height: '12', rx: '1.6', fill: '#ef4444', stroke: '#0b2a5b', 'stroke-width': '1.2' });

        /* 선교(브리지) + 창문 */
        part('rect', { x: '74', y: '30', width: '26', height: '17', rx: '2.5', fill: '#e2e8f0', stroke: '#0b2a5b', 'stroke-width': '1.4' });
        part('rect', { x: '78', y: '34', width: '18', height: '5', rx: '1.5', fill: '#0f2557' });
        part('rect', { x: '88', y: '22', width: '10', height: '8', rx: '1.6', fill: '#334155', stroke: '#0b2a5b', 'stroke-width': '1.2' });

        /* 굴뚝 — 연기 기준점은 CSS(.event-ship-smoke)가 이 좌표를 따라갑니다. */
        part('rect', { x: '90', y: '12', width: '6', height: '11', rx: '1.6', fill: '#111827' });
        part('rect', { x: '89', y: '10.5', width: '8', height: '3', rx: '1.4', fill: '#f97316' });

        /* 선수 방향 표시(작은 레이더) */
        part('circle', { cx: '80', cy: '39', r: '2.4', fill: '#22c55e' });
        return svg;
    }

    function buildSmoke() {
        var box = el('span', 'event-ship-smoke');
        box.setAttribute('aria-hidden', 'true');
        for (var i = 0; i < 3; i += 1) {
            box.appendChild(el('span', 'event-ship-smoke-puff event-ship-smoke-puff-' + (i + 1)));
        }
        return box;
    }

    /**
     * 이벤트 명찰 — 배 옆에 줄로 매달린 리본 모양.
     * 시인성을 위해 밝은 노랑·주황 그라데이션 + 반짝임(✦) + 좌우로 흐르는 광택을 함께 씁니다.
     */
    function buildBadge() {
        var badge = el('span', 'event-ship-badge');
        badge.setAttribute('aria-hidden', 'true');
        badge.appendChild(el('span', 'event-ship-badge-string'));
        var label = el('span', 'event-ship-badge-label');
        label.appendChild(el('span', 'event-ship-badge-sparkle event-ship-badge-sparkle-a', COPY.badgeSparkle));
        label.appendChild(el('span', 'event-ship-badge-text', COPY.badge));
        label.appendChild(el('span', 'event-ship-badge-sparkle event-ship-badge-sparkle-b', COPY.badgeSparkle));
        badge.appendChild(label);
        return badge;
    }

    /* ── 🎆 축포 ────────────────────────────────────────────────────────────
       배가 지나갈 때 선미 쪽에서 불꽃이 터집니다. 매 프레임 DOM 을 만들지 않고,
       '터질 때'만 조각을 붙였다가 애니메이션이 끝나면 회수합니다(저사양 기기 배려).
       조각 위치는 CSS 변수(--fx, --fy)로 넘겨 transform 으로만 움직입니다. */
    var BURST_COLORS = ['#f97316', '#facc15', '#ef4444', '#38bdf8', '#22c55e', '#e879f9'];
    var BURST_PIECES = 10;
    var BURST_INTERVAL_MS = 2600;
    var lastBurstAt = 0;
    var burstIndex = 0;
    var burstLayerNode = null;
    var badgeNode = null;
    var progressLabel = null;      // 말풍선 진행률 문구
    var progressBarFill = null;    // 말풍선 진행률 막대

    function burstLayer() {
        return burstLayerNode;
    }

    /**
     * 명찰은 배 위에 매달려 있어 배 크기보다 넓고 위로 솟습니다.
     * 마운트 후 실제 크기를 재어, 화면 끝에서 잘리지 않도록 여백(padX·padTop)을 잡습니다.
     */
    function badgeMetrics() {
        if (!badgeNode) return { width: 0, height: 0 };
        return { width: badgeNode.offsetWidth || 0, height: badgeNode.offsetHeight || 0 };
    }

    function safePadding() {
        var m = badgeMetrics();
        var padX = Math.max(4, Math.ceil(Math.max(0, m.width - size.width) / 2) + 4);
        var padTop = Math.max(4, m.height + 2);
        return { x: padX, top: padTop };
    }

    /** 한 번의 축포 — 선미(왼쪽 아래)에서 사방으로 색종이·불꽃 조각이 날아갑니다. */
    function fireBurst() {
        if (!root || reduceMotion()) return null;
        var layer = burstLayer();
        if (!layer) return null;
        var burst = el('span', 'event-ship-burst-burst');
        var pieceCount = BURST_PIECES;
        for (var i = 0; i < pieceCount; i += 1) {
            var angle = (Math.PI * 2 * i) / pieceCount + (burstIndex % 3) * 0.22;
            var distance = 26 + (i % 3) * 8;
            var dx = Math.cos(angle) * distance * 0.85;
            var dy = Math.sin(angle) * distance * 0.55 - 16; // 살짝 위로 솟았다가 떨어지도록
            var piece = el('span', 'event-ship-burst-piece');
            piece.style.setProperty('--fx', dx.toFixed(1) + 'px');
            piece.style.setProperty('--fy', dy.toFixed(1) + 'px');
            piece.style.background = BURST_COLORS[(i + burstIndex) % BURST_COLORS.length];
            piece.style.animationDelay = (i % 4) * 40 + 'ms';
            burst.appendChild(piece);
        }
        // '펑' 하고 번지는 빛무리
        burst.appendChild(el('span', 'event-ship-burst-flash'));
        layer.appendChild(burst);
        burstIndex += 1;
        window.setTimeout(function () {
            if (burst.parentNode) burst.parentNode.removeChild(burst);
        }, 1100);
        return burst;
    }

    function buildBurstLayer() {
        var layer = el('span', 'event-ship-burst');
        layer.setAttribute('aria-hidden', 'true');
        return layer;
    }

    function buildBubble() {
        var card = el('div', 'event-ship-bubble');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'false');
        card.setAttribute('aria-label', COPY.title);
        card.hidden = true;

        var head = el('div', 'event-ship-bubble-head');
        head.appendChild(el('span', 'event-ship-bubble-eyebrow', COPY.eyebrow));
        var close = el('button', 'event-ship-bubble-close', '✕');
        close.type = 'button';
        close.setAttribute('aria-label', COPY.close);
        close.addEventListener('click', function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            hideBubble(); // ✕ 는 말풍선만 닫습니다(배는 계속 항해).
        });
        head.appendChild(close);

        var title = el('div', 'event-ship-bubble-title', COPY.title);
        var body = el('p', 'event-ship-bubble-body', COPY.body);
        var note = el('p', 'event-ship-bubble-note', COPY.note);
        var progress = el('div', 'event-ship-bubble-progress');
        progress.setAttribute('aria-hidden', 'true');
        progressLabel = el('span', 'event-ship-bubble-progress-label', COPY.progressEmpty);
        progressBarFill = el('span', 'event-ship-bubble-progress-fill');
        var progressTrack = el('span', 'event-ship-bubble-progress-track');
        progressTrack.appendChild(progressBarFill);
        progress.appendChild(progressLabel);
        progress.appendChild(progressTrack);

        var actions = el('div', 'event-ship-bubble-actions');
        var cta = el('button', 'event-ship-bubble-cta', COPY.cta);
        cta.type = 'button';
        cta.addEventListener('click', function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            openNotice();
        });
        var dismiss = el('button', 'event-ship-bubble-dismiss', COPY.dismiss);
        dismiss.type = 'button';
        dismiss.addEventListener('click', function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            hideForNow();
        });
        actions.appendChild(cta);
        actions.appendChild(dismiss);

        card.appendChild(head);
        card.appendChild(title);
        card.appendChild(body);
        card.appendChild(note);
        card.appendChild(progress);
        card.appendChild(actions);
        return card;
    }

    /* ── 위치 계산 ───────────────────────────────────────────────────────── */
    function viewport() {
        return {
            w: Math.max(320, window.innerWidth || 320),
            h: Math.max(320, window.innerHeight || 320)
        };
    }

    function buildRoute() {
        var vp = viewport();
        var ratios = vp.w < 520 ? MOBILE_ROUTE_RATIO : ROUTE_RATIO;
        var pad = safePadding();
        var usableW = Math.max(0, vp.w - size.width - pad.x * 2 - 12);
        var usableH = Math.max(0, vp.h - size.height - pad.top - 12);
        route = ratios.map(function (point) {
            return {
                x: Math.round(pad.x + usableW * point.x),
                y: Math.round(pad.top + usableH * point.y)
            };
        });
        routeIndex = 0;
    }

    function clampToViewport(point) {
        var vp = viewport();
        var pad = safePadding();
        return {
            x: Math.max(pad.x, Math.min(point.x, vp.w - size.width - pad.x)),
            y: Math.max(pad.top, Math.min(point.y, vp.h - size.height - 8))
        };
    }

    function applyPosition() {
        if (!root) return;
        var clamped = clampToViewport(pos);
        pos.x = clamped.x;
        pos.y = clamped.y;
        root.style.transform = 'translate3d(' + Math.round(pos.x) + 'px,' + Math.round(pos.y) + 'px,0)';
        if (bubbleOpen) placeBubble();
    }

    /* ── 말풍선 배치 ────────────────────────────────────────────────────── */
    function placeBubble() {
        if (!bubble || bubble.hidden) return;
        var vp = viewport();
        var gap = 10;
        var bw = bubble.offsetWidth || Math.min(310, vp.w - 24);
        var bh = bubble.offsetHeight || 180;
        var shipCenterX = pos.x + size.width / 2;
        var left = shipCenterX >= vp.w / 2 ? pos.x - bw - gap : pos.x + size.width + gap;
        if (left < 6) left = pos.x + size.width + gap;
        if (left + bw > vp.w - 6) left = vp.w - bw - 6;
        if (left < 6) left = 6;
        var top = pos.y - bh - gap;
        if (top < 6) top = pos.y + size.height + gap;
        if (top + bh > vp.h - 6) top = Math.max(6, vp.h - bh - 6);
        bubble.style.transform = 'translate3d(' + Math.round(left) + 'px,' + Math.round(top) + 'px,0)';
        bubble.dataset.side = shipCenterX >= vp.w / 2 ? 'left' : 'right';
    }

    function showBubble() {
        if (!bubble || bubbleOpen) return;
        updateProgress();
        bubbleOpen = true;
        bubble.hidden = false;
        bubble.classList.add('is-open');
        placeBubble();
    }

    function hideBubble() {
        if (!bubble) return;
        bubbleOpen = false;
        bubble.classList.remove('is-open');
        bubble.hidden = true;
    }

    function toggleBubble() {
        if (bubbleOpen) hideBubble();
        else showBubble();
    }

    /* ── 동작 ───────────────────────────────────────────────────────────── */
    function openNotice() {
        hideBubble();
        try {
            if (typeof window.goHomeView === 'function') window.goHomeView();
        } catch (e) { /* 홈 전환 실패는 무시 — 카드 열기로 계속 진행 */ }
        var card = document.getElementById(NOTICE_CARD_ID);
        if (card && typeof window.toggleDashItem === 'function') {
            var expanded = card.classList && card.classList.contains('expanded');
            if (!expanded) {
                try {
                    window.toggleDashItem(NOTICE_CARD_ID);
                } catch (e) { /* 무시 */ }
            }
            window.setTimeout(function () {
                try {
                    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                } catch (e) { /* 구형 브라우저 */ }
            }, 260);
        }
        if (typeof window.showToast === 'function') {
            window.showToast('🎉 누적 방문 10,000회 이벤트 공지를 열었습니다.');
        }
    }

    /**
     * '숨기기' — 이번 화면에서만 잠시 감춥니다(10,000회 달성 전에는 영구 숨김 없음).
     * 새로고침·재방문하면 다시 나타납니다.
     */
    function hideForNow() {
        hideBubble();
        unmount();
        if (typeof window.showToast === 'function') {
            window.showToast('🚢 이벤트 배를 잠시 숨겼습니다. 새로고침하면 다시 나타납니다.');
        }
    }

    /** 진행률(누적/목표) 표시 갱신 */
    function updateProgress() {
        if (!progressLabel) return;
        if (lastVisitorTotal === null) {
            progressLabel.textContent = COPY.progressUnknown;
            if (progressBarFill && progressBarFill.style.setProperty) progressBarFill.style.setProperty('--pct', '4%');
            return;
        }
        var pct = Math.max(2, Math.min(100, Math.round((lastVisitorTotal / GOAL_COUNT) * 100)));
        progressLabel.textContent = '누적 ' + lastVisitorTotal.toLocaleString() + '회 / 목표 ' + GOAL_COUNT.toLocaleString() + '회 · ' + pct + '%';
        if (progressBarFill && progressBarFill.style.setProperty) {
            progressBarFill.style.setProperty('--pct', pct + '%');
        }
    }

    function setHidden(hidden) {
        if (!root) return;
        hiddenByOverlay = hidden;
        if (hidden) {
            root.classList.add('is-paused');
            hideBubble();
        } else {
            root.classList.remove('is-paused');
        }
    }

    function overlayShowing() {
        var guard = window.HakportOverlayGuard;
        if (guard && typeof guard.hasBlockingOverlay === 'function') {
            try {
                return Boolean(guard.hasBlockingOverlay());
            } catch (e) {
                return false;
            }
        }
        /* 폴백 — 가드 스크립트가 없을 때 최소 판정 */
        var ids = ['emergencyNoticeModal', 'workLogPinModal', 'loginModal', 'visitorStatsModal'];
        for (var i = 0; i < ids.length; i += 1) {
            var node = document.getElementById(ids[i]);
            if (node && node.style && node.style.display !== 'none' && !node.classList.contains('is-hidden')) return true;
        }
        return false;
    }

    function step(frameAt) {
        if (destroyed) return;
        rafId = window.requestAnimationFrame(step);
        if (paused || hiddenByOverlay) return;

        if (!lastFrameAt) lastFrameAt = frameAt;
        var dt = Math.min(64, frameAt - lastFrameAt); // 탭 복귀 시 큰 점프 방지
        lastFrameAt = frameAt;

        var animated = !reduceMotion();
        if (!animated) {
            if (!travel) {
                pos.x = route[0].x;
                pos.y = route[0].y;
                applyPosition();
            }
            return;
        }

        // 항해 중 일정 간격으로 축포를 쏩니다(정박 중에는 쏘지 않아 화면이 조용합니다).
        if (frameAt - lastBurstAt >= BURST_INTERVAL_MS) {
            lastBurstAt = frameAt;
            if (travel) fireBurst();
        }

        if (!travel) {
            if (frameAt < stopUntil) return;
            var target = route[(routeIndex + 1) % route.length];
            var dx = target.x - pos.x;
            var dy = target.y - pos.y;
            var distance = Math.sqrt(dx * dx + dy * dy);
            if (distance < 2) {
                pos.x = target.x;
                pos.y = target.y;
                routeIndex = (routeIndex + 1) % route.length;
                stopUntil = frameAt + WAYPOINT_STOP_MS;
                applyPosition();
                return;
            }
            travel = {
                from: { x: pos.x, y: pos.y },
                to: { x: target.x, y: target.y },
                startAt: frameAt,
                durationMs: Math.max(900, (distance / SPEED_PX_PER_SEC) * 1000)
            };
        }

        var t = (frameAt - travel.startAt) / travel.durationMs;
        if (t >= 1) {
            pos.x = travel.to.x;
            pos.y = travel.to.y;
            routeIndex = (routeIndex + 1) % route.length;
            travel = null;
            stopUntil = frameAt + WAYPOINT_STOP_MS;
        } else {
            var eased = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t; // easeInOutQuad
            pos.x = travel.from.x + (travel.to.x - travel.from.x) * eased;
            pos.y = travel.from.y + (travel.to.y - travel.from.y) * eased;
        }
        applyPosition();
    }

    function handleResize() {
        if (!root) return;
        var vp = viewport();
        if (vp.w === lastViewport.w && vp.h === lastViewport.h) return;
        lastViewport = vp;
        buildRoute();
        size.width = root.offsetWidth || size.width;
        size.height = root.offsetHeight || size.height;
        travel = null;
        stopUntil = now() + 400;
        if (reduceMotion()) {
            pos.x = route[0].x;
            pos.y = route[0].y;
        }
        applyPosition();
    }

    /* ── 마운트 / 해제 ──────────────────────────────────────────────────── */
    function mount() {
        if (mounted) return root;      // 이미 떠 있으면 같은 배를 돌려줍니다(중복 마운트 방지)
        if (destroyed) return null;    // 이번 화면에서 숨긴 뒤에는 다시 만들지 않습니다
        if (typeof document === 'undefined' || !document.body) return null;
        if (goalReachedBefore()) return null; // 🎯 10,000회 달성 후에는 표시하지 않습니다

        root = el('div', 'event-ship');
        root.setAttribute('role', 'button');
        root.setAttribute('tabindex', '0');
        root.setAttribute('aria-label', COPY.aria);
        root.setAttribute('title', COPY.aria);

        var hull = el('span', 'event-ship-hull');
        hull.setAttribute('aria-hidden', 'true');
        hull.appendChild(buildSmoke());
        hull.appendChild(buildShipSvg());
        burstLayerNode = buildBurstLayer();
        hull.appendChild(burstLayerNode);
        root.appendChild(hull);
        badgeNode = buildBadge();
        root.appendChild(badgeNode);

        bubble = buildBubble();
        document.body.appendChild(root);   // 배를 먼저 붙이고
        document.body.appendChild(bubble); // 말풍선을 위 레이어로 올립니다(같은 z-index → DOM 순서)

        root.addEventListener('click', function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            toggleBubble();
        });
        root.addEventListener('keydown', function (event) {
            var key = event && event.key;
            if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
                if (event.preventDefault) event.preventDefault();
                toggleBubble();
            } else if (key === 'Escape') {
                hideBubble();
            }
        });

        mounted = true;
        destroyed = false;
        size.width = root.offsetWidth || size.width;
        size.height = root.offsetHeight || size.height;
        size.badge = badgeMetrics().height; // 명찰 실제 높이(위쪽 여백 계산용)
        lastViewport = viewport();
        buildRoute();
        pos.x = route[0].x;
        pos.y = route[0].y;
        applyPosition();

        if (reduceMotion()) {
            root.classList.add('is-static');
        } else {
            rafId = window.requestAnimationFrame(step);
        }

        window.addEventListener('resize', handleResize, { passive: true });
        window.addEventListener('orientationchange', handleResize, { passive: true });
        document.addEventListener('keydown', function (event) {
            if (event && event.key === 'Escape' && bubbleOpen) hideBubble();
        });
        document.addEventListener('visibilitychange', function () {
            paused = Boolean(document.hidden);
            lastFrameAt = 0;
        });
        overlayTimer = window.setInterval(function () {
            setHidden(overlayShowing());
        }, OVERLAY_POLL_MS);

        /* 첫 방문에는 말풍선을 잠깐만 열어 어떤 이벤트인지 알려 줍니다. */
        var s = storage();
        var hinted = false;
        try {
            hinted = Boolean(s && s.getItem(BUBBLE_SEEN_KEY));
        } catch (e) { /* 무시 */ }
        if (!hinted) {
            window.setTimeout(function () {
                if (!destroyed && !hiddenByOverlay) showBubble();
                hintTimer = window.setTimeout(function () {
                    if (bubbleOpen) hideBubble();
                }, HINT_SHOW_MS);
            }, 900);
            try {
                if (s) s.setItem(BUBBLE_SEEN_KEY, '1');
            } catch (e) { /* 무시 */ }
        }
        return root;
    }

    function unmount() {
        destroyed = true;
        if (rafId && window.cancelAnimationFrame) window.cancelAnimationFrame(rafId);
        rafId = 0;
        if (overlayTimer) window.clearInterval(overlayTimer);
        overlayTimer = 0;
        if (hintTimer) window.clearTimeout(hintTimer);
        hintTimer = 0;
        hideBubble();
        if (bubble && bubble.parentNode) bubble.parentNode.removeChild(bubble);
        if (root && root.parentNode) root.parentNode.removeChild(root);
        bubble = null;
        root = null;
        badgeNode = null;
        burstLayerNode = null;
        progressLabel = null;
        progressBarFill = null;
        mounted = false;
        travel = null;
    }

    /** 앱이 방문을 집계할 때마다 총합을 알려 주도록 훅을 겁니다(없으면 조용히 넘어감). */
    function bindVisitorHooks() {
        if (countListenerBound) return;
        countListenerBound = true;
        try {
            document.addEventListener(VISITOR_EVENT, function (event) {
                observeVisitorCount(event);
            });
        } catch (e) { /* 커스텀 이벤트 미지원 환경 */ }
    }

    /**
     * 🎯 표시 정책 — '누적 10,000회 달성까지는 계속 보이고, 달성하면 사라진다'
     *  1) 이미 달성한 기기 → 아무것도 띄우지 않음
     *  2) 총합을 읽어 목표 전이면 즉시 표시(새로고침·재방문해도 다시 표시)
     *  3) 목표에 도달하면 마지막 축포와 함께 퇴장
     *  4) 6시간마다 다시 확인하고, 방문 집계 훅이 오면 즉시 반영
     */
    function boot() {
        if (goalReachedBefore()) return; // 달성 후에는 새로고침해도 다시 뜨지 않습니다
        bindVisitorHooks();
        // 목표 전에는 네트워크 응답을 기다리지 않고 바로 띄웁니다(현장에서 바로 보이도록).
        mount();
        refreshGoalState();
        if (!goalTimer) {
            goalTimer = window.setInterval(function () {
                if (destroyed || goalCelebrated) return;
                refreshGoalState().then(function (total) {
                    if (total === null) return;
                    if (!mounted) mount();   // 이전에 숨겼더라도 목표 전이면 다시 표시
                    updateProgress();
                });
            }, COUNT_REFRESH_MS);
        }
    }

    if (typeof window !== 'undefined') {
        window.HakportEventShip = {
            COPY: COPY,
            ROUTE_RATIO: ROUTE_RATIO,
            MOBILE_ROUTE_RATIO: MOBILE_ROUTE_RATIO,
            NOTICE_CARD_ID: NOTICE_CARD_ID,
            GOAL_COUNT: GOAL_COUNT,
            GOAL_KEY: GOAL_KEY,
            VISITOR_EVENT: VISITOR_EVENT,
            mount: mount,
            unmount: unmount,
            showBubble: showBubble,
            hideBubble: hideBubble,
            toggleBubble: toggleBubble,
            openNotice: openNotice,
            hideForNow: hideForNow,
            observeVisitorCount: observeVisitorCount,
            refreshGoalState: refreshGoalState,
            goalReachedBefore: goalReachedBefore,
            applyVisitorTotal: applyVisitorTotal,
            fireBurst: fireBurst,
            burstCopy: { colors: BURST_COLORS, pieces: BURST_PIECES, intervalMs: BURST_INTERVAL_MS },
            isOpen: function () { return bubbleOpen; },
            position: function () { return { x: pos.x, y: pos.y }; },
            route: function () { return route.map(function (p) { return { x: p.x, y: p.y }; }); },
            kstTodayKey: kstTodayKey
        };

        if (typeof document !== 'undefined' && document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', boot);
        } else {
            boot();
        }
    }
})();
