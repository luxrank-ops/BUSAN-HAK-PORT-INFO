// 🐛 DGT 0척 회귀 테스트 (2026-12-14)
//  · worker/cf/http-parse.ts: close-구분·chunked 응답 파싱
//  · 배선: server.ts DGT 두 요청이 raw 소켓 훅을 거치고, worker 진입점이 훅을 등록하는지
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';

const { parseHttpResponse, decodeChunked } = await tsImport('../worker/cf/http-parse.ts', import.meta.url);
const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../worker/index.ts', import.meta.url), 'utf8');

function bytes(text, encoding = 'utf-8') {
  if (encoding === 'latin1') return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
  return new TextEncoder().encode(text);
}

test('Content-Length·Transfer-Encoding 없이 close 로 끝나는 응답도 본문을 그대로 읽는다', () => {
  const body = '{"searchedCount":30,"vesselSchedules":[{"vesselName":"NOBILITY"}]}';
  const raw = bytes('HTTP/1.1 200 \r\nServer: nginx\r\nContent-Type: application/json;charset=UTF-8\r\nConnection: close\r\n\r\n' + body, 'latin1');
  const parsed = parseHttpResponse(raw);
  assert.equal(parsed.statusCode, 200);
  assert.equal(parsed.headers['content-type'], 'application/json;charset=UTF-8');
  assert.equal(new TextDecoder().decode(parsed.bodyBytes), body);
});

test('chunked 응답은 청크를 이어 붙인다 (중간에 잘린 마지막 청크 포함)', () => {
  const chunked = '6\r\n{"from\r\n7\r\nDate":"\r\n0\r\n\r\n';
  const raw = bytes(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`, 'latin1');
  const parsed = parseHttpResponse(raw);
  assert.equal(new TextDecoder().decode(parsed.bodyBytes), '{"fromDate":"');
  assert.equal(new TextDecoder().decode(decodeChunked(bytes('5\r\nhello\r\n0\r\n\r\n', 'latin1'))), 'hello');
});

test('Set-Cookie 가 여러 개면 배열로 모은다', () => {
  const raw = bytes('HTTP/1.1 200 OK\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; Path=/\r\nContent-Length: 2\r\n\r\nok', 'latin1');
  const parsed = parseHttpResponse(raw);
  assert.deepEqual(parsed.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);
  assert.equal(new TextDecoder().decode(parsed.bodyBytes), 'ok');
});

test('헤더 블록이 비정상이어도 상태코드 0 과 빈 본문으로 안전하게 돌려준다', () => {
  const parsed = parseHttpResponse(bytes('garbage without headers', 'latin1'));
  assert.equal(parsed.statusCode, 0);
  assert.equal(parsed.bodyBytes.length, 0);
});

test('server.ts DGT 분기는 raw 소켓 훅(dgtHttpRequestText)을 거치고 Node 경로는 httpRequestText 로 폴백한다', () => {
  const dgtBlock = serverSource.slice(serverSource.indexOf("if (tid === 'dgt')"), serverSource.indexOf("if (tid === 'pnc')"));
  assert.match(dgtBlock, /dgtHttpRequestText\('https:\/\/www\.dgtbusan\.com\/DGT\/esvc\/vessel\/berthScheduleT'\)/);
  assert.match(dgtBlock, /dgtHttpRequestText\('https:\/\/www\.dgtbusan\.com\/DGT\/esvc\/vessel\/vesselSchedule'/);
  assert.doesNotMatch(dgtBlock, /await httpRequestText\(/);
  assert.match(serverSource, /export function setRawHttpTextFetcher/);
  assert.match(serverSource, /if \(!fetcher\) return httpRequestText\(urlStr, options\);/);
});

test('Workers 진입점이 raw 소켓 요청기를 등록한다', () => {
  assert.match(workerSource, /import \{ rawHttpText \} from '\.\/cf\/http-socket\.js';/);
  assert.match(workerSource, /setRawHttpTextFetcher\(rawHttpText\)/);
  const socketSource = readFileSync(new URL('../worker/cf/http-socket.ts', import.meta.url), 'utf8');
  assert.match(socketSource, /import \{ connect \} from 'cloudflare:sockets';/);
  assert.match(socketSource, /secureTransport: 'starttls'/);
  assert.match(socketSource, /Connection: 'close'/);
});
