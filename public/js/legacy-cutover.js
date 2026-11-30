// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/**
 * 🚫 옛 주소(busan-hak-port-info.vercel.app) 서비스 종료 게이트 — 2026-12-01 00:00 KST
 *
 * Vercel Routing Middleware(middleware.js)가 정적 HTML 을 먼저 막지만,
 * ① 이미 받아 둔 서비스 워커 캐시로 열린 화면 ② 미들웨어가 없는 경로(로컬·프리뷰 등)에도
 * 같은 기준이 적용되도록 <head> 에서 가장 먼저 판정합니다.
 *
 * - 종료 시각(UTC 2026-11-30T15:00:00Z) 이후 + 옛 주소(vercel.app) → 앱 화면을 전부 가리고
 *   #legacyCutoverBlock 안내만 남깁니다(앱 스크립트 초기화도 window.__HAKPORT_LEGACY_CUTOVER__ 로 막힘).
 * - 안내 화면에는 새 주소 URL·링크·닫기 버튼이 없습니다(사용자 지시 2026-11-30).
 */
(function () {
    'use strict';

    var CUTOVER_AT_ISO = '2026-11-30T15:00:00Z'; // 2026-12-01 00:00:00 +09:00
    var CUTOVER_AT_MS = Date.parse(CUTOVER_AT_ISO);
    var LEGACY_HOST_PATTERN = /(^|\.)vercel\.app$/i;
    var BLOCK_FLAG = '__HAKPORT_LEGACY_CUTOVER__';
    var ROOT_CLASS = 'legacy-cutover';
    var BLOCK_ID = 'legacyCutoverBlock';
    var STYLE_ID = 'legacyCutoverStyle';

    /* 안내 화면만 남기고 앱 본문(헤더·탭·모달·내비)을 전부 숨깁니다. */
    var BLOCK_CSS = [
        '#' + BLOCK_ID + '{display:none;}',
        'html.' + ROOT_CLASS + ',html.' + ROOT_CLASS + ' body{overflow:hidden!important;background:#0a1b3f!important;}',
        'html.' + ROOT_CLASS + ' body>*:not(#' + BLOCK_ID + '){display:none!important;}',
        'html.' + ROOT_CLASS + ' #' + BLOCK_ID + '{position:fixed;inset:0;z-index:2147483000;display:flex;',
        'align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#0a1b3f;}',
        'html.' + ROOT_CLASS + ' .legacy-cutover-card{max-width:420px;width:100%;padding:32px 24px;box-sizing:border-box;',
        'border-radius:16px;background:#ffffff;box-shadow:0 18px 48px rgba(2,6,23,.35);text-align:center;}',
        'html.' + ROOT_CLASS + ' .legacy-cutover-title{margin:0;font-size:1.05rem;line-height:1.6;font-weight:800;',
        'color:#0f172a;word-break:keep-all;}',
        'html.' + ROOT_CLASS + ' .legacy-cutover-desc{margin:12px 0 0;font-size:.95rem;line-height:1.7;font-weight:600;',
        'color:#475569;word-break:keep-all;}'
    ].join('');

    function readHost() {
        try {
            return String((window.location && window.location.hostname) || '').toLowerCase().replace(/:\d+$/, '');
        } catch (e) {
            return '';
        }
    }

    try {
        if (!LEGACY_HOST_PATTERN.test(readHost())) return;
        if (Date.now() < CUTOVER_AT_MS) return;

        window[BLOCK_FLAG] = true;

        var root = document.documentElement;
        if (root && root.classList) root.classList.add(ROOT_CLASS);
        if (root && typeof root.setAttribute === 'function') root.setAttribute('data-legacy-cutover', '1');

        if (!document.getElementById(STYLE_ID)) {
            var style = document.createElement('style');
            style.id = STYLE_ID;
            style.textContent = BLOCK_CSS;
            (document.head || root).appendChild(style);
        }
    } catch (e) {
        /* 판정에 실패해도 앱을 깨뜨리지는 않습니다. (서버·미들웨어 차단이 1차 방어선) */
    }
})();
