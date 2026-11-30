// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/**
 * 🚫 옛 주소(busan-hak-port-info.vercel.app) 서비스 종료 — 2026-12-01 00:00 KST
 *
 * 종료 시각(UTC 2026-11-30T15:00:00Z) 이후 옛 주소로 들어오는 요청은
 * 앱 화면·API 를 전혀 내주지 않고, 정중한 안내 문구만 돌려줍니다.
 * - 정적 HTML: Vercel Routing Middleware(middleware.js)가 가장 먼저 막습니다.
 * - 서버 경로: server.ts 가 이 모듈의 미들웨어(createLegacyCutoverMiddleware)로 막습니다.
 * - 브라우저: public/js/legacy-cutover.js 가 같은 시각 기준으로 앱 화면을 가립니다.
 *
 * 안내 화면에는 새 주소 URL·링크·닫기 버튼을 넣지 않습니다(사용자 지시 2026-11-30).
 */

/** 종료 시각 — 2026-12-01 00:00:00 +09:00 (= UTC 2026-11-30T15:00:00Z) */
export const LEGACY_CUTOVER_AT_ISO = '2026-11-30T15:00:00Z';
export const LEGACY_CUTOVER_AT_MS = Date.parse(LEGACY_CUTOVER_AT_ISO);

/** 안내 문구 — 이 두 문장만 보여 줍니다. */
export const LEGACY_RETIRED_TITLE = '이 주소는 이제 사용하지 않습니다.';
export const LEGACY_RETIRED_MESSAGE = '변경된 새 주소로 접속해 주시기 바랍니다.';

/** 닫을 옛 주소 호스트 — Vercel 운영·프리뷰(vercel.app)만 해당합니다. */
const LEGACY_HOST_PATTERN = /(^|\.)vercel\.app$/i;

/** 안내 화면에도 쓰지 않는 경로 — 헬스체크와 서버 내부 크론(시크릿 보호)만 통과시킵니다. */
const EXEMPT_PATHS = ['/api/health'];
const EXEMPT_PREFIXES = ['/api/cron/', '/api/cron-'];

export function normalizeHostname(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw == null ? '' : raw)
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
}

export function isLegacyHostname(host) {
  return LEGACY_HOST_PATTERN.test(normalizeHostname(host));
}

/** 옛 주소이면서 종료 시각을 지났는가? */
export function isLegacyCutoverActive(host, nowMs = Date.now()) {
  if (!isLegacyHostname(host)) return false;
  return Number(nowMs) >= LEGACY_CUTOVER_AT_MS;
}

export function isLegacyBlockExemptPath(pathname) {
  let path = String(pathname == null ? '' : pathname).split('?')[0];
  if (!path.startsWith('/')) path = '/' + path;
  if (EXEMPT_PATHS.includes(path)) return true;
  return EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** 서버가 돌려주는 안내 페이지 — URL·링크·닫기 버튼 없이 두 문장만. */
export function legacyRetiredHtml() {
  return [
    '<!DOCTYPE html>',
    '<html lang="ko">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    `<title>${LEGACY_RETIRED_TITLE}</title>`,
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
    `<h1>${LEGACY_RETIRED_TITLE}</h1>`,
    `<p>${LEGACY_RETIRED_MESSAGE}</p>`,
    '</main>',
    '</body>',
    '</html>'
  ].join('\n');
}

/**
 * Express 미들웨어 — 옛 주소가 종료된 뒤에는 /api 는 410 JSON, 그 밖의 경로는 안내 페이지.
 * (Vercel 정적 HTML 은 middleware.js 가 먼저 막고, 이 미들웨어는 서버 경로의 이중 차단입니다.)
 */
export function createLegacyCutoverMiddleware(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const html = typeof options.html === 'string' && options.html ? options.html : legacyRetiredHtml();

  return function legacyCutoverMiddleware(req, res, next) {
    const headers = (req && req.headers) || {};
    const host = headers['x-forwarded-host'] || headers.host;
    if (!isLegacyHostname(host)) return next();
    if (Number(now()) < LEGACY_CUTOVER_AT_MS) return next();

    const pathname = String((req && (req.path || req.url)) || '/');
    if (isLegacyBlockExemptPath(pathname)) return next();

    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Hakport-Legacy-Cutover', 'blocked');
    }
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    if (isApi) {
      res.status(410).json({ ok: false, error: 'legacy_address_retired', message: LEGACY_RETIRED_MESSAGE });
      return;
    }
    res.status(410).type('text/html; charset=utf-8').send(html);
  };
}
