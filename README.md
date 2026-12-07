# BUSAN HAK PORT INFO (BUSAN-HAK-PORT-INFO)

부산학 라이싱 작업 가이드(학포트) — 부산항 신항·북항 현장 근로자를 위한 스마트 작업 플랫폼 (v2027 에디션)입니다.

---

## 🔒 저작권 및 이용 조건 (필독)

**이 저장소는 비공개(Private) 저장소이며, 오픈소스가 아닙니다. 라이선스가 부여되지 않았습니다.**

- 저작권자: **이춘학** (문의: `luxrank@gmail.com`) · Copyright (c) 2026
- 저장소 접근은 **명시적으로 초대된 협업자에게만** 허용됩니다. 외부 fork·clone·ZIP 내보내기는 차단되어 있습니다.
- 저작권자의 **사전 서면 동의 없이** 복제·다운로드·배포·공중송신·수정·2차적 저작물 작성·상업적 이용·역분석·디컴파일을 할 수 없습니다.
- 자동화된 수단(크롤러·스크래퍼·AI 학습용 수집기)으로의 수집도 금지됩니다.
- 전체 조건은 [`LICENSE`](LICENSE) 파일에 정리되어 있습니다.
- 이미 배포된 웹사이트의 화면·스크립트도 동일하게 보호됩니다. 배포본은 `npm run build:obfuscate` 로 압축·난독화되며, 모든 산출물 상단에 저작권 배너가 자동 삽입됩니다.

## 📦 배포 파이프라인 (압축·난독화)

| 단계 | 동작 |
| --- | --- |
| 원본 | `public/` — 개발·관리용 원본 소스 (저장소에만 존재, 배포되지 않음) |
| 빌드 | `npm run build:obfuscate` → `build/public/` 생성 (JS·CSS 압축 + 지역 식별자 난독화 + 저작권 배너 삽입) |
| 검증 | 빌드가 끝나면 전역 함수 275개 보존 여부·통합 스크립트 문법을 자동 검사하고, 실패 시 배포를 중단합니다 |
| 서빙 | `server.ts` 가 `build/public/` 을 우선 제공하고, 없으면 `public/` 으로 자동 대체합니다 (빌드 실패에도 화면 유지) |
| 배포 | Vercel: `vercel.json` 이 `outputDirectory: build/public` 지정 (이 설정이 없으면 프리셋 기본값인 원본 `public/` 이 그대로 배포됩니다) + `api/[...path].ts` 서버리스 함수가 `/api/*` 처리 · Firebase Hosting: `firebase.json` 의 `predeploy` 훅이 자동 실행 |
| 배포(Cloudflare) | `main` 브랜치 푸시 → Cloudflare **Workers Builds**가 `npm run build:cf` → `npx wrangler deploy` 로 `busan-hak-port-info` Worker(`workers.dev`)를 자동 배포합니다 (루트 `/`, 빌드 캐시 사용, 미리보기 빌드는 사용하지 않음) |

원본 그대로 보고 싶을 때(로컬 개발)는 `npm run dev` 로 `public/` 을 그대로 사용하면 됩니다.

> ☁️ **Cloudflare Workers(`busan-hak-port-info.luxrank.workers.dev`)는 `main` 푸시만으로 자동 배포됩니다.**
> 2026-11-27 에 Workers Builds Git 연동(`luxrank-ops/BUSAN-HAK-PORT-INFO`, `main`)을 연결해, 수동 `wrangler deploy` 없이도 GitHub 머지만 하면 실서버가 갱신됩니다.

> ✅ **Vercel 은 이제 Node 런타임(서버리스 함수) 구성으로 배포됩니다.**
> `/api/*` 는 `api/[...path].ts`(Vercel Function)가 `server.ts` 의 Express 앱을 그대로 실행해 처리하고,
> 나머지 경로는 `build/public` 정적 산출물을 CDN 이 서빙합니다(과거처럼 index.html 로 폴백되지 않습니다).
> 스케줄 감시·DB 정리·백업 등 주기 작업 트리거와 필요한 환경변수 등록은
> 아래 **"Vercel 배포 구성 (Node 런타임 + 정적 하이브리드)"** 절과 [운영 런북](docs/운영_런북.md)을 참고하세요.

## 🔐 화면 잠금 비밀번호 (PIN) 관리

근무일지·상세 통계 화면 잠금 비밀번호는 **소스코드에 존재하지 않습니다.**

1. **서버 검증(1순위)**: 브라우저가 `POST /api/screen-unlock` 으로 PIN 을 보내면, 서버가 환경변수 `SCREEN_LOCK_PIN` 과 상수 시간 비교로 검증하고 12시간 유효 토큰을 발급합니다. IP 당 10분에 10회로 시도 횟수가 제한됩니다.
2. **오프라인 대비(2순위)**: 정적 호스팅·서버 장애 시에는 빌드 시 주입된 SHA-256 해시(`window.__SCREEN_LOCK_SHA256__`)와 비교합니다. 평문 PIN 은 번들에 없습니다.
3. **⚓ 난작업 모선 등록 잠금(비밀번호)**: 선박 등록/수정 폼의 ⚓ 난작업 모선 체크와 `#난작업`/`#난작업 모선` 태그 칩은 비밀번호 인증을 통과한 세션(또는 관리자 로그인 세션)에서만 켜고 끌 수 있습니다. 검증은 `POST /api/nan-work-unlock`(1순위, 환경변수 `NAN_WORK_REGISTER_PIN`) → 빌드 주입 해시 `window.__NAN_WORK_PIN_SHA256__`(2순위)이고, 실제 기록은 Firestore 직접 쓰기 대신 인증 토큰을 실은 `POST /api/nan-work-ship` 으로 서버가 합니다. `firestore.rules` 의 `ships` 규칙이 클라이언트의 `nanWork:true`/`#난작업` 태그 직접 쓰기를 차단하므로 폼을 우회해도 등록되지 않습니다.

| 환경변수 | 설명 |
| --- | --- |
| `SCREEN_LOCK_PIN` | 화면 잠금 비밀번호. **미설정 시 코드 내장 기본값이 쓰이므로 반드시 설정하세요.** |
| `ROSTER_FINDER_BETA_LOCK` (코드 상수) | 🔍 사진 명단(이름으로 선박 찾기) **테스트 잠금**. `public/js/roster-engine.js` 의 상수가 `true` 이면 비밀번호(화면 잠금 PIN)를 입력해야 열립니다. 전체 공개 시 `false` 로 변경 후 재배포하세요. |
| `UNLOCK_TOKEN_SECRET` | 잠금 해제 토큰 서명 키(32자 이상 권장). 미설정 시 `SCREEN_LOCK_PIN` 사용 |
| `EMERGENCY_NOTICE_PIN` | 🚨 긴급 플로팅 공지 작성 비밀번호. **지정하면 그 값만** 인정됩니다(화면 잠금 PIN 과 분리 운영). **미설정 시에는 `SCREEN_LOCK_PIN` 과 기본 관리자 PIN을 함께 인정**합니다 — 근무일지 잠금 비밀번호를 다른 값으로 바꾼 배포에서도 안내된 기본 비밀번호로 열 수 있습니다. 검증 경로는 `POST /api/emergency-unlock`(1순위) → 빌드 주입 해시 `window.__EMERGENCY_PIN_SHA256__` · `window.__SCREEN_LOCK_SHA256__` · `window.__EMERGENCY_DEFAULT_PIN_SHA256__`(2순위)입니다. |
| `NAN_WORK_REGISTER_PIN` | ⚓ 난작업 모선 등록·해제 비밀번호. **지정하면 그 값만** 인정합니다. **미설정 시에는 긴급 공지 PIN 과 같은 집합**(`EMERGENCY_NOTICE_PIN` 지정 배포는 그 값, 아니면 `SCREEN_LOCK_PIN` + 기본 9445)을 인정합니다 — 긴급 공지를 쓸 수 있는 운영자라면 난작업 모선도 등록할 수 있습니다. 관리자 공통(마스터) 비밀번호는 항상 함께 인정됩니다. 검증 경로는 `POST /api/nan-work-unlock`(1순위) → 빌드 주입 해시 `window.__NAN_WORK_PIN_SHA256__`(2순위, 지정 배포에만 주입). |

> **Vercel**: Project Settings → Environment Variables 에 등록하세요. 이제 Vercel 에서도 서버
> API(Node 런타임 함수)가 동작하므로 **서버 검증(1순위)이 운영에서 실시간으로 작동**하고,
> 오프라인 대비용 해시도 계속 빌드 시점에 HTML 에 주입됩니다. 등록 후 **Redeploy** 를 한 번 실행해야 반영됩니다.
> **Firebase Hosting** 은 여전히 순수 정적이라 서버 API 가 없습니다 — 해시 폴백(2순위)이
> 사용되므로 동일하게 GitHub Actions 시크릿에 등록하세요. `.env` 는 커밋하지 않습니다.
>
> ※ 이 화면 잠금은 **편의용 UI 게이트**입니다. 실제 데이터 접근 권한은 `firestore.rules` 의 `isAdmin()`(관리자 UID 화이트리스트)이 단독으로 통제합니다.

---

## 💡 운영자에게 바란다 (관리자 전용 피드백 게시판)

아래 "반짝이는 플로팅 블록"을 터치하면 전문 게시판이 열립니다.

| 항목 | 설명 |
| --- | --- |
| 진입 | 화면 왼쪽 아래 `✨ 📝 운영자에게 바란다` 플로팅 블록 (클릭 시 전체 화면 모달) |
| 안내 문구 | 글쓰기 전에 항상 띄워짐 — "작성하신 내용은 관리자만 확인할 수 있습니다. 업무에 필요하다고 생각되는 사항들을 알려주시면 반영하도록 하겠습니다. 앱의 개선 점 피드백 남겨주세요" |
| 작성 | 닉네임(자유 입력 · 항만용어 자동 기입) + 내용 → **미리보기** → 제출 |
| 열람 | **작성자 본인 + 관리자**만 (다른 사용자는 본인 항목조차 볼 수 없음) |
| 답글 | **관리자만** 작성 (`want_board/{itemId}/replies`) |
| 삭제 | 작성자는 본인 항목만 삭제 표시, 관리자는 물리 삭제 |
| 관리자 인증 | 서버 `ADMIN_PASSWORD` / Firestore `settings/admin` 우선 검증 (미설정 시 초기 기본값 `DEFAULT_ADMIN_PW_HASH`) — 화면 우상단 등 기존 관리 기능과 동일 |

**저장 구조와 보안 규칙**

| 경로 | 역할 |
| --- | --- |
| `want_board/{itemId}` | 한 건의 피드백 (`authorUid` · `nick` · `content` · `status`) |
| `want_board/{itemId}/replies/{replyId}` | 관리자 답글 (`isAdminReply`) |
| `want_board_mine/{uid}` | 작성자 본인의提交 목록 인덱스 (문서 ID = 작성자 UID) |

- `allow list` 는 관리자만 — 일반 사용자는 전체 목록 조회 자체를 할 수 없습니다.
- 항목 `get` 은 `authorUid == request.auth.uid` 인 작성자 또는 관리자만 통과합니다.
- 작성자의 `update` 는 `deleted` 필드만 바꿀 수 있어 내용·상태·답글 위조가 막힙니다.
- 답글 `create` 는 `isAdmin()` 전용입니다.
- 화면 코드: `public/js/want-board.js` · 마크업: `public/index.html` · 스타일: `public/css/app.css`
- 회귀 테스트: `scripts/want-board.test.mjs` (`npm test`)

### ⚠️ "제출 실패: Missing or insufficient permissions" 가 뜰 때

이 문구는 **화면 버그가 아니라 Firestore 보안 규칙이 운영 프로젝트에 배포되지 않았다는 신호**입니다.
규칙 파일(`firestore.rules`)에 `want_board` 규칙이 있어도, 실제 프로젝트에 배포되지 않으면
기본 거부(`match /{document=**} { allow read, write: if false; }`)가 적용되어 모든 저장이 차단됩니다.

> 2026-10-28 실제 원인: `isValidWantIndex()` 의 `data.items.all(item => ...)` —
> 보안 규칙 언어에는 **람다(`=>`) 문법이 없어** 규칙 전체가 컴파일 실패 → 배포 거부 →
> 운영에는 2026-10-21 자 옛 규칙이 남아 있었습니다.
> 규칙 언어도 `npm test` 의 정적 가드(`scripts/security-rules.test.mjs`)가 검사합니다.

| 확인 | 방법 |
| --- | --- |
| 마지막 규칙 배포 시각 | GitHub → Actions → **Firebase 운영 배포** 실행 이력 (성공한 마지막 실행) |
| 배포 실행 | Actions → **Firestore 규칙 자동 배포** → *Run workflow* (규칙만 배포). 전체 Firebase 배포가 꼭 필요할 때만 **Firebase 운영 배포**에서 `배포하시겠습니까?`를 **예**로 선택 |
| 배포 결과 확인 | 규칙 자동 배포 실행 결과에서 **Firestore 보안 규칙 배포** 단계가 성공인지 확인합니다. 실패하면 로그의 `Error` / `Permission denied` 내용을 확인하세요. |

> ✅ 2026-10-28 추가: **`firestore.rules` 가 main 에 올라오면 `Firestore 규칙 자동 배포` 워크플로우가 규칙만 자동 배포**합니다.
> (= 규칙 배포를 "잊는" 사고를 구조적으로 막습니다. 수동 실행도 가능)

- 배포 워크플로우는 이제 **① 보안 규칙 → ② 색인 → ③ Hosting** 순서로 따로 실행합니다.
  예전처럼 한 번에 묶어 배포하면 어느 단계에서 실패했는지 알 수 없어, 규칙이 옛 버전으로 남은 채
  새 기능만 먼저 배포되는 사고가 생깁니다(2026-10-26 실제 발생).

#### 🔑 배포가 `Permission denied to get service [firestore.googleapis.com]` (HTTP 403) 로 멈출 때

배포용 서비스 계정에 `serviceusage.services.get` 권한이 없어서, Firebase CLI 가 배포 **전에** 하는
"Firestore API 가 켜져 있나?" 확인 요청이 거부되는 상태입니다. 규칙/색인 배포가 시작조차 못 합니다.

| 방법 | 내용 |
| --- | --- |
| ✅ 자동 (코드에 반영됨) | 워크플로우의 **API 확인 캐시 주입** 단계가 CLI 의 API 확인 캐시(`~/.config/configstore/firebase-tools.json`)를 채워, 이미 켜진 API 를 매번 조회하지 않게 합니다. 그대로 다시 실행하면 됩니다. |
| 권장 (근본) | GCP 콘솔 → **IAM 및 관리자** → 시크릿 JSON 의 `client_email` 에 **Service Usage 소비자**(`roles/serviceusage.serviceUsageConsumer`) 역할 부여 |
| 긴급 (PC 에서 직접) | `npx firebase-tools@15.3.1 login` → `npx firebase-tools@15.3.1 deploy --only firestore:rules --project busan-hak-port` (본인 Google 계정 권한으로 배포, 서비스 계정 권한 문제를 우회) |

```bash
# 터미널로 역할을 부여할 때
gcloud projects add-iam-policy-binding busan-hak-port \
  --member="serviceAccount:<시크릿 JSON 의 client_email>" \
  --role="roles/serviceusage.serviceUsageConsumer"
```

- 진단 스크립트: `node scripts/deploy-preflight.mjs check --token="$TOKEN"` (무엇이 막혔는지 한국어로 안내)
- 캐시 주입만 따로: `node scripts/deploy-preflight.mjs seed-cache`
- 배포 워크플로우는 실패 시 **Actions 요약(Step summary)** 에 규칙·색인·호스팅 단계별 성공/실패 표를 남깁니다.
- 화면은 이제 같은 오류를 그대로 노출하지 않고, 원인별 안내(권한 거부·세션 만료·네트워크)로 바꿔 보여 줍니다.
- 제출은 **항목 + 내 기록 인덱스를 배치(원자적) 쓰기**로 저장하므로, 도중에 실패해도 반쪽 상태가 남지 않습니다.

---

## 프로젝트 개요

이 프로젝트는 항만 근로자들이 실무에서 자주 필요한 정보를 빠르게 확인하고, 정밀한 임금 계산 및 근무일지 정산을 한곳에서 관리할 수 있도록 구성된 스마트 웹 애플리케이션입니다.

### 🚀 v2027 주요 기능 및 오늘 업데이트 내역:
- **🚢 당일 작업 선박 최대 4척(더블·트리플·쿼드오더) 지원**: 임금계산기·근무일지에서 선박을 최대 4척까지 선택하면 선박별 입·출항 시각으로 근무시간이 각각 계산·합산되고, 선박별 임금이 `임금 1~4` 로 자동 분리 입력됩니다. `⏱️ 선박별 자동계산` 블록은 1~4번 4칸 구조이며, 평소에는 1·2번만 보이고 3~4척 선택 시 3·4번이 나타납니다(노출 블록은 항상 균등 크기, 합계 높이는 `⏳ 총 근무시간` 정사각형과 일치). 근무일지의 `임금 3·임금 4` 입력칸도 같은 규칙으로 열리며 총액·월간/연간 통계·CSV·리포트에 모두 반영됩니다.
- **🚨 긴급 플로팅 공지 (관리자 전용)**: 상단 흐르는 문구(티커)와 **별개**로, 관리자가 작성한 긴급 메시지를 모든 접속자 화면 상단에 띄웁니다. 게시 ON/OFF 와 게시 기간(시작·종료)을 지정할 수 있고 기간이 끝나면 자동으로 사라집니다(1분 주기 재평가). 표시 단계(🔴 긴급 / 🟠 주의 / 🔵 안내)를 고를 수 있으며, 접속자는 ✕ 로 접고 오른쪽 아래 🚨 버튼으로 다시 열 수 있습니다. 작성은 서버 환경변수(`EMERGENCY_NOTICE_PIN`)로 검증되는 관리자 비밀번호 인증을 통과해야만 가능하며 **평문 비밀번호는 소스에 없습니다**.
- **💡 운영자에게 바란다 (관리자 전용 피드백 게시판)**: 왼쪽 아래 "격하게 반짝이는" 플로팅 블록을 터치하면 전문 게시판(전체 화면 모달)으로 들어갑니다. 작성자는 닉네임만 입력하면 되고(항만용어 닉네임 자동 기입 + 자유 수정), 제출 전에 **미리보기**로 내용을 확인합니다. 글쓰기 전에 "작성하신 내용은 관리자만 확인할 수 있습니다 / 업무에 필요하다고 생각되는 사항들을 알려주시면 반영하도록 하겠습니다 / 앱의 개선 점 피드백 남겨주세요" 안내가 항상 띄워집니다. **열람은 작성자 본인과 관리자만** 가능하고, **답글은 관리자만** 작성할 수 있습니다(관리자 비밀번호는 서버 `ADMIN_PASSWORD` / Firestore `settings/admin` 우선 검증). 저장은 `want_board`(피드백) + `want_board/{itemId}/replies`(관리자 답글) + `want_board_mine/{uid}`(작성자 인덱스)이며, Firestore 규칙이 일반 사용자의 전체 목록 조회·타인 항목 읽기를 원천 차단합니다.
- **⭐ 내 단골 터미널 빠른 실행 바**: 1·2·3항업 9개 터미널 즐겨찾기 고정 및 스케줄·차트·현황·베이플랜·셔틀·식단 1초 실행
- **🧮 정밀 임금 계산기 & 근무일지 원클릭 전송**: 주·야간 자동 분리, 2026~2027년 공휴일 반영, `[📐 입력창 넓게 보기]` 전환 및 계산 결과 근무일지 자동 입력
- **🎯 근무일지 목표 수입 달성률 게이지 바 & 동료 자동완성 칩**: 월 목표 금액 설정, 실시간 달성률(%) 게이지, 자주 쓰는 동료 이름 원클릭 입력 칩 (선박명은 터미널별 입항·접안 선박 칩으로 입력)
- **🔄 근무일지 입력 폼 초기화 버튼**: 임금계산기와 같은 초기화 버튼을 근무일지에도 제공 — 배 이름·임금 1·2·근무자·작업 내용·현장 사진 입력을 한 번에 비우고, 내용이 있을 때는 확인창으로 실수 방지 (저장된 기록은 안전하게 유지)
- **📊 D3.js 월별 수입·근로일수 그래프 & 연간 종합 정산 보고서**: 기간·키워드 검색, 분기별 실적, 주요 선박·동료 TOP 3, 보고서 복사 및 명세서 이미지(PNG) 저장·카톡 공유 (PIN 보안 잠금)
- **🚢 선박 도감 난이도 별점(★1~5) & 장비 태그 필터 + 전체 선박 목록 뷰**: `#오토콘`, `#수동콘`, `#브릿지주의` 등 장비 태그와 `#찬구콘♡`, `#수열콘♡`, `#브라보콘`, `#월드콘`, `#닭다리콘`, `#개콘`, `#영구콘♡`, `#광명콘♡`, `#난작업`, `#ABD`, `#BD`, `#ABCD`, `#유압배`, `#마루턴버클`, `#작은브릿지`, `#엽전싱글싱글`, `#엽전페달세개`, `#엽전싱글따블`, `#전베이롱바` 등 게시글 태그 등록·필터링 및 상단 고정 헤더·줄무늬 컴팩트 전체 목록 테이블 (`#vessel-result-container`, PIN 보안 잠금), 신규 선박 등록 시 날짜·터미널별 입항 선박 원클릭 자동입력 탑재
- **⚓ 8개 터미널 실시간 선석배정 스케줄 연동 (+ BCT 현장 포털 링크)**: 근무일지 및 선박정보 신규등록 시 날짜·터미널(한진 HJNC, 동원 DGT, 고려 BNCT, PNC, HPNT, PNIT, BPTC, HBCT 8개 실시간 API 연동 + BCT 현장 안내 링크)별 입항·접안 선박 칩 조회 및 원클릭 자동입력
- **❤️ 모든 게시판 좋아요 (공통 모듈로 통합)**: 자유게시판(왁자지껄) · 선박 도감 · 공지사항 · 각 게시글의 **댓글** · 운영자 피드백의 **관리자 답글**까지 **모든 게시판 게시글에 좋아요(❤️)** 를 넣었습니다. 목록 한 줄에는 `🤍 3` 배지가, 펼친 본문에는 `❤️ 좋아요 3` 버튼이 붙고(눌렀다가 저장 중이어도 화면이 튀지 않습니다), 댓글에도 같은 버튼이 붙습니다. 저장 형태는 문서 필드 `likedBy = { [uid]: true }` 하나뿐이며(터미널 A/S 요청 게시판과 같은 규약), Firestore 규칙이 "자기 UID 키 하나만" 바꾸도록 막아 **같은 사람이 몇 번을 눌러도 개수는 1 만 늘어납니다**. 공통 로직은 `public/js/board-likes.js` 한 곳에 모여 있고(서버 규칙은 `firestore.rules` 의 `isValidLikeToggle`), 어떤 게시판이든 완전히 같은 방식으로 동작합니다.
- **🎲 스트레스 해소(왁자지껄) 항만용어 닉네임 자동 기입**: 글쓰기 폼을 열면 도선사·검수원·라싱 반장 등 항만 현장 직군 닉네임이 자동 입력되고, `🎲 새 닉네임` 버튼으로 다시 뽑기 가능. 기존처럼 직접 수정·입력도 그대로 지원 (댓글 닉네임 칸도 동일하게 자동 기입, 브라우저에 마지막 닉네임 저장)
- **🛠️ 터미널 안전 시설/장비/A.S요청 (공지사항 옆 · 현장가이드 탭)**: 반짝이는 푸른색 블럭에서 1·2·3항업 9개 터미널 중 **터미널을 골라** 현장 사진(최대 3장)과 함께 시설 불편·고장·정비 수리·A/S 내용을 남기는 익명 접수 게시판입니다. **비밀번호·닉네임 입력이 없고**, 작성자는 선택한 터미널 이름 + 마스킹(한진*** · 동원*** …)으로 자동 생성되며 글마다 랜덤 접수번호가 붙습니다. 요청 종류(시설·정비·수리·A/S)를 고르고 터미널 칩으로 해당 터미널 요청만 모아 볼 수 있으며, Firestore `terminal_as_requests` (`comments` 서브컬렉션 포함)와 Storage `terminal-as/` 에 저장되어 **모든 동료에게 실시간 공유**됩니다. 누구나 **조치 완료** 버튼으로 `조치완료` 표시를 남길 수 있고, 게시글·댓글 각각에 **좋아요(❤️)**와 **익명 댓글**을 달 수 있습니다. 작성한 글·댓글은 비밀번호 없이 본인 익명 세션(`authorUid`) 기준으로 바로 수정·삭제할 수 있고(사진 추가·교체·삭제 포함), 카드를 펼쳐 볼 때만 구독(접으면 해제)해 읽기 비용을 아낍니다. 네트워크가 닿지 않으면 이 브라우저에 임시 접수한 뒤 연결이 돌아오면 사진·댓글과 함께 자동 등록합니다(게시판과 동일한 금칙어·도배 필터 적용).
- **🛡️ 보안 강화 & 정밀 방문자 통계**: Firebase 익명 인증 자동 연결, 관리자 UID·이메일 화이트리스트 + SHA-256 단방향 해시 검증, 전 컬렉션 비밀번호 SHA-256 해시 암호화, 자정 경계(`dateKey`) 분리 및 `localStorage` 기반 일일 순 방문자(Unique)·재방문율 KPI 통계
- **📅 누적 근무일지 통합 상세보기 모달**: 근무일지 상단 배너 및 운영 통계 대시보드(`📅 누적 근무일지 기록`)에서 진입하여 전체 근로자·기간·선박·동료·메모 다중 필터 검색, 근로자·선박 TOP 5 요약, CSV(엑셀) 저장 및 분석 리포트 원클릭 복사 지원
- **📊 화면 좌측 상단 '오늘 방문자' 실시간 배지**: 상단 헤더 왼쪽에 오늘 일일 방문자(세션 기준) 수치를 `visitor_stats/daily-{dateKey}` 실시간 리스너로 즉시 표시합니다. 자정 경계 자동 전환(날짜가 바뀌면 새 날짜로 재구독) 및 탭 복귀·절전 해제 시 자동 복구를 지원하며, 배지를 터치하면 현재 집계 수치를 안내하고 관리자 인증 세션에서는 상세 통계 모달이 바로 열립니다.
- **🌬️ 부산항 실시간 기상 · 작업 안전 전광판**: 부산 신항·북항 실시간 기온·체감온도·풍속(m/s)·강수량 및 강풍 작업 통제 안내
- **🌦️ 오늘 날씨 예보 플로팅 카드**: 홈 진입 시 Open-Meteo(API 키 불필요 · CC BY 4.0)로 **부산항(북항 35.104, 129.042) 오늘 예보**를 조회해, 비(WMO 비 계열 코드 · 최대 강수확률 50% 이상 · 예상 강수량 1mm 이상) · 눈(71·73·75·77·85·86) · 안개(45·48) · 강풍(최대 풍속·돌풍 10m/s↑ 강풍 주의 · 15m/s↑ 고소 작업 통제 — 전광판 배지와 같은 기준) 중 하나라도 해당되면 화면 우하단에 카드를 띄웁니다. 여러 위험이 겹치면 통제급 강풍 > 눈 > 비 > 강풍 주의 > 안개 순으로 제목을 고르고 나머지는 상세 줄에 함께 적습니다. 강수확률·예상 강수량·풍속·돌풍·날씨 라벨과 출처를 보여 주고, `부산항 기상 전광판 →` CTA 로 기존 '날씨 및 도선 상황' 카드를 펼칩니다. 카드는 하단 내비·`운영자에게 바란다`·🚨 다시 보기 버튼 위로 띄워 겹치지 않으며, ✕ 로 닫으면 `hakport:rain-float-dismissed:<KST 날짜>` 키로 그날은 다시 뜨지 않습니다(조회 실패·8초 타임아웃 시 무표시 · 위치 권한 요청 없음 · [이식 기록](docs/hakport-weather-float.md))
- **🚢 누적 방문 10,000회 이벤트 홍보선 (플로팅)**: 앱 화면 여기저기를 떠다니는 작은 **컨테이너선**이 화면을 어슬렁거립니다 (`public/js/event-ship.js` + `public/css/event-ship.css`). 배 위에는 **🏷️ 이벤트 누적 방문 10000 회 명찰**이 매달려 흔들리며(노랑·주황 그라데이션 + 광택 + ✦ 반짝임 + 발광으로 시인성 강화), **굴뚝에서는 연기**가 피어오르고 **선미에서 축포(색종이·불꽃 조각)가 주기적으로 터집니다**(2.6초 간격 · 조각은 1.1초 뒤 DOM 회수). 배를 누르면 이벤트 요약 말풍선이 뜨고(키보드 Enter/Space · Esc 지원) `📢 공지사항에서 자세히 보기` 로 공지사항 카드를 바로 펼칩니다. 표시 여부는 **누적 방문자 수(`visitor_stats/total`)** 로 판단합니다 — **10,000회 달성 전에는 새로고침·재방문해도 계속 나타나고**(말풍선에 진행률 `누적 9,600회 / 목표 10,000회 · 96%` 표시, `이번 화면에서 숨기기` 는 저장하지 않는 임시 숨김), **10,000회에 도달하면 마지막 축포와 함께 배가 떠나며** 기기 저장(`hakport:event-ship-goal-reached:10000`)으로 이후 다시 뜨지 않습니다. 6시간마다 누적 수를 다시 확인하고, 앱이 방문을 집계하면(`hakport:visitor-count` 이벤트) 즉시 도달 여부를 반영하며, 읽기 실패 시에는 배를 지우지 않습니다. 모달·긴급 공지가 떠 있는 동안은 `overlay-guard.js` 판정으로 숨겼다가 닫히면 다시 나타나며, 탭이 백그라운드면 애니메이션을 멈추고(배터리 절약), `prefers-reduced-motion` 사용자에게는 제자리에만 표시합니다. 위치는 CSS transform 으로만 옮겨 레이아웃 재계산이 없습니다. 이벤트 본문 공지 초안은 [`이벤트_공지_누적방문_10000회.txt`](이벤트_공지_누적방문_10000회.txt) 를 공지 쓰기 화면에 붙여넣어 등록하세요.
- **🎨 전체 화면 디자인 대개편 & 야간(다크) 모드**: 항업별 맞춤 그라데이션 배너, 카드별 실시간 데이터 건수 요약, 달력 '오늘' 배지 및 만 원 단위 수입 요약 칩
- **운영관리자**: 이춘학 (문의: `luxrank@gmail.com` / `010-2846-8906`)

## 배포 상태

공개 URL:

| 구분 | URL | 배포 방식 | 상태 (2026-10-06 기준) |
| --- | --- | --- | --- |
| **운영 (1차)** | https://busan-hak-port-info.vercel.app | Vercel — GitHub `main` 브랜치 머지 시 **자동 프로덕션 배포** (정적 `build/public` + Node 런타임 함수 `/api/*`) | ✅ 최신(v2027) 서비스 중. 현장 사용자 기준 운영 주소 |
| 레거시 (보조) | https://busan-hak-port.web.app | Firebase Hosting — 승인형 GitHub Actions 워크플로 | ⚠️ v2026 구버전 게시 중. 원본 프로젝트 배포 키 미등록으로 갱신 중단 (아래 "승인형 Firebase 배포" 참고) |

> ⚠️ **데이터 저장소 유의**: 호스팅 위치와 무관하게 앱의 모든 Firestore·Storage 데이터(공지사항·공지 이미지, 근무일지, 게시판, 선박정보, 방문 통계)는 Firebase 프로젝트 **`busan-hak-port`**(프로젝트 번호 `616469111502`)에 저장됩니다. 이 프로젝트는 운영 데이터의 심장이므로 **삭제·보관 정지하면 안 됩니다.** 프로젝트 접근이 안 되는 계정(luxrank75@gmail.com 등)에서는 보이지 않을 수 있으며, 원본 소유 Google 계정에서의 접근 복구가 선행되어야 합니다.

## ☁️ Vercel 배포 구성 (Node 런타임 + 정적 하이브리드)

운영 사이트는 **정적 자산 + 서버리스 Node 함수** 조합으로 배포됩니다.

| 경로 | 처리 주체 |
| --- | --- |
| `/api/*` (단일 세그먼트) | `api/[...path].ts` (Vercel Function · Node 런타임) → `server.ts` 의 Express 앱에 위임. 인천 리전(`icn1`)에서 실행되어 국내 터미널 사이트 수집 지연이 짧습니다 |
| `/api/cron/*` (2세그먼트) | `api/cron/{schedule-watch,daily-cleanup,weekly-backup,weekly-self-check}.ts` **개별 함수 파일** (아래 "Vercel 라우팅 제약" 참고) |
| 그 외 모든 경로 | Vercel CDN 이 `build/public`(압축·난독화 산출물)을 정적 서빙. 파일이 없는 경로는 `index.html` 로 폴백(SPA rewrite). 캐시·보안 헤더는 `vercel.json` `headers` 가 `firebase.json` 과 동일 정책으로 적용 |

Vercel 에서 동작하는 서버 API(로컬 `npm run dev` 와 동일한 코드입니다):

- `GET /api/health` — 서버·터미널 헬스체크. `platform: "vercel-serverless"` 이면 Vercel 함수가 살아 있다는 뜻입니다
- `GET /api/config` — Web Push VAPID 키 등 공개 설정
- `POST /api/screen-unlock` — 화면 잠금 PIN 서버 검증(1순위). `trust proxy` 설정으로 **실제 클라이언트 IP 기준** 속도 제한(IP당 10분 10회)이 동작합니다
- `POST /api/emergency-unlock` — 🚨 긴급 플로팅 공지 작성 PIN 서버 검증(1순위). 화면 잠금과 **별도 시도 횟수 버킷**을 사용해, 근무일지 잠금 실패가 긴급 공지 인증을 막지 않습니다
- `GET /api/hjnc-schedule` · `GET /api/terminal-schedule` — 8개 터미널(`HJNC`·`BNCT`·`DGT`·`PNC`·`HPNT`·`PNIT`·`BPTC`·`HBCT`) 실시간 선석 스케줄(메모리 캐시 → Firestore 캐시 stale-while-revalidate 폴백)
- `GET /api/cron/*` — 주기 작업 트리거(아래 참고, `CRON_SECRET` 인증 필수)

### ⚠️ Vercel 라우팅 제약 — 2세그먼트 경로는 개별 함수 파일이 필요합니다

`api/[...path].ts` catch-all 은 **단일 세그먼트** 경로(`/api/health`, `/api/config`, …)에만 매칭됩니다.
2세그먼트 이상 경로(`/api/cron/schedule-watch` 등)는 함수에 도달하지 못하고 **Vercel 플랫폼 라우터가
404(NOT_FOUND)** 를 반환합니다. 즉 `api/` 디렉터리에 파일이 있어도 매칭되지 않는 경로가 생깁니다.

| 증상 | 의미 | 조치 |
| --- | --- | --- |
| **404 + Vercel `NOT_FOUND` HTML 페이지** | 함수가 호출되지 않음(라우팅 실패). 비밀번호 문제 아님 | 경로를 개별 함수 파일로 노출 |
| **401 + `{"ok":false,"error":"unauthorized"}`** | 함수 정상 호출, `CRON_SECRET` 값 불일치 | Vercel·GitHub 양쪽 시크릿 값 일치 |
| **503 + `{"ok":false,"error":"cron_secret_not_configured"}`** | Vercel 에 `CRON_SECRET` 미등록 | 환경변수 등록 후 Redeploy |

따라서 주기 작업 경로는 `api/cron/<task>.ts` **개별 함수 파일**로 노출하고(`server.ts` 의 Express 앱을 그대로
위임), 단일 세그먼트 별칭 경로(`/api/cron-schedule-watch` 등)도 함께 등록해 어느 한쪽 라우팅에도 의존하지
않도록 했습니다. 두 경로 모두 동일한 핸들러·인증(`CRON_SECRET`)을 사용합니다.

같은 이유로 **잠금 해제 경로도 개별 함수 파일**로 노출합니다.

- `api/screen-unlock.ts` → `POST /api/screen-unlock`
- `api/emergency-unlock.ts` → `POST /api/emergency-unlock`

이 파일이 없으면 Vercel 이 404(`NOT_FOUND`)를 반환해, 화면에서 올바른 비밀번호를 입력해도
서버 검증이 실행되지 않습니다(증상: "긴급 공지 비밀번호 인증이 안 됨"). 브라우저는 이때
빌드 주입 해시(2순위)로 자동 대체 검증합니다.

### 주기 작업 (스케줄 감시 · DB 정리 · 백업)

서버리스는 응답 후 프로세스가 동결되어 `node-cron` 타이머가 발화하지 않습니다. 상시 프로세스 서버(로컬·셀프호스팅)에서는 기존처럼 `node-cron` 이 돌고, **Vercel 에서는 외부 스케줄러가 `/api/cron/*` 엔드포인트를 호출**해 동일한 작업을 실행합니다. 모든 크론 엔드포인트는 `Authorization: Bearer <CRON_SECRET>` 헤더를 요구합니다(시크릿 미등록 503, 불일치 401 — 익명 트리거 불가).

| 작업 | 엔드포인트 | 트리거 | 주기 |
| --- | --- | --- | --- |
| 선박 스케줄 변경 감지 + FCM 푸시 + 출항시간이 지난 일정 변경 알림 삭제 | `/api/cron/schedule-watch` | GitHub Actions `cron-schedule-watch.yml` | 매시간 5분 (UTC) |
| DB 자가 정리(30일 캐시·14일 읽은 알림 TTL·출항 경과 알림) | `/api/cron/daily-cleanup` | Vercel Cron (`vercel.json` crons) | 매일 03:00 (UTC) |
| 주간 Firestore 핵심 컬렉션 백업 (`work_logs`, `ships`, `posts`) | `/api/cron/weekly-backup` | Vercel Cron (`vercel.json` crons) | 매주 일요일 00:00 (UTC) · GCS 업로드 성공 시만 성공 |
| **일일 기능 점검 + 보고서 메일** | **`/api/cron/daily-inspection`** | **Cloudflare Cron Triggers (`wrangler.jsonc` triggers.crons) 단독** | **매일 19:00 (UTC) = 04:00 (KST)** |
| **주간 자가 점검 · 자가 복구** | **`/api/cron/weekly-self-check`** | **Vercel Cron + GitHub Actions `weekly-self-check.yml` + node-cron** | **매주 월요일 05:00 (KST)** |

> **출항시간 경과 알림 삭제** — 선박 일정 변경 알림(출항·접안·선석·취소)은 해당 선박의 출항시간이 지나면
> 알림 센터에서 사라집니다. 화면은 출항시간이 지난 순간 바로 숨기고(`public/js/notifications.js`),
> 서버는 매시간 스케줄 감시와 매일 DB 정리에서 Firestore 문서를 실제로 삭제합니다(`server.ts`).
> 안전·운영 공지·운영 알림처럼 출항과 무관한 알림은 그대로 유지됩니다.

> **왜 스케줄 감시만 GitHub Actions 인가** — 운영 Vercel 프로젝트는 **Hobby(무료) 플랜**이라
> `vercel.json` crons 에 1일 1회 초과 빈도(`0 * * * *` 등)를 등록하면 **배포가 실패**합니다
> ("Hobby accounts are limited to daily cron jobs"). Pro 플랜으로 이전한다면
> `vercel.json` crons 에 `{ "path": "/api/cron/schedule-watch", "schedule": "0 * * * *" }` 를
> 추가하고 이 워크플로를 삭제하면 됩니다.

**환경변수 등록 (1회 필요)**

1. **Vercel** Project Settings → Environment Variables: `SCREEN_LOCK_PIN`, `UNLOCK_TOKEN_SECRET`, `FIREBASE_SERVICE_ACCOUNT_KEY`(Base64), `VAPID_KEY`, `CRON_SECRET`(권장: `openssl rand -hex 32`), `FIRESTORE_BACKUP_BUCKET`(비공개 GCS 버킷 이름) — 백업 버킷 IAM 설정 후 등록하고 **Redeploy**
2. **GitHub** Settings → Secrets and variables → Actions: `CRON_SECRET` — Vercel 과 **동일한 값** (매시간 트리거 인증용). 미등록 시 매시간 워크플로가 실패 알림을 띄웁니다

`CRON_SECRET`·`FIREBASE_SERVICE_ACCOUNT_KEY` 가 없어도 사이트와 화면 잠금(빌드 해시 폴백)은 동작하지만, 스케줄 API 의 Firestore 폴백·FCM 알림·주기 작업은 동작하지 않습니다.

### 일일 점검 보고서 메일 (매일 04:00 KST)

기능 점검(`/api/cron/daily-inspection`)이 끝나면 생성된 보고서를 **메일로 자동 발송**합니다.

1. `authorizeCronRequest()` — `CRON_SECRET` 인증
2. `runDailyInspection()` — 점검 + 마크다운/JSON 보고서 생성
3. `deliverDailyInspectionEmail()` — 보고서 발송 (`scripts/daily-report-mailer.mjs`)
4. 응답의 `email` 필드로 결과 기록 (`sent` / `skipped` / `failed`)

| 항목 | 내용 |
| --- | --- |
| 수신 | `REPORT_EMAIL_TO` (기본 `luxrank@gmail.com`, 쉼표로 복수 지정) |
| 첨부 | `daily-inspection-YYYY-MM-DD.md`(전체 상세) · `.json`(기계 판독용) |
| 발송 조건 | `REPORT_EMAIL_MODE=always`(매일, 기본) / `alert`(WARN·FAIL 있을 때만) |
| 전송 방식 | 환경변수 **자동 감지** — ① `RESEND_API_KEY` → ② `GOOGLE_CLIENT_ID`+`SECRET`+`REFRESH_TOKEN`(Gmail API) → ③ `SMTP_HOST`(+`SMTP_USER`/`SMTP_PASS`, nodemailer) |

- **자격증명이 없으면 조용히 건너뜁니다**(`email.status: "skipped"`) — 점검 자체와 크론 응답(`ok: true`)은 그대로 유지됩니다.
- 발송이 실패해도 점검 결과·HTTP 응답은 정상이며, `email.error` 와 `/api/inspection-report` 의 `email` 필드로 확인할 수 있습니다.
- GitHub Actions(`scripts/daily-inspection.mjs`)는 Cloudflare 크론과 같은 시각에 실행되므로 **기본적으로 발송하지 않습니다.** Cloudflare 크론을 못 쓰면 저장소 variables 에 `REPORT_EMAIL_ON_CLI=1` 을 두세요(중복 수신 주의).
- **메일은 하루 1통**: 일일 점검 크론은 Cloudflare Cron Triggers 에만 등록합니다. `vercel.json` crons 에 같은 경로를 되살리면 04:00·04:01 에 같은 보고서가 2통 발송됩니다.
- 환경변수별 상세 설정 방법은 [`.env.example`](.env.example) 의 **"9. 일일 점검 보고서 메일"** 절을 참고하세요.

### 🛠️ 주간 자가 점검 · 자가 복구 (매주 월요일 05:00 KST)

앱이 **일주일에 한 번 스스로를 점검하고, 받아오는 데이터의 변화를 감지해 능동적으로 대응하며,
발견한 오류를 자동으로 복구한 뒤 결과를 메일로 보고**하는 자동화입니다.

```
probe(수집) → drift(기준선 대비 변화 판정) → repair(자동 복구) → recheck(재검증) → report(메일·Git 커밋)
```

| 단계 | 내용 |
| --- | --- |
| **1. 기능 점검** | 필수 파일·JSON 문법·크론/워크플로 등록·배포 사이트 헬스(`/`, `/api/health`, `/api/inspection-report`)·Firestore 표본 정합성·런타임 설정(Admin, `CRON_SECRET`, PIN, 메일 자격증명) |
| **2. 데이터 변화 감지** | 8개 터미널(HJNC·BNCT·DGT·PNC·HPNT·PNIT·BPTC·HBCT) 스케줄을 **실제로 수집**해 이번 주 수집량·핵심 필드(`VSL_NM`·`ETB`·`ATD`) 채움률을 지난 주 기준선과 비교. 수집량이 기준선의 50% 미만이면 WARN, 15% 미만·0척이면 FAIL, 필드 채움률이 절반 이하로 떨어지면(파서 셀렉터 변경 의심) FAIL. 새 필드 등장은 INFO 로 기록해 스키마 확장을 추적합니다 |
| **3. 자동 복구** | ① 격리 상태 초기화 → ② 백오프 재수집(기본 2회) → ③ 스케줄 캐시 재구축 / 지연된 TTL 정리 즉시 실행 / 유실된 보고서 복원 / 기준선 재생성. **복구 후 반드시 재수집으로 개선 여부를 검증**하고, 검증되지 않은 "복구 성공"은 인정하지 않습니다 |
| **4. 에스컬레이션** | 자동 복구로 해결되지 않은 FAIL 은 GitHub 이슈로 생성해 사람에게 인계합니다(`GITHUB_TOKEN`+`GITHUB_REPOSITORY` 설정 시) |
| **5. 보고서** | 마크다운 상세 + JSON 요약을 생성해 `reports/self-check/`·`docs/inspections/` 에 저장/커밋합니다 |
| **6. 메일 (마지막)** | **모든 작업이 끝난 뒤** 마지막 단계에서 보고서를 메일 발송합니다 — 수신 `SELF_CHECK_EMAIL_TO` → `REPORT_EMAIL_TO` → 기본 `luxrank@gmail.com`. 메일 본문·첨부에는 1~6단계 진행 타임라인과 총 소요 시간이 함께 기록됩니다 |

**안전 원칙** — 자동 복구는 **캐시·상태·파생 보고서로 한정**됩니다. 근무일지·게시글·선박정보 같은
사용자 원본 데이터는 **읽기만** 하며 절대 수정·삭제하지 않습니다. 모든 복구 동작은 보고서에
실행 내역·소요 시간·재검증 결과로 남아 감사 가능합니다.

| 실행 주체 | 트리거 | 역할 |
| --- | --- | --- |
| Vercel Cron | `vercel.json` → 일요일 20:00 UTC (= 월요일 05:00 KST) | 서버 런타임 점검 + **서버 측 복구**(캐시·상태·정리) + 메일 발송 |
| GitHub Actions | `.github/workflows/weekly-self-check.yml` | 저장소·배포 사이트·실데이터 점검 + **보고서·기준선 Git 커밋**(영구 보존) + 아티팩트 |
| node-cron | 상시 서버 `0 5 * * 1` (Asia/Seoul) | 셀프호스팅 환경에서 위와 동일한 파이프라인 실행 |

> 📬 **메일 발송 시점** — 점검·자동 복구·재검증·기준선 저장·보고서 생성(**그리고 GitHub Actions 의 보고서 커밋**)이
> **모두 끝난 뒤** 마지막 단계에서 발송합니다. 그래서 첨부된 보고서의 타임라인은 실제 작업 종료 상태를 그대로 보여주고,
> 같은 ISO 주차에는 **1통만** 도착합니다(이미 보낸 주에는 자동 건너뜀, `--force-email` 로 재발송).

| 엔드포인트 | 설명 |
| --- | --- |
| `GET /api/cron/weekly-self-check` | 주간 점검 실행 (`CRON_SECRET` 인증). `?email=0` 메일 생략, `?forceEmail=1` 주간 중복방지 무시 |
| `GET /api/self-check-report` | 최신 점검 요약(공개, 민감 정보 제외) · 복구 내역 · 데이터 변화 · 메일 상태 |

```bash
# 수동 실행 (로컬/서버) — 점검 → 복구 → 보고서 → "작업 종료 후" 메일
npm run selfcheck                        # 점검 + 보고서 저장 + 메일 발송(기본 ON)
npm run selfcheck -- --offline            # 네트워크 점검 생략(저장소·자동화 등록만 확인)
npm run selfcheck -- --no-email           # 메일만 생략
npm run selfcheck -- --force-email        # 이번 주에 이미 보냈어도 재발송
npm run selfcheck -- --email-only         # 직전 보고서(latest)만 메일 발송 (Actions 마지막 단계용)
```

- 보고서 위치: `reports/self-check/weekly-self-check-YYYY-MM-DD.md|json`, `reports/self-check/latest.md`, `docs/inspections/weekly-YYYY-MM-DD.md`
- 메일은 **같은 ISO 주차에 1통만** 발송됩니다. 서버는 `system_self_check/state`(Firestore) 마커를, CLI/Actions 는 저장소 기준선 파일과 공개 API(`/api/self-check-report` 의 `email.week`)를 확인해 중복을 막습니다.
- GitHub Actions 순서: `점검(--no-email)` → `보고서 Git 커밋` → **`메일 발송(--email-only)`** → 아티팩트 업로드. 즉 저장소 기록까지 끝난 뒤에 메일이 나갑니다. `SELF_CHECK_EMAIL_ON_CLI=0` 으로 Actions 발송만 끌 수 있습니다.
- 데이터 변화 임계값은 `SELF_CHECK_DRIFT_WARN_RATIO`(기본 0.5) · `SELF_CHECK_DRIFT_FAIL_RATIO`(기본 0.15) 로 조정합니다.
> ⚠️ **메일을 실제로 받으려면 전송 자격증명이 필요합니다.** 일일 점검과 **같은 설정**을 그대로 쓰므로,
> Vercel 프로젝트 환경변수에 `RESEND_API_KEY`(+`REPORT_EMAIL_FROM`) · `GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN` ·
> `SMTP_HOST`(+`SMTP_USER`/`SMTP_PASS`) 중 **하나**만 등록하면 됩니다. 미등록이면 점검은 정상 수행되지만
> 메일은 `skipped` 로 기록됩니다(보고서는 Git 커밋·`/api/self-check-report` 에서 확인 가능).
> 등록 후 **Redeploy** 한 번 필요합니다.
>
> ⏱️ Vercel Hobby 플랜은 크론 실행 시각이 **±1시간 오차**로 트리거됩니다(05:00~05:59 KST 사이).
> 정확한 시각이 필요하면 GitHub Actions 워크플로(정시 실행)나 상시 서버(node-cron)를 사용하세요.

- 전체 환경변수 설명은 [`.env.example`](.env.example) 의 **"10. 주간 자가 점검 · 자가 복구"** 절을 참고하세요.
- 판정 엔진은 `scripts/weekly-self-check.mjs` 하나이며, 서버·CLI 가 같은 기준을 씁니다(테스트: `scripts/weekly-self-check.test.mjs`).

### 서버리스 특성·한계

- 메모리 캐시(스케줄 stale 캐시)와 PIN 속도 제한 상태는 **함수 인스턴스 단위 best-effort** 입니다(인스턴스가 여러 개이거나 재활용되면 초기화됨). Firestore `vessel_schedules_cache` 폴백 체인은 기존과 동일하게 동작합니다.
- Vercel 주간 백업은 `FIRESTORE_BACKUP_BUCKET`으로 지정한 **비공개 GCS 버킷 업로드가 확인된 경우에만 성공**으로 처리합니다. 미설정 시 임시 `/tmp` 파일은 남더라도 영구 백업으로 간주하지 않고 API가 실패 응답을 반환합니다. 설정 절차와 복구 점검은 [운영 런북](docs/운영_런북.md)을 참고하세요.
- 함수 실행 시간은 Vercel 기본값(Fluid compute, 전 플랜 300초)을 사용합니다 — 별도 `maxDuration` 설정 없음.
- **Firebase Hosting(busan-hak-port.web.app)은 변경 없이 순수 정적**입니다 — 서버 API 가 없으므로 화면 잠금은 빌드 시 주입된 해시 폴백(2순위)으로 동작합니다.

## 🎨 디자인 시스템 (v2027.4)

색·간격·타이포·형태·모션을 **토큰 단일 소스**로 관리합니다. 화면 코드는 `var(--토큰)` 만 참조하고, 원시값은 오직 `scripts/design-tokens.mjs` 에만 존재합니다.

![UI/UX 쇼케이스](docs/images/ui_ux_showcase_light.jpg)

| 항목 | 내용 |
| --- | --- |
| 토큰 정본 | `scripts/design-tokens.mjs` — 188개 토큰(뉴트럴 램프 · 팔레트 · 시맨틱 · 간격 · 타이포 · 라운드 · 고도 · 모션 · Z축) |
| 기준서 | [`docs/디자인_시스템_가이드.md`](docs/디자인_시스템_가이드.md) — 원칙, 스케일 표, 컴포넌트 규칙, 접근성 체크리스트 |
| 쇼케이스 | [`docs/images/`](docs/images) — 라이트 / 다크 / 데스크톱 UI/UX 목업 |
| 적용 | `npm run tokens:apply` (멱등 · 재실행 안전) |
| 검증 | `npm run tokens:check` · 테스트 12종 (CI `npm run check` 에 포함) |
| 문서 동기화 | `npm run tokens:docs` (가이드 부록 표 자동 재생성) |

**마이그레이션 성과(2026-10-16)** — 하드코딩 값 **1,210건**을 토큰으로 치환했고, CSS 선언 구조 변화는 **0건**(선언 3,210개·선택자·순서 완전 동일)입니다. 값 변경은 타이포 스케일 정렬 67건(≤0.02rem)·라운드 정렬 14건(≤1px)·표기 정규화 16건(`#fff`=`#ffffff`, `bold`=`700`, `12px 12px`=`12px`)뿐으로, 화면 렌더링 결과는 동일합니다.

**운영 규칙**

1. 새 색·크기·간격이 필요하면 화면 코드가 아니라 `scripts/design-tokens.mjs` 에 토큰을 추가한 뒤 `npm run tokens:apply` 를 실행합니다.
2. 같은 값을 2회 이상 하드코딩하면 CI가 차단합니다(팔레트 등록 또는 기존 토큰 재사용 필요).
3. 다크 모드는 시맨틱 토큰(`--primary`, `--bg-color` 등)만 재정의하고, 팔레트 값은 변경하지 않습니다.
4. 인라인 스타일 내 하드코딩 색상은 baseline(459건)을 넘길 수 없습니다 — 감소만 허용.

## 기술 스택

- Frontend: HTML5, CSS3, Vanilla JavaScript (ES2022+), D3.js v7
- Backend Proxy: Node.js, Express (`server.ts` — 터미널 실시간 선석배정 수집 및 인메모리 캐싱). 로컬에서는 상시 프로세스로, Vercel 에서는 `api/[...path].ts` 를 통한 서버리스 Node 런타임 함수로 동일한 앱이 동작합니다
- Cloud & BaaS: Vercel (정적 + Functions + Cron), Firebase Hosting, Firebase Authentication (Anonymous & Admin Auth), Cloud Firestore (`firestore.rules`), Firebase Storage, Firebase Cloud Messaging (FCM)

## 프로젝트 구조

```text
BUSAN-HAK-PORT-INFO/
├── public/
│   ├── index.html            ← 화면 마크업(인라인 스타일·스크립트 분리됨 — A-1)
│   ├── admin.html            ← 정적 안내 페이지(토큰 부분 집합 사용)
│   ├── css/app.css           ← 디자인 토큰 정본(:root) + 전체 스타일(런타임 정본, ?v= 캐시)
│   ├── js/                   ← 전역 스크립트(app.js 정본, notifications.js, …)
│   ├── manifest.json
│   ├── service-worker.js
│   ├── favicon.ico
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── robots.txt
│   ├── sitemap.xml
│   └── ads.txt
├── docs/
│   ├── 디자인_시스템_가이드.md   ← 색·간격·타이포·형태·모션 기준서(토큰 표 자동 생성)
│   ├── 앱_개선_전략_제안서.md    ← 디자인 변경 없이 진행하는 개선 방향·개선안·로드맵(2026-10-16)
│   └── images/                  ← UI/UX 쇼케이스 이미지
├── api/
│   ├── [...path].ts           ← Vercel 서버리스 함수 진입점 (단일 세그먼트 /api/* 를 server.ts Express 앱에 위임)
│   └── cron/                  ← 2세그먼트 주기 작업 경로용 개별 함수 (catch-all 은 2세그먼트 미매칭 → 플랫폼 404)
│       ├── schedule-watch.ts  ← 매시간 FCM 스케줄 변경 감지 트리거
│       ├── daily-cleanup.ts   ← 매일 DB 자가 정리 트리거 (Vercel Cron)
│       └── weekly-backup.ts   ← 매주 Firestore 백업 트리거 (Vercel Cron)
├── .github/
│   └── workflows/             ← CI · 승인형 Firebase 배포 · 매시간 스케줄 감시(cron-schedule-watch.yml)
├── scripts/
│   ├── design-tokens.mjs        ← 🎨 디자인 토큰 정본(단일 소스)
│   ├── apply-design-tokens.mjs  ← 토큰 적용·검증·문서 생성기
│   └── design-tokens.test.mjs   ← 디자인 시스템 회귀 방지 테스트
├── server.ts
├── vercel.json                 ← Vercel 배포 설정(정적 build/public + crons + 헤더 + icn1 리전)
├── firestore.rules
├── firebase-blueprint.json
├── firebase.json
├── package.json
└── README.md
```

## 로컬 실행

Node.js Express 서버(`server.ts`)를 통해 정적 파일 서빙과 실시간 터미널 선석 스케줄 API(`/api/terminal-schedule`, `/api/hjnc-schedule`)를 함께 실행할 수 있습니다.

```bash
npm install
npm run dev
```

그다음 브라우저에서 아래 주소로 접속합니다.

```text
http://localhost:3000
```

## 🖥️ 최근 3일 PC 접속자 위치 리스트

앱에 접속하면 프런트 비콘(`POST /api/visitor-beacon`)이 서버에서 확인한 **접속 IP·기기**를 IP 위치 조회(ip-api.com) 결과와 함께 Firestore `visitor_ip_logs` 에 남깁니다. 이 기록을 **최근 3일 · PC(데스크톱) 접속자 위치 리스트**로 보는 방법은 두 가지입니다.

### 1) 앱 안에서 보기 (관리자 전용)

`앱 통합 운영` → `방문자 상세 통계` → **🖥️ 최근 3일 PC 접속자 위치 리스트** 섹션

| 요소 | 설명 |
| --- | --- |
| 기간 선택 | 오늘(1일) · **최근 3일(기본)** · 최근 7일 |
| 요약 카드 | 기간 내 PC 접속 건수 · 고유 IP 수 · 1위 지역 |
| 지역 순위 | 국가 › 시·도 › 도시별 접속 건수·비중 상위 5곳 |
| 상세 목록 | 날짜별로 묶은 접속 시각(KST) · IP · 위치 (최신순) |
| 📊 CSV 저장 | 엑셀에서 바로 열리는 CSV(`부산항_PC접속자_위치_최근3일_YYYY-MM-DD.csv`) |
| 📋 리포트 복사 | 요약 + 상세 목록을 카톡·메모에 붙여넣을 수 있는 텍스트 |
| 🔓 IP 전체 보기 | 개인정보 보호를 위해 기본은 IP 마지막 자리를 가림 (`121.130.45.***`) |

- 조회 API: `GET /api/visitor-logs?device=desktop&days=3` (관리자 세션 토큰 `Authorization: Bearer …` 필요, `days` 1~7, `device=desktop|android|ios|all`)
- IP 마스킹은 화면·CSV·리포트에 동일하게 적용되며, 토글은 표시 정책만 바꿉니다.
- 기록은 접속 시 남고 같은 IP 는 30분 간격으로만 새로 쌓이므로, "방문 세션 수"가 아니라 **접속 지점(IP) 기준 위치 분포**로 해석하세요.

#### ❓ "왜 미국(해외)에서 PC 접속자가 이렇게 많지?" — 봇·VPN 구분 (2026-10-24 추가)

IP 위치 통계에 미국 접속이 몰리는 것은 대부분 **사람이 아닌 자동 접속** 또는 **우회 접속**입니다.

| 유형 | 정체 | 특징 |
| --- | --- | --- |
| 🤖 검색·광고 크롤러 | Googlebot · AdsBot · Bingbot · Yeti 등 | 데스크톱 UA + **미국 데이터센터 IP**, JS 를 실행해 비콘까지 보냄 |
| 🤖 성능 측정 | PageSpeed Insights · Lighthouse · 각종 모니터링(UptimeRobot 등) | 데스크톱 UA, 실행할 때마다 1건씩 기록 |
| 🤖 AI·SEO 수집기 | GPTBot · ClaudeBot · AhrefsBot · SemrushBot 등 | 서버에서 JS 실행, 대부분 미국·유럽 |
| 🛡️ VPN·우회 접속 | Cloudflare WARP · 상용 VPN · 해외 프록시 | 실제 사용자지만 **IP 위치가 미국으로 표시** |
| ☁️ 데이터센터·호스팅 회선 | 클라우드 VM·회사 프록시 | ISP 이름이 Google/Amazon/Cloudflare 등 |

그래서 목록에는 이제 다음 정보가 함께 표시됩니다.

| 표시 | 의미 |
| --- | --- |
| 🌐 ISP/통신사 | `Korea Telecom`, `SK Broadband`, `Google LLC` 처럼 접속 회선을 보여 줌 |
| 🤖 봇 이름 | `Googlebot`, `Google PageSpeed/Lighthouse`, `자동화·스크립트` … (UA 로 판별) |
| 🛡️ VPN/프록시 · ☁️ 데이터센터/호스팅 | ip-api 의 `proxy`·`hosting` 플래그 기준 |
| 📶 모바일망 | 휴대폰 회선 여부 |

- **🤖 봇·모니터링 제외** 체크(기본 ON): 크롤러·모니터링 기록을 목록·CSV·리포트에서 제외합니다.
- **🛡️ VPN·데이터센터 제외** 체크: 실제 사용자라도 해외로 표시되는 우회 접속을 제외해 **국내 실제 방문자**만 봅니다.
- 두 체크를 풀면 원본이 그대로 보이고, 상단 요약에는 `🤖 봇·모니터링 N건 제외 · 🛡️ VPN·데이터센터 N건` 처럼 **몇 건이 걸러졌는지** 항상 표시됩니다.
- API 파라미터: `excludeBots=0`(봇 포함) · `hideVpn=1`(VPN 제외). 응답의 `summary.botBreakdown` 에 봇 종류별 건수가 담깁니다.
- 카카오톡·네이버 **인앱 브라우저는 실제 사용자**이므로 봇으로 분류하지 않습니다(회귀 테스트로 고정).

#### 기록이 비지 않도록 보장하는 순서 (2026-10-24 강화)

1. 앱 진입 시 `window.onload` **가장 먼저** 비콘을 보냅니다 — 뒤쪽 초기화 코드에서 예외가 나도 기록은 남습니다.
2. 서버는 **접속 기록(IP·기기·시각)을 먼저 저장**하고, 위치는 그 다음 보강(enrich) 단계에서 채웁니다.
   외부 IP 조회(ip-api.com, 3초 제한)가 느리거나 실패해도 `위치 미확인` 상태로 목록에 남습니다.
3. 위치 조회는 **Vercel 엣지 헤더(`x-vercel-ip-country/-country-region/-city`)** 를 자동으로 대체 사용합니다.
4. 조회 시점에 위치가 비어 있는 기록은 최대 3건까지 **자동 보정 후 Firestore 에 저장**됩니다(1회).
5. 관리자 세션 토큰이 만료·누락이면 화면이 **토큰을 자동 재발급**한 뒤 다시 조회합니다(401 이면 안내 문구 표시).
6. PC 기록 0건일 때는 같은 기간의 **기기별 건수(모바일 등)** 를 함께 보여 주어, 수집 문제인지 PC 접속이 없었던 것인지 바로 구분할 수 있습니다.

### 2) 명령 한 줄로 파일 만들기 (CLI)

```bash
# 인증: 로컬 `firebase login` 세션이 있으면 별도 환경변수 없이 바로 실행됩니다.
# (CI·외부 서버에서는 FIREBASE_SERVICE_ACCOUNT_KEY 또는 GOOGLE_APPLICATION_CREDENTIALS 지정)

npm run visitor:report -- --days 3               # reports/pc-visitors-YYYY-MM-DD.md + .csv
npm run visitor:report -- --days 1 --device all  # 오늘 · 모바일 포함
npm run visitor:report -- --demo                 # 예시 데이터로 출력 형식만 확인 (DB 접속 불필요)
npm run visitor:report -- --full-ip              # IP 마스킹 해제
```

- 결과물: `reports/pc-visitors-YYYY-MM-DD.md`(요약·날짜별·지역 순위·상세 표) + `.csv`(엑셀용, BOM 포함)
- 콘솔에도 상위 100건 표를 바로 출력합니다.
- `--demo` 는 **실제 방문 기록이 아닌 예시 데이터**로 형식을 보여 줍니다. 저장 파일 이름이 `pc-visitors-demo.*` 로 구분됩니다.

> ⚠️ `visitor_ip_logs` 는 관리자 전용 컬렉션이며 Firestore 보안 규칙상 클라이언트에서 직접 읽을 수 없습니다. 조회는 위 두 경로(관리자 세션 API · 서비스 계정 CLI)만 사용하세요.

## 검사 및 빌드

```bash
npm ci
npm run check
```

`npm run check`는 TypeScript 타입, 필수 배포 파일, JSON 형식, HTML 문서 및 인라인 JavaScript 문법을 검사합니다. 여기에 더해 **디자인 토큰 검증**(`npm run tokens:check`)이 포함되어, 하드코딩된 색·간격·타이포 값이 다시 늘어나거나 토큰 정의와 화면 코드가 어긋나면 CI가 실패합니다. 추가로 `.github/workflows/*.yml`의 YAML 문법과, Firebase 배포 시크릿을 참조하는 작업들의 `environment` 범위 일치 여부를 검사합니다. Pull Request와 `main`/`arena/**` 브랜치 푸시에서도 동일한 검사가 자동 실행됩니다.

## 승인형 Firebase 배포

> **2026-10-06 상태 안내**: 현재 등록된 서비스 계정 키가 **다른 프로젝트(`busan-hak-port-paid-2026`) 소속**이라 실제 배포 대상인 `busan-hak-port` 프로젝트를 배포할 권한이 없어, 최근 실행들이 "Failed to get Firebase project" 오류로 실패했습니다. 워크플로우를 개선하여, 이제는 배포용 시크릿이 없거나 **다른 프로젝트의 키인 경우에도** 실패(빨간 X) 대신 안내와 함께 실행을 건너뜁니다. 원본 프로젝트 소속 서비스 계정 키를 아래 방법으로 등록하면 다시 배포됩니다.
>
> ⚠️ 키 발급 시 프로젝트를 반드시 **`busan-hak-port`** 로 선택하세요. 이름이 비슷한 `busan-hak-port-paid-2026` 프로젝트의 키(`firebase-adminsdk-fbsvc@busan-hak-port-paid-2026.iam.gserviceaccount.com`)로는 배포할 수 없습니다.

운영 배포는 GitHub에 코드를 푸시하는 것만으로는 실행되지 않습니다. GitHub Actions의 **Firebase 운영 배포** 워크플로를 수동 실행하고, 질문 **“배포하시겠습니까?”**에 **“예”**를 선택한 경우에만 다음 순서로 배포됩니다.

1. 배포용 서비스 계정 시크릿 존재·`project_id` 확인 (없거나 다른 프로젝트 키면 배포 대신 안내 후 건너뜀)
2. `main` 브랜치인지 확인
3. 의존성 설치
4. 타입 및 정적 파일 최종 검사
5. Google Cloud 서비스 계정 인증
6. Firebase Hosting 운영 배포

“아니요”를 선택하면 배포 명령은 실행되지 않습니다. 동시에 두 운영 배포가 실행되지 않도록 동시 실행도 제한합니다.

### 최초 1회 필요한 GitHub Secret

다음 이름으로 Firebase 배포용 서비스 계정 JSON을 등록해야 합니다.

```text
FIREBASE_SERVICE_ACCOUNT_BUSAN_HAK_PORT
```

**저장소 시크릿 한 곳에만 등록하는 것을 권장합니다** (Settings → Secrets and variables → Actions → *Repository secrets*).

`Production` 환경 시크릿으로도 동작합니다. 자격 확인 작업과 배포 작업이 모두 `Production` 환경을 지정해 **동일한 범위**를 읽기 때문입니다. 다만 두 곳에 서로 다른 값을 등록하면 `Production` 환경 값이 우선 적용되어 저장소에 넣은 값은 무시되므로, 혼선을 막으려면 한 곳에만 두세요.

> 자격 확인 작업에 `environment: Production`이 없던 시절에는 저장소 시크릿만 읽혔습니다. 그 상태에서 시크릿을 `Production` 환경에만 등록하면 자격 확인은 "없음"으로 판정되어 **배포가 아무 안내 없이 건너뛰어집니다.** `npm run check`가 이 범위 불일치를 검사하므로 재발을 막습니다.

등록 후 워크플로를 다시 실행하면 자격 확인 단계가 키의 `project_id`가 `busan-hak-port`인지 확인합니다. 다른 프로젝트 키(예: `busan-hak-port-paid-2026`)이면 `"Failed to get Firebase project"` 오류로 실패하기 전에 안내와 함께 건너뜁니다.

서비스 계정 키는 저장소 파일이나 채팅에 올리지 말고 GitHub의 암호화된 Secret에만 저장합니다. 현재 공식 운영 URL은 `https://busan-hak-port-info.vercel.app`이며, `https://busan-hak-port.web.app`은 레거시 Firebase Hosting 주소입니다. 운영 점검·복구 절차는 [운영 런북](docs/운영_런북.md)을 참고하세요.

> `server.ts`의 터미널 일정 API는 로컬 Express 실행용입니다. 현재 Firebase Hosting 워크플로는 `public/` 정적 파일만 배포하며 서버 프로세스는 배포하지 않습니다. 운영 화면은 API 응답이 JSON일 때만 해당 응답을 사용하고, 그 외에는 Firestore 캐시를 사용합니다.

## 참고

- 본 사이트는 항만 현장 근로자용 업무 보조 도구를 목적으로 구성되었습니다.
- 일부 기능은 Firebase Firestore 및 Storage를 사용하므로 실제 동작을 위해 Firebase 프로젝트 설정이 필요합니다.
- 관리자 기능, 게시글, 근무일지, 자료실 업로드는 Firestore 기반으로 동작합니다.

## 연락처
- 이름 : 이춘학
- 이메일: luxrank@gmail.com
- 문자: 010-2846-8906

## 라이선스

해당 프로젝트는 개인 운영 목적의 포트폴리오 및 현장 업무 보조 서비스를 위해 제작되었습니다.
