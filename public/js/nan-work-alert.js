// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/* ⚓ 난작업 모선 입항 알림 (2026-12-01 운영자 요청)
   - 입항 스케줄(/api/nan-work-alerts)에 난작업으로 분류된 배가 올라오면
     날씨 알림창(.rain-float)과 **같은 형태·스타일**로 화면 우하단에 카드를 띄웁니다.
   - 내용은 심플하게: "12/05(금) 20:00 · 한진(HJNC) 입항 예정입니다." + 난작업 사유 한 줄
     + "담당자에게 확인 바랍니다." + 해당 선박 글로 바로 가는 버튼.
   - ✕(그만 보기)를 누르면 이 기기에서 그 선박·그 입항일·그 터미널 알림은 다시 뜨지 않습니다.
     (다음 항차·다른 터미널은 새 알림으로 다시 뜹니다 — localStorage 키에 함께 저장)
   - 링크를 누르면 '라이싱 작업선박 정보' 탭으로 이동해 그 선박 글을 펼치고 잠깐 강조합니다.
   - 네트워크 오류 · 시간 초과 · 응답 형식 이상 → 아무것도 렌더하지 않습니다(조용한 실패).
*/
(function () {
    'use strict';

    var ALERTS_API = '/api/nan-work-alerts?days=7';
    /* 이모티학(emotime:)과 충돌하지 않도록 학포트 전용 prefix */
    var DISMISS_PREFIX = 'hakport:nan-work-dismissed:';
    var TIMEOUT_MS = 12000;
    /* 화면을 너무 가리지 않도록 한 번에 최대 2장까지만 띄웁니다(가까운 입항부터). */
    var MAX_CARDS = 2;
    var STACK_WRAP_ID = 'nanWorkStack';
    var STACK_GAP_PX = 10;
    /* 날씨 카드는 조금 늦게 뜰 수 있어 몇 번 더 재어 봅니다(ms). */
    var STACK_REMEASURE_MS = [300, 1200, 3000];
    var WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

    var COPY = {
        eyebrow: '난작업 모선 입항 알림',
        aria: '난작업 모선 입항 안내',
        note: '담당자에게 확인 바랍니다.',
        close: '그만 보기',
        ctaSuffix: ' 정보 보기 →',
        fallbackSummary: '난작업 모선으로 분류된 배입니다.',
        terminalUnknown: '터미널 확인 중'
    };

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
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

    function isDismissed(alert) {
        try {
            return window.localStorage.getItem(dismissKey(alert)) === '1';
        } catch (e) {
            return false;
        }
    }

    function dismissCard(card, alert, remember) {
        if (remember) {
            try {
                window.localStorage.setItem(dismissKey(alert), '1');
            } catch (e) { /* 프라이빗 모드 등 저장 불가 환경에서도 이번 화면에서는 닫힙니다 */ }
        }
        if (card && typeof card.remove === 'function') card.remove();
    }

    /** 난작업 카드를 담는 고정 스택 — 카드끼리는 DOM 순서와 무관하게 아래에서 위로 쌓입니다. */
    function ensureStackWrap() {
        var wrap = typeof document.getElementById === 'function' ? document.getElementById(STACK_WRAP_ID) : null;
        if (wrap) return wrap;
        wrap = el('div', 'nan-work-stack');
        wrap.id = STACK_WRAP_ID;
        if (document.body && typeof document.body.appendChild === 'function') {
            document.body.appendChild(wrap);
        }
        return wrap;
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
        close.addEventListener('click', function () { dismissCard(card, alert, true); });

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

        box.appendChild(head);
        box.appendChild(foot);
        card.appendChild(box);
        return card;
    }

    function parseAlertsPayload(json) {
        if (!json || typeof json !== 'object' || json.ok !== true) return [];
        var list = Array.isArray(json.alerts) ? json.alerts : [];
        return list.filter(function (alert) {
            return alert && typeof alert === 'object' && String(alert.shipName || '').trim();
        });
    }

    /**
     * 난작업 입항 알림을 조회해 카드로 붙입니다.
     * 반환값(Promise)은 회귀 테스트가 렌더 수를 확인하는 데 씁니다.
     */
    function mountNanWorkAlerts() {
        var existing = typeof document.querySelector === 'function' ? document.querySelector('.nan-work-float') : null;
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
                var due = parseAlertsPayload(json).filter(function (alert) {
                    return !isDismissed(alert);
                });
                var picked = due.slice(0, MAX_CARDS);
                var cards = [];
                if (!picked.length) return cards;
                var wrap = ensureStackWrap();
                for (var i = 0; i < picked.length; i += 1) {
                    var card = buildCard(picked[i]);
                    if (wrap && typeof wrap.appendChild === 'function') {
                        wrap.appendChild(card);
                    }
                    cards.push(card);
                }
                syncWeatherOffset(wrap);
                scheduleWeatherOffsetSync(wrap);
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
        TIMEOUT_MS: TIMEOUT_MS,
        MAX_CARDS: MAX_CARDS,
        STACK_WRAP_ID: STACK_WRAP_ID,
        COPY: COPY,
        formatArrivalLabel: formatArrivalLabel,
        buildTitle: buildTitle,
        buildDetail: buildDetail,
        buildClassLabel: buildClassLabel,
        dismissKey: dismissKey,
        isDismissed: isDismissed,
        parseAlertsPayload: parseAlertsPayload,
        buildCard: buildCard,
        openNanWorkShip: openNanWorkShip,
        mountNanWorkAlerts: mountNanWorkAlerts
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { mountNanWorkAlerts(); }, { once: true });
    } else {
        mountNanWorkAlerts();
    }
})();
