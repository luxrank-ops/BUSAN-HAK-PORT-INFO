/**
 * 🔐 보안 규칙 정적 검증 (E-4 보조)
 *
 * 에뮬레이터 없이도 CI에서 항상 도는 안전망입니다.
 * 규칙 파일에서 "반드시 있어야 하는 보호 장치"가 사라지면 실패합니다.
 * (실제 동작 검증은 `npm run test:rules` 가 에뮬레이터로 수행합니다.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { readAppJs } from './app-source.mjs';

const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
// A-1 (2026-10-17): 화면 코드 검사 대상 = index.html 인라인 스크립트 → public/js/* 통합 소스
const appJs = readAppJs();

/** 컬렉션 블록 본문만 잘라낸다 (중첩 블록은 중괄호 균형으로 처리) */
function blockBody(source, header) {
    const start = source.indexOf(header);
    assert.ok(start >= 0, `규칙 블록을 찾지 못했습니다: ${header}`);
    // match 줄의 마지막 '{' 가 블록 시작점입니다 (경로 패턴의 {logId} 등은 제외).
    const lineEnd = source.indexOf('\n', start);
    const open = source.lastIndexOf('{', lineEnd);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(open + 1, i);
        }
    }
    throw new Error(`블록이 닫히지 않았습니다: ${header}`);
}

test('근무일지(work_logs)는 물리 삭제가 관리자 전용이고 소유자·날짜 변경이 막혀 있다', () => {
    const body = blockBody(rules, 'match /work_logs/{logId}');
    assert.match(body, /allow delete: if isAdmin\(\);/, '물리 삭제는 관리자만 가능해야 합니다');
    assert.match(body, /incoming\(\)\.workerId == existing\(\)\.workerId/, '소유자 바꿔치기를 막아야 합니다');
    assert.match(body, /incoming\(\)\.date == existing\(\)\.date/, '날짜 바꿔치기를 막아야 합니다');
    assert.doesNotMatch(body, /allow delete: if isSignedIn\(\)/, '인증만 되면 삭제되던 예전 규칙이 남아 있으면 안 됩니다');
});

test('게시판·댓글은 물리 삭제가 관리자 전용으로 바뀌었다', () => {
    const posts = blockBody(rules, 'match /posts/{postId}');
    assert.match(posts, /allow delete: if isAdmin\(\);/, '게시글 물리 삭제는 관리자 전용이어야 합니다');
    assert.match(posts, /!\('views' in incoming\(\)\) \|\| incoming\(\)\.views == 0/, '게시글 생성 시 초기 조회수는 0 또는 생략만 허용해야 합니다');
    assert.doesNotMatch(posts, /allow delete: if isSignedIn\(\)/);

    const comments = blockBody(rules, 'match /comments/{commentId}');
    assert.match(comments, /allow delete: if isAdmin\(\);/);

    const ships = blockBody(rules, 'match /ships/{shipId}');
    assert.match(ships, /allow delete: if isAdmin\(\);/);
    assert.match(ships, /!\('views' in incoming\(\)\) \|\| incoming\(\)\.views == 0/, '선박 생성 시 초기 조회수는 0 또는 생략만 허용해야 합니다');

    const viewFn = blockBody(rules, 'function isValidViewCountIncrement()');
    assert.match(viewFn, /incoming\(\)\.views >= 1/);
    assert.match(viewFn, /incoming\(\)\.views <= 100000000/);
    assert.match(viewFn, /existing\(\)\.views < 0/);
});

test('수정 시 비밀번호를 바꿀 수 없다 (글 잠금 공격 차단)', () => {
    assert.match(rules, /incoming\(\)\.password == existing\(\)\.password/, '비밀번호 고정 조건이 필요합니다');
    const posts = blockBody(rules, 'match /posts/{postId}');
    assert.match(posts, /isValidBoardPost\(incoming\(\)\) && incoming\(\)\.password == existing\(\)\.password/);
});

test('비밀번호가 없는 레거시 선박 수정은 관리자만 허용한다', () => {
    // 2027-01-02: password 필드가 없는 레거시 선박은 비교 자체가 규칙 오류 → 관리자도 사진·태그를 못 넣던 문제.
    assert.match(rules, /function hasStoredShipPassword\(\)/);
    const ships = blockBody(rules, 'match /ships/{shipId}');
    assert.match(
        ships,
        /hasStoredShipPassword\(\) \? incoming\(\)\.password == existing\(\)\.password : isAdmin\(\)/,
        '레거시(비밀번호 없음) 선박은 관리자에게만 첫 비밀번호 설정을 허용해야 합니다'
    );
});

test('소프트 삭제는 삭제 표시 필드만 바꿀 수 있다', () => {
    assert.match(rules, /function isValidSoftDelete\(\)/);
    assert.match(
        rules,
        /hasOnly\(\['deletedAt', 'deletedBy'\]\)/,
        '소프트 삭제는 deletedAt·deletedBy 외 필드를 함께 바꾸면 거부되어야 합니다'
    );
});

test('관리자 문서는 스스로 만들 수 없다 (권한 상승 차단)', () => {
    const admins = blockBody(rules, 'match /admins/{adminUid}');
    assert.match(admins, /allow write: if isAdmin\(\);/);
    assert.doesNotMatch(admins, /allow create: if isSignedIn\(\)/);
    const settingsAdmin = blockBody(rules, 'match /settings/admin');
    assert.match(settingsAdmin, /allow read, write: if false;/);
});

test('자동 업데이트 공지 문서 ID가 화면 코드와 규칙에서 일치한다', () => {
    const ruleIds = [...rules.matchAll(/'(update_\d{4}_\d{2}_\d{2}_[a-z0-9_]+)'/g)].map(m => m[1]);
    const codeIds = [...appJs.matchAll(/"(update_\d{4}_\d{2}_\d{2}_[a-z0-9_]+)"/g)].map(m => m[1]);
    assert.ok(codeIds.length > 0, '화면 코드에서 자동 공지 문서 ID를 찾지 못했습니다');
    codeIds.forEach(id => {
        assert.ok(ruleIds.includes(id), `규칙에 없는 자동 공지 ID 입니다(저장 거부됨): ${id}`);
    });
});

test('화면 코드는 게시판·근무일지에서 물리 삭제를 쓰지 않고 소프트 삭제를 쓴다', () => {
    assert.match(appJs, /function softDeletePayload\(\)/);
    assert.match(appJs, /deletedAt: firebase\.firestore\.FieldValue\.serverTimestamp\(\)/);

    const forbidden = [
        /collection\(["']work_logs["']\)\.doc\([^)]*\)\.delete\(\)/,
        /collection\(["']posts["']\)\.doc\([^)]*\)\.delete\(\)/,
        /collection\(["']ships["']\)\.doc\([^)]*\)\.delete\(\)/
    ];
    forbidden.forEach(pattern => {
        assert.doesNotMatch(appJs, pattern, `물리 삭제 호출이 남아 있습니다: ${pattern}`);
    });

    const softDeleteCalls = appJs.match(/\.update\(softDeletePayload\(\)\)/g) || [];
    assert.ok(softDeleteCalls.length >= 5, `소프트 삭제 호출이 부족합니다(현재 ${softDeleteCalls.length}건)`);
});

test('근무일지 조회는 본인 범위로 좁히고, 삭제된 기록은 목록에서 제외한다', () => {
    assert.match(appJs, /async function queryWorkLogsByDateRange\(/);
    // 규칙이 workerId 조건을 요구하므로, 목록 조회에는 항상 workerId 조건이 붙어야 합니다.
    assert.match(appJs, /collection\("work_logs"\)\.where\("workerId", "==", currentWorkerId\)/);
    assert.doesNotMatch(appJs, /let q = db\.collection\("work_logs"\);/);
    // 인덱스가 없을 때의 대체 조회도 workerId 조건을 유지하고 날짜는 화면에서 거릅니다.
    assert.match(appJs, /buildQuery\(false\)/);
    assert.match(appJs, /function isDeletedRecord\(/);

    const scopedCalls = appJs.match(/queryWorkLogsByDateRange\(/g) || [];
    assert.ok(scopedCalls.length >= 4, `본인 범위 조회 적용 지점이 부족합니다(정의 1 + 호출 3 이상 필요, 현재 ${scopedCalls.length}건)`);

    const deletedGuards = appJs.match(/isDeletedRecord\(/g) || [];
    assert.ok(deletedGuards.length >= 8, `삭제 표시 필터가 부족합니다(현재 ${deletedGuards.length}건)`);
});

test('규칙 파일은 기본 차단(Default Deny) 구조를 유지한다', () => {
    assert.match(rules, /match \/\{document=\*\*\}/);
    assert.match(rules, /allow read, write: if false;/);
    assert.match(rules, /rules_version = '2';/);
});

test('터미널 시설·정비 A/S 요청(terminal_as_requests)은 익명 접수·사진 3장·본인 수정/삭제·누구나 조치완료·좋아요·댓글을 허용한다', () => {
    const board = blockBody(rules, 'match /terminal_as_requests/{requestId}');
    // 비밀번호·닉네임 입력 없이 자동 익명 인증(isSignedIn)만으로 접수하고, 본인 UID(isAsAuthor) 또는 관리자만 수정·삭제,
    // 누구나 조치 완료(status='done') 및 게시글/댓글 좋아요·댓글 작성이 가능합니다.
    assert.match(board, /allow get, list: if isSignedIn\(\);/);
    assert.match(board, /allow create: if isSignedIn\(\) && isValidId\(requestId\) && isValidAsRequest\(incoming\(\)\)/);
    assert.match(board, /incoming\(\)\.status == 'received'/, '일반 접수는 접수 상태로만 만들 수 있어야 합니다');
    assert.match(board, /allow update: if isSignedIn\(\) && isValidId\(requestId\) && \(\s*isAdmin\(\) \|\|\s*isValidViewCountIncrement\(\) \|\|\s*isValidAsAuthorUpdate\(\) \|\|\s*isValidAsResolveUpdate\(\) \|\|\s*isValidAsLikeToggle\(\) \|\|\s*isValidAsCommentCountChange\(\)\s*\);/);
    assert.match(board, /allow delete: if isAdmin\(\) \|\| isAsAuthor\(\);/);
    assert.match(board, /match \/comments\/\{commentId\} \{/);
    assert.doesNotMatch(board, /allow create, update, delete: if isSignedIn\(\)/);
    assert.doesNotMatch(board, /allow update: if isSignedIn\(\)\s*;/, '타인의 접수 글 본문을 임의로 고칠 수 없어야 합니다');

    // 터미널 9개·요청 종류·사진 3장·길이 제한·조치완료/좋아요/댓글 규칙 검증
    assert.match(rules, /function isAsAuthor\(\) \{/);
    assert.match(rules, /function isValidAsTerminalId\(val\) \{/);
    assert.match(rules, /'hjnc', 'bnct', 'dgt', 'bct', 'pnc', 'hpnt', 'pnit', 'bptc', 'hbct'/);
    assert.match(rules, /function isValidAsType\(val\) \{/);
    assert.match(rules, /function isValidAsImageUrls\(data\) \{/);
    assert.match(rules, /function isValidAsAuthorUpdate\(\) \{/);
    assert.match(rules, /function isValidAsResolveUpdate\(\) \{/);
    assert.match(rules, /function isValidAsLikeToggle\(\) \{/);
    assert.match(rules, /function isValidAsCommentCountChange\(\) \{/);
    assert.match(rules, /function isValidAsComment\(requestId, data\) \{/);
    assert.match(rules, /function isValidAsCommentAuthorUpdate\(requestId\) \{/);
    assert.match(rules, /data\.keys\(\)\.hasOnly\(\[\s*'terminalId',\s*'terminalLabel',\s*'type',\s*'title',\s*'content',\s*'author',\s*'anonCode',\s*'authorUid',\s*'imageUrls',\s*'status',\s*'resolvedAtMs',\s*'resolvedAt',\s*'likedBy',\s*'commentCount',\s*'views',\s*'createdAtMs',\s*'createdAt',\s*'updatedAtMs',\s*'updatedAt'\s*\]\)/);
    assert.match(rules, /\(!\('title' in data\) \|\| \(data\.title is string && data\.title\.size\(\) >= 1 && data\.title\.size\(\) <= 80\)\)/);
    assert.match(rules, /data\.content is string && data\.content\.size\(\) >= 2 && data\.content\.size\(\) <= 500/);
    assert.match(rules, /data\.author is string && data\.author\.size\(\) >= 2 && data\.author\.size\(\) <= 40/);

    // 화면 코드도 같은 컬렉션을 보고, 쓰기 전에 익명 인증을 확인하며,
    // 작성자는 터미널 이름 + 마스킹(한진*** · 동원***)으로 자동 생성합니다.
    assert.match(appJs, /COLLECTION = 'terminal_as_requests'/);
    assert.match(appJs, /buildAnonymousIdentity/);
    assert.match(appJs, /ensureAsAuth/);
    assert.match(appJs, /ensureAnonymousAuth/);
    assert.doesNotMatch(appJs, /kkung_chain|KkungKkungTtaCore|isValidKkungWord/, '옛 릴레이 코드가 남아 있으면 안 됩니다');
});

test('❤️ 게시판 좋아요: 인증된 누구나 자기 UID 키 하나만 바꿀 수 있다 (남의 좋아요 조작 차단)', () => {
    assert.match(rules, /function isValidLikeToggle\(\) \{/);
    assert.match(rules, /function likedByMap\(data\) \{/);
    // likedBy 이외의 필드는 같이 바꿀 수 없습니다(내용·비밀번호 변조 차단).
    assert.match(rules, /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\['likedBy'\]\)/);
    // 자기 UID 키만 달라야 합니다.
    assert.match(rules, /incoming\(\)\.likedBy\.diff\(likedByMap\(existing\(\)\)\)\.affectedKeys\(\)\.hasOnly\(\[request\.auth\.uid\]\)/);
    // 좋아요 값은 반드시 true 여야 합니다(임의 값 주입 차단).
    assert.match(rules, /\(!\(request\.auth\.uid in incoming\(\)\.likedBy\) \|\| incoming\(\)\.likedBy\[request\.auth\.uid\] == true\)/);
    // 맵 크기 상한(무한정 커지는 likedBy 차단).
    assert.match(rules, /incoming\(\)\.likedBy\.size\(\) <= 500/);
    // 인증 없이는 좋아요를 바꿀 수 없습니다.
    assert.match(rules, /function isValidLikeToggle\(\) \{\s*return isSignedIn\(\) &&/);
    // likedBy 가 맵이 아니면(문자열·숫자 주입) 거부합니다.
    assert.match(rules, /incoming\(\)\.likedBy is map/);

    // 자유게시판 · 선박 도감 · 공지사항 · 각 댓글 · 운영자에게 답글이 모두 이 규칙을 씁니다.
    const posts = blockBody(rules, 'match /posts/{postId}');
    assert.match(posts, /isValidLikeToggle\(\)/);
    const ships = blockBody(rules, 'match /ships/{shipId}');
    assert.match(ships, /isValidLikeToggle\(\)/);
    const notices = blockBody(rules, 'match /notices/{noticeId}');
    assert.match(notices, /isValidLikeToggle\(\)/);
    const wantReplies = blockBody(rules, 'match /replies/{replyId}');
    assert.match(wantReplies, /isWantItemAuthor\(itemId\) && isValidLikeToggle\(\)/);

    // 좋아요 규칙에 관리자 우회나 비밀번호 검사가 섞이면 안 됩니다.
    const likeFn = blockBody(rules, 'function isValidLikeToggle()');
    assert.doesNotMatch(likeFn, /password|isAdmin\(\)/, '좋아요 규칙에 관리자 우회나 비밀번호 검사가 섞이면 안 됩니다');
});

test('⚠️ 보안 규칙 함수는 return 하나뿐이어야 한다 (if/else 사용 금지)', () => {
    // Firestore 규칙 언어는 if/else 를 지원하지 않습니다(함수는 return 문 하나뿐).
    // 2026-12-07 사고: 좋아요 규칙에 if 블록을 넣었더니 에뮬레이터가 규칙을 컴파일하지 못해
    // 보안 규칙 테스트 48개가 통째로 취소됐습니다. 같은 실수를 반복하지 않게 막아 둡니다.
    const functionBlocks = [];
    const marker = /function\s+([A-Za-z0-9_]+)\s*\(/g;
    let match;
    while ((match = marker.exec(rules)) !== null) {
        const open = rules.indexOf('{', marker.lastIndex);
        if (open < 0) continue;
        let depth = 0;
        let end = -1;
        for (let i = open; i < rules.length; i++) {
            if (rules[i] === '{') depth++;
            else if (rules[i] === '}') {
                depth--;
                if (depth === 0) { end = i; break; }
            }
        }
        if (end < 0) continue;
        functionBlocks.push({ name: match[1], body: rules.slice(open, end + 1) });
        marker.lastIndex = end;
    }
    assert.ok(functionBlocks.length > 10, '규칙 함수를 찾아야 합니다');
    for (const fn of functionBlocks) {
        assert.doesNotMatch(fn.body, /\bif\s*\(/, `규칙 함수 ${fn.name}() 에 if 문을 쓸 수 없습니다 (return 하나만 허용)`);
        assert.doesNotMatch(fn.body, /\belse\b/, `규칙 함수 ${fn.name}() 에 else 를 쓸 수 없습니다 (return 하나만 허용)`);
        const returns = fn.body.match(/\breturn\b/g) || [];
        assert.ok(returns.length <= 1, `규칙 함수 ${fn.name}() 의 return 이 ${returns.length} 개입니다 (return 하나만 허용)`);
    }
});

test('규칙 파일에 보안 규칙 언어가 지원하지 않는 람다(=>)가 없어야 한다 (배포 거부 방지)', () => {
    // 2026-10-28 사고: want_board 인덱스 검사에 `data.items.all(item => ...)` 를 썼는데,
    // 보안 규칙 언어에는 리스트 반복(람다) 문법이 없어 규칙 전체가 컴파일 실패했습니다.
    // 그 결과 2026-10-26 배포가 실패하고 운영에는 옛 규칙(기본 거부)이 남아
    // "제출 실패: Missing or insufficient permissions" 가 발생했습니다.
    const codeOnly = rules
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.doesNotMatch(codeOnly, /=>/, '보안 규칙 언어에는 람다(=>) 문법이 없습니다. 반복 검사는 지원되는 연산(hasAll·size·diff 등)으로 바꾸세요.');
    // 반복을 흉내 낸 이름들도 함께 막습니다(같은 컴파일 오류를 냅니다).
    assert.doesNotMatch(codeOnly, /\.(all|exists|filter|map)\(\s*[A-Za-z_]\w*\s*(,|\))/, '리스트 반복 메서드(all/exists/filter/map)는 규칙 언어에 없습니다.');
});

test('규칙 파일의 중괄호·괄호 짝이 맞는다 (문법 오류 조기 발견)', () => {
    // 주석과 문자열 리터럴(정규식 패턴 등)은 제외하고 구조만 셉니다.
    const codeOnly = rules
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']]) {
        let depth = 0;
        for (const ch of codeOnly) {
            if (ch === open) depth++;
            else if (ch === close) depth--;
            assert.ok(depth >= 0, `${close} 가 먼저 닫혔습니다`);
        }
        assert.equal(depth, 0, `${open}${close} 짝이 맞지 않습니다`);
    }
});

// ── Firebase Storage 규칙 (2026-12-27 P0 패치: 경로별 최소 권한) ───────────────
// 2026-11-28 규칙(`read: if true`, `write: if request.auth != null`)은 앱이 익명 로그인을
// 자동 수행하므로 실질적으로 버킷 전체가 공개(누구나 덮어쓰기·삭제·목록 열거)였습니다.
// 2026-12-27 감사 P0 패치로 경로별 최소 권한 + 기본 거부로 교체했습니다.
// 실제 허용/거부 검증은 `npm run test:rules` 의 Storage 에뮬레이터 테스트가 담당합니다.
const storageRules = readFileSync(new URL('../storage.rules', import.meta.url), 'utf8');
const terminalAsJs = readFileSync(new URL('../public/js/terminal-as.js', import.meta.url), 'utf8');

test('Storage 규칙: 기본 거부 구조이고 버킷 전체 허용·전체 write 가 남아 있지 않다', () => {
    assert.match(storageRules, /rules_version\s*=\s*'2'/, "rules_version = '2' 여야 합니다");
    assert.match(blockBody(storageRules, 'match /{allPaths=**}'), /allow read, write: if false;/, '기본 거부 블록이 필요합니다');
    assert.doesNotMatch(storageRules, /allow\s+read\s*:\s*if true;/, '경로별 get 허용이 read(목록 포함) 전체 허용으로 되돌아가면 안 됩니다');
    assert.doesNotMatch(storageRules, /allow\s+write\s*:/, '전체 write 허용이 되살아나면 안 됩니다');
    assert.doesNotMatch(storageRules, /allow (read|write), (read|write): if true;/, '버킷 전체 개방 규칙이 되살아나면 안 됩니다');
});

test('Storage 규칙: list(목록 열거)와 update(메타데이터 변경)를 어느 경로에도 허용하지 않는다', () => {
    assert.doesNotMatch(storageRules, /allow\s+[^:\n]*\blist\b[^:\n]*:/, '앱은 list 를 쓰지 않으므로 목록 조회를 막아야 합니다');
    assert.doesNotMatch(storageRules, /allow\s+[^:\n]*\bupdate\b[^:\n]*:/, '메타데이터 변경(update)은 허용하지 않아야 합니다');
});

test('Storage 규칙 인증 헬퍼: 관리자 UID·검증 이메일, workerId 클레임, mealUpload 클레임만 신뢰한다', () => {
    const admin = blockBody(storageRules, 'function isAdmin()');
    assert.match(admin, /request\.auth\.uid in \['admin_luxrank', 'luxrank_admin_uid'\]/);
    assert.match(admin, /'email_verified' in request\.auth\.token/);
    assert.match(admin, /request\.auth\.token\.email_verified == true/);
    assert.match(admin, /request\.auth\.token\.email == 'luxrank@gmail\.com'/);

    const workerSelf = blockBody(storageRules, 'function isWorkerSelf(workerId)');
    assert.match(workerSelf, /'workerId' in request\.auth\.token/);
    assert.match(workerSelf, /request\.auth\.token\.workerId is string/);
    assert.match(workerSelf, /request\.auth\.token\.workerId == workerId/);

    const mealUploader = blockBody(storageRules, 'function isMealUploader()');
    assert.match(mealUploader, /'mealUpload' in request\.auth\.token/);
    assert.match(mealUploader, /request\.auth\.token\.mealUpload == true/);
});

test('Storage 규칙: 새 파일만 허용(resource == null)하고 크기 상한은 클라이언트 경계값과 <= 로 맞춘다', () => {
    const sizeHelper = blockBody(storageRules, 'function isNewFileUpTo(maxMb)');
    assert.match(sizeHelper, /resource == null && request\.resource\.size <= maxMb \* 1024 \* 1024/);
    const active = blockBody(storageRules, 'function isActiveContent()');
    assert.ok(active.includes('html') && active.includes('svg') && active.includes('javascript'), '능동 콘텐츠(HTML·SVG·JS) 차단이 필요합니다');
    const imageFile = blockBody(storageRules, 'function isImageFile(fileName)');
    assert.match(imageFile, /!isActiveContent\(\)/);
    assert.match(imageFile, /image\/\.\+/);
    assert.match(imageFile, /application\/octet-stream/);
    const ownerIfPresent = blockBody(storageRules, 'function hasValidOwnerIfPresent()');
    assert.match(ownerIfPresent, /request\.resource\.metadata\.ownerUid == request\.auth\.uid/);
    const fileOwner = blockBody(storageRules, 'function isFileOwner()');
    assert.match(fileOwner, /'ownerUid' in resource\.metadata/);
    assert.match(fileOwner, /resource\.metadata\.ownerUid == request\.auth\.uid/);
});

test('Storage 규칙: 근무일지 사진(logs/)은 본인(workerId 클레임)·관리자만 읽고 쓰며 이미지 20MB 이하만 허용한다', () => {
    const logs = blockBody(storageRules, 'match /logs/{workerId}/{fileName}');
    assert.match(logs, /allow get: if isAdmin\(\) \|\| isWorkerSelf\(workerId\);/);
    assert.match(logs, /allow create: if \(isAdmin\(\) \|\| isWorkerSelf\(workerId\)\) && isNewFileUpTo\(20\) && isImageFile\(fileName\);/);
    assert.doesNotMatch(logs, /allow (write|update|delete|list)/);
});

test('Storage 규칙: 공지·셔틀 시간표는 관리자만 업로드한다', () => {
    const notices = blockBody(storageRules, 'match /notices/{fileName}');
    assert.match(notices, /allow get: if true;/);
    assert.match(notices, /allow create: if isAdmin\(\) && isNewFileUpTo\(20\) && isImageFile\(fileName\);/);
    assert.doesNotMatch(notices, /allow (write|update|delete|list)/);
    const bus = blockBody(storageRules, 'match /terminal-bus/{fileName}');
    assert.match(bus, /allow get: if true;/);
    assert.match(bus, /allow create: if isAdmin\(\) && isNewFileUpTo\(20\) && isImageFile\(fileName\);/);
});

test('Storage 규칙: 게시판·댓글·선박·자료실·A/S 사진은 로그인 사용자 create 만 허용하고 형식·크기를 제한한다', () => {
    const posts = blockBody(storageRules, 'match /posts/{fileName}');
    assert.match(posts, /allow create: if isSignedIn\(\) && isNewFileUpTo\(10\) && !isActiveContent\(\);/);
    const postComments = blockBody(storageRules, 'match /posts/comments/{fileName}');
    assert.match(postComments, /allow create: if isSignedIn\(\) && isNewFileUpTo\(10\) && isImageFile\(fileName\);/);
    const ships = blockBody(storageRules, 'match /ships/{fileName}');
    assert.match(ships, /allow create: if isSignedIn\(\) && isNewFileUpTo\(20\) && isImageFile\(fileName\);/);
    const shipComments = blockBody(storageRules, 'match /ships/comments/{fileName}');
    assert.match(shipComments, /allow create: if isSignedIn\(\) && isNewFileUpTo\(10\) && isImageFile\(fileName\);/);
    const archives = blockBody(storageRules, 'match /archives/{fileName}');
    assert.match(archives, /allow create: if isSignedIn\(\) && isNewFileUpTo\(50\) && !isActiveContent\(\);/);
    const as = blockBody(storageRules, 'match /terminal-as/{requestId}/{fileName}');
    assert.match(as, /allow create: if isSignedIn\(\) && isNewFileUpTo\(10\) && isImageFile\(fileName\) && hasValidOwnerIfPresent\(\);/);
    assert.match(as, /allow delete: if isAdmin\(\) \|\| isFileOwner\(\);/);
    // 일반 게시판 허용이 댓글 하위 경로로 새지 않도록 단일 segment 와일드카드({fileName})만 쓴다
    assert.doesNotMatch(storageRules, /match \/(posts|ships)\/\{allPaths=\*\*\}/);
});

test('Storage 규칙: 식단 사진은 식단 전용 토큰(mealUpload) 또는 관리자만, 허용된 터미널 경로만 쓴다', () => {
    const hjnc = blockBody(storageRules, 'match /hjnc-meals/{fileName}');
    assert.match(hjnc, /allow create: if \(isMealUploader\(\) \|\| isAdmin\(\)\) && isNewFileUpTo\(20\) && isImageFile\(fileName\);/);
    const meals = blockBody(storageRules, 'match /terminal-meals/{terminalId}/{fileName}');
    assert.match(meals, /isMealUploader\(\) \|\| isAdmin\(\)/);
    assert.match(meals, /terminalId in \['bnct', 'dgt', 'bct', 'pnc', 'hpnt', 'pnit', 'bptc', 'hbct'\]/);
    assert.doesNotMatch(meals, /'hjnc'/);
});

test('Storage 규칙: 토큰 없는 루트 기본 셔틀 이미지만 공개 GET, 루트 쓰기는 허용하지 않는다', () => {
    const root = blockBody(storageRules, 'match /{fileName}');
    assert.match(root, /allow get: if fileName == 'KakaoTalk_20260129_001114789\.jpg';/);
    assert.doesNotMatch(root, /allow (create|write|delete|update|list)/);
});

test('Storage 규칙: 앱이 쓰는 모든 Storage 경로가 경로별 규칙으로 덮여 있고 list 호출이 없다', () => {
    const prefixes = ['logs/', 'notices/', 'posts/', 'posts/comments/', 'ships/', 'ships/comments/', 'archives/', 'terminal-as/', 'hjnc-meals/', 'terminal-meals/', 'terminal-bus/'];
    prefixes.forEach((prefix) => {
        assert.ok(storageRules.includes(`match /${prefix}{`), `storage.rules 에 ${prefix} 경로 규칙이 없습니다`);
    });
    // 앱 코드가 실제로 쓰는 경로 (app.js · terminal-as.js)
    assert.match(appJs, /storage\.ref\(`logs\/\$\{currentWorkerId\}\//);
    assert.match(appJs, /storage\.ref\(`notices\//);
    assert.match(appJs, /storage\.ref\(`posts\/\$\{Date\.now\(\)\}_\$\{index\}_/);
    assert.match(appJs, /uploadCommentImageFile\(attachedFile, "posts\/comments"\)/);
    assert.match(appJs, /uploadCommentImageFile\(attachedFile, "ships\/comments"\)/);
    assert.match(appJs, /storage\.ref\(`ships\//);
    assert.match(appJs, /storage\.ref\(`archives\//);
    assert.match(appJs, /storage\.ref\(`terminal-bus\//);
    assert.match(appJs, /const storagePath = terminalId === "hjnc" \? "hjnc-meals" : `terminal-meals\/\$\{terminalId\}`/);
    assert.match(terminalAsJs, /const STORAGE_DIR = 'terminal-as'/);
    // A/S 사진 삭제용 ownerUid 메타데이터(규칙의 isFileOwner 와 짝)
    assert.match(terminalAsJs, /customMetadata = \{ ownerUid \}/);
    assert.doesNotMatch(appJs, /storage\.ref\([^)]*\)\.list(All)?\(/, '앱은 Storage list 를 쓰지 않습니다');
});

test('Storage 규칙: 토큰 없는 기본 셔틀 이미지 파일명이 앱 상수와 일치한다', () => {
    const m = appJs.match(/const DEFAULT_PNC_BUS_IMAGE_URL = "https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/([^"?]+)\?alt=media"/);
    assert.ok(m, 'DEFAULT_PNC_BUS_IMAGE_URL 상수를 찾지 못했습니다');
    assert.ok(storageRules.includes(`fileName == '${m[1]}'`), `storage.rules 루트 공개 허용에 ${m[1]} 파일명이 필요합니다`);
});

test('firebase.json 이 storage.rules 를 배포 대상으로 연결한다', () => {
    const cfg = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf8'));
    assert.equal(cfg.storage && cfg.storage.rules, 'storage.rules', 'firebase.json 의 storage.rules 설정이 storage.rules 파일을 가리켜야 합니다');
});


/* ============================================================================
   ❤️ 좋아요 규칙 "의미" 검증 — 규칙 파일의 식을 그대로 JS 로 옮겨 실행합니다.
   (Firestore 에뮬레이터 없이도 "누가 무엇을 바꿀 수 있는가" 를 확인하는 안전망.
    CI 의 `npm run test:rules` 가 실제 에뮬레이터로 한 번 더 확인합니다.)
   ========================================================================== */

/** 규칙 파일에서 함수 정의 통째를 잘라냅니다(중괄호 균형). */
function extractRuleFunction(source, name) {
    const marker = source.indexOf(`function ${name}(`);
    assert.ok(marker >= 0, `규칙에서 ${name} 을 찾지 못했습니다`);
    const open = source.indexOf('{', marker);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(marker, i + 1);
        }
    }
    throw new Error(`규칙 함수가 닫히지 않았습니다: ${name}`);
}

/**
 * firestore.rules 의 좋아요 규칙을 JS 로 옮겨 실행할 수 있게 만듭니다.
 * - incoming() / existing() → 문서 객체
 * - request.auth.uid       → authUid
 * - `X is map`             → isMap(X)
 * - Map.diff().affectedKeys().hasOnly([...]) → 같은 의미의 헬퍼
 */
function createLikeRuleEvaluator() {
    const source = [
        extractRuleFunction(rules, 'likedByMap'),
        extractRuleFunction(rules, 'isValidLikeToggle')
    ].join('\n')
        .replace(/incoming\(\)/g, 'incoming')
        .replace(/existing\(\)/g, 'existing')
        .replace(/request\.auth\.uid/g, 'authUid')
        .replace(/([A-Za-z_][A-Za-z0-9_.]*)\s+is\s+map/g, 'isMap($1)');

    const sandbox = {
        authUid: null,
        isSignedIn: () => typeof sandbox.authUid === 'string' && sandbox.authUid.length > 0,
        isMap: (value) => !!value && typeof value === 'object' && !Array.isArray(value)
    };
    vm.createContext(sandbox);
    vm.runInContext(`
        function diffKeys(a, b) {
            const av = (a && typeof a === 'object') ? a : {};
            const bv = (b && typeof b === 'object') ? b : {};
            const keys = [];
            Object.keys(av).forEach(function (k) {
                const same = (k in bv) && JSON.stringify(av[k]) === JSON.stringify(bv[k]);
                if (!same) keys.push(k);
            });
            Object.keys(bv).forEach(function (k) { if (!(k in av)) keys.push(k); });
            return keys;
        }
        function withHasOnly(keys) {
            // Firestore 규칙의 hasOnly(list) = "이 집합이 list 의 부분집합인가"
            Object.defineProperty(keys, 'hasOnly', {
                value: function (others) {
                    const allow = others || [];
                    return keys.every(function (k) { return allow.indexOf(k) !== -1; });
                },
                enumerable: false, configurable: true
            });
            return keys;
        }
        Object.defineProperty(Object.prototype, 'size', {
            value: function () { return Object.keys(this).length; },
            enumerable: false, configurable: true
        });
        Object.defineProperty(Object.prototype, 'diff', {
            value: function (other) {
                const self = this;
                return { affectedKeys: function () { return withHasOnly(diffKeys(self, other)); } };
            },
            enumerable: false, configurable: true
        });
        let incoming = {};
        let existing = {};
        ${source}
    `, sandbox);
    return sandbox;
}

/** 저장 요청 하나를 규칙에 통과시킬 수 있는지 계산합니다. */
function canLikeChange({ uid = null, existing = {}, incoming = {} } = {}) {
    const sandbox = createLikeRuleEvaluator();
    sandbox.authUid = uid;
    // 문서는 같은 realm 안에서 만들어야 헬퍼(size/diff)가 붙습니다.
    vm.runInContext(`
        incoming = ${JSON.stringify(incoming)};
        existing = ${JSON.stringify(existing)};
    `, sandbox);
    return vm.runInContext('isValidLikeToggle()', sandbox) === true;
}

test('❤️ 좋아요 규칙의 의미: 자기 UID 키 하나만 바꿀 수 있다', () => {
    // 1) 자기 좋아요 추가 (기존 좋아요가 없어도 됩니다)
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-0': true } },
        incoming: { likedBy: { 'u-0': true, 'u-1': true } }
    }), true);

    // 2) 자기 좋아요 취소 (맵에서 자기 키만 사라집니다)
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-0': true, 'u-1': true } },
        incoming: { likedBy: { 'u-0': true } }
    }), true);

    // 3) 남의 좋아요를 지우면 거부
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-0': true } },
        incoming: { likedBy: {} }
    }), false);

    // 4) 자기 키에 임의 값을 넣으면 거부(false 주입 차단)
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-0': true } },
        incoming: { likedBy: { 'u-0': true, 'u-1': false } }
    }), false);

    // 5) 여러 키를 한 번에 바꾸면 거부
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-0': true } },
        incoming: { likedBy: { 'u-0': true, 'u-1': true, 'u-2': true } }
    }), false);

    // 6) 좋아요와 본문을 함께 바꾸면 거부
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: {}, content: '원문' },
        incoming: { likedBy: { 'u-1': true }, content: '바꾼 본문' }
    }), false);

    // 7) 로그인하지 않으면 무조건 거부
    assert.equal(canLikeChange({
        uid: null,
        existing: { likedBy: {} },
        incoming: { likedBy: { 'u-1': true } }
    }), false);
});

test('❤️ 마지막 좋아요 취소(맵에서 자기 키만 삭제)는 허용된다', () => {
    // 화면 코드는 likedBy.<uid> 키만 지웁니다 → 빈 맵이 남으므로 정상 처리되어야 합니다.
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-1': true } },
        incoming: { likedBy: {} }
    }), true);
});

test('❤️ likedBy 맵 자체를 통째로 지우는 요청은 거부된다', () => {
    // likedBy 필드가 사라지면 incoming().likedBy 접근이 오류가 나므로 거부됩니다.
    // (화면 코드(public/js/board-likes.js)는 맵 키만 지우므로 이 경로는 쓰지 않습니다.)
    assert.equal(canLikeChange({
        uid: 'u-1',
        existing: { likedBy: { 'u-1': true } },
        incoming: {}
    }), false);
});
