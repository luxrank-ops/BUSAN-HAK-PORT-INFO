/**
 * JSONC(주석이 있는 JSON) 파서 — 설정 파일 전용 공용 모듈
 *
 * 배경
 *   2026-11-30: 일일 기능 점검이 wrangler.jsonc 를 정규식(슬래시-별 ~ 별-슬래시)로
 *   주석 제거하다가, 문자열 안의 와일드카드 경로("/api/별표") 부터 5분 간격 크론
 *   표기 사이를 블록 주석으로 오인해 설정을 통째로 지웠습니다
 *   (점검 FAIL · Actions 후속 단계 건너뜀).
 *   정규식은 문자열과 주석을 구분하지 못하므로, 문자열 상태를 추적하는 스캐너로 처리합니다.
 *
 * 사용처
 *   - scripts/daily-inspection.mjs  (배포 설정 점검)
 *   - scripts/workers-cron.test.mjs (크론 회귀 테스트)
 *   - scripts/daily-inspection.test.mjs (회귀 방지 테스트)
 *
 * 한계: 주석과 뒤따르는 쉼표(trailing comma)는 처리하지 않습니다(현 저장소 설정 파일 기준).
 */

/**
 * 문자열 안을 제외하고 줄 주석(슬래시 2개)과 블록 주석(슬래시-별 … 별-슬래시)을 지웁니다.
 * @param {string} text JSONC 원문
 * @returns {string} 주석이 제거된 JSON 원문
 */
export function stripJsoncComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * JSONC 문자열을 객체로 파싱합니다.
 * @param {string} text JSONC 원문
 * @returns {unknown} 파싱 결과
 */
export function parseJsonc(text) {
  return JSON.parse(stripJsoncComments(text));
}
