// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/**
 * Vercel Routing Middleware — 옛 주소(busan-hak-port-info.vercel.app) 서비스 종료
 *
 * 2026-12-01 00:00 KST(UTC 2026-11-30T15:00:00Z) 이후 옛 주소의 모든 페이지 요청은
 * 캐시·리라이트보다 먼저 여기서 끊고, 앱 HTML 대신 정중한 안내 페이지만 돌려줍니다.
 * - 새 주소(workers.dev)·보조 주소(web.app)는 이 파일의 영향을 받지 않습니다(matcher 는 호스트 무관, 로직이 호스트를 판별).
 * - /api/* 는 이 미들웨어를 통과한 뒤 server.ts 의 같은 기준 미들웨어가 410 으로 막습니다.
 * - 안내 화면에는 새 주소 URL·링크·닫기 버튼을 넣지 않습니다(사용자 지시 2026-11-30).
 *
 * ⚠️ Vercel 은 비-프레임워크 프로젝트의 미들웨어를 번들하지 않습니다.
 *    그래서 이 파일은 외부 import 없이 스스로 완결되게 두었습니다.
 */

const CUTOVER_AT_ISO = '2026-11-30T15:00:00Z'; // === shared/legacy-cutover.mjs 와 같은 값(테스트가 대조)
const CUTOVER_AT_MS = Date.parse(CUTOVER_AT_ISO);
const LEGACY_HOST_PATTERN = /(^|\.)vercel\.app$/i;
const RETIRED_TITLE = '이 주소는 이제 사용하지 않습니다.';
const RETIRED_MESSAGE = '변경된 새 주소로 접속해 주시기 바랍니다.';

const BLOCK_HTML = [
    '<!DOCTYPE html>',
    '<html lang="ko">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    `<title>${RETIRED_TITLE}</title>`,
    '<style>',
    'html,body{margin:0;height:100%;}',
    'body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;',
    'background:#0a1b3f;color:#f8fafc;font-family:"Pretendard","Apple SD Gothic Neo","Malgun Gothic",sans-serif;}',
    'main{max-width:420px;width:100%;padding:32px 24px;border-radius:16px;background:#ffffff;color:#0f172a;',
    'box-shadow:0 18px 48px rgba(2,6,23,.35);text-align:center;}',
    'h1{margin:0;font-size:1.05rem;line-height:1.6;font-weight:800;word-break:keep-all;}',
    'p{margin:12px 0 0;font-size:.95rem;line-height:1.7;font-weight:600;color:#475569;word-break:keep-all;}',
    '</style>',
    '</head>',
    '<body>',
    '<main role="main">',
    `<h1>${RETIRED_TITLE}</h1>`,
    `<p>${RETIRED_MESSAGE}</p>`,
    '</main>',
    '</body>',
    '</html>'
].join('\n');

function normalizeHost(value) {
    return String(value == null ? '' : value)
        .split(',')[0]
        .trim()
        .toLowerCase()
        .replace(/:\d+$/, '');
}

function legacyNext() {
    // Vercel 에서 "다음 라우팅 단계로 계속" 을 뜻하는 신호(Next 없이 쓰는 표준 방법).
    return new Response(null, { headers: { 'x-middleware-next': '1' } });
}

function retiredResponse() {
    return new Response(BLOCK_HTML, {
        status: 410,
        headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store, max-age=0',
            'x-hakport-legacy-cutover': 'blocked'
        }
    });
}

/**
 * @param {Request} request
 * @returns {Response}
 */
export default function middleware(request) {
    const headers = request.headers;
    const host = normalizeHost(headers.get('x-forwarded-host') || headers.get('host') || '');
    // 배포 검증용 스위치 — 종료 전에도 안내 화면을 확인할 수 있습니다(안내 문구만 노출).
    // ?hakport-cutover=preview 로 열어 화면을 그대로 확인할 수 있고, 실제 종료 판정에는 영향이 없습니다.
    let preview = String(headers.get('x-hakport-cutover-preview') || '') === '1';
    if (!preview) {
        try {
            preview = new URL(request.url).searchParams.get('hakport-cutover') === 'preview';
        } catch (e) { /* URL 이 없으면 헤더 판정만 */ }
    }
    if (!shouldRetireLegacyHost(host, Date.now(), preview)) return legacyNext();
    return retiredResponse();
}

/** 테스트·재사용용 판정 함수 — 옛 주소 + 종료 시각 경과(또는 검증 스위치)일 때만 true */
export function shouldRetireLegacyHost(hostValue, nowMs, preview = false) {
    const host = normalizeHost(hostValue);
    if (!LEGACY_HOST_PATTERN.test(host)) return false;
    if (preview === true) return true;
    return Number(nowMs) >= CUTOVER_AT_MS;
}

export { retiredResponse, legacyNext };

export const config = {
    // /api/* 는 server.ts(Express)가 410 JSON 으로 막습니다.
    matcher: ['/((?!api/).*)']
};
