/**
 * 🔐 Firebase Storage 보안 규칙 회귀 테스트 (2026-12-27 P0 패치)
 *
 * 목적: storage.rules 가 경로별 최소 권한을 실제로 강제하는지 에뮬레이터에서 증명합니다.
 *   - 비로그인·익명 사용자가 남의 근무일지 사진을 읽거나, 타인 경로에 쓰거나, 덮어쓰거나, 지울 수 없는가
 *   - 게시판·댓글·자료실·A/S 사진의 정상 업로드(이미지·첨부파일·크기 경계값)가 허용되는가
 *   - 공지·셔틀 시간표·식단은 관리자(또는 식단 전용 토큰)만 쓸 수 있는가
 *   - 능동 콘텐츠(HTML/SVG)와 목록 열거(list)가 막히는가
 *   - terminal-as 사진은 ownerUid 가 같은 본인과 관리자만 지울 수 있는가
 *
 * 실행: `npm run test:rules` (Storage 에뮬레이터 포함, Java 21 필요)
 *   에뮬레이터가 없으면(= FIREBASE_STORAGE_EMULATOR_HOST 미설정) 전체를 건너뜁니다.
 *   REST API 요청에 Authorization: Bearer <JWT> 를 직접 실어 보내므로
 *   에뮬레이터의 jwt.decode 로 request.auth.uid / token 클레임이 그대로 재현됩니다.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RULES_PATH = fileURLToPath(new URL('../../storage.rules', import.meta.url));
const BUCKET = 'demo-busan-hak-port.firebasestorage.app';
const RAW_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '';
const BASE = RAW_HOST ? `http://${RAW_HOST.replace(/^https?:\/\//, '').replace(/\/$/, '')}` : '';
const AVAILABLE = Boolean(BASE);
const MB = 1024 * 1024;

if (!AVAILABLE) {
    describe('Storage 보안 규칙', () => {
        it('에뮬레이터가 없어 건너뜁니다 (npm run test:rules 로 실행하세요)', () => {
            assert.ok(true);
        });
    });
} else {
    /** Firebase ID 토큰과 같은 모양의 JWT(에뮬레이터는 서명을 검증하지 않고 payload 를 그대로 디코드합니다). */
    function jwt(payload) {
        const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
        return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.emulator`;
    }

    const ANON_UID = 'worker_anon_test_000000000001';
    const ACTORS = {
        guest: null,
        anon: jwt({ user_id: ANON_UID, firebase: { sign_in_provider: 'anonymous' } }),
        anonOther: jwt({ user_id: 'worker_anon_other_00000000002', firebase: { sign_in_provider: 'anonymous' } }),
        workerKim: jwt({ user_id: 'worker_account_kim_000001', workerId: 'kim' }),
        workerLee: jwt({ user_id: 'worker_account_lee_000002', workerId: 'lee' }),
        admin: jwt({ user_id: 'admin_luxrank' }),
        adminEmail: jwt({ user_id: 'worker_email_admin_0003', email: 'luxrank@gmail.com', email_verified: true }),
        unverifiedEmail: jwt({ user_id: 'worker_email_x_0004', email: 'luxrank@gmail.com', email_verified: false }),
        meal: jwt({ user_id: 'meal_uploader', mealUpload: true }),
        workerKorean: jwt({ user_id: 'worker_account_korean_0005', workerId: '김항만' }),
    };

    function authHeaders(actor, extra = {}) {
        const h = { ...extra };
        if (actor) h.Authorization = `Bearer ${actor}`;
        return h;
    }

    function multipart(metadata, data) {
        const boundary = `hakport_${Math.random().toString(36).slice(2)}`;
        const head = Buffer.from(
            `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
            `--${boundary}\r\nContent-Type: ${metadata.contentType || 'application/octet-stream'}\r\n\r\n`,
            'utf8'
        );
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        return { body: Buffer.concat([head, data, tail]), contentType: `multipart/related; boundary=${boundary}` };
    }

    /** 새 파일 업로드(POST). customMetadata 가 있으면 multipart 로 보내 `metadata` 를 싣습니다. */
    async function upload(actor, path, { contentType = 'image/jpeg', size = 1024, customMetadata = null } = {}) {
        const data = Buffer.alloc(size, 0x41);
        let res;
        if (customMetadata) {
            const mp = multipart({ name: path, contentType, metadata: customMetadata }, data);
            res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o?name=${encodeURIComponent(path)}`, {
                method: 'POST',
                headers: authHeaders(actor, { 'Content-Type': mp.contentType, 'x-goog-upload-protocol': 'multipart' }),
                body: mp.body,
            });
        } else {
            res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o?name=${encodeURIComponent(path)}`, {
                method: 'POST',
                headers: authHeaders(actor, { 'Content-Type': contentType }),
                body: data,
            });
        }
        return res.status;
    }

    async function getObject(actor, path) {
        const res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(path)}`, {
            method: 'GET',
            headers: authHeaders(actor),
        });
        return res.status;
    }

    async function listObjects(actor, prefix) {
        const res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o?prefix=${encodeURIComponent(prefix)}`, {
            method: 'GET',
            headers: authHeaders(actor),
        });
        return res.status;
    }

    async function deleteObject(actor, path) {
        const res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(path)}`, {
            method: 'DELETE',
            headers: authHeaders(actor),
        });
        return res.status;
    }

    async function patchMetadata(actor, path, body) {
        const res = await fetch(`${BASE}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(path)}`, {
            method: 'PATCH',
            headers: authHeaders(actor, { 'Content-Type': 'application/json' }),
            body: JSON.stringify(body),
        });
        return res.status;
    }

    const allowed = (name, fn) => it(`[허용] ${name}`, async () => {
        const status = await fn();
        assert.ok(status >= 200 && status < 300, `허용되어야 하는데 HTTP ${status} 가 반환되었습니다`);
    });
    const denied = (name, fn) => it(`[거부] ${name}`, async () => {
        const status = await fn();
        assert.ok(status === 403 || status === 401, `거부되어야 하는데 HTTP ${status} 가 반환되었습니다`);
        assert.notEqual(status, 200, '거부되어야 하는 요청이 허용되었습니다');
    });

    describe('Storage 보안 규칙 (에뮬레이터)', () => {
        before(async () => {
            // 규칙 파일이 실제로 존재하고 전역 허용이 없는지 먼저 확인합니다.
            const rules = readFileSync(RULES_PATH, 'utf8');
            assert.doesNotMatch(rules, /allow read, write: if true/);
            // 토큰 없는 공개 URL 로 참조되는 루트 기본 셔틀 이미지는 운영에 이미 존재하는 파일이므로
            // 에뮬레이터 관리자 자격(Bearer owner, 규칙 우회)으로 같은 픽스처를 만들어 둡니다.
            const seeded = await upload('owner', 'KakaoTalk_20260129_001114789.jpg', { contentType: 'image/jpeg', size: 1024 });
            assert.ok(seeded >= 200 && seeded < 300, `기본 이미지 픽스처 생성 실패: HTTP ${seeded}`);
        });

        after(async () => { /* 에뮬레이터는 emulators:exec 이 종료합니다 */ });

        // ---------- 근무일지 사진 (logs/) ----------
        allowed('근로자 본인이 자기 근무일지 사진 업로드', () => upload(ACTORS.workerKim, 'logs/kim/1700000000001_a.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('근로자 본인이 자기 근무일지 사진 조회(getDownloadURL 경로)', () => getObject(ACTORS.workerKim, 'logs/kim/1700000000001_a.jpg'));
        allowed('관리자가 근무일지 사진 조회', () => getObject(ACTORS.admin, 'logs/kim/1700000000001_a.jpg'));
        allowed('관리자가 임의 작업자 경로에 업로드(작업일지 대리 저장)', () => upload(ACTORS.admin, 'logs/kim/1700000000002_admin.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('한글 닉네임 작업자(claim·경로 동일)가 자기 근무일지 사진 업로드', () => upload(ACTORS.workerKorean, 'logs/김항만/1700000000010_a.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('한글 닉네임 작업자가 자기 근무일지 사진 조회', () => getObject(ACTORS.workerKorean, 'logs/김항만/1700000000010_a.jpg'));
        denied('한글 닉네임 경로도 다른 근로자는 조회 거부', () => getObject(ACTORS.workerKim, 'logs/김항만/1700000000010_a.jpg'));
        denied('익명 로그인 사용자가 근무일지 사진 조회', () => getObject(ACTORS.anon, 'logs/kim/1700000000001_a.jpg'));
        allowed('HEIC 등 MIME 없는 이미지(application/octet-stream + 이미지 확장자) 업로드', () => upload(ACTORS.workerKim, 'logs/kim/1700000000011_a.heic', { contentType: 'application/octet-stream' }));
        denied('application/octet-stream 이라도 이미지 확장자가 아니면 근무일지 경로 거부', () => upload(ACTORS.workerKim, 'logs/kim/1700000000012_a.html', { contentType: 'application/octet-stream' }));
        denied('다른 근로자가 남의 근무일지 사진 조회', () => getObject(ACTORS.workerLee, 'logs/kim/1700000000001_a.jpg'));
        denied('다른 근로자가 남의 경로에 업로드', () => upload(ACTORS.workerLee, 'logs/kim/1700000000003_evil.jpg'));
        denied('익명 로그인 사용자가 근무일지 경로에 업로드', () => upload(ACTORS.anon, 'logs/kim/1700000000004_anon.jpg'));
        denied('비로그인 사용자가 근무일지 사진 조회', () => getObject(ACTORS.guest, 'logs/kim/1700000000001_a.jpg'));
        denied('근무일지 목록 열거(list)', () => listObjects(ACTORS.workerKim, 'logs/kim/'));
        denied('근무일지 사진에 이미지가 아닌 형식 업로드', () => upload(ACTORS.workerKim, 'logs/kim/1700000000005_a.pdf', { contentType: 'application/pdf' }));
        denied('근무일지 사진 20MB 초과 업로드', () => upload(ACTORS.workerKim, 'logs/kim/1700000000006_big.jpg', { contentType: 'image/jpeg', size: 20 * MB + 1 }));
        denied('근무일지 사진 덮어쓰기(기존 경로)', () => upload(ACTORS.workerKim, 'logs/kim/1700000000001_a.jpg', { contentType: 'image/jpeg', size: 2048 }));

        // ---------- 공지·셔틀 시간표 (관리자 전용) ----------
        allowed('관리자가 공지 사진 업로드', () => upload(ACTORS.admin, 'notices/1700000100001_a.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('이메일 관리자(verified)가 공지 사진 업로드', () => upload(ACTORS.adminEmail, 'notices/1700000100002_b.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('관리자가 셔틀 시간표 이미지 업로드', () => upload(ACTORS.admin, 'terminal-bus/pnc_1700000100003.jpg', { contentType: 'image/jpeg', size: MB }));
        denied('익명 사용자가 공지 사진 업로드', () => upload(ACTORS.anon, 'notices/1700000100004_anon.jpg'));
        denied('근로자가 공지 사진 업로드', () => upload(ACTORS.workerKim, 'notices/1700000100005_worker.jpg'));
        denied('이메일 미인증 사용자가 관리자 이메일로 공지 업로드', () => upload(ACTORS.unverifiedEmail, 'notices/1700000100006_x.jpg'));
        denied('익명 사용자가 셔틀 시간표 이미지 업로드', () => upload(ACTORS.anon, 'terminal-bus/pnc_1700000100007.jpg'));
        denied('관리자라도 공지에 HTML 파일 업로드', () => upload(ACTORS.admin, 'notices/1700000100008_a.html', { contentType: 'text/html' }));

        // ---------- 자유 게시판 (posts/) ----------
        allowed('익명 사용자가 이미지 업로드', () => upload(ACTORS.anon, 'posts/1700000200001_0_a.jpg', { contentType: 'image/jpeg', size: MB }));
        allowed('익명 사용자가 10MB 정확히 첨부 업로드(경계값 <=)', () => upload(ACTORS.anon, 'posts/1700000200002_0_a.pdf', { contentType: 'application/pdf', size: 10 * MB }));
        denied('익명 사용자가 10MB 초과 첨부 업로드', () => upload(ACTORS.anon, 'posts/1700000200003_0_big.pdf', { contentType: 'application/pdf', size: 10 * MB + 1 }));
        denied('비로그인 사용자가 게시판 업로드', () => upload(ACTORS.guest, 'posts/1700000200004_0_guest.jpg'));
        denied('게시판에 HTML 능동 콘텐츠 업로드', () => upload(ACTORS.anon, 'posts/1700000200005_0_a.html', { contentType: 'text/html' }));
        denied('게시판에 SVG 업로드', () => upload(ACTORS.anon, 'posts/1700000200006_0_a.svg', { contentType: 'image/svg+xml' }));
        denied('게시판 기존 파일 덮어쓰기', () => upload(ACTORS.anon, 'posts/1700000200001_0_a.jpg', { contentType: 'image/jpeg', size: 2048 }));
        denied('게시판 파일 메타데이터 변경(update)', () => patchMetadata(ACTORS.anon, 'posts/1700000200001_0_a.jpg', { contentType: 'application/pdf' }));
        denied('게시판 파일 물리 삭제', () => deleteObject(ACTORS.anon, 'posts/1700000200001_0_a.jpg'));
        allowed('게시판 파일 비로그인 공개 조회', () => getObject(ACTORS.guest, 'posts/1700000200001_0_a.jpg'));
        denied('게시판 목록 열거(list)', () => listObjects(ACTORS.anon, 'posts/'));

        // ---------- 게시판·선박 댓글 (posts/comments, ships/comments) ----------
        allowed('게시판 댓글 이미지 업로드', () => upload(ACTORS.anon, 'posts/comments/1700000300001_a.jpg', { contentType: 'image/jpeg', size: MB }));
        denied('게시판 댓글에 PDF 업로드(일반 첨부 허용이 댓글 경로로 새지 않음)', () => upload(ACTORS.anon, 'posts/comments/1700000300002_a.pdf', { contentType: 'application/pdf' }));
        allowed('댓글 이미지: application/octet-stream + 이미지 확장자 허용', () => upload(ACTORS.anon, 'posts/comments/1700000300005_a.heic', { contentType: 'application/octet-stream' }));
        denied('댓글 이미지: application/octet-stream + html 확장자 거부', () => upload(ACTORS.anon, 'posts/comments/1700000300006_a.html', { contentType: 'application/octet-stream' }));
        allowed('선박 댓글 이미지 업로드', () => upload(ACTORS.anon, 'ships/comments/1700000300003_a.jpg', { contentType: 'image/jpeg', size: MB }));
        denied('선박 댓글에 HTML 업로드', () => upload(ACTORS.anon, 'ships/comments/1700000300004_a.html', { contentType: 'text/html' }));

        // ---------- 선박 도감 (ships/) ----------
        allowed('익명 사용자가 선박 사진 업로드', () => upload(ACTORS.anon, 'ships/1700000400001_a.jpg', { contentType: 'image/jpeg', size: MB }));
        denied('선박 도감에 PDF 업로드(사진만)', () => upload(ACTORS.anon, 'ships/1700000400002_a.pdf', { contentType: 'application/pdf' }));

        // ---------- 자료실 (archives/) ----------
        allowed('익명 사용자가 docx 첨부 업로드', () => upload(ACTORS.anon, 'archives/1700000500001_a.docx', { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 2 * MB }));
        allowed('익명 사용자가 한글(hwp) 첨부 업로드', () => upload(ACTORS.anon, 'archives/1700000500002_a.hwp', { contentType: 'application/x-hwp', size: MB }));
        denied('자료실에 HTML 업로드', () => upload(ACTORS.anon, 'archives/1700000500003_a.html', { contentType: 'text/html' }));
        denied('자료실에 SVG 업로드', () => upload(ACTORS.anon, 'archives/1700000500004_a.svg', { contentType: 'image/svg+xml' }));
        denied('자료실에 XML 업로드', () => upload(ACTORS.anon, 'archives/1700000500005_a.xml', { contentType: 'application/xml' }));
        denied('자료실 파일 50MB 초과 업로드', () => upload(ACTORS.anon, 'archives/1700000500006_big.pdf', { contentType: 'application/pdf', size: 50 * MB + 1 }));

        // ---------- 터미널 A/S 사진 (terminal-as/) ----------
        allowed('익명 사용자가 ownerUid 메타데이터와 함께 A/S 사진 업로드', () => upload(ACTORS.anon, 'terminal-as/req_001/1700000600001_0_a.jpg', { contentType: 'image/jpeg', customMetadata: { ownerUid: ANON_UID } }));
        allowed('구버전 클라이언트(ownerUid 없음)도 A/S 사진 업로드 가능', () => upload(ACTORS.anon, 'terminal-as/req_001/1700000600002_0_a.jpg', { contentType: 'image/jpeg' }));
        denied('타인 UID 를 ownerUid 로 위조한 A/S 사진 업로드', () => upload(ACTORS.anon, 'terminal-as/req_001/1700000600003_0_a.jpg', { contentType: 'image/jpeg', customMetadata: { ownerUid: 'worker_anon_other_00000000002' } }));
        denied('A/S 사진에 이미지가 아닌 파일 업로드', () => upload(ACTORS.anon, 'terminal-as/req_001/1700000600004_0_a.pdf', { contentType: 'application/pdf' }));
        denied('A/S 사진 메타데이터 변경(ownerUid 위조 시도·update)', () => patchMetadata(ACTORS.anonOther, 'terminal-as/req_001/1700000600001_0_a.jpg', { metadata: { ownerUid: 'worker_anon_other_00000000002' } }));
        allowed('A/S 사진 ownerUid 가 같은 본인이 삭제', () => deleteObject(ACTORS.anon, 'terminal-as/req_001/1700000600001_0_a.jpg'));
        denied('다른 익명 사용자가 남의 A/S 사진 삭제(ownerUid 불일치)', () => deleteObject(ACTORS.anonOther, 'terminal-as/req_001/1700000600002_0_a.jpg'));
        denied('ownerUid 없는 A/S 사진을 일반 사용자가 삭제', () => deleteObject(ACTORS.anon, 'terminal-as/req_001/1700000600002_0_a.jpg'));
        allowed('관리자가 ownerUid 없는 A/S 사진 삭제', () => deleteObject(ACTORS.admin, 'terminal-as/req_001/1700000600002_0_a.jpg'));
        allowed('익명 사용자가 A/S 사진 추가 업로드(공개 조회용)', () => upload(ACTORS.anon, 'terminal-as/req_001/1700000600005_0_a.jpg', { contentType: 'image/jpeg' }));
        allowed('A/S 사진 공개 조회', () => getObject(ACTORS.guest, 'terminal-as/req_001/1700000600005_0_a.jpg'));

        // ---------- 식단 사진 (hjnc-meals / terminal-meals) ----------
        allowed('식단 전용 토큰으로 한진 식단 업로드', () => upload(ACTORS.meal, 'hjnc-meals/1700000700001_a.jpg', { contentType: 'image/jpeg', size: 12 * MB }));
        allowed('식단 전용 토큰으로 터미널 식단 업로드(20MB 이내)', () => upload(ACTORS.meal, 'terminal-meals/pnc/1700000700002_a.jpg', { contentType: 'image/jpeg', size: 12 * MB }));
        allowed('관리자가 식단 사진 업로드', () => upload(ACTORS.admin, 'hjnc-meals/1700000700003_b.jpg', { contentType: 'image/jpeg', size: MB }));
        denied('식단 전용 토큰이어도 허용 목록 밖 터미널 경로는 거부', () => upload(ACTORS.meal, 'terminal-meals/hjnc/1700000700004_a.jpg'));
        denied('식단 전용 토큰으로 이미지가 아닌 파일 업로드', () => upload(ACTORS.meal, 'terminal-meals/pnc/1700000700005_a.pdf', { contentType: 'application/pdf' }));
        denied('익명 사용자가 식단 사진 업로드', () => upload(ACTORS.anon, 'hjnc-meals/1700000700006_anon.jpg'));
        denied('근로자가 식단 사진 업로드', () => upload(ACTORS.workerKim, 'terminal-meals/pnc/1700000700007_worker.jpg'));
        allowed('식단 사진 공개 조회', () => getObject(ACTORS.guest, 'terminal-meals/pnc/1700000700002_a.jpg'));

        // ---------- 루트 기본 셔틀 이미지 / 기본 거부 ----------
        allowed('비로그인 사용자가 토큰 없는 기본 셔틀 이미지 조회', () => getObject(ACTORS.guest, 'KakaoTalk_20260129_001114789.jpg'));
        denied('루트의 다른 파일은 비로그인 조회 거부', () => getObject(ACTORS.guest, 'other_root_file.jpg'));
        denied('정의되지 않은 경로 업로드(기본 거부)', () => upload(ACTORS.anon, 'misc/1700000800001_a.jpg'));
        denied('정의되지 않은 경로 조회(기본 거부)', () => getObject(ACTORS.anon, 'settings/anything.jpg'));
        denied('익명 사용자 버킷 전체 목록 열거(list)', () => listObjects(ACTORS.anon, ''));
        denied('비로그인 사용자 목록 열거(list)', () => listObjects(ACTORS.guest, ''));
    });
}
