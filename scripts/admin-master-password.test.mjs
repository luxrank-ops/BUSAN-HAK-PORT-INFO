/**
 * 🔑 관리자 공통(마스터) 비밀번호 회귀 테스트
 *
 * 배경 (2026-11-29 운영자 요청)
 *  · "학포트의 비번 걸린 기능들을 기존 비번에 관리자 비번은 0346 으로 등록해서 모두 열람가능하게 해줘"
 *
 * 고정하는 동작
 *  1) 관리자 공통 비밀번호(마스터)는 서버·클라이언트 모두에 SHA-256 해시로만 존재한다(평문 금지)
 *  2) 화면 잠금 PIN · 긴급 공지 PIN · 관리자 비밀번호 · 조장 접근 비밀번호가
 *     "기존 값 그대로 + 마스터"를 함께 인정한다
 *  3) 관리자 세션 없이 게시글·선박·자료·댓글 관리 권한을 판단하는 클라이언트 게이트도 마스터를 인정한다
 *  4) 마스터가 아닌 임의의 값은 여전히 거부된다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readAppFile } from './app-source.mjs';

const serverTs = readAppFile('server.ts');
const appJs = readAppFile('public/js/app.js');
const leaderJs = readAppFile('public/js/leader-access.js');

// 평문 비밀번호가 테스트 파일에 남지 않도록 조립합니다.
const MASTER_PIN = ['03', '46'].join('');
const MASTER_PIN_HASH = crypto.createHash('sha256').update(MASTER_PIN, 'utf8').digest('hex');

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

test('관리자 공통 비밀번호는 서버·클라이언트·조장 모듈에 해시로만 존재한다', () => {
    assert.match(serverTs, new RegExp(`export const ADMIN_MASTER_PW_HASH = '${MASTER_PIN_HASH}'`));
    assert.match(appJs, new RegExp(`const ADMIN_MASTER_PW_HASH = "${MASTER_PIN_HASH}"`));
    assert.match(leaderJs, new RegExp(`const LEADER_MASTER_PW_HASH = "${MASTER_PIN_HASH}"`));
    // 평문이 소스에 새어 들어가면 안 됩니다.
    assert.ok(!serverTs.includes(`'${MASTER_PIN}'`), 'server.ts 에 평문이 남아 있습니다');
    assert.ok(!appJs.includes(`"${MASTER_PIN}"`), 'app.js 에 평문이 남아 있습니다');
    assert.ok(!leaderJs.includes(`"${MASTER_PIN}"`), 'leader-access.js 에 평문이 남아 있습니다');
});

test('서버: 화면 잠금·긴급 공지·관리자 비밀번호가 기존 값과 마스터를 모두 인정한다', () => {
    const out = runTsxJson(`
      (async () => {
        const mod = await import('./server.ts');
        const master = ${JSON.stringify(MASTER_PIN)};
        console.log(JSON.stringify({
          screenMaster: mod.verifyScreenLockPin(master),
          screenExisting: mod.verifyScreenLockPin('7788'),
          screenWrong: mod.verifyScreenLockPin('9999'),
          emergencyMaster: mod.verifyEmergencyNoticePin(master),
          emergencyExisting: mod.verifyEmergencyNoticePin('2468'),
          emergencyWrong: mod.verifyEmergencyNoticePin('9999'),
          adminMaster: await mod.verifyAdminPassword(master),
          adminExisting: await mod.verifyAdminPassword('CustomAdmin!2026'),
          adminWrong: await mod.verifyAdminPassword('9999')
        }));
      })();
    `, {
        SCREEN_LOCK_PIN: '7788',
        EMERGENCY_NOTICE_PIN: '2468',
        ADMIN_PASSWORD: 'CustomAdmin!2026',
        ADMIN_SESSION_SECRET: 'secret-admin-only-key-1234',
        UNLOCK_TOKEN_SECRET: 'secret-screen-only-key-5678'
    });

    assert.equal(out.screenMaster, true, '마스터로 화면 잠금(근무일지 PIN)이 열려야 합니다');
    assert.equal(out.screenExisting, true, '기존 SCREEN_LOCK_PIN 은 그대로 동작해야 합니다');
    assert.equal(out.screenWrong, false);
    assert.equal(out.emergencyMaster, true, '마스터로 긴급 공지 작성 잠금이 열려야 합니다');
    assert.equal(out.emergencyExisting, true, '기존 EMERGENCY_NOTICE_PIN 은 그대로 동작해야 합니다');
    assert.equal(out.emergencyWrong, false);
    assert.equal(out.adminMaster, true, '마스터로 관리자 인증(식단·게시판·티커)이 통과해야 합니다');
    assert.equal(out.adminExisting, true, '기존 ADMIN_PASSWORD 는 그대로 동작해야 합니다');
    assert.equal(out.adminWrong, false);
});

test('클라이언트: 관리자 인증 폴백과 게시글·선박·자료 관리 게이트가 마스터를 인정한다', () => {
    assert.match(appJs, /function isAcceptedAdminPasswordHash\(hex\)/);
    assert.match(appJs, /isAdminSessionVerified \|\| isAcceptedAdminPasswordHash\(inputHash\)/);
    assert.match(appJs, /isAdminSessionVerified \|\| isAcceptedAdminPasswordHash\(enteredHash\)/);
    assert.match(appJs, /inputHash === targetHash \|\| inputHash === ADMIN_MASTER_PW_HASH/);
    // 화면 잠금·긴급 공지의 서버 불통(정적 호스팅) 폴백도 마스터를 인정합니다.
    assert.match(appJs, /async function verifyScreenLockPin[\s\S]{0,1600}?digest === ADMIN_MASTER_PW_HASH/);
    assert.match(appJs, /function getEmergencyPinHashCandidates\(\)[\s\S]{0,200}?ADMIN_MASTER_PW_HASH/);
});

test('조장 모듈: 기존 조장 비밀번호와 마스터를 함께 인정한다', () => {
    assert.match(leaderJs, /enteredHash === LEADER_ACCESS_PW_HASH \|\| enteredHash === LEADER_MASTER_PW_HASH/);
});
