// ============================================================================
// BUSAN HAK PORT INFO — Cloudflare Workers 전용 HTTP/1.1 raw 소켓 요청기
//
// 왜 필요한가 (2026-12-14)
//   DGT(동원글로벌터미널) 입항 스케줄 API(`POST /DGT/esvc/vessel/vesselSchedule`)는
//   nginx 가 `Content-Length`·`Transfer-Encoding` 없이 `Connection: close` 로만 본문을
//   끝내는 응답(close-delimited)을 돌려줍니다. Node(https)·curl 은 이를 그대로 읽지만
//   Workers 의 `fetch()` 는 이 응답에서 "Network connection lost." 로 끊겨
//   실서버 DGT 스케줄이 0척이 되었습니다(같은 호스트의 HTML GET 은 정상).
//
//   그래서 Workers 대역에서는 `cloudflare:sockets` 로 TLS(443) 직결 후 HTTP/1.1 원문을
//   직접 주고받습니다(로컬 workerd 재현·실측 모두 정상). Node(Vercel) 경로는 기존
//   httpRequestText 를 그대로 쓰므로 이 모듈은 worker 진입점에서만 등록됩니다.
// ============================================================================
import { connect } from 'cloudflare:sockets';
import { parseHttpResponse } from './http-parse.js';

export type RawHttpOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

export type RawHttpResponse = {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: string;
};

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * https(또는 http) URL 로 HTTP/1.1 요청을 보내고 전체 응답을 텍스트로 돌려줍니다.
 * `{statusCode, headers(lowercase, set-cookie 는 배열 가능), body}` — node httpRequestText 와 같은 모양.
 */
export async function rawHttpText(urlStr: string, options: RawHttpOptions = {}): Promise<RawHttpResponse> {
  const url = new URL(urlStr);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`unsupported protocol: ${url.protocol}`);
  }
  const isHttps = url.protocol === 'https:';
  const port = Number(url.port || (isHttps ? 443 : 80));
  const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;

  const method = (options.method || 'GET').toUpperCase();
  const bodyBytes = options.body ? new TextEncoder().encode(options.body) : null;

  const headers: Record<string, string> = {
    Host: hostHeader,
    'User-Agent': DEFAULT_UA,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    ...(options.headers || {}),
    Connection: 'close'
  };
  // 본문 길이는 항상 실제 바이트 수로 다시 계산합니다(호출부의 Content-Length 무시).
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-length') delete headers[key];
  }
  if (bodyBytes) headers['Content-Length'] = String(bodyBytes.length);

  const headText = `${method} ${url.pathname}${url.search} HTTP/1.1\r\n` +
    Object.entries(headers)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n') +
    '\r\n\r\n';
  const requestBytes = concatBytes(new TextEncoder().encode(headText), bodyBytes || new Uint8Array(0));

  const socket = connect({ hostname: url.hostname, port }, isHttps ? { secureTransport: 'starttls' } : undefined);
  const stream = isHttps ? socket.startTls() : socket;
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const timeoutMs = Number(options.timeoutMs) || 15000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { reader.cancel('timeout').catch(() => {}); } catch { /* ignore */ }
    try { socket.close(); } catch { /* ignore */ }
  }, timeoutMs);

  let received = new Uint8Array(0);
  let readError = '';
  try {
    await writer.write(requestBytes);
  } catch (err: any) {
    clearTimeout(timer);
    try { socket.close(); } catch { /* ignore */ }
    throw new Error(`request write failed: ${err?.message || err}`);
  }

  try {
    while (received.length < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) received = concatBytes(received, value);
    }
  } catch (err: any) {
    // Connection: close 응답은 서버가 연결을 닫으며 끝나므로, 본문을 이미 받았다면 정상으로 봅니다.
    readError = err?.message || String(err);
  } finally {
    clearTimeout(timer);
    try { writer.releaseLock(); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
    try { socket.close(); } catch { /* ignore */ }
  }

  if (received.length === 0) {
    throw new Error(timedOut ? 'request timeout' : (readError || 'empty response'));
  }

  const parsed = parseHttpResponse(received);
  let responseBody = parsed.bodyBytes;
  const contentEncoding = String(parsed.headers['content-encoding'] || '').toLowerCase();
  if (contentEncoding === 'gzip' && responseBody.length > 0) {
    const ds = new DecompressionStream('gzip');
    const decompressed = new Response(new Blob([responseBody]).stream().pipeThrough(ds));
    responseBody = new Uint8Array(await decompressed.arrayBuffer());
  } else if (contentEncoding === 'deflate' && responseBody.length > 0) {
    const ds = new DecompressionStream('deflate');
    const decompressed = new Response(new Blob([responseBody]).stream().pipeThrough(ds));
    responseBody = new Uint8Array(await decompressed.arrayBuffer());
  }

  return {
    statusCode: parsed.statusCode,
    headers: parsed.headers,
    body: new TextDecoder('utf-8').decode(responseBody)
  };
}
