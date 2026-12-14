// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/**
 * Cloudflare Workers 진입점 — 기존 Express 앱(server.ts)을 Workers 의 Node.js HTTP
 * 서버 호환 계층(cloudflare:node 의 handleAsNodeRequest)으로 그대로 구동합니다.
 *
 * 라우팅
 *   /api/*  → Express 앱(server.ts). 기존 Vercel 서버리스 함수와 동일한 코드 경로.
 *   그 외    → Workers 정적 자산(빌드 산출물). SPA 폴백은 wrangler 설정의
 *             assets.not_found_handling = "single-page-application" 이 담당합니다.
 *
 * 주기 작업은 Cloudflare Cron Triggers(scheduled)가 기존 /api/cron/* 엔드포인트를
 * CRON_SECRET 으로 호출합니다 — Vercel Cron 과 동일한 경로·주기입니다.
 * 다만 일일 점검('0 19 * * *')은 이 Cloudflare 크론이 단독 실행합니다
 * (vercel.json 에 같은 경로를 두면 점검 메일이 매일 2통 발송되므로 2026-11-27 제거).
 */
import http from 'node:http';
import { handleAsNodeRequest } from 'cloudflare:node';
import { app, setRawHttpTextFetcher } from '../server.js';
import { rawHttpText } from './cf/http-socket.js';

const PORT = 8080;

// DGT(동원글로벌터미널) 스케줄은 nginx 가 Content-Length 없이 close 로 끝내는 응답이라
// Workers fetch 가 'Network connection lost.' 로 끊깁니다. raw TLS 소켓 요청기를 등록해
// DGT 두 요청(GET 페이지·POST 스케줄)만 소켓 경로로 보냅니다(다른 터미널·API 영향 없음).
setRawHttpTextFetcher(rawHttpText);

const server = http.createServer(app as unknown as http.RequestListener);
server.listen(PORT);

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Cron Trigger 문자열(UTC) → 호출할 엔드포인트.
 * wrangler.jsonc 의 triggers.crons 와 정확히 같은 문자열이어야 합니다(그대로 전달됨).
 *   2026-12-10: 네이버 밴드 '한진 작업 오더' 5분 수집 크론을 없앴습니다. 밴드 약관이
 *   API 결과의 저장(캐시 포함)을 금지하므로, 이제 관리자가 화면에서 열람할 때
 *   서버가 그 자리에서 밴드 API 를 1회 호출합니다(/api/hanjin-work-orders).
 *   그래서 기존 매시간 선박 스케줄 감시를 '5 * * * *' 크론으로 되돌렸습니다
 *   (Cloudflare Free 플랜은 계정당 Cron Trigger 5개까지 — 개수는 그대로 5개).
 */
const CRON_TASKS: Record<string, string> = {
  '5 * * * *': '/api/cron/schedule-watch',
  '0 3 * * *': '/api/cron/daily-cleanup',
  '0 0 * * SUN': '/api/cron/weekly-backup',
  '0 19 * * *': '/api/cron/daily-inspection',
  '0 20 * * SUN': '/api/cron/weekly-self-check'
};

async function callCronEndpoint(pathname: string, env: { CRON_SECRET?: string }, waitUntil?: (p: Promise<any>) => void): Promise<void> {
  const url = `https://internal.local${pathname}`;
  const headers: Record<string, string> = {};
  if (env?.CRON_SECRET) headers.Authorization = `Bearer ${env.CRON_SECRET}`;
  const request = new Request(url, { method: 'GET', headers });
  const work = handleAsNodeRequest(PORT, request).then(async (res) => {
    const text = await res.text();
    console.log(`[CRON] ${pathname} → ${res.status} ${text.slice(0, 200)}`);
  }).catch((err) => {
    console.error(`[CRON] ${pathname} 실패:`, err?.message || err);
  });
  if (waitUntil) waitUntil(work);
  else await work;
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) {
      try {
        const res = await handleAsNodeRequest(PORT, request);
        return withSecurityHeaders(res);
      } catch (err: any) {
        console.error('[WORKER] API 요청 처리 예외:', err?.message || err);
        return withSecurityHeaders(new Response(
          JSON.stringify({ ok: false, error: 'internal_server_error' }),
          { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        ));
      }
    }
    return withSecurityHeaders(new Response('Not Found', { status: 404 }));
  },

  async scheduled(controller: { cron: string; scheduledTime?: number }, env: { CRON_SECRET?: string }, ctx: { waitUntil: (p: Promise<any>) => void }): Promise<void> {
    const target = CRON_TASKS[controller.cron];
    if (!target) {
      console.warn(`[CRON] 알 수 없는 스케줄: ${controller.cron}`);
      return;
    }
    await callCronEndpoint(target, env, ctx.waitUntil.bind(ctx));
  }
};
