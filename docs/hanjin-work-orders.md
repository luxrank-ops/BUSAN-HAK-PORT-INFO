# 📋 한진 작업 오더 (네이버 밴드 연동) — 운영 안내

작성: 2026-11-29 · 운영자 요청으로 추가

학포트 3항업(신항) **한진(HJNC)** 영역에 `한진 작업 오더` 블럭을 추가했습니다.
밴드에 올라온 작업 오더 글을 서버(Cloudflare Workers 크론)가 **10분마다** 가져와 앱에 보여 주고,
새 글이 있으면 블럭이 반짝이며 별도 알림 창이 뜹니다.

## 1. 화면 동작

| 구분 | 동작 |
| --- | --- |
| 블럭 위치 | 3항업 → 한진 → `✨ 한진 식단 ✨` · `🚌 셔틀버스 시간표` 와 **같은 줄(2열)** 바로 아래 |
| 잠금 | 블럭을 누르면 **관리자 비밀번호** 입력창이 뜹니다. 기존 관리자 비밀번호 또는 공통 비밀번호가 통과합니다. |
| 본문 보호 | 블럭의 상태(최신 글 시각·NEW 여부)만 공개하고, **글 본문은 관리자 인증을 받은 기기에서만** 내려받습니다. |
| 새 글 표시 | 아직 이 기기에서 확인하지 않은 글이 있으면 블럭이 **빨갛게 반짝이고(NEW 배지)** 별도 알림 창이 한 번 뜹니다. |
| 개인별 확인 | 알림 창의 `확인` 또는 목록의 `✅ 확인 완료`를 누르면 **그 기기에서만**(localStorage) 새 글 표시가 꺼집니다. 다른 사람 기기에는 그대로 남습니다. |
| 갱신 | 화면을 열어 둔 동안 5분마다, 그리고 앱으로 돌아올 때마다 상태를 다시 확인합니다. |

> 알림 창은 긴급 공지·식단 등 다른 창이 떠 있을 때는 방해하지 않고 다음 확인 때 띄웁니다.

## 2. 서버 구성

```
GET /api/cron/hanjin-work-orders                (CRON_SECRET 또는 관리자 세션 토큰)
   → 밴드 Open API(GET https://openapi.band.us/v2/band/posts) 호출
   → Firestore hanjin_work_orders/latest 에 최근 20건 캐시(본문 1,500자까지)

GET /api/hanjin-work-orders                     (공개)
   → { configured, status, latestPostKey, latestPostAtMs, postCount, updatedAt }
     ※ 본문(posts)은 내려주지 않습니다.

GET /api/hanjin-work-orders?view=posts          (관리자 세션 토큰 필요, 없으면 401)
   → 위 정보 + posts[]
```

- 크론: `wrangler.jsonc` 의 `*/10 * * * *` → `worker/index.ts` 가 위 엔드포인트로 매핑합니다.
  - Cloudflare Free 플랜은 계정당 크론 5개까지여서, 기존 매시간 선박 스케줄 감시(`5 * * * *`)를
    이 10분 크론에 합쳤습니다. **정각(:00 UTC)** 실행에서는 선박 스케줄 감시도 함께 돕니다.
- 캐시 문서: `hanjin_work_orders/latest`
  - `settings` 가 아닌 별도 컬렉션이라 **Firestore 규칙의 기본 거부**가 적용됩니다.
    화면(클라이언트 SDK)은 이 문서를 직접 읽을 수 없고 **서버 Admin SDK 만** 읽고 씁니다.
    → 글 본문은 관리자 인증을 거친 `/api/hanjin-work-orders?view=posts` 로만 나갑니다.

## 3. 밴드 토큰 등록 (운영자 1회 작업)

`BAND_ACCESS_TOKEN` · `BAND_KEY` 가 없어도 앱과 크론은 죽지 않고, 블럭에
`밴드 연동 준비 중입니다.` 만 표시합니다. 토큰을 넣는 순간부터 자동으로 수집이 시작됩니다.

```bash
# 1) 밴드 개발자센터에서 앱 등록 → Client ID / Secret 발급
#    https://developers.band.us
# 2) 사용자 액세스 토큰 발급 (OAuth 2.0, scope: band:read 권한이 있는 토큰)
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
# 즉시 한 번 수집 (CRON_SECRET 또는 관리자 세션 토큰 필요)
curl -H "Authorization: Bearer $CRON_SECRET" \
  https://busan-hak-port-info.luxrank.workers.dev/api/cron/hanjin-work-orders

# 현재 상태(공개)
curl https://busan-hak-port-info.luxrank.workers.dev/api/hanjin-work-orders
```

정상 응답 예:

```json
{ "ok": true, "status": "ok", "configured": true, "postCount": 3,
  "latestPostKey": "AABh...", "newPosts": 1, "updatedAt": "2026-11-29T01:20:00.000Z" }
```

토큰이 없을 때:

```json
{ "ok": true, "status": "waiting_for_band_credentials", "configured": false,
  "skipped": "band_access_token_not_configured" }
```

## 5. 자주 나는 오류

| 응답/상태 | 뜻 | 조치 |
| --- | --- | --- |
| `band_api_result_1003` | 밴드 API 호출 간격 제한 | 크론 주기(10분)를 유지하고 수동 호출을 줄입니다. |
| `band_api_result_1004` | 토큰 만료/무효 | 밴드 액세스 토큰을 다시 발급해 시크릿을 갱신합니다. |
| `firestore_unavailable` | 서버 자격증명 미설정 | `FIREBASE_SERVICE_ACCOUNT_KEY` 등 서버 설정을 확인합니다. |
| 블럭에 `밴드 글을 불러오지 못했습니다` | 위 오류가 캐시에 기록됨 | `/api/hanjin-work-orders` 의 `lastError` 를 확인합니다. |

## 6. 관련 코드

- 화면: `public/js/app.js` (`한진 작업 오더` 섹션), `public/index.html` (`hanjin-quick-pair`·`hanjinOrderBlock`·모달), `public/css/app.css`
- 서버: `server.ts` (`runHanjinWorkOrderSync`·`/api/hanjin-work-orders`·`/api/cron/hanjin-work-orders`)
- 크론: `worker/index.ts`, `wrangler.jsonc`
- 테스트: `scripts/hanjin-work-orders.test.mjs`
