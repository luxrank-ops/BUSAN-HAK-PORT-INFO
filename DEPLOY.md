# 배포 절차 (학포트)

**main 브랜치에 푸시/머지되는 순간 Cloudflare Workers(운영)·Vercel 이 자동 배포됩니다.**
그래서 모든 변경은 PR 로만 들어갑니다.

## 1. 작업 흐름
1. `main` 에서 새 브랜치 → 커밋 → **Draft PR**
2. CI `코드 품질 검사`(타입·검증·단위 테스트·빌드·Firestore 규칙 에뮬레이터 테스트) 통과 확인
3. 프런트 변경이면 `index.html` 의 `?v=` 와 `service-worker.js` 의 `CACHE_VERSION` 을 함께 올림
4. 리뷰 → Ready for review → **Squash merge** (머지 = 배포)
5. 배포 후 `/api/health` 가 `healthy` 인지, 화면이 정상인지 확인

## 2. Firestore 보안 규칙
- 규칙은 앱 배포와 별도입니다(`firebase deploy --only firestore:rules` 또는 승인형 워크플로).
- **클라이언트 쓰기를 막는 규칙은 서버 API 가 먼저 배포된 뒤에 배포**합니다.
  (예: 방문 통계 서버 집계 — 앱/API 머지·배포 → 실제 집계 확인 → 규칙 배포)

## 3. 권장 GitHub 설정 (Settings → Branches → Branch protection rules → `main`)
- Require a pull request before merging (승인 1명 이상, 혼자면 승인 0 + PR 필수)
- Require status checks to pass: `빌드 및 검증`
- Require branches to be up to date before merging
- Do not allow force pushes / deletions
- (선택) Require linear history

## 4. 모니터링 · 백업
- `/api/health`: Firestore `system_status/automation` 에 남은 크론 마지막 실행 기록으로 판단
  (메모리 값은 서버리스에서 매번 초기화되므로 참고용)
- `.github/workflows/health-check.yml`: 매시간 헬스 확인, `degraded` 면 워크플로 실패 → GitHub 알림 메일
- 백업: ① 앱 JSON 백업 `/api/cron/weekly-backup`(Cloudflare Cron, 일 00:00 UTC → GCS)
  ② 관리형 내보내기 `.github/workflows/firestore-export-weekly.yml` (시크릿 `GCP_SA_KEY_JSON`, `FIRESTORE_EXPORT_BUCKET` 필요)
- 비용: GCP 콘솔 → 결제 → 예산 및 알림에서 월 예산·50/90/100% 알림 설정 권장

## 5. 되돌리기
- 문제 PR 을 GitHub 에서 **Revert** → 새 PR 머지(=재배포)
- 규칙은 이전 `firestore.rules` 로 되돌린 PR 을 만들고 다시 배포
