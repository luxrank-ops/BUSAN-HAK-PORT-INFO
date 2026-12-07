## 변경 요약
<!-- 무엇을 왜 바꿨는지 2~3줄 -->

## 체크리스트 (main 머지 = 실배포)
- [ ] Draft PR 로 올리고, CI(코드 품질 검사 · 규칙 테스트) 초록불 확인
- [ ] `public/index.html` · `public/service-worker.js` 의 `?v=` / `CACHE_VERSION` 을 올렸다 (프런트 변경 시)
- [ ] 로컬 `npm run check` 통과
- [ ] `firestore.rules` 를 바꿨다면: 규칙 에뮬레이터 테스트 추가 + 배포 순서(API 먼저 → 규칙 나중) 확인
- [ ] 비밀값(키·비밀번호·토큰)이 코드·로그·PR 본문에 없다
- [ ] 데이터 삭제·마이그레이션이 있으면 백업 위치와 되돌리기 방법을 적었다

## 배포 후 확인
- [ ] `/api/health` → `status: healthy`
- [ ] 주요 화면(홈·근무일지·방문자 배지) 정상
