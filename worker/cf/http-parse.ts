// ============================================================================
// HTTP/1.1 응답 파서 (Cloudflare Workers raw 소켓 경로용, 순수 함수)
//
// cloudflare:sockets 로 받은 원문 바이트에서 상태줄·헤더·본문을 분리합니다.
// 런타임 의존성이 없어 Node 테스트(scripts/*.test.mjs)에서 그대로 검증합니다.
// ============================================================================

export type ParsedHttpResponse = {
  statusCode: number;
  statusText: string;
  headers: Record<string, string | string[]>;
  bodyBytes: Uint8Array;
};

const CR = 13;
const LF = 10;

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === CR && bytes[i + 1] === LF && bytes[i + 2] === CR && bytes[i + 3] === LF) return i;
  }
  return -1;
}

/** 헤더 블록(latin1)만 파싱해 상태줄·헤더를 돌려줍니다. */
function parseHead(headText: string): { statusCode: number; statusText: string; headers: Record<string, string | string[]> } {
  const lines = headText.split('\r\n');
  const statusLine = lines.shift() || '';
  const m = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/);
  const statusCode = m ? Number(m[1]) : 0;
  const statusText = m ? m[2].trim() : '';
  const headers: Record<string, string | string[]> = {};
  for (const line of lines) {
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    const prev = headers[name];
    if (prev === undefined) headers[name] = value;
    else if (Array.isArray(prev)) prev.push(value);
    else headers[name] = [prev, value];
  }
  return { statusCode, statusText, headers };
}

/** Transfer-Encoding: chunked 본문을 이어 붙입니다. 잘린 청크는 무시합니다. */
export function decodeChunked(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let pos = 0;
  while (pos < bytes.length) {
    let lineEnd = -1;
    for (let i = pos; i + 1 < bytes.length; i += 1) {
      if (bytes[i] === CR && bytes[i + 1] === LF) { lineEnd = i; break; }
    }
    if (lineEnd < 0) break;
    const sizeLine = String.fromCharCode(...bytes.subarray(pos, lineEnd)).split(';')[0].trim();
    const size = parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size < 0) break;
    pos = lineEnd + 2;
    if (size === 0) break;
    if (pos + size > bytes.length) {
      parts.push(bytes.subarray(pos));
      break;
    }
    parts.push(bytes.subarray(pos, pos + size));
    pos += size + 2;
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function parseHttpResponse(bytes: Uint8Array): ParsedHttpResponse {
  const headerEnd = findHeaderEnd(bytes);
  const headText = new TextDecoder('latin1').decode(bytes.subarray(0, headerEnd < 0 ? bytes.length : headerEnd));
  const { statusCode, statusText, headers } = parseHead(headText);
  let bodyBytes = headerEnd < 0 ? new Uint8Array(0) : bytes.subarray(headerEnd + 4);
  const te = String(headers['transfer-encoding'] || '');
  if (/chunked/i.test(te)) bodyBytes = decodeChunked(bodyBytes);
  return { statusCode, statusText, headers, bodyBytes };
}
