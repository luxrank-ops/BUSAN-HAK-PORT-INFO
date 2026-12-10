# 📋 한진 작업 오더 (네이버 밴드 연동) — 운영 안내

작성: 2026-11-29 · **2026-12-10 밴드 약관 준수 재설계**(5분 크론·Firestore 캐시 제거)

학포트 3항업(신항) **한진(HJNC)** 영역에 `한진 작업 오더` 블럭을 둡니다.
블럭은 **관리자 비밀번호로만** 열리고, 관리자가 열람을 요청한 **그 순간** 서버가
네이버 밴드 Open API 를 1회 호출해 최근 글을 화면에 보여 줍니다.

> 왜 이렇게 바꿨나 — 밴드 개발자 약관(제7조 9항·제9조 4항)은 API 로 얻은 정보의
> **복제·저장(캐시 포함)·가공·배포·제3자 제공**을 금지합니다. 그래서 5분 백그라운드 수집과
> Firestore 캐시를 없애고, **서버가 글을 어디에도 남기지 않는** 요청 시점 조회로 바꿨습니다.
> 엔드포인트도 관리자 세션 토큰 뒤로 옮겨 일반 방문자에게는 상태조차 내려주지 않습니다(401).

## 1. 화면 동작

| 구분 | 동작 |
| --- | --- |
| 블럭 위치 | 3항업 → 한진 → `✨ 한진 식단 ✨` · `🚌 셔틀버스 시간표` 와 **같은 줄(2열)** 바로 아래 |
| 기본 상태 | `🔒 비번` — 블럭에는 "관리자 비밀번호로 열람할 수 있습니다." 만 보입니다. 이 상태에서는 서버에 아무 요청도 보내지 않습니다. |
| 잠금 해제 | 블럭을 누르고 **관리자 비밀번호**(기존 관리자 비번 또는 공통 `0346`)를 넣으면 서버가 인증 토큰을 발급합니다. |
| 조회 | 토큰이 있으면 서버가 밴드 API 를 즉시 1회 호출해 최근 20건을 돌려줍니다. `↻ 새로고침` 도 매번 새로 조회합니다(캐시 없음). |
| 새 글 표시 | 관리자 세션에서, 이 기기에서 아직 확인하지 않은 글이 있으면 블럭이 **빨갛게 반짝이고(NEW 배지)** 별도 알림 창이 한 번 뜹니다. |
| 개인별 확인 | `✅ 확인 완료`를 누르면 **그 기기에서만**(localStorage) 새 글 표시가 꺼집니다. |
| 갱신 | 작업 오더 창을 열어 둔 동안 2분마다 다시 조회합니다(창을 닫으면 서버 호출 없음). |

## 2. 서버 구성

```
GET /api/hanjin-work-orders
    Authorization: Bearer <관리자 세션 토큰>            ← 없으면 401 { ok:false, error:'admin_session_required' }
    → 밴드 Open API(GET https://openapi.band.us/v2/band/posts) 1회 호출
    → { ok, status, configured, posts[], postCount, latestPostKey, latestPostAtMs, fetchedAt, storage:'none' }
      · 저장·캐시 없음(Firestore 쓰기 0회). 응답은 Cache-Control: no-store
```

- 관리자 세션 토큰은 `/api/auth-session` (`mode:'admin'`, 관리자 비밀번호)이 발급합니다.
- 밴드 토큰이 없을 때: API 를 호출하지 않고 `status: 'waiting_for_band_credentials'`, `posts: []` 를 돌려줍니다.
- 밴드 오류일 때: `status: 'error'` + `error`(예: `band_api_result_1003`). 보존할 캐시가 없으므로 다음 열람에서 다시 조회합니다.
- **크론 없음**: `wrangler.jsonc` 의 5분 크론은 제거했고, 매시간 선박 스케줄 감시(`5 * * * *`)를 되돌렸습니다.

## 3. 밴드 토큰 등록 (운영자 1회 작업)

`BAND_ACCESS_TOKEN` · `BAND_KEY` 가 없어도 앱은 죽지 않고, 관리자 화면에
`밴드 연동 준비 중입니다.` 만 표시합니다. 토큰을 넣는 순간부터 열람 시 조회가 됩니다.

```bash
# 1) 밴드 개발자센터에서 앱 등록 → Client ID / Secret 발급 (심사 승인 후)
#    https://developers.band.us
# 2) 서비스 상세 → '밴드 계정 연동'으로 사용자 액세스 토큰 발급
# 3) 밴드 ID(band_key) 확인 — 밴드 글 URL 이나 API 응답의 band_key 값
# 4) Cloudflare Worker 시크릿 등록
cd <저장소>
npx wrangler secret put BAND_ACCESS_TOKEN
npx wrangler secret put BAND_KEY
```

- Vercel 을 함께 쓴다면 같은 이름의 환경변수를 Vercel 프로젝트에도 등록합니다.
- 토큰·밴드 키는 **저장소에 절대 커밋하지 않습니다**(시크릿/환경변수 전용).

## 4. 수동 확인

```bash
# 관리자 세션 토큰 발급(관리자 비밀번호 필요)
curl -s -X POST https://busan-hak-port-info.luxrank.workers.dev/api/auth-session \
  -H "Content-Type: application/json" -d '{"mode":"admin","password":"<관리자 비밀번호>"}'

# 즉시 조회 (토큰 필요, 저장 없음)
curl -H "Authorization: Bearer <token>" \
  https://busan-hak-port-info.luxrank.workers.dev/api/hanjin-work-orders
```

정상 응답 예:

```json
{ "ok": true, "status": "ok", "configured": true, "postCount": 3,
  "latestPostKey": "AABh...", "latestPostAtMs": 1764711000000,
  "fetchedAt": "2026-12-10T01:30:00.000Z", "storage": "none",
  "posts": [ { "key": "AABh...", "content": "A선석 08:00 4명", "author": "조장", "createdAtMs": 1764711000000 } ] }
```

토큰이 없을 때:

```json
{ "ok": true, "status": "waiting_for_band_credentials", "configured": false,
  "skipped": "band_access_token_not_configured", "posts": [], "storage": "none" }
```

관리자 인증 없이 호출하면 `401 {"ok":false,"error":"admin_session_required"}` 입니다.

## 5. 자주 나는 오류

| 응답/상태 | 뜻 | 조치 |
| --- | --- | --- |
| `band_api_result_1003` | 밴드 API 호출 간격 제한 | 열람·새로고침을 잠시 줄입니다(캐시가 없어 매 요청이 실제 호출입니다). |
| `band_api_result_1004` | 토큰 만료/무효 | 밴드 액세스 토큰을 다시 발급해 시크릿을 갱신합니다. |
| `admin_session_required` | 관리자 인증 없음/만료 | 비밀번호를 다시 입력해 토큰을 발급합니다(만료 시 자동 안내). |
| 블럭에 `밴드 연동 준비 중` | 서버에 밴드 토큰 없음 | 위 3번 시크릿 등록을 진행합니다. |

## 6. 관련 코드

- 화면: `public/js/app.js` (`한진 작업 오더` 섹션), `public/index.html` (`hanjin-quick-pair`·`hanjinOrderBlock`·모달), `public/css/app.css`
- 서버: `server.ts` (`fetchHanjinBandPostsOnce`·`/api/hanjin-work-orders`)
- 크론: `worker/index.ts`, `wrangler.jsonc` (5분 수집 크론 없음)
- 테스트: `scripts/hanjin-work-orders.test.mjs`, `scripts/workers-cron.test.mjs`
