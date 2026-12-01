// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/* ⚓ 난작업 모선 입항 알림 (2026-12-01 운영자 요청 · 2026-12-01 보완)
   - 입항 스케줄(/api/nan-work-alerts)에 난작업으로 분류된 배가 올라오면
     기본 접힘 요약 버튼을 화면 우하단에 표시하고, 누르면 날씨 알림창(.rain-float) 형태의 카드를 펼칩니다.
   - 내용은 심플하게: "12/05(금) 20:00 · 한진(HJNC) 입항 예정입니다." + 난작업 사유 한 줄
     + "담당자에게 확인 바랍니다." + 해당 선박 글로 바로 가는 버튼.
   - '오늘 하루 그만 보기'는 한국 시간 기준 당일만 해당 선박·입항일·터미널 알림을 숨깁니다.
   - ✕(창 닫기)는 현재 화면에서만 해당 카드를 닫으며, 새로고침하면 다시 표시합니다.
   - 링크를 누르면 '라이싱 작업선박 정보' 탭으로 이동해 그 선박 글을 펼치고 잠깐 강조합니다.
   - 보완(2026-12-01 운영자 조언 4가지 중 3가지)
     ① 모달 겹침 방지 — 긴급 공지·잠금 모달이 떠 있는 동안은 카드를 미뤘다가 닫히면 띄웁니다.
     ② 3건 이상이면 기본 2건만 보이고 '외 N건'을 눌러 펼치고 접을 수 있습니다.
     ③ '이 선박 알림 끄기' — 그 배의 모든 항차를 이 기기에서 숨기고, '다시 켜기'로 복원합니다.
     ④ 일부 터미널 스케줄을 못 받았으면 카드 하단에 '일부 터미널 확인 불가' 한 줄을 붙입니다.
   - 네트워크 오류 · 시간 초과 · 응답 형식 이상 → 아무것도 렌더하지 않습니다(조용한 실패).
*/
(function () {
    'use strict';

    var ALERTS_API = '/api/nan-work-alerts?days=7';
    /* 이모티학(emotime:)과 충돌하지 않도록 학포트 전용 prefix */
    var DISMISS_PREFIX = 'hakport:nan-work-dismissed:';
    var MUTE_PREFIX = 'hakport:nan-work-muted-ship:';
    var TIMEOUT_MS = 12000;
    /* 화면을 너무 가리지 않도록 한 번에 최대 2장까지만 띄웁니다(가까운 입항부터).
       3건 이상이면 나머지는 '외 N건' 접기/펼치기로 숨깁니다. */
    var MAX_CARDS = 2;
    var STACK_WRAP_ID = 'nanWorkStack';
    var STACK_GAP_PX = 10;
    /* 날씨 카드는 조금 늦게 뜰 수 있어 몇 번 더 재어 봅니다(ms). */
    var STACK_REMEASURE_MS = [300, 1200, 3000];
    /* 모달 대기 가드 폴백 — overlay-guard.js 가 없을 때만 씁니다. */
    var DEFER_DELAY_MS = 2500;
    var MAX_DEFER_ATTEMPTS = 120;
    /* 카드를 그린 뒤에 모달·긴급 공지가 늦게 뜨는 경우를 4초마다 다시 보고,
       가리는 요소가 떠 있는 동안은 스택을 잠시 감춥니다(닫히면 바로 다시 보입니다). */
    var VISIBILITY_WATCH_MS = 4000;
    var visibilityWatchTimer = null;
    var stackWrap = null;
    var WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

    var COPY = {
        eyebrow: '난작업 모선 입항 알림',
        aria: '난작업 모선 입항 안내',
        note: '담당자에게 확인 바랍니다.',
        close: '창 닫기',
        dismissToday: '오늘 하루 그만 보기',
        ctaSuffix: ' 정보 보기 →',
        fallbackSummary: '난작업 모선으로 분류된 배입니다.',
        terminalUnknown: '터미널 확인 중',
        mute: '이 선박 알림 끄기',
        mutedBar: '알림 끈 선박 {n}척 · 다시 켜기',
        mutedBarOne: '‘{ship}’ 알림 꺼짐 · 다시 켜기',
        more: '외 {n}건',
        collapse: '접기',
        partial: '일부 터미널 확인 불가',
        stackCollapsed: '⚓ 난작업 모선 입항 알림 {n}건 · 펼쳐 보기',
        stackExpanded: '⚓ 난작업 모선 입항 알림 {n}건 · 접기'
    };

    /* 최초에는 접힌 상태. expanded 는 펼친 목록에서 '외 N건'까지 표시할지 여부입니다. */
    var state = { alerts: [], open: false, expanded: false, partial: false, unavailable: [], closedForSession: [] };

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function localStorageSafe() {
        try {
            return window.localStorage || null;
        } catch (e) {
            return null; // 프라이빗 모드 등 저장소 접근이 막힌 환경
        }
    }

    /** 입항일·시각 표기 — '2026-12-05 20:00' → { dateLabel: '12/05(금)', timeLabel: '20:00' } */
    function formatArrivalLabel(arrivalAt) {
        var raw = String(arrivalAt || '').trim();
        var m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
        if (!m) return { dateLabel: raw, timeLabel: '' };
        var y = Number(m[1]);
        var mo = Number(m[2]);
        var d = Number(m[3]);
        var weekday = '';
        // KST 달력 기준 요일 — UTC 자정으로 계산해 서버 시간대와 무관하게 맞춥니다.
        var stamp = Date.UTC(y, mo - 1, d);
        if (Number.isFinite(stamp)) {
            var idx = new Date(stamp).getUTCDay();
            weekday = '(' + (WEEKDAYS[idx] || '') + ')';
        }
        return {
            dateLabel: m[2] + '/' + m[3] + weekday,
            timeLabel: m[4] + ':' + m[5]
        };
    }

    /** 알림 한 줄 제목: '12/05(금) 20:00 한진(HJNC) 입항 예정입니다' */
    function buildTitle(alert) {
        var label = formatArrivalLabel(alert && alert.arrivalAt);
        var when = [label.dateLabel, label.timeLabel].filter(Boolean).join(' ');
        var terminal = (alert && alert.terminalLabel) || COPY.terminalUnknown;
        return (when ? when + ' ' : '') + terminal + ' 입항 예정입니다';
    }

    /** 선박명 · 난작업 사유 한 줄 */
    function buildDetail(alert) {
        var name = String((alert && alert.shipName) || '').trim();
        var summary = String((alert && alert.summary) || '').trim() || COPY.fallbackSummary;
        // 카드 한 줄에 들어가도록 사유를 짧게 자릅니다(전문은 선박 글에서 확인).
        if (summary.length > 70) summary = summary.slice(0, 69).trim() + '…';
        return name ? name + ' · ' + summary : summary;
    }

    /** 분류 번호 표기 — '난작업 분류 7번' (없으면 '난작업 모선') */
    function buildClassLabel(alert) {
        var klass = Number(alert && alert.nanWorkClass);
        return Number.isFinite(klass) && klass > 0 ? '난작업 분류 ' + klass + '번' : '난작업 모선';
    }

    /** 이 기기에서 그만 보기 키 — 선박 글 · 입항일 · 터미널 단위 */
    function dismissKey(alert) {
        var a = alert || {};
        var ship = String(a.shipId || a.shipName || 'ship');
        return DISMISS_PREFIX + [ship, String(a.dateKey || ''), String(a.terminal || '')].join('|');
    }

    /** 현재 날짜 키 — 한국 표준시 기준으로 하루 숨김이 자정을 넘지 않게 합니다. */
    function todayKey() {
        try {
            var parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
            }).formatToParts(new Date());
            var values = {};
            for (var i = 0; i < parts.length; i += 1) values[parts[i].type] = parts[i].value;
            return values.year + '-' + values.month + '-' + values.day;
        } catch (e) {
            var now = new Date();
            return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
        }
    }

    function isDismissed(alert) {
        var storage = localStorageSafe();
        if (!storage) return false;
        try {
            return storage.getItem(dismissKey(alert)) === todayKey();
        } catch (e) {
            return false;
        }
    }

    function dismissCard(card, alert, remember) {
        if (remember) {
            var storage = localStorageSafe();
            if (storage) {
                try {
                    storage.setItem(dismissKey(alert), todayKey());
                } catch (e) { /* 저장 불가 환경에서도 이번 화면에서는 닫힙니다 */ }
            }
        }
        if (card && typeof card.remove === 'function') card.remove();
    }

    /** 창 닫기는 영속 저장하지 않습니다. 세션 중에는 같은 카드를 다시 그리지 않습니다. */
    function closeCardForSession(card, alert) {
        var key = dismissKey(alert);
        if (state.closedForSession.indexOf(key) < 0) state.closedForSession.push(key);
        if (card && typeof card.remove === 'function') card.remove();
        renderAlerts();
    }

    /** 이 선박 전체(모든 항차) 알림 끄기 키 — 선박 글 id(없으면 선박명) 단위 */
    function shipMuteKey(alert) {
        var a = alert || {};
        return MUTE_PREFIX + String(a.shipId || a.shipName || 'ship');
    }

    function isShipMuted(alert) {
        var storage = localStorageSafe();
        if (!storage) return false;
        try {
            return storage.getItem(shipMuteKey(alert)) !== null;
        } catch (e) {
            return false;
        }
    }

    /** 이 선박 알림 끄기 — 저장하고 그 배 카드를 모두 접습니다. */
    function muteShip(alert) {
        var storage = localStorageSafe();
        if (storage) {
            try {
                storage.setItem(shipMuteKey(alert), String((alert && alert.shipName) || '').trim() || '1');
            } catch (e) { /* 저장 불가 환경에서도 이번 화면에서는 숨깁니다 */ }
        }
        state.expanded = false;
        renderAlerts();
    }

    function unmuteShips(alerts) {
        var storage = localStorageSafe();
        var list = Array.isArray(alerts) ? alerts : [];
        for (var i = 0; i < list.length; i += 1) {
            if (!storage) continue;
            try {
                if (typeof storage.removeItem === 'function') storage.removeItem(shipMuteKey(list[i]));
                else storage.setItem(shipMuteKey(list[i]), '');
            } catch (e) { /* 무시 */ }
        }
        state.expanded = false;
        renderAlerts();
    }

    /** 난작업 카드를 담는 고정 스택 — 카드끼리는 DOM 순서와 무관하게 아래에서 위로 쌓입니다. */
    function ensureStackWrap() {
        var wrap = typeof document.getElementById === 'function' ? document.getElementById(STACK_WRAP_ID) : null;
        if (wrap) {
            stackWrap = wrap;
            return wrap;
        }
        if (stackWrap) return stackWrap;
        wrap = el('div', 'nan-work-stack');
        wrap.id = STACK_WRAP_ID;
        stackWrap = wrap;
        if (document.body && typeof document.body.appendChild === 'function') {
            document.body.appendChild(wrap);
        }
        return wrap;
    }

    function clearStack(wrap) {
        if (!wrap || !wrap.children || typeof wrap.removeChild !== 'function') return;
        for (var i = wrap.children.length - 1; i >= 0; i -= 1) {
            var child = wrap.children[i];
            if (child) wrap.removeChild(child);
        }
    }

    /**
     * 날씨 카드(.rain-float)가 아래에 떠 있으면 그 높이만큼 스택을 올립니다.
     * 날씨 카드는 다른 스크립트가 늦게 붙일 수 있어 STACK_REMEASURE_MS 만큼 다시 재어 봅니다.
     */
    function syncWeatherOffset(wrap) {
        if (!wrap || !wrap.style || typeof wrap.style.setProperty !== 'function') return;
        var offset = 0;
        try {
            var nodes = typeof document.querySelectorAll === 'function'
                ? document.querySelectorAll('.rain-float')
                : null;
            for (var i = 0; nodes && i < nodes.length; i += 1) {
                var node = nodes[i];
                // 우리 스택 안의 카드는 빼고, 날씨 카드 높이만 더합니다.
                if (node && node.parentNode === wrap) continue;
                var rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
                var height = rect && Number(rect.height) > 0 ? Number(rect.height) : 0;
                if (height > 0) offset += height + STACK_GAP_PX;
            }
        } catch (e) {
            offset = 0;
        }
        wrap.style.setProperty('--nan-work-stack', offset + 'px');
    }

    function scheduleWeatherOffsetSync(wrap) {
        for (var i = 0; i < STACK_REMEASURE_MS.length; i += 1) {
            (function (delay) {
                try {
                    window.setTimeout(function () { syncWeatherOffset(wrap); }, delay);
                } catch (e) { /* 타이머 불가 환경은 무시 */ }
            })(STACK_REMEASURE_MS[i]);
        }
    }

    /** 🚢 선박 글 열기 — 라이싱 작업선박 정보 탭 → 그 선박 행 펼침 → 잠깐 강조 */
    function openNanWorkShip(alert) {
        var shipId = String((alert && alert.shipId) || '').trim();
        var shipName = String((alert && alert.shipName) || '').trim();
        try {
            if (typeof window.switchPlanATab === 'function') {
                window.switchPlanATab('ships', null, 'ship-card', { silent: true });
            } else if (typeof window.toggleDashItem === 'function') {
                window.toggleDashItem('ship-card');
            }
        } catch (e) { /* 탭 이동 실패해도 아래에서 선박 글을 열어 봅니다 */ }

        var run = function () {
            try {
                if (shipId && typeof window.jumpToExistingShipFromForm === 'function') {
                    window.jumpToExistingShipFromForm(shipId);
                } else if (shipId && typeof window.openShipDetailView === 'function') {
                    window.openShipDetailView(shipId);
                } else {
                    var search = document.getElementById('shipSearch');
                    if (search && shipName) {
                        search.value = shipName;
                        if (typeof window.filterShips === 'function') window.filterShips();
                    }
                }
            } catch (e) { /* 선박 글 열기 실패는 알림 표시에 영향을 주지 않습니다 */ }
            highlightShipRow(shipId);
        };
        try {
            window.setTimeout(run, 220);
        } catch (e) {
            run();
        }
    }

    function highlightShipRow(shipId) {
        if (!shipId) return;
        var ids = ['s-' + shipId, 'row-s-' + shipId];
        var marked = [];
        for (var i = 0; i < ids.length; i += 1) {
            var node = document.getElementById(ids[i]);
            if (!node || !node.classList || typeof node.classList.add !== 'function') continue;
            node.classList.add('nan-work-focus');
            marked.push(node);
        }
        if (!marked.length) return;
        try {
            var first = marked[0];
            if (first && typeof first.scrollIntoView === 'function') {
                first.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            window.setTimeout(function () {
                for (var j = 0; j < marked.length; j += 1) {
                    if (marked[j].classList && typeof marked[j].classList.remove === 'function') {
                        marked[j].classList.remove('nan-work-focus');
                    }
                }
            }, 4200);
        } catch (e) { /* 강조 해제 실패는 무시 */ }
    }

    /* 🧭 모달 겹침 가드 — overlay-guard.js 가 있으면 그 판단을 그대로 씁니다. */
    function hasBlockingOverlay() {
        var guard = window.HakportOverlayGuard;
        if (guard && typeof guard.hasBlockingOverlay === 'function') return guard.hasBlockingOverlay();
        // 폴백: 가드 스크립트를 못 받은 경우에도 모달이 떠 있으면 카드를 미룹니다.
        try {
            var modals = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('.modal-overlay') : [];
            for (var i = 0; modals && i < modals.length; i += 1) {
                var node = modals[i];
                if (node && node.style && node.style.display !== 'none' && node.style.display !== '') return true;
            }
        } catch (e) { /* 무시 */ }
        return false;
    }

    /**
     * 스택 표시 상태 동기화 — 카드를 그린 뒤에 긴급 공지·모달이 늦게 떠도 겹치지 않게,
     * 가리는 요소가 있는 동안만 스택을 감춥니다(닫히면 그대로 다시 보임).
     */
    function syncStackVisibility() {
        var wrap = (typeof document.getElementById === 'function' ? document.getElementById(STACK_WRAP_ID) : null) || stackWrap;
        if (!wrap || !wrap.classList || typeof wrap.classList.toggle !== 'function') return;
        wrap.classList.toggle('nan-work-stack-blocked', hasBlockingOverlay());
    }

    function startStackVisibilityWatch() {
        if (visibilityWatchTimer !== null) return;
        if (typeof window.setInterval !== 'function') return;
        try {
            visibilityWatchTimer = window.setInterval(syncStackVisibility, VISIBILITY_WATCH_MS);
        } catch (e) { /* 타이머 불가 환경은 무시 */ }
    }

    function buildCard(alert) {
        var card = el('div', 'rain-float nan-work-float');
        card.setAttribute('role', 'status');
        card.setAttribute('aria-live', 'polite');
        card.setAttribute('aria-label', COPY.aria);

        var box = el('div', 'rain-float-card');
        var head = el('div', 'rain-float-head');
        var icon = el('span', 'rain-float-icon', '⚓');
        icon.setAttribute('aria-hidden', 'true');

        var copy = el('div', 'rain-float-copy');
        copy.appendChild(el('p', 'rain-float-eyebrow', COPY.eyebrow));
        copy.appendChild(el('p', 'rain-float-title', buildTitle(alert)));
        copy.appendChild(el('p', 'rain-float-detail', buildDetail(alert)));
        copy.appendChild(el('p', 'rain-float-wind nan-work-float-note', COPY.note));

        var close = el('button', 'rain-float-close', '✕');
        close.setAttribute('type', 'button');
        close.setAttribute('aria-label', COPY.close);
        close.setAttribute('title', COPY.close);
        close.addEventListener('click', function () {
            closeCardForSession(card, alert);
        });

        head.appendChild(icon);
        head.appendChild(copy);
        head.appendChild(close);

        var foot = el('div', 'rain-float-foot');
        foot.appendChild(el('span', 'rain-float-source nan-work-float-class', buildClassLabel(alert)));

        var cta = el('button', 'rain-float-cta', '🚢 ' + String((alert && alert.shipName) || '선박') + COPY.ctaSuffix);
        cta.setAttribute('type', 'button');
        cta.addEventListener('click', function () {
            openNanWorkShip(alert);
            // 이동했으면 카드만 접습니다(그만 보기로 저장하지 않아 다음 방문에 다시 보입니다).
            dismissCard(card, alert, false);
        });
        foot.appendChild(cta);

        // 세 번째 줄: 오늘 하루 그만 보기 · 이 선박 알림 끄기 · (있으면) 일부 터미널 확인 불가
        var extra = el('div', 'nan-work-float-extra');
        var dismissToday = el('button', 'nan-work-float-dismiss', COPY.dismissToday);
        dismissToday.setAttribute('type', 'button');
        dismissToday.setAttribute('title', '한국 시간 기준 오늘 하루 이 알림을 숨깁니다');
        dismissToday.addEventListener('click', function () {
            dismissCard(card, alert, true);
            renderAlerts();
        });
        extra.appendChild(dismissToday);
        var mute = el('button', 'nan-work-float-mute', COPY.mute);
        mute.setAttribute('type', 'button');
        mute.setAttribute('title', '이 배의 모든 항차 알림을 이 기기에서 숨깁니다');
        mute.addEventListener('click', function () { muteShip(alert); });
        extra.appendChild(mute);
        if (state.partial) {
            var partial = el('span', 'nan-work-float-partial', '⚠️ ' + COPY.partial);
            partial.setAttribute('title', describeUnavailableTerminals());
            extra.appendChild(partial);
        }
        foot.appendChild(extra);

        box.appendChild(buildVesselScene('nan-work-card-vessel'));
        box.appendChild(head);
        box.appendChild(foot);
        card.appendChild(box);
        return card;
    }

    /** '일부 터미널 확인 불가' 설명 — 어떤 터미널이 비었는지 title 로 보여 줍니다. */
    function describeUnavailableTerminals() {
        var list = Array.isArray(state.unavailable) ? state.unavailable : [];
        if (!list.length) return COPY.partial;
        var labels = [];
        for (var i = 0; i < list.length; i += 1) {
            var label = String((list[i] && (list[i].label || list[i].terminal)) || '').trim();
            if (label && labels.indexOf(label) < 0) labels.push(label);
        }
        return labels.length ? COPY.partial + ' — ' + labels.join(', ') : COPY.partial;
    }

    /** 난작업 알림 카드 스택 자체를 접거나 펼치는 토글 — 최초 상태는 접힘입니다. */
    function buildVesselScene(className) {
        var scene = el('span', className + ' nan-work-vessel-scene');
        scene.setAttribute('aria-hidden', 'true');
        var smoke = el('span', 'nan-work-smoke');
        smoke.appendChild(el('span', 'nan-work-smoke-puff nan-work-smoke-puff-one'));
        smoke.appendChild(el('span', 'nan-work-smoke-puff nan-work-smoke-puff-two'));
        scene.appendChild(smoke);
        scene.appendChild(el('span', 'nan-work-ship', '🚢'));
        return scene;
    }

    function buildStackToggle(activeCount) {
        var label = (state.open ? COPY.stackExpanded : COPY.stackCollapsed)
            .replace('{n}', String(activeCount || 0));
        var button = el('button', 'nan-work-stack-toggle');
        var vessel = buildVesselScene('nan-work-stack-vessel');
        var labelNode = el('span', 'nan-work-stack-toggle-label', label);
        button.appendChild(vessel);
        button.appendChild(labelNode);
        button.setAttribute('type', 'button');
        button.setAttribute('aria-expanded', state.open ? 'true' : 'false');
        button.setAttribute('aria-label', state.open ? '난작업 알림 목록 접기' : '난작업 알림 목록 펼치기');
        button.addEventListener('click', function () {
            state.open = !state.open;
            state.expanded = false;
            renderAlerts();
        });
        return button;
    }

    /** '외 N건' 접기/펼치기 버튼 */
    function buildMoreButton(hiddenCount) {
        var label = state.expanded
            ? COPY.collapse
            : COPY.more.replace('{n}', String(hiddenCount || 0));
        var button = el('button', 'nan-work-more', label);
        button.setAttribute('type', 'button');
        button.setAttribute('aria-expanded', state.expanded ? 'true' : 'false');
        button.addEventListener('click', function () {
            state.expanded = !state.expanded;
            renderAlerts();
        });
        return button;
    }

    /** 알림을 끈 선박 복원 줄 — 끈 배가 있으면 카드 위에 한 줄로 보여 줍니다. */
    function buildMutedBar(mutedAlerts) {
        var label = mutedAlerts.length === 1
            ? COPY.mutedBarOne.replace('{ship}', String((mutedAlerts[0] && mutedAlerts[0].shipName) || '선박'))
            : COPY.mutedBar.replace('{n}', String(mutedAlerts.length));
        var button = el('button', 'nan-work-more nan-work-muted-bar', label);
        button.setAttribute('type', 'button');
        button.setAttribute('aria-label', '알림 끈 선박 다시 켜기');
        button.addEventListener('click', function () { unmuteShips(mutedAlerts); });
        return button;
    }

    /**
     * 받아 둔 알림으로 스택을 다시 그립니다.
     * - 최초 진입은 접힌 상태: 건수 요약 버튼만 표시하고 내용을 감춥니다.
     * - 요약 버튼을 눌러 펼치면 가까운 입항 2건, '외 N건'으로 나머지를 표시합니다.
     * - 모달이 떠 있으면 아무것도 그리지 않고 [] 를 돌려줍니다(대기 가드).
     */
    function renderAlerts() {
        if (hasBlockingOverlay()) return [];
        var all = Array.isArray(state.alerts) ? state.alerts : [];
        var active = [];
        var muted = [];
        for (var i = 0; i < all.length; i += 1) {
            var alert = all[i];
            if (!alert || isDismissed(alert) || state.closedForSession.indexOf(dismissKey(alert)) >= 0) continue;
            if (isShipMuted(alert)) {
                var key = shipMuteKey(alert);
                var alreadyListed = false;
                for (var j = 0; j < muted.length; j += 1) {
                    if (shipMuteKey(muted[j]) === key) { alreadyListed = true; break; }
                }
                if (!alreadyListed) muted.push(alert);
                continue;
            }
            active.push(alert);
        }

        var wrap = (typeof document.getElementById === 'function' ? document.getElementById(STACK_WRAP_ID) : null) || stackWrap;
        if (!active.length && !muted.length) {
            state.open = false;
            state.expanded = false;
            clearStack(wrap);
            return [];
        }
        wrap = ensureStackWrap();
        clearStack(wrap);

        var cards = [];
        if (active.length && state.open) {
            var shown = state.expanded ? active : active.slice(0, MAX_CARDS);
            var hidden = active.slice(shown.length);
            for (var k = 0; k < shown.length; k += 1) {
                var card = buildCard(shown[k]);
                if (wrap && typeof wrap.appendChild === 'function') wrap.appendChild(card);
                cards.push(card);
            }
            if (hidden.length || state.expanded) {
                if (wrap && typeof wrap.appendChild === 'function') wrap.appendChild(buildMoreButton(hidden.length));
            }
        }
        if (muted.length && (state.open || !active.length)) {
            if (wrap && typeof wrap.appendChild === 'function') wrap.appendChild(buildMutedBar(muted));
        }
        if (active.length) {
            // column-reverse 레이아웃에서 이 토글을 append 하여 화면 아래쪽에 고정합니다.
            if (wrap && typeof wrap.appendChild === 'function') wrap.appendChild(buildStackToggle(active.length));
        }
        syncWeatherOffset(wrap);
        scheduleWeatherOffsetSync(wrap);
        syncStackVisibility();
        startStackVisibilityWatch();
        return cards;
    }

    function parseAlertsPayload(json) {
        if (!json || typeof json !== 'object' || json.ok !== true) return [];
        var list = Array.isArray(json.alerts) ? json.alerts : [];
        return list.filter(function (alert) {
            return alert && typeof alert === 'object' && String(alert.shipName || '').trim();
        });
    }

    /** 응답의 부가 정보 — 일부 터미널 확인 불가 여부와 그 터미널 목록 */
    function parseAlertsMeta(json) {
        var partial = Boolean(json && json.partial === true);
        var unavailable = json && Array.isArray(json.unavailableTerminals) ? json.unavailableTerminals : [];
        return { alerts: parseAlertsPayload(json), partial: partial, unavailable: unavailable };
    }

    /** 모달이 닫힐 때까지 기다렸다가 그립니다(가드 스크립트가 없으면 직접 재시도). */
    function deferRender(attempt) {
        var guard = window.HakportOverlayGuard;
        if (guard && typeof guard.waitForClear === 'function') {
            guard.waitForClear(function () { renderAlerts(); }, { delayMs: DEFER_DELAY_MS, maxAttempts: MAX_DEFER_ATTEMPTS });
            return;
        }
        if (attempt > MAX_DEFER_ATTEMPTS) return;
        try {
            window.setTimeout(function () {
                if (hasBlockingOverlay()) { deferRender(attempt + 1); return; }
                renderAlerts();
            }, DEFER_DELAY_MS);
        } catch (e) { /* 타이머 불가 환경은 이번 화면에서 건너뜁니다 */ }
    }

    /**
     * 난작업 입항 알림을 조회해 카드로 붙입니다.
     * 반환값(Promise)은 회귀 테스트가 렌더 수를 확인하는 데 씁니다.
     */
    function mountNanWorkAlerts() {
        var existing = typeof document.querySelector === 'function'
            ? (document.querySelector('.nan-work-float') || document.querySelector('.nan-work-stack-toggle'))
            : null;
        if (!existing && typeof document.getElementById === 'function') existing = document.getElementById(STACK_WRAP_ID);
        if (!existing) existing = stackWrap;
        if (existing) return Promise.resolve([]);

        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        // 느린 네트워크에서 홈 화면을 붙잡지 않도록 12초 안에 포기합니다.
        var timer = window.setTimeout(function () {
            if (controller) controller.abort();
        }, TIMEOUT_MS);
        var options = controller ? { signal: controller.signal } : undefined;

        return window.fetch(ALERTS_API, options)
            .then(function (res) {
                if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'unknown'));
                return res.json();
            })
            .then(function (json) {
                var meta = parseAlertsMeta(json);
                state.alerts = meta.alerts;
                state.partial = meta.partial;
                state.unavailable = meta.unavailable;
                state.expanded = false;
                if (!meta.alerts.length) return [];
                var cards = renderAlerts();
                // 모달이 떠 있어 미뤘으면 닫힌 뒤 다시 그립니다.
                if (!cards.length && hasBlockingOverlay()) deferRender(1);
                return cards;
            })
            .catch(function () { return []; }) // 조용한 실패 — 토스트·콘솔 알림 없음
            .then(function (cards) {
                window.clearTimeout(timer);
                return cards || [];
            });
    }

    /* 순수 로직 + 마운트 진입점은 회귀 테스트(scripts/nan-work-alert.test.mjs)가 재사용합니다. */
    window.HakportNanWorkAlert = {
        ALERTS_API: ALERTS_API,
        DISMISS_PREFIX: DISMISS_PREFIX,
        MUTE_PREFIX: MUTE_PREFIX,
        TIMEOUT_MS: TIMEOUT_MS,
        MAX_CARDS: MAX_CARDS,
        STACK_WRAP_ID: STACK_WRAP_ID,
        COPY: COPY,
        state: state,
        formatArrivalLabel: formatArrivalLabel,
        buildTitle: buildTitle,
        buildDetail: buildDetail,
        buildClassLabel: buildClassLabel,
        dismissKey: dismissKey,
        todayKey: todayKey,
        isDismissed: isDismissed,
        shipMuteKey: shipMuteKey,
        isShipMuted: isShipMuted,
        muteShip: muteShip,
        unmuteShips: unmuteShips,
        hasBlockingOverlay: hasBlockingOverlay,
        syncStackVisibility: syncStackVisibility,
        describeUnavailableTerminals: describeUnavailableTerminals,
        parseAlertsPayload: parseAlertsPayload,
        parseAlertsMeta: parseAlertsMeta,
        buildCard: buildCard,
        renderAlerts: renderAlerts,
        openNanWorkShip: openNanWorkShip,
        mountNanWorkAlerts: mountNanWorkAlerts
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { mountNanWorkAlerts(); }, { once: true });
    } else {
        mountNanWorkAlerts();
    }
})();
