// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/* 🧭 알림 겹침 방지 가드 (2026-12-01 운영자 보완 요청)
   - 난작업 모선 입항 알림(.nan-work-stack)과 날씨 예보 카드(.rain-float)는 화면 우하단에 뜹니다.
   - 그런데 긴급 공지·근무일지 잠금·도메인 이전 안내 같은 전체 화면 모달이 떠 있는 동안
     같은 카드가 같이 뜨면 모달 버튼을 가리거나 두 겹으로 겹쳐 보입니다.
   - 그래서 모달이 닫힐 때까지 카드 표시를 미루고(대기 가드), 5분이 지나도 닫히지 않으면
     이번 화면에서는 조용히 건너뜁니다(다음 방문·푸시 알림으로 다시 안내).
   - 이 파일은 rain-float.js · nan-work-alert.js 보다 먼저 로드되어야 합니다(index.html 순서).
*/
(function () {
    'use strict';

    /* 전체 화면 모달로 보는 요소 — index.html 의 .modal-overlay 목록과 잠금·이전 안내 */
    var BLOCKING_MODAL_IDS = [
        'emergencyNoticeModal', 'emergencyPinModal', 'workLogPinModal', 'loginModal',
        'migrationModal', 'vesselInfoLinkModal', 'hjncMealModal', 'leaderCalendarModal',
        'tickerManageModal', 'privacyModal', 'adminWorkLogModal', 'visitorStatsModal',
        'imageModal', 'hanjinOrderModal', 'hanjinOrderAlert'
    ];
    /* 앞으로 추가되는 모달도 같은 클래스(.modal-overlay)를 쓰면 자동으로 잡힙니다. */
    var BLOCKING_SELECTOR = '.modal-overlay';
    /* 긴급 공지 플로팅 배너 — 화면 절반 높이까지 차지할 수 있어 같은 가드에 넣습니다. */
    var EMERGENCY_BANNER_SELECTOR = '.emergency-float';
    /* 모달이 닫혔는지 다시 확인하는 간격과 최대 대기(2.5초 × 120 = 5분) */
    var WAIT_DELAY_MS = 2500;
    var MAX_WAIT_ATTEMPTS = 120;

    /** 요소가 실제로 화면에 보이는지 — display·visibility·hidden 속성·is-hidden 클래스를 봅니다. */
    function isElementShowing(node) {
        if (!node) return false;
        var style = node.style || {};
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (node.hidden === true) return false;
        if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('is-hidden')) return false;
        // 실제 DOM 에서는 그려진 영역이 있는지도 확인합니다(테스트 스텁에는 없는 API).
        if (typeof node.getClientRects === 'function') {
            try {
                var rects = node.getClientRects();
                if (rects && rects.length === 0) return false;
            } catch (e) { /* 무시 — 판단은 위 속성만으로 */ }
        }
        return true;
    }

    function anyShowing(nodes) {
        for (var i = 0; nodes && i < nodes.length; i += 1) {
            if (isElementShowing(nodes[i])) return true;
        }
        return false;
    }

    /** 지금 알림 카드를 가릴 만한 모달·긴급 공지가 떠 있나? */
    function hasBlockingOverlay() {
        if (typeof document === 'undefined') return false;
        for (var i = 0; i < BLOCKING_MODAL_IDS.length; i += 1) {
            var node = typeof document.getElementById === 'function' ? document.getElementById(BLOCKING_MODAL_IDS[i]) : null;
            if (isElementShowing(node)) return true;
        }
        if (typeof document.querySelectorAll === 'function') {
            try {
                if (anyShowing(document.querySelectorAll(BLOCKING_SELECTOR))) return true;
                if (anyShowing(document.querySelectorAll(EMERGENCY_BANNER_SELECTOR))) return true;
            } catch (e) { /* 선택자 미지원 환경은 id 확인 결과만 씁니다 */ }
        }
        return false;
    }

    /**
     * 모달이 닫힌 뒤 callback 을 한 번 실행합니다.
     * @returns {boolean} 지금 바로 실행했으면 true, 대기 예약만 했으면 false
     */
    function waitForClear(callback, options) {
        var opts = options || {};
        var delay = Number(opts.delayMs) > 0 ? Number(opts.delayMs) : WAIT_DELAY_MS;
        var maxAttempts = Number.isFinite(opts.maxAttempts) ? Number(opts.maxAttempts) : MAX_WAIT_ATTEMPTS;
        var attempts = 0;
        function tick() {
            if (!hasBlockingOverlay()) {
                try {
                    callback();
                } catch (e) { /* 호출부 오류가 알림 표시를 막지 않게 */ }
                return true;
            }
            if (attempts >= maxAttempts) return false; // 5분 넘게 모달이 떠 있으면 이번 화면은 건너뜁니다
            attempts += 1;
            if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
                window.setTimeout(tick, delay);
            }
            return false;
        }
        return tick();
    }

    if (typeof window !== 'undefined') {
        window.HakportOverlayGuard = {
            BLOCKING_MODAL_IDS: BLOCKING_MODAL_IDS,
            BLOCKING_SELECTOR: BLOCKING_SELECTOR,
            EMERGENCY_BANNER_SELECTOR: EMERGENCY_BANNER_SELECTOR,
            WAIT_DELAY_MS: WAIT_DELAY_MS,
            MAX_WAIT_ATTEMPTS: MAX_WAIT_ATTEMPTS,
            isElementShowing: isElementShowing,
            hasBlockingOverlay: hasBlockingOverlay,
            waitForClear: waitForClear
        };
    }
})();
