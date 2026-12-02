/**
 * 🔒 난작업 모선 등록 잠금 회귀 테스트
 *
 * 배경 (2026-12-02 운영자 요청: "난작업 모선 등록은 비번 걸어줘")
 *  · 선박 등록/수정 폼의 '⚓ 난작업 모선' 체크(또는 '#난작업' 태그)를 아무나 바꾸면
 *    입항 전날 오전 8시 푸시가 전원에게 나가므로, 비밀번호를 아는 사람만 등록·해제할 수 있게 합니다.
 *
 * 고정하는 동작
 *  1) 서버 PIN 정책: NAN_WORK_REGISTER_PIN 을 지정하면 그 값만, 미지정이면 긴급 공지 PIN 집합
 *     (EMERGENCY_NOTICE_PIN → 화면 잠금 PIN + 기본 9445)을 인정 — 관리자 마스터는 항상 함께 인정
 *  2) 검증 경로 POST /api/nan-work-unlock (IP 별 시도 제한 버킷 'nan-work') 과 12시간 HMAC 토큰 —
 *     토큰은 난작업 등록 경로에서만 유효(긴급 공지 토큰과 분리)
 *  3) 기록 경로 POST /api/nan-work-ship 은 난작업 등록 토큰 또는 관리자 세션 토큰을 요구하고
 *     ships/{id} 의 nanWork 플래그와 '#난작업' 태그를 서버가 맞춘다(Vercel 은 api/nan-work-*.ts 로 노출)
 *  4) firestore.rules 의 ships 규칙이 클라이언트의 nanWork:true / '#난작업' 태그 직접 쓰기를 차단한다
 *  5) 클라이언트: 체크박스·태그 칩은 인증 없이는 바뀌지 않고 비밀번호 창(nanWorkPinModal)을 띄우며,
 *     Firestore 직접 쓰기에 nanWork 플래그를 싣지 않는다
 *  6) 빌드는 NAN_WORK_REGISTER_PIN 을 지정한 배포에만 __NAN_WORK_PIN_SHA256__ 해시를 주입한다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readAppFile } from './app-source.mjs';

const serverTs = readAppFile('server.ts');
const appJs = readAppFile('public/js/app.js');
const html = readAppFile('public/index.html');
const rules = readAppFile('firestore.rules');
const buildScript = readAppFile('scripts/build-obfuscate.mjs');

// 평문 비밀번호가 테스트 파일에 남지 않도록 조립합니다(관리자 마스터).
const MASTER_PIN = ['03', '46'].join('');

function runTsxJson(snippet, extraEnv = {}) {
    const res = spawnSync(
        process.execPath,
        ['--import', 'tsx', '-e', snippet],
        {
            cwd: new URL('..', import.meta.url),
            env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
            encoding: 'utf8',
            timeout: 30000
        }
    );
    if (res.status !== 0) {
        throw new Error(`tsx 실행 실패 (status=${res.status})\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    }
    const line = res.stdout.trim().split('\n').filter(Boolean).pop() || '{}';
    return JSON.parse(line);
}

const verifySnippet = `
    (async () => {
        const mod = await import('./server.ts');
        const master = ${JSON.stringify(MASTER_PIN)};
        console.log(JSON.stringify({
            explicit: mod.verifyNanWorkRegisterPin('1357'),
            explicitFullWidth: mod.verifyNanWorkRegisterPin('１３５７'),
            emergency: mod.verifyNanWorkRegisterPin('2468'),
            screen: mod.verifyNanWorkRegisterPin('7788'),
            master: mod.verifyNanWorkRegisterPin(master),
            wrong: mod.verifyNanWorkRegisterPin('9999'),
            empty: mod.verifyNanWorkRegisterPin(''),
            accepted: mod.getAcceptedNanWorkRegisterPins(),
            token: (() => {
                const { token } = mod.issueNanWorkUnlockToken();
                return {
                    ok: mod.verifyNanWorkUnlockToken(token),
                    bearer: mod.verifyNanWorkUnlockToken('Bearer ' + token),
                    tampered: mod.verifyNanWorkUnlockToken(token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')),
                    expired: mod.verifyNanWorkUnlockToken(token, Date.now() + 13 * 60 * 60 * 1000),
                    otherScope: mod.verifyEmergencyUnlockToken(token)
                };
            })()
        }));
    })();
`;

test('서버: NAN_WORK_REGISTER_PIN 을 지정하면 그 값만 인정(긴급 공지·화면 잠금 PIN 은 거부, 마스터는 인정)', () => {
    const out = runTsxJson(verifySnippet, {
        NAN_WORK_REGISTER_PIN: '1357',
        EMERGENCY_NOTICE_PIN: '2468',
        SCREEN_LOCK_PIN: '7788',
        UNLOCK_TOKEN_SECRET: 'secret-nan-work-test-key-1234'
    });
    assert.equal(out.explicit, true);
    assert.equal(out.explicitFullWidth, true, '전각 숫자도 정규화해 인정');
    assert.equal(out.emergency, false, '긴급 공지 PIN 은 NAN_WORK_REGISTER_PIN 지정 배포에서 거부');
    assert.equal(out.screen, false);
    assert.equal(out.master, true, '관리자 마스터는 항상 인정');
    assert.equal(out.wrong, false);
    assert.equal(out.empty, false);
    assert.deepEqual(out.accepted, ['1357']);
    assert.equal(out.token.ok, true);
    assert.equal(out.token.bearer, true);
    assert.equal(out.token.tampered, false);
    assert.equal(out.token.expired, false, '12시간 넘은 토큰은 만료');
    assert.equal(out.token.otherScope, false, '난작업 토큰은 긴급 공지 경로에서 쓸 수 없음(분리)');
});

test('서버: NAN_WORK_REGISTER_PIN 미설정 → 긴급 공지 PIN 집합(EMERGENCY_NOTICE_PIN 지정값)을 그대로 인정', () => {
    const out = runTsxJson(verifySnippet, {
        EMERGENCY_NOTICE_PIN: '2468',
        SCREEN_LOCK_PIN: '7788'
    });
    assert.equal(out.explicit, false);
    assert.equal(out.emergency, true, '긴급 공지 PIN 으로 난작업 등록 가능');
    assert.equal(out.screen, false, 'EMERGENCY_NOTICE_PIN 이 지정된 배포는 화면 잠금 PIN 거부(긴급 공지와 같은 규칙)');
    assert.equal(out.master, true);
    assert.equal(out.wrong, false);
    assert.deepEqual(out.accepted, ['2468']);
});

test('서버: PIN 미설정 배포 → 화면 잠금 PIN 과 기본 9445 을 인정(긴급 공지 미설정 배포와 동일)', () => {
    const out = runTsxJson(verifySnippet, { SCREEN_LOCK_PIN: '7788' });
    assert.equal(out.screen, true);
    assert.equal(out.master, true);
    assert.equal(out.wrong, false);
    assert.deepEqual([...out.accepted].sort(), ['7788', '9445'].sort());
});

test('서버: 검증·기록 경로와 405 안내, Vercel 개별 함수 파일', () => {
    assert.match(serverTs, /export const NAN_WORK_REGISTER_PIN = String\(process\.env\.NAN_WORK_REGISTER_PIN/);
    assert.match(serverTs, /export function getAcceptedNanWorkRegisterPins\(\)/);
    assert.match(serverTs, /export function verifyNanWorkRegisterPin\(/);
    assert.match(serverTs, /if \(matchesAdminMasterPasswordDigest\(a\)\) matched = true;\s*return matched;\s*\}\s*export function issueNanWorkUnlockToken/);
    assert.match(serverTs, /app\.post\(\s*'\/api\/nan-work-unlock'/);
    assert.match(serverTs, /isScreenUnlockRateLimited\(ip, 'nan-work'\)/, '다른 잠금과 분리된 시도 제한 버킷');
    assert.match(serverTs, /app\.post\(\s*'\/api\/nan-work-ship'/);
    assert.match(serverTs, /if \(!verifyNanWorkUnlockToken\(token\) && !isAdminSession\)/, '기록은 난작업 토큰 또는 관리자 세션만');
    assert.match(serverTs, /const enabled = body\.nanWork;/);
    assert.match(serverTs, /db\.collection\('ships'\)\.doc\(shipId\)/);
    assert.match(serverTs, /tags = enabled \? \[\.\.\.baseTags, NAN_WORK_TAG\] : baseTags;/, '플래그와 #난작업 태그를 함께 맞춤');
    assert.match(serverTs, /nanWorkAlertsCache = \{ at: 0, key: '', payload: null \};/, '등록·해제 시 입항 알림 캐시 무효화');
    assert.match(serverTs, /app\.get\('\/api\/nan-work-unlock', \(_req, res\) => \{\s*res\.status\(405\)/);
    assert.match(serverTs, /app\.get\('\/api\/nan-work-ship', \(_req, res\) => \{\s*res\.status\(405\)/);
    for (const relPath of ['api/nan-work-unlock.ts', 'api/nan-work-ship.ts']) {
        const fileUrl = new URL(`../${relPath}`, import.meta.url);
        assert.ok(existsSync(fileUrl), `${relPath} 이 없으면 Vercel 플랫폼 404 로 떨어집니다`);
        const code = readFileSync(fileUrl, 'utf8');
        assert.match(code, /import\s*{\s*app\s*}\s*from\s*'\.\.\/server\.js'\s*;/);
        assert.match(code, /export\s+default\s+app\s*;/);
    }
});

test('firestore.rules: ships 에서 클라이언트의 nanWork:true · #난작업 태그 직접 쓰기를 차단', () => {
    assert.match(rules, /function isCleanNanWorkCreate\(\)/);
    assert.match(rules, /function keepsNanWorkUntouched\(\)/);
    assert.match(rules, /function setsNanWorkOn\(\)/);
    assert.match(rules, /function clearsNanWork\(\)/);
    assert.match(rules, /function addsNanWorkTag\(\)/);
    assert.match(rules, /function removesNanWorkTag\(\)/);
    const shipsBlock = rules.slice(rules.indexOf('match /ships/{shipId}'), rules.indexOf('match /archives/{archiveId}'));
    assert.ok(shipsBlock.length > 0);
    assert.match(shipsBlock, /allow create:[^;]*isCleanNanWorkCreate\(\);/);
    assert.match(shipsBlock, /allow update:[^;]*keepsNanWorkUntouched\(\)/);
    // 규칙 언어에는 람다가 없으므로 list.hasAny 로 두 표기를 함께 검사합니다(서버가 쓰는 표기와 일치).
    assert.match(rules, /tags\.hasAny\(\['#난작업', '#난작업 모선'\]\)/);
    // (람다 금지는 security-rules.test.mjs 가 주석 제거 후 전체 파일로 검사합니다)
});

test('클라이언트: 체크박스·태그 칩은 인증 없이 바뀌지 않고 비밀번호 창을 띄운다', () => {
    assert.ok(appJs.includes('const NAN_WORK_UNLOCK_ENDPOINT = "/api/nan-work-unlock";'));
    assert.ok(appJs.includes('const NAN_WORK_SHIP_ENDPOINT = "/api/nan-work-ship";'));
    assert.match(appJs, /function verifyNanWorkRegisterPin\(pin\)/);
    assert.match(appJs, /function getNanWorkPinHashCandidates\(\)/);
    assert.match(appJs, /window\.__NAN_WORK_PIN_SHA256__/);
    assert.match(appJs, /function nanWorkUnlockHeaders\(\)/);
    assert.match(appJs, /function requestNanWorkUnlock\(action\)/);
    assert.match(appJs, /function openNanWorkPinModal\(onUnlocked\)/);
    assert.match(appJs, /function submitNanWorkPin\(\)/);
    // 체크박스: 인증 전에는 상태를 되돌리고 비밀번호 창 → 통과 시 선택 적용
    assert.match(appJs, /function onShipNanWorkToggle\(on\) \{[\s\S]{0,400}requestNanWorkUnlock\(\(\) => setShipNanWorkSelection\(target\)\);/);
    // 태그 칩: '#난작업' 계열만 인증 게이트
    assert.match(appJs, /function toggleShipFormTag\(tag\) \{[\s\S]{0,300}if \(nanTag && !isNanWorkChangeAllowed\(\)\) \{[\s\S]{0,120}requestNanWorkUnlock\(\(\) => toggleShipFormTag\(nanTag\)\);/);
    // 서버 기록 함수: 인증 헤더 없으면 거부, 401 이면 세션 해제
    assert.match(appJs, /async function setShipNanWorkViaServer\(shipId, enabled\)/);
    assert.match(appJs, /body: JSON\.stringify\(\{ shipId, nanWork: Boolean\(enabled\) \}\)/);
    assert.match(appJs, /headers\["X-Worker-Session"\] = workerToken;/);
    assert.match(appJs, /if \(res\.status === 401\) \{\s*\/\/ 토큰 만료[\s\S]{0,80}clearNanWorkUnlockSession\(\);/);
    // 저장: Firestore 직접 쓰기에 nanWork 를 싣지 않고, 바뀐 경우만 서버 호출
    assert.doesNotMatch(appJs, /nanWork: nanWork,\s*timestamp/);
    assert.match(appJs, /const nanWorkChanged = nanWork !== existingNanWork;/);
    assert.match(appJs, /if \(nanWorkChanged && !isNanWorkChangeAllowed\(\)\)/);
    assert.match(appJs, /syncNanWork\(ref && ref\.id \? ref\.id : ""\)/);
    // 비밀번호 창 마크업과 다른 모달과의 간섭 방지 목록
    assert.ok(html.includes('id="nanWorkPinModal"'));
    assert.ok(html.includes('id="nanWorkPinInput"'));
    assert.ok(html.includes('onclick="submitNanWorkPin()"'));
    assert.ok(html.includes('onclick="closeNanWorkPinModal()"'));
    assert.ok(appJs.includes('"nanWorkPinModal"'));
    assert.ok(html.includes('등록·해제는 비밀번호 인증이 필요합니다'), '체크박스 안내 문구');
});

test('빌드: NAN_WORK_REGISTER_PIN 지정 배포에만 __NAN_WORK_PIN_SHA256__ 해시를 주입(평문 없음)', () => {
    assert.match(buildScript, /__NAN_WORK_PIN_SHA256__/);
    assert.match(buildScript, /process\.env\.NAN_WORK_REGISTER_PIN/);
    assert.match(buildScript, /const nanWorkSha256 = normNanWorkPin[\s\S]{0,160}: '';/, '미지정 배포는 빈 값(주입 생략)');
    assert.match(buildScript, /transformHtml\(src, pin, emergencyPin, emergencyDefaultPin, screenDefaultPin, nanWorkPin\)/);
    // 빌드 산출물이 있으면(로컬 빌드) 해시가 주입된 경우 64자리 hex 여야 하고, 평문 PIN 은 없어야 합니다.
    const built = new URL('../build/public/index.html', import.meta.url);
    if (!existsSync(built)) return;
    const builtHtml = readFileSync(built, 'utf8');
    const injected = builtHtml.match(/window\.__NAN_WORK_PIN_SHA256__="([^"]*)"/);
    if (injected) assert.match(injected[1], /^[a-f0-9]{64}$/);
});
