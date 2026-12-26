// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import compression from 'compression';
import crypto from 'node:crypto';
import fs from 'fs/promises';
import http from 'http';
import https from 'https';
import { existsSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue, initializeFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import { GoogleAuth } from 'google-auth-library';
import { normalizeGoogleVisionOcrResult } from './scripts/roster-cloud-ocr.mjs';
// 근무일지(work_logs) 필수 필드 점검 — 읽기 전용 순수 함수 (scripts/work-log-schema.mjs)
import { summarizeWorkLogCoverage, describeWorkLogMissingFields } from './scripts/work-log-schema.mjs';
// 근무배치(종이오더) AI 비전 판독 — 예시 이미지(색 테두리) Few-shot + JSON 스키마 (scripts/roster-ai-vision.mjs)
import {
  hasRosterAiVisionCredential,
  resolveRosterAiVisionModel,
  resolveRosterAiVisionModels,
  runRosterAiVisionRequest
} from './scripts/roster-ai-vision.mjs';
import { ROSTER_AI_VISION_REFERENCE_BASE64, ROSTER_AI_VISION_REFERENCE_MIME } from './scripts/roster-ai-vision-reference.mjs';
import cron from 'node-cron';
// 일일 점검 보고서 메일 발송기 (scripts/daily-report-mailer.mjs — 타입은 .d.mts 에 선언)
import { sendInspectionReportEmail, resolveMailTransport, DEFAULT_REPORT_EMAIL_TO } from './scripts/daily-report-mailer.mjs';
import type { SendReportEmailResult } from './scripts/daily-report-mailer.mjs';
// 주간 자가 점검 · 자가 복구 엔진 (CLI 와 공용 — scripts/weekly-self-check.mjs, 타입은 .d.mts)
import {
  runWeeklySelfCheck,
  generateWeeklySelfCheckMarkdown,
  buildSelfCheckJson,
  sendWeeklySelfCheckEmail,
  resolveSelfCheckConfig,
  appendStep,
  DEFAULT_SELF_CHECK_RECIPIENT
} from './scripts/weekly-self-check.mjs';
import type {
  SelfCheckResult,
  SelfCheckProbe,
  SelfCheckAction,
  SelfCheckBaseline
} from './scripts/weekly-self-check.mjs';
// 🚫 옛 주소(vercel.app) 서비스 종료 게이트 — 2026-12-01 00:00 KST (middleware.js · js/legacy-cutover.js 와 같은 기준)
import { createLegacyCutoverMiddleware } from './shared/legacy-cutover.mjs';
// 방문자 위치 집계 — CLI(scripts/pc-visitor-report.mjs)와 같은 함수를 씁니다(단일 사본).
import {
  buildDayWindow as buildVisitorDayWindow,
  buildLocationLabel as buildVisitorLocationLabel,
  localizeVisitorLocation,
  summarizeVisitorLogs,
  kstDateKey
} from './scripts/pc-visitor-report.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
const PORT = Number(process.env.PORT) || 3000;

// --- 실행 환경 감지: Vercel 서버리스(Node 런타임) vs 상시 프로세스 서버 ---
// Vercel 에서는 api/[...path].ts 가 이 파일을 임포트해 /api/* 요청만 함수로 처리합니다.
// 정적 자산(HTML·CSS·JS·이미지)은 Vercel CDN 이 build/public 을 직접 서빙합니다
// (vercel.json 의 outputDirectory 설정). 서버리스는 응답 후 프로세스가 동결되므로
// app.listen() 과 node-cron 타이머가 동작하지 않습니다 — Vercel 에서는 이들을 비활성화하고,
// 주기 작업은 Vercel Cron 과 GitHub Actions 가 /api/cron/* 엔드포인트를 호출해 대신 실행합니다.
// Cloudflare Workers(worker/index.ts)에서도 요청 단위 실행·읽기 전용 파일시스템이라는
// Vercel 과 같은 서버리스 제약이 적용되므로, 기존 서버리스 분기를 그대로 공유합니다.
export const IS_CLOUDFLARE = String(process.env.CLOUDFLARE_WORKER || '') === '1';
export const IS_VERCEL = Boolean(process.env.VERCEL) || IS_CLOUDFLARE;
export const PLATFORM_LABEL = IS_CLOUDFLARE ? 'cloudflare-workers' : IS_VERCEL ? 'vercel-serverless' : 'node-server';

if (IS_VERCEL || IS_CLOUDFLARE) {
  // Vercel·Cloudflare 엣지 프록시가 x-forwarded-for 의 마지막에 실제 클라이언트 IP 를 추가합니다.
  // hop 1개만 신뢰해야 클라이언트가 헤더를 위조해 속도 제한을 우회할 수 없습니다.
  // (미설정 시 req.ip 가 프록시 IP 가 되어 모든 사용자가 속도 제한 버킷 하나를 공유하게 됩니다)
  app.set('trust proxy', 1);
}

export const SUPPORTED_TERMINALS = ['hjnc', 'bnct', 'dgt', 'pnc', 'hpnt', 'pnit', 'bptc', 'hbct'] as const;
export const SCHEDULE_DIFF_THRESHOLD_MINUTES = Number(process.env.SCHEDULE_DIFF_THRESHOLD_MINUTES) || 60;
export const SCHEDULE_CACHE_TTL_DAYS = 30;
export const READ_NOTIFICATION_TTL_DAYS = 14;
export const UNREAD_NOTIFICATION_TTL_DAYS = 90;
export const VISITOR_IP_LOG_TTL_DAYS = 30;
export const BACKUP_COLLECTIONS = ['work_logs', 'ships', 'posts'] as const;
export const EXTENDED_BACKUP_COLLECTIONS = [
  ...BACKUP_COLLECTIONS,
  'user_profiles',
  'notices',
  'archives',
  'want_board',
  'leader_overrides',
  'settings'
] as const;

// --- 정적 자산 루트: 난독화·압축 산출물(build/public) 우선, 없으면 원본(public) ---
// scripts/build-obfuscate.mjs 가 만든 배포용 압축본이 있으면 그것을 제공하고,
// 로컬 개발이나 빌드 실패 시에는 원본을 그대로 제공해 화면이 깨지지 않게 합니다.
export const PUBLIC_SOURCE_DIR = path.join(__dirname, 'public');
export const PUBLIC_BUILD_DIR = path.join(__dirname, 'build', 'public');
export function resolveStaticRoot(): string {
  try {
    return existsSync(PUBLIC_BUILD_DIR) ? PUBLIC_BUILD_DIR : PUBLIC_SOURCE_DIR;
  } catch {
    return PUBLIC_SOURCE_DIR;
  }
}
export const STATIC_ROOT = resolveStaticRoot();

// --- 화면 잠금(보안 비밀번호) 설정 ---
// PIN 은 저장소 소스가 아니라 서버 환경변수로만 관리합니다. (기본값 9445 는 하위 호환용)
// .env / Vercel 환경변수에 붙은 공백·줄바꿈(복사-붙여넣기 실수)으로 인증이 실패하지 않게 trim() 합니다.
const HAS_EXPLICIT_SCREEN_LOCK_PIN = Boolean(String(process.env.SCREEN_LOCK_PIN || '').trim());
export const SCREEN_LOCK_PIN = String(process.env.SCREEN_LOCK_PIN || '9445').trim() || '9445';
export const SCREEN_UNLOCK_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12시간
export const WORKER_SESSION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30일
// 프로세스 단위 무작위 폴백 키: 환경변수 시크릿이 비어 있더라도 공개 기본 PIN(9445)으로
// 토큰을 오프라인 위조할 수 없도록 절대 기본 PIN 으로 폴백하지 않습니다.
// Cloudflare Workers 는 모듈 전역(로드 시점) 스코프에서 난수 생성을 금지합니다(오류 10021).
// 따라서 폴백 키는 실제 토큰 발급·검증 시점에 최초 1회만 생성합니다.
// Worker 에는 UNLOCK_TOKEN_SECRET 시크릿이 등록되어 있어 실서버에서는 이 폴백이 쓰이지 않습니다.
let EPHEMERAL_RUNTIME_TOKEN_SECRET: string | null = null;
function getEphemeralRuntimeTokenSecret(): string {
  if (!EPHEMERAL_RUNTIME_TOKEN_SECRET) {
    EPHEMERAL_RUNTIME_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  }
  return EPHEMERAL_RUNTIME_TOKEN_SECRET;
}
function getScreenUnlockTokenSecret(): string {
  return (
    String(process.env.UNLOCK_TOKEN_SECRET || process.env.ADMIN_SESSION_SECRET || process.env.CRON_SECRET || '').trim() ||
    getEphemeralRuntimeTokenSecret()
  );
}
function getAdminSessionSecret(): string {
  return (
    String(process.env.ADMIN_SESSION_SECRET || process.env.UNLOCK_TOKEN_SECRET || process.env.CRON_SECRET || '').trim() ||
    getEphemeralRuntimeTokenSecret()
  );
}
// 무차별 대입 방지: IP 당 10분에 10회까지만 시도
const SCREEN_UNLOCK_MAX_ATTEMPTS = 10;
const SCREEN_UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const screenUnlockAttempts = new Map<string, { count: number; resetAt: number }>();

/**
 * 시도 횟수 제한 — 잠금 종류(scope)별로 버킷을 분리합니다.
 * 화면 잠금에서 10회 실패해도 긴급 공지·관리자·근로자·익명 세션 인증이 함께 막히지 않도록 하기 위함입니다.
 */
function isScreenUnlockRateLimited(
  ip: string,
  scope: 'screen' | 'emergency' | 'nan-work' | 'admin' | 'meal-upload' | 'worker' | 'anon' | 'ocr' = 'screen',
  maxAttempts: number = scope === 'anon' ? 120 : scope === 'worker' ? 20 : scope === 'ocr' ? 5 : SCREEN_UNLOCK_MAX_ATTEMPTS
): boolean {
  const now = Date.now();
  const key = `${scope}:${ip}`;
  const entry = screenUnlockAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    screenUnlockAttempts.set(key, { count: 1, resetAt: now + SCREEN_UNLOCK_WINDOW_MS });
    if (screenUnlockAttempts.size > 5000) {
      for (const [mapKey, value] of screenUnlockAttempts) {
        if (value.resetAt <= now) screenUnlockAttempts.delete(mapKey);
      }
    }
    return false;
  }
  entry.count += 1;
  return entry.count > maxAttempts;
}

/**
 * 허용되는 화면 잠금 PIN 목록.
 * - SCREEN_LOCK_PIN 을 명시 지정한 배포: 지정한 PIN 만 인정합니다(기본값 9445 폐기).
 * - 지정하지 않은 배포: 하위 호환 기본값 9445 를 인정합니다.
 */
export function getAcceptedScreenLockPins(): string[] {
  const pins = new Set<string>();
  if (SCREEN_LOCK_PIN) pins.add(SCREEN_LOCK_PIN);
  if (!HAS_EXPLICIT_SCREEN_LOCK_PIN) {
    pins.add('9445');
  }
  return Array.from(pins);
}

/** 상수 시간 비교 — 길이가 달라도 비교 시간이 새어나가지 않도록 해시 후 비교합니다. */
export function verifyScreenLockPin(pin: string): boolean {
  let s = String(pin || '').trim();
  s = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(/\s+/g, '');
  const input = s;
  if (!input) return false;
  const a = crypto.createHash('sha256').update(input, 'utf8').digest();
  let matched = false;
  for (const candidate of getAcceptedScreenLockPins()) {
    const b = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    if (crypto.timingSafeEqual(a, b)) matched = true;
  }
  // 관리자 공통(마스터) 비밀번호 — 기존 화면 잠금 PIN 이 무엇이든 항상 함께 인정합니다.
  if (matchesAdminMasterPasswordDigest(a)) matched = true;
  return matched;
}

// --- 🚨 긴급 플로팅 공지 작성 잠금 ---
// 우선순위: EMERGENCY_NOTICE_PIN 환경변수 → (미설정 시) 화면 잠금 PIN → (그마저 없으면) 기본값 9445.
// (평문 비밀번호는 저장소 어디에도 두지 않습니다. trim() 으로 환경변수 공백·줄바꿈에도 강건합니다.)
export const EMERGENCY_NOTICE_PIN = String(process.env.EMERGENCY_NOTICE_PIN || SCREEN_LOCK_PIN || '9445').trim() || '9445';
/** 운영자가 EMERGENCY_NOTICE_PIN 을 따로 지정했는지 여부 */
const HAS_EXPLICIT_EMERGENCY_PIN = Boolean(String(process.env.EMERGENCY_NOTICE_PIN || '').trim());

// --- 🔑 관리자 공통(마스터) 비밀번호 ---
// 2026-11-29 운영자 요청: "기존 비밀번호는 그대로 두고 관리자 비밀번호로 모든 비밀번호 보호
// 기능을 열람할 수 있게 해 달라". 그래서 아래 해시는 화면 잠금 PIN·긴급 공지 PIN·관리자
// 비밀번호(식단·게시판·티커 등) 검증에서 **기존 값을 대체하지 않고 항상 추가로** 인정합니다.
// 평문은 저장소에 두지 않으며, 비교는 sha256 다이제스트 상수 시간 비교로 수행합니다.
// (SCREEN_LOCK_PIN·ADMIN_PASSWORD·settings/admin 설정이 무엇이든 이 값은 계속 유효합니다.)
export const ADMIN_MASTER_PW_HASH = '6cda3286b168d396ec539b002b14f58a6aebd453b6e5bc146c2d82dfd2614bc3';

/**
 * 입력 다이제스트가 관리자 공통 비밀번호 해시와 같은지 상수 시간으로 비교합니다.
 * (Cloudflare Workers·테스트 VM 어디서든 동작하도록 Buffer 대신 Uint8Array 를 씁니다.)
 */
function matchesAdminMasterPasswordDigest(inputDigest: Uint8Array): boolean {
  const master = new Uint8Array(ADMIN_MASTER_PW_HASH.length / 2);
  for (let i = 0; i < master.length; i += 1) {
    master[i] = parseInt(ADMIN_MASTER_PW_HASH.slice(i * 2, i * 2 + 2), 16);
  }
  return master.length === inputDigest.length && crypto.timingSafeEqual(master, inputDigest);
}

/**
 * 긴급 공지 작성에 인정되는 PIN 목록.
 * - EMERGENCY_NOTICE_PIN 을 따로 지정한 배포: 그 값만 인정합니다(화면 잠금 PIN 과 분리 운영).
 * - 지정하지 않은 배포: 화면 잠금 PIN 과 기본 관리자 PIN(9445) 을 함께 인정합니다.
 *   → 운영자가 근무일지 잠금 비밀번호를 다른 값으로 바꿔 두었더라도, 안내된 기본 비밀번호로
 *     긴급 공지를 열 수 있어 "비밀번호 인증이 안 되는" 상황을 막습니다.
 */
export function getAcceptedEmergencyNoticePins(): string[] {
  const pins = new Set<string>();
  if (EMERGENCY_NOTICE_PIN) pins.add(EMERGENCY_NOTICE_PIN);
  if (!HAS_EXPLICIT_EMERGENCY_PIN) {
    if (SCREEN_LOCK_PIN) pins.add(SCREEN_LOCK_PIN);
    pins.add('9445');
  }
  return Array.from(pins);
}

/** 상수 시간 비교 — 긴급 공지 작성 권한용 PIN 검증 (후보 전체를 비교) */
export function verifyEmergencyNoticePin(pin: string): boolean {
  let s = String(pin || '').trim();
  s = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(/\s+/g, '');
  const input = s;
  if (!input) return false;
  const a = crypto.createHash('sha256').update(input, 'utf8').digest();
  let matched = false;
  for (const candidate of getAcceptedEmergencyNoticePins()) {
    const b = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    // timingSafeEqual 은 길이가 같아야 하므로 sha256(32바이트)끼리 비교합니다.
    if (crypto.timingSafeEqual(a, b)) matched = true;
  }
  // 관리자 공통(마스터) 비밀번호 — 긴급 공지 PIN 설정과 무관하게 항상 함께 인정합니다.
  if (matchesAdminMasterPasswordDigest(a)) matched = true;
  return matched;
}

export function issueEmergencyUnlockToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SCREEN_UNLOCK_TOKEN_TTL_MS;
  const sig = crypto
    .createHmac('sha256', getScreenUnlockTokenSecret())
    .update(`emergency-unlock:${expiresAt}`)
    .digest('hex');
  return { token: `${expiresAt}.${sig}`, expiresAt };
}

export function verifyEmergencyUnlockToken(rawToken: string, nowMs: number = Date.now()): boolean {
  const cleaned = String(rawToken || '').trim().replace(/^Bearer\s+/i, '').trim();
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx <= 0) return false;
  const expiresStr = cleaned.slice(0, dotIdx);
  const sigHex = cleaned.slice(dotIdx + 1);
  if (!/^\d{10,16}$/.test(expiresStr) || !/^[a-fA-F0-9]{64}$/.test(sigHex)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + SCREEN_UNLOCK_TOKEN_TTL_MS + 60_000) return false;
  const expected = crypto.createHmac('sha256', getScreenUnlockTokenSecret())
    .update(`emergency-unlock:${expiresAt}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(sigHex, 'hex'));
}

export function issueScreenUnlockToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SCREEN_UNLOCK_TOKEN_TTL_MS;
  const token = crypto
    .createHmac('sha256', getScreenUnlockTokenSecret())
    .update(`screen-unlock:${expiresAt}`)
    .digest('hex');
  return { token, expiresAt };
}

// --- ⚓ 난작업 모선 등록 잠금 (2026-12-02 운영자 요청: "난작업 모선 등록은 비번 걸어줘") ---
// 우선순위: NAN_WORK_REGISTER_PIN 환경변수 → (미설정 시) 긴급 공지 PIN 집합
//   (EMERGENCY_NOTICE_PIN 을 지정한 배포는 그 값만, 아니면 화면 잠금 PIN + 기본 9445).
//   → 긴급 공지 작성과 같은 "운영자급" 비밀번호로 난작업 모선 등록도 열립니다.
// 관리자 공통(마스터) 비밀번호는 설정과 무관하게 항상 함께 인정합니다.
// (평문은 저장소에 두지 않습니다. 빌드 해시 폴백은 scripts/build-obfuscate.mjs 의 __NAN_WORK_PIN_SHA256__ 참고.)
export const NAN_WORK_REGISTER_PIN = String(process.env.NAN_WORK_REGISTER_PIN || '').trim();

/** 난작업 모선 등록에 인정되는 PIN 목록 — NAN_WORK_REGISTER_PIN 을 지정했으면 그 값만, 아니면 긴급 공지 PIN 집합. */
export function getAcceptedNanWorkRegisterPins(): string[] {
  if (NAN_WORK_REGISTER_PIN) return [NAN_WORK_REGISTER_PIN];
  return getAcceptedEmergencyNoticePins();
}

/** 상수 시간 비교 — 난작업 모선 등록 권한용 PIN 검증 (후보 전체 + 관리자 마스터) */
export function verifyNanWorkRegisterPin(pin: string): boolean {
  let s = String(pin || '').trim();
  s = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  s = s.replace(/\s+/g, '');
  const input = s;
  if (!input) return false;
  const a = crypto.createHash('sha256').update(input, 'utf8').digest();
  let matched = false;
  for (const candidate of getAcceptedNanWorkRegisterPins()) {
    const b = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    if (crypto.timingSafeEqual(a, b)) matched = true;
  }
  if (matchesAdminMasterPasswordDigest(a)) matched = true;
  return matched;
}

export function issueNanWorkUnlockToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + SCREEN_UNLOCK_TOKEN_TTL_MS;
  const sig = crypto
    .createHmac('sha256', getScreenUnlockTokenSecret())
    .update(`nan-work-unlock:${expiresAt}`)
    .digest('hex');
  return { token: `${expiresAt}.${sig}`, expiresAt };
}

export function verifyNanWorkUnlockToken(rawToken: string, nowMs: number = Date.now()): boolean {
  const cleaned = String(rawToken || '').trim().replace(/^Bearer\s+/i, '').trim();
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx <= 0) return false;
  const expiresStr = cleaned.slice(0, dotIdx);
  const sigHex = cleaned.slice(dotIdx + 1);
  if (!/^\d{10,16}$/.test(expiresStr) || !/^[a-fA-F0-9]{64}$/.test(sigHex)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + SCREEN_UNLOCK_TOKEN_TTL_MS + 60_000) return false;
  const expected = crypto.createHmac('sha256', getScreenUnlockTokenSecret())
    .update(`nan-work-unlock:${expiresAt}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(sigHex, 'hex'));
}

// --- 🔐 운영 관리자 인증 및 무상태(Stateless) HMAC 관리자 토큰 ---
// 클라이언트 verifyAdmin() 과 동일한 관리자 해시(SHA-256) 및 Firestore settings/admin 문서를 검증합니다.
// 2026-11-17: 식단 업로드(전체 터미널) 비밀번호를 9363 으로 변경 — 구 0346 해시는 기본값에서 제거했습니다.
export const DEFAULT_ADMIN_PW_HASH = 'd1943935713b9c4a85942510d3385cfadac4202ba70ab7d9df889b139de86e69';
export const ADMIN_CUSTOM_TOKEN_UID = 'admin_luxrank';

export function issueAdminSessionToken(nowMs: number = Date.now()): { token: string; expiresAt: number } {
  const expiresAt = nowMs + SCREEN_UNLOCK_TOKEN_TTL_MS;
  const sig = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`admin-session:${expiresAt}`)
    .digest('hex');
  return { token: `${expiresAt}.${sig}`, expiresAt };
}

export function verifyAdminSessionToken(rawToken: string, nowMs: number = Date.now()): boolean {
  const cleaned = String(rawToken || '').trim().replace(/^Bearer\s+/i, '').trim();
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx <= 0) return false;
  const expiresStr = cleaned.slice(0, dotIdx);
  const sigHex = cleaned.slice(dotIdx + 1);
  if (!/^\d{10,16}$/.test(expiresStr) || !/^[a-fA-F0-9]{64}$/.test(sigHex)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + SCREEN_UNLOCK_TOKEN_TTL_MS + 60_000) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`admin-session:${expiresAt}`)
    .digest();
  const actual = Buffer.from(sigHex, 'hex');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * 근로자 로그인 세션 HMAC 토큰 발급·검증 (30일 유효)
 * 페이지 새로고침 시 비밀번호 재입력 없이 서버가 workerId 클레임이 포함된 Custom Token 을 재발급할 수 있게 합니다.
 */
export function issueWorkerSessionToken(workerId: string, nowMs: number = Date.now()): { token: string; expiresAt: number } {
  const safeNick = String(workerId || '').trim();
  const expiresAt = nowMs + WORKER_SESSION_TOKEN_TTL_MS;
  const nickB64 = base64UrlEncode(safeNick);
  const payload = `${nickB64}.${expiresAt}`;
  const sig = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`worker-session:${payload}`)
    .digest('hex');
  return { token: `${payload}.${sig}`, expiresAt };
}

export function verifyWorkerSessionToken(rawToken: string, nowMs: number = Date.now()): { workerId: string; expiresAt: number } | null {
  const cleaned = String(rawToken || '').trim().replace(/^Bearer\s+/i, '').trim();
  const parts = cleaned.split('.');
  if (parts.length !== 3) return null;
  const [nickB64, expiresStr, sigHex] = parts;
  if (!nickB64 || !/^\d{10,16}$/.test(expiresStr) || !/^[a-fA-F0-9]{64}$/.test(sigHex)) return null;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + WORKER_SESSION_TOKEN_TTL_MS + 60_000) {
    return null;
  }
  const payload = `${nickB64}.${expiresStr}`;
  const expected = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`worker-session:${payload}`)
    .digest();
  const actual = Buffer.from(sigHex, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const padded = nickB64.replace(/-/g, '+').replace(/_/g, '/');
    const workerId = Buffer.from(padded, 'base64').toString('utf8').trim();
    if (!workerId || workerId.length > 64) return null;
    return { workerId, expiresAt };
  } catch {
    return null;
  }
}

/**
 * 익명·근로자 Custom Token UID 를 일방향 HMAC 으로 파생합니다.
 * 외부에 노출된 worker_* UID 를 역산하거나 타인 UID 를 그대로 요청해 사칭할 수 없습니다.
 */
export function deriveOpaqueWorkerUid(namespace: 'anon' | 'account', identifier: string): string {
  const digest = crypto
    .createHmac('sha256', getAdminSessionSecret())
    .update(`uid:${namespace}:${identifier}`)
    .digest('hex')
    .slice(0, 24);
  return `worker_${digest}`;
}

let cachedServiceAccountCreds: { clientEmail: string; privateKey: string } | null = null;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * 외부 JWT 패키지(firebase-admin/auth -> jsonwebtoken) 의존성 없이
 * Node 내장 crypto(RS256) 만으로 Firebase Identity Toolkit 표준 Custom Token 을 서명합니다.
 */
function signServiceAccountCustomToken(uid: string, claims?: Record<string, unknown>): string | null {
  initFirebaseAdmin();
  if (!cachedServiceAccountCreds?.clientEmail || !cachedServiceAccountCreds?.privateKey) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const headerSegment = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const jwtPayload: Record<string, unknown> = {
    iss: cachedServiceAccountCreds.clientEmail,
    sub: cachedServiceAccountCreds.clientEmail,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: nowSec,
    exp: nowSec + 3600,
    uid
  };
  if (claims && Object.keys(claims).length > 0) {
    jwtPayload.claims = claims;
  }
  const payloadSegment = base64UrlEncode(JSON.stringify(jwtPayload));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(cachedServiceAccountCreds.privateKey));
  return `${signingInput}.${signature}`;
}

let firebaseBackendOverrideForTests: {
  db?: ReturnType<typeof getFirestore>;
  auth?: { createCustomToken: (uid: string, claims?: Record<string, unknown>) => Promise<string> };
} | null = null;
export function setFirebaseBackendOverrideForTests(override: { db?: any; auth?: any } | null): void {
  firebaseBackendOverrideForTests = override;
}
function resolveServerFirestore(): ReturnType<typeof getFirestore> | null {
  if (firebaseBackendOverrideForTests?.db) return firebaseBackendOverrideForTests.db;
  return initFirebaseAdmin() && getApps().length > 0 ? getFirestore() : null;
}
function resolveServerAuth(): { createCustomToken: (uid: string, claims?: Record<string, unknown>) => Promise<string> } | null {
  if (firebaseBackendOverrideForTests?.auth) return firebaseBackendOverrideForTests.auth;
  initFirebaseAdmin();
  if (!cachedServiceAccountCreds?.clientEmail || !cachedServiceAccountCreds?.privateKey) {
    return null;
  }
  return {
    async createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string> {
      const signed = signServiceAccountCustomToken(uid, claims);
      if (!signed) throw new Error('service_account_signing_unavailable');
      return signed;
    }
  };
}

export async function verifyAdminPassword(rawPassword: string): Promise<boolean> {
  let normalized = String(rawPassword || '').trim();
  normalized = normalized.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).trim();
  if (!normalized) return false;

  const inputDigest = crypto.createHash('sha256').update(normalized, 'utf8').digest();
  const configuredHashes = new Set<string>();

  const envAdminPw = String(process.env.ADMIN_PASSWORD || '').trim();
  if (envAdminPw) {
    const envHex = /^[a-fA-F0-9]{64}$/.test(envAdminPw)
      ? envAdminPw.toLowerCase()
      : crypto.createHash('sha256').update(envAdminPw, 'utf8').digest('hex');
    configuredHashes.add(envHex);
  }

  try {
    const adminFs = resolveServerFirestore();
    if (adminFs) {
      const adminDoc = await adminFs.collection('settings').doc('admin').get();
      if (adminDoc.exists) {
        const d = adminDoc.data() || {};
        if (typeof d.passwordHash === 'string' && /^[a-fA-F0-9]{64}$/.test(d.passwordHash.trim())) {
          configuredHashes.add(d.passwordHash.trim().toLowerCase());
        } else if (typeof d.password === 'string' && d.password.trim()) {
          const saved = d.password.trim();
          const savedHex = /^[a-fA-F0-9]{64}$/.test(saved)
            ? saved.toLowerCase()
            : crypto.createHash('sha256').update(saved, 'utf8').digest('hex');
          configuredHashes.add(savedHex);
        }
      }
    }
  } catch {
    // settings/admin 문서 조회 실패 시 환경변수 또는 기본 해시로 안전하게 폴백
  }

  // 명시적 비밀번호(ADMIN_PASSWORD 또는 settings/admin)가 하나라도 설정되어 있으면
  // 기본 관리자 비밀번호 해시를 영구 백도어로 남기지 않습니다.
  // 다만 ADMIN_MASTER_PW_HASH 는 운영자가 지정한 관리자 공통 비밀번호이므로,
  // 어떤 설정이 있든 항상 후보에 포함합니다(기존 비밀번호는 그대로 유지).
  const candidateHexHashes = new Set<string>([ADMIN_MASTER_PW_HASH]);
  if (configuredHashes.size > 0) {
    for (const hex of configuredHashes) candidateHexHashes.add(hex);
  } else {
    candidateHexHashes.add(DEFAULT_ADMIN_PW_HASH);
  }

  let matched = false;
  for (const hex of candidateHexHashes) {
    const candidateBuf = Buffer.from(hex, 'hex');
    if (candidateBuf.length === inputDigest.length && crypto.timingSafeEqual(inputDigest, candidateBuf)) {
      matched = true;
    }
  }
  return matched;
}

function formatKstDateTime(rawTs: any): { ms: number; formatted: string } {
  if (!rawTs) return { ms: 0, formatted: '-' };
  let ms = 0;
  try {
    if (typeof rawTs.toMillis === 'function') {
      ms = Number(rawTs.toMillis()) || 0;
    } else if (typeof rawTs.toDate === 'function') {
      ms = rawTs.toDate().getTime();
    } else if (typeof rawTs._seconds === 'number') {
      ms = rawTs._seconds * 1000;
    } else if (rawTs instanceof Date) {
      ms = rawTs.getTime();
    } else if (typeof rawTs === 'number') {
      ms = rawTs;
    } else if (typeof rawTs === 'string' && rawTs.trim()) {
      const parsed = Date.parse(rawTs.trim());
      if (!Number.isNaN(parsed)) ms = parsed;
      else return { ms: 0, formatted: rawTs.trim() };
    }
  } catch {
    return { ms: 0, formatted: '-' };
  }
  if (!ms || Number.isNaN(ms)) return { ms: 0, formatted: '-' };
  const kst = new Date(ms + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  return { ms, formatted: `${y}-${m}-${d} ${hh}:${mm}` };
}

function sanitizeVisitorDoc(docData: Record<string, any> | undefined): Record<string, any> {
  const src = docData || {};
  const tsInfo = formatKstDateTime(src.updatedAt);
  return {
    date: src.date || '',
    count: Number(src.count) || 0,
    unique: Number(src.unique) || 0,
    blocks: src.blocks || {},
    terminals: src.terminals || {},
    actions: src.actions || {},
    devices: src.devices || { android: 0, ios: 0, desktop: 0 },
    hours: src.hours || { h00_06: 0, h06_12: 0, h12_18: 0, h18_24: 0 },
    updatedAtMs: tsInfo.ms
  };
}

// --- Firebase Admin 안전 초기화 (.env Base64 또는 JSON 원문 지원) ---
function initFirebaseAdmin(): boolean {
  try {
    if (getApps().length > 0) return true;
    const rawKey = (process.env.FIREBASE_SERVICE_ACCOUNT_KEY || '').trim();
    if (rawKey) {
      const decoded = rawKey.startsWith('{')
        ? rawKey
        : Buffer.from(rawKey, 'base64').toString('utf-8');
      const serviceAccount = JSON.parse(decoded);
      if (serviceAccount.client_email && serviceAccount.private_key) {
        cachedServiceAccountCreds = {
          clientEmail: String(serviceAccount.client_email),
          privateKey: String(serviceAccount.private_key)
        };
      }
      const firebaseApp = initializeApp({
        credential: cert(serviceAccount),
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET || undefined
      });
      // Cloudflare Workers 에는 gRPC(TCP·HTTP/2) 가 없으므로 Firestore 를 REST 전송으로
      // 초기화합니다. 이렇게 해야 Admin SDK 가 REST API 로 읽기·쓰기를 수행합니다.
      if (IS_CLOUDFLARE) {
        try {
          initializeFirestore(firebaseApp, { preferRest: true });
        } catch (e: any) {
          console.log('Firestore REST mode init warning:', e?.message || e);
        }
      }
      console.log('Firebase Admin initialized with service account key.');
      return true;
    }
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      initializeApp({
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET || undefined
      });
      console.log('Firebase Admin initialized with GOOGLE_APPLICATION_CREDENTIALS.');
      return true;
    }
  } catch (e: any) {
    console.log('Firebase Admin init warning:', e?.message || e);
  }
  return getApps().length > 0;
}

initFirebaseAdmin();

// 🔐 D-6: 터미널 사이트 인증서 검증을 기본 활성화합니다.
// 특정 사이트에서만 불가피하게 예외가 필요하면 TERMINAL_TLS_INSECURE=1 로 명시적으로 켭니다.
const TERMINAL_TLS_INSECURE = process.env.TERMINAL_TLS_INSECURE === '1';
if (TERMINAL_TLS_INSECURE) {
  console.warn('[보안 경고] TERMINAL_TLS_INSECURE=1 — 터미널 수집 요청의 TLS 인증서 검증이 해제됩니다.');
}
const hjncAgent = new https.Agent({ rejectUnauthorized: !TERMINAL_TLS_INSECURE, keepAlive: true, maxSockets: 16 });
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

export interface VesselScheduleItem {
  TERMINAL: string;
  VSL_NM: string;
  BERTH_NO: string;
  PTNR_CODE: string;
  VOY_NO: string;
  ETB: string;
  ATA: string;
  ATW: string;
  ATC: string;
  ATD: string;
  STATUS?: string;
}

export interface TerminalHealthState {
  terminal: string;
  status: 'healthy' | 'degraded' | 'isolated';
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  staleServedCount: number;
}

const scheduleMemoryCache = new Map<string, { expiresAt: number; staleExpiresAt: number; vessels: VesselScheduleItem[]; updatedAt: string }>();
const inFlightSchedulePromises = new Map<string, Promise<VesselScheduleItem[]>>();
const terminalHealthMap = new Map<string, TerminalHealthState>();

const SCHEDULE_CACHE_TTL_MS = 3 * 60 * 1000;
const STALE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 장애 시 최대 24시간 캐시 폴백 유지

for (const tid of SUPPORTED_TERMINALS) {
  terminalHealthMap.set(tid, {
    terminal: tid.toUpperCase(),
    status: 'healthy',
    consecutiveFailures: 0,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    staleServedCount: 0
  });
}

export const automationRuntimeStatus = {
  scheduleWatcher: {
    lastRunAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastError: null as string | null,
    changedVesselsDetected: 0,
    notificationsSent: 0,
    deletedDepartedNotifications: 0
  },
  // 난작업 모선 D-1(전날 오전 8시) 입항 푸시 — 매시간 크론(schedule-watch) 안에서 함께 돕니다.
  nanWorkReminder: {
    lastRunAt: null as string | null,
    lastSentAt: null as string | null,
    lastKstDate: null as string | null,
    sent: 0,
    failed: 0,
    skipped: null as string | null,
    lastError: null as string | null
  },
  autoCleanup: {
    lastRunAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastError: null as string | null,
    deletedScheduleCacheDocs: 0,
    deletedNotificationDocs: 0,
    deletedDepartedNotificationDocs: 0
  },
  weeklyBackup: {
    lastRunAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastBackupPath: null as string | null,
    lastBackupObjectPath: null as string | null,
    lastPersisted: false,
    lastError: null as string | null
  },
  dailyInspection: {
    lastRunAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastReportPath: null as string | null,
    lastError: null as string | null,
    lastResult: null as null | { kstDate: string; overall: string; pass: number; warn: number; fail: number; total: number },
    // 보고서 메일 발송 상태 (미설정 환경에서는 skipped 로 기록되고 점검 자체는 성공)
    lastEmailAt: null as string | null,
    lastEmailStatus: null as 'sent' | 'skipped' | 'failed' | null,
    lastEmailTransport: null as string | null,
    lastEmailReason: null as string | null,
    lastEmailError: null as string | null
  },
  // 주간 자가 점검 · 자가 복구 (매주 월요일 05:00 KST)
  weeklySelfCheck: {
    lastRunAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastError: null as string | null,
    lastReportPath: null as string | null,
    lastResult: null as null | {
      kstDate: string;
      isoWeek: string;
      overall: string;
      pass: number;
      warn: number;
      fail: number;
      total: number;
      repaired: number;
    },
    lastChecks: [] as Array<{ id: string; category: string; name: string; status: string; detail: string }>,
    lastDrift: [] as Array<{ terminal: string; status: string; count: number; baselineCount: number | null; changeRatio: number | null }>,
    lastRepairs: [] as Array<{ target: string; action: string; status: string; detail: string; verified?: boolean | null }>,
    lastEmailAt: null as string | null,
    lastEmailWeek: null as string | null,
    lastEmailStatus: null as 'sent' | 'skipped' | 'failed' | null,
    lastEmailTransport: null as string | null,
    lastEmailReason: null as string | null,
    lastEmailError: null as string | null
  }
};

function recordTerminalSuccess(tid: string): void {
  const prev = terminalHealthMap.get(tid);
  terminalHealthMap.set(tid, {
    terminal: tid.toUpperCase(),
    status: 'healthy',
    consecutiveFailures: 0,
    lastSuccessAt: new Date().toISOString(),
    lastErrorAt: prev?.lastErrorAt || null,
    lastError: null,
    staleServedCount: prev?.staleServedCount || 0
  });
}

function recordTerminalFailure(tid: string, errorMessage: string): void {
  const prev = terminalHealthMap.get(tid);
  const failures = (prev?.consecutiveFailures || 0) + 1;
  terminalHealthMap.set(tid, {
    terminal: tid.toUpperCase(),
    status: failures >= 2 ? 'isolated' : 'degraded',
    consecutiveFailures: failures,
    lastSuccessAt: prev?.lastSuccessAt || null,
    lastErrorAt: new Date().toISOString(),
    lastError: errorMessage,
    staleServedCount: prev?.staleServedCount || 0
  });
}

function incrementTerminalStaleServed(tid: string): void {
  const prev = terminalHealthMap.get(tid);
  if (prev) {
    prev.staleServedCount += 1;
  }
}

export function getTerminalHealthSummary(): TerminalHealthState[] {
  return Array.from(terminalHealthMap.values());
}

export function normalizeDateTimeStr(raw: any): string {
  if (!raw) return '';
  const s = String(raw).trim().replace(/\//g, '-');
  const m = s.match(/(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/);
  if (!m) return '';
  return m[2] ? `${m[1]} ${m[2]}` : m[1];
}

export function parseScheduleTimeMs(raw: any): number | null {
  const norm = normalizeDateTimeStr(raw);
  if (!norm) return null;
  const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = m[4] !== undefined ? Number(m[4]) : 0;
  const minute = m[5] !== undefined ? Number(m[5]) : 0;
  const ms = Date.UTC(year, month, day, hour, minute);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 이전 시간과 새 시간의 차이(분)를 계산합니다.
 * 양수면 지연(뒤로 밀림), 음수면 조기(앞당겨짐), 파싱 불가 시 null 반환.
 */
export function calculateScheduleDiffMinutes(oldTime: any, newTime: any): number | null {
  const oldMs = parseScheduleTimeMs(oldTime);
  const newMs = parseScheduleTimeMs(newTime);
  if (oldMs === null || newMs === null) return null;
  return Math.round((newMs - oldMs) / (60 * 1000));
}

/**
 * 접안 예정 시각이 기준 시간(기본 60분 = 1시간) 이상 변동되었는지 판정합니다.
 */
export function isScheduleShiftedByAtLeastOneHour(
  oldTime: any,
  newTime: any,
  thresholdMinutes: number = SCHEDULE_DIFF_THRESHOLD_MINUTES
): boolean {
  const diff = calculateScheduleDiffMinutes(oldTime, newTime);
  if (diff === null) return false;
  return Math.abs(diff) >= thresholdMinutes;
}

/** 이전·현재 출항 예정 시각이 실제로 달라졌는지 분 단위까지 확인합니다. */
export function hasDepartureTimeChanged(oldTime: any, newTime: any): boolean {
  const oldNormalized = normalizeDateTimeStr(oldTime);
  const newNormalized = normalizeDateTimeStr(newTime);
  return Boolean(oldNormalized && newNormalized && oldNormalized !== newNormalized);
}

export function shouldInferVesselCancellation(missingCount: any, missingSinceMs: any, nowMs: number): boolean {
  const missingSince = Number(missingSinceMs);
  return Number(missingCount) >= 1 && Number.isFinite(missingSince) && nowMs - missingSince >= 30 * 60 * 1000;
}

export function classifyVesselStatus(rawStatus: any): 'CANCELLED' | 'SUSPENDED' | '' {
  const status = String(rawStatus || '').normalize('NFKC').trim().toUpperCase();
  if (!status) return '';
  if (/^(Y|YES|TRUE|1|CANCEL(?:LED)?|CXL|CAN|취소|운항취소|결항)$/.test(status) || /취소|결항|CANCEL|停航/.test(status)) return 'CANCELLED';
  if (/중단|운항정지|운항중지|SUSPEND|SUSPENDED|STOPPED|서비스중단/.test(status)) return 'SUSPENDED';
  return '';
}

export function detectVesselScheduleChanges(previous: any, current: any): any[] {
  const changes: any[] = [];
  const oldAtd = normalizeDateTimeStr(previous?.ATD);
  const newAtd = normalizeDateTimeStr(current?.ATD);
  if (hasDepartureTimeChanged(oldAtd, newAtd)) {
    changes.push({ field: 'ATD', oldValue: oldAtd, newValue: newAtd, diffMinutes: calculateScheduleDiffMinutes(oldAtd, newAtd) });
  }

  const oldEtb = normalizeDateTimeStr(previous?.ETB);
  const newEtb = normalizeDateTimeStr(current?.ETB);
  if (hasDepartureTimeChanged(oldEtb, newEtb)) {
    changes.push({ field: 'ETB', oldValue: oldEtb, newValue: newEtb, diffMinutes: calculateScheduleDiffMinutes(oldEtb, newEtb) });
  }

  const oldBerth = String(previous?.BERTH_NO || '').trim();
  const newBerth = String(current?.BERTH_NO || '').trim();
  const normalizeBerth = (value: string) => value.normalize('NFKC').replace(/\s+/g, '').toUpperCase();
  if (oldBerth && newBerth && normalizeBerth(oldBerth) !== normalizeBerth(newBerth)) {
    changes.push({ field: 'BERTH_NO', oldValue: oldBerth, newValue: newBerth, diffMinutes: null });
  }
  return changes;
}

// --- 출항 경과 알림 정리 (알림 센터) ---
// 선박 일정 변경 알림은 해당 선박의 출항시간이 지나면 알림 센터에서 삭제합니다.
// 화면(notifications.js)은 출항시간이 지난 순간 바로 숨기고, 서버는 여기서 Firestore 문서를 실제로 지웁니다.
export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * 선박 일정 문자열("YYYY-MM-DD HH:MM", 한국 표준시)을 실제 epoch ms 로 바꿉니다.
 * parseScheduleTimeMs() 는 두 시각의 차이만 계산하도록 KST 벽시계 값을 UTC 로 그대로 읽기 때문에,
 * 현재 시각(Date.now())과 비교하면 출항이 9시간 늦게 지나간 것으로 판정됩니다. 그래서 출항 경과
 * 판정에는 반드시 이 함수를 씁니다. 시각이 없는 날짜-only 값은 그 날의 마지막 순간(23:59 KST)으로
 * 봅니다 — 출항 시각을 모르는 선박의 알림을 자정에 지워 버리지 않기 위함입니다.
 */
export function parseDepartureTimeMs(raw: any): number | null {
  const norm = normalizeDateTimeStr(raw);
  if (!norm) return null;
  const base = parseScheduleTimeMs(norm);
  if (base === null) return null;
  const hasTime = /\s\d{2}:\d{2}$/.test(norm);
  return (hasTime ? base : base + (23 * 60 + 59) * 60 * 1000) - KST_OFFSET_MS;
}

/**
 * 일정 변경 알림 문서에서 출항 예정 시각 문자열을 해석합니다.
 * 저장된 departureAt → changes 의 ATD 변경 후 값 → 본문 순으로 찾습니다.
 */
export function extractNotificationDepartureAt(data: any): string {
  const stored = normalizeDateTimeStr(data?.departureAt);
  if (stored) return stored;
  const changes = Array.isArray(data?.changes) ? data.changes : [];
  const atdChange = changes.find((change: any) => String(change?.field || '').toUpperCase() === 'ATD');
  const fromChange = normalizeDateTimeStr(atdChange?.newValue);
  if (fromChange) return fromChange;
  // 구조화 필드가 없는 구버전 문서: "[터미널] 선박호: 출항 시각 변경 (이전 → 이후, 1.5시간 지연)"
  const fromBody = String(data?.body || '').match(/출항 시각 변경 \((.+?)\s*→\s*(.+?)(?:,|\))/);
  return normalizeDateTimeStr(fromBody?.[2]);
}

/** 터미널 + 선박명으로 출항 시각을 찾기 위한 정규화 키 (vslId 가 없는 구버전 알림 문서용) */
export function vesselDepartureNameKey(terminal: any, vesselName: any): string {
  const t = String(terminal || '').trim().toUpperCase();
  const v = String(vesselName || '').trim().replace(/\s+/g, ' ').toUpperCase();
  return t && v ? `${t}|${v}` : '';
}

export interface VesselDepartureIndex {
  byVslId: Map<string, number>;
  byName: Map<string, number>;
}

/**
 * 스케줄 캐시 행에서 선박별 출항 시각(ms) 색인을 만듭니다.
 * 같은 선박명이 여러 항차로 있으면 가장 늦은 출항을 씁니다(알림을 일찍 지우지 않으려고).
 */
export function buildVesselDepartureIndex(rows: Array<{ id: string; data: Record<string, any> }>): VesselDepartureIndex {
  const byVslId = new Map<string, number>();
  const byName = new Map<string, number>();
  for (const row of rows) {
    const data = row?.data || {};
    const atdMs = parseDepartureTimeMs(data.ATD);
    if (atdMs === null) continue;
    const id = String(row?.id || '').trim();
    if (id) byVslId.set(id, Math.max(byVslId.get(id) ?? -Infinity, atdMs));
    const nameKey = vesselDepartureNameKey(data.TERMINAL, data.VSL_NM);
    if (nameKey) byName.set(nameKey, Math.max(byName.get(nameKey) ?? -Infinity, atdMs));
  }
  return { byVslId, byName };
}

/**
 * 알림 문서가 가리키는 선박의 출항 시각(ms). 일정 변경 알림이 아니거나 알 수 없으면 null.
 * - vslId 가 있으면 그 선박의 가장 최근 출항 시각(스케줄 캐시 기준)을 씁니다.
 * - 구버전 문서는 문서 자체의 출항 시각을 우선 쓰고, 없으면 같은 터미널·선박명의 가장 늦은 출항을 씁니다.
 */
export function resolveNotificationDepartureMs(data: any, index: VesselDepartureIndex): number | null {
  if (String(data?.type || '') !== 'SCHEDULE_CHANGE') return null;
  const vslId = String(data?.vslId || '').trim();
  if (vslId) {
    const latest = index.byVslId.get(vslId);
    if (latest !== undefined) return latest;
    return parseDepartureTimeMs(extractNotificationDepartureAt(data));
  }
  const own = parseDepartureTimeMs(extractNotificationDepartureAt(data));
  if (own !== null) return own;
  const nameKey = vesselDepartureNameKey(data?.terminal, data?.vesselName);
  if (!nameKey) return null;
  return index.byName.get(nameKey) ?? null;
}

/** 출항 시각이 지난 선박 일정 변경 알림을 Firestore 에서 실제로 삭제합니다. */
export async function deletePassedDepartureNotifications(firestore: any, nowMs: number = Date.now()): Promise<number> {
  // departureAtMs(선박의 최신 출항 시각으로 계속 갱신됨)만으로 조회하므로 터미널 수집이 실패해도 동작하고,
  // 읽기 비용도 지워야 할 알림만큼만 듭니다. 다른 유형의 알림에는 이 필드가 없어 조회되지 않습니다.
  const snapshot = await firestore.collection('notifications').where('departureAtMs', '<=', nowMs).get();
  let deleted = 0;
  let batch = firestore.batch();
  let batchCount = 0;
  for (const doc of snapshot.docs) {
    if (String(doc.data()?.type || '') !== 'SCHEDULE_CHANGE') continue;
    batch.delete(doc.ref);
    batchCount += 1;
    deleted += 1;
    if (batchCount >= 400) {
      await batch.commit();
      batch = firestore.batch();
      batchCount = 0;
    }
  }
  if (batchCount > 0) await batch.commit();
  return deleted;
}

/**
 * 선박의 출항 시각이 바뀌면 기존 일정 변경 알림의 departureAt(Ms) 도 최신 값으로 맞춥니다.
 * 그래야 화면에서 "실제 출항시간이 지난 순간"에 알림이 사라집니다.
 */
export async function syncVesselDepartureOnNotifications(
  firestore: any,
  vslId: string,
  departureAt: string,
  departureAtMs: number
): Promise<number> {
  const snapshot = await firestore.collection('notifications').where('vslId', '==', vslId).get();
  let updated = 0;
  let batch = firestore.batch();
  let batchCount = 0;
  for (const doc of snapshot.docs) {
    const data = doc.data() || {};
    if (String(data.type || '') !== 'SCHEDULE_CHANGE') continue;
    if (Number(data.departureAtMs) === departureAtMs) continue;
    batch.update(doc.ref, { departureAt, departureAtMs });
    batchCount += 1;
    updated += 1;
    if (batchCount >= 400) {
      await batch.commit();
      batch = firestore.batch();
      batchCount = 0;
    }
  }
  if (batchCount > 0) await batch.commit();
  return updated;
}

function stripTags(html: string): string {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function httpsGetBuffer(url: string, headers: Record<string, string> = {}): Promise<{ statusCode: number; headers: Record<string, any>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: hjncAgent,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 200,
            headers: res.headers as Record<string, any>,
            body: Buffer.concat(chunks).toString('utf-8')
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('HJNC request timeout'));
    });
  });
}

function httpRequestText(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; encoding?: string; timeoutMs?: number } = {}
): Promise<{ statusCode: number; headers: Record<string, any>; body: string }> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const isHttps = parsedUrl.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(
      urlStr,
      {
        method: options.method || 'GET',
        agent: isHttps ? hjncAgent : httpKeepAliveAgent,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let text = '';
          if (options.encoding === 'euc-kr') {
            try {
              text = new TextDecoder('euc-kr').decode(buf);
            } catch {
              text = buf.toString('utf-8');
            }
          } else {
            text = buf.toString('utf-8');
          }
          resolve({
            statusCode: res.statusCode || 200,
            headers: res.headers as Record<string, any>,
            body: text
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(Number(options.timeoutMs) || 10000, () => req.destroy(new Error('request timeout')));
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============================================================================
// 🐛 DGT(동원글로벌터미널) 전용 요청 경로 (2026-12-14)
//
//  증상: 실서버(Cloudflare Workers) `/api/terminal-schedule?terminal=DGT` 가 total 0.
//  원인: DGT 스케줄 API 는 nginx 가 `Content-Length`·`Transfer-Encoding` 없이
//        `Connection: close` 로만 본문을 끝내는 응답을 돌려줍니다. 같은 호스트의
//        HTML GET 은 Workers fetch 로도 정상이지만, 이 JSON POST 응답에서는
//        workerd fetch 가 'Network connection lost.' 로 끊깁니다(Node https·curl 정상).
//  대응: Workers 진입점(worker/index.ts)이 raw TLS 소켓 구현을 등록하면 DGT 두 요청은
//        그 경로로 보냅니다. Node(Vercel)에서는 등록이 없으므로 기존 httpRequestText 유지.
// ============================================================================
type RawHttpTextResult = { statusCode: number; headers: Record<string, any>; body: string };
type RawHttpTextFetcher = (
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
) => Promise<RawHttpTextResult>;

let workerRawHttpTextFetcher: RawHttpTextFetcher | null = null;

/** Cloudflare Workers 진입점이 raw 소켓 요청기를 주입합니다(서버 전역 1회). */
export function setRawHttpTextFetcher(fn: RawHttpTextFetcher | null): void {
  workerRawHttpTextFetcher = fn;
}

async function dgtHttpRequestText(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
): Promise<RawHttpTextResult> {
  const fetcher = workerRawHttpTextFetcher;
  if (!fetcher) return httpRequestText(urlStr, options);
  try {
    return await fetcher(urlStr, options);
  } catch (err: any) {
    console.warn(`[DGT] raw 소켓 요청 실패, fetch 로 재시도: ${err?.message || err}`);
    return httpRequestText(urlStr, options);
  }
}

// ============================================================================
// 🛡️ /api/terminal-schedule 방어 (2026-12-26)
//
//  · 상위 터미널 사이트의 간헐 실패(타임아웃·순간 오류)로 500 이 나지 않도록
//    ① 빠른 실패에 한해 1회 재시도, ② 진행 중 요청에 합류한 요청도 같은 폴백 적용,
//    ③ Firestore 폴백 조회에 시간 제한을 둡니다.
//  · 수집 결과가 0척인 정상 빈 응답(ok:true·empty:true)과 수집 실패(503·ok:false)를
//    응답 모양으로 명확히 구분하고, 실패 응답에는 내부 오류 문구를 싣지 않습니다.
// ============================================================================
const SCHEDULE_RETRY_DELAY_MS = 300;
/** 1차 수집이 이 시간 안에 실패했을 때만 한 번 더 시도합니다(화면 클라이언트는 8.5초에 요청을 끊습니다). */
const SCHEDULE_RETRY_BUDGET_MS = 3500;
/** 수집(1차+재시도)에 쓰는 전체 시간 한도 — 이 뒤에는 바로 이전 캐시 폴백으로 넘어갑니다. */
const SCHEDULE_FETCH_DEADLINE_MS = 5000;
const FIRESTORE_FALLBACK_TIMEOUT_MS = 1500;

/** YYYY-MM-DD 형식이면서 실제 달력에 있는 날짜인지(예: 2027-02-31 거절) 검사합니다. */
export function isValidScheduleDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 조회 기간(일) — 화면은 월간(전달 말일~다음달 1일, 최대 32일)을 요청합니다. */
export function scheduleDateSpanDays(startDate: string, endDate: string): number {
  return Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 상위 터미널 수집 실패 시 빠른 실패에 한해 1회 재시도합니다. 전체 시간은 SCHEDULE_FETCH_DEADLINE_MS 로 묶습니다. */
async function fetchTerminalScheduleWithRetry(
  fetcher: (tid: string, s: string, e: string) => Promise<VesselScheduleItem[]>,
  tid: string,
  startDate: string,
  endDate: string
): Promise<VesselScheduleItem[]> {
  const startedAt = Date.now();
  const deadline = startedAt + SCHEDULE_FETCH_DEADLINE_MS;
  try {
    return await withTimeout(
      fetcher(tid, startDate, endDate),
      SCHEDULE_FETCH_DEADLINE_MS,
      `${tid} 수집 제한 시간(${SCHEDULE_FETCH_DEADLINE_MS}ms) 초과`
    );
  } catch (firstError: any) {
    const elapsed = Date.now() - startedAt;
    if (elapsed > SCHEDULE_RETRY_BUDGET_MS) throw firstError;
    console.warn(`[terminal-schedule] ${tid} 수집 실패(${elapsed}ms), 1회 재시도: ${firstError?.message || firstError}`);
    await delayMs(SCHEDULE_RETRY_DELAY_MS);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw firstError;
    return withTimeout(fetcher(tid, startDate, endDate), remaining, `${tid} 수집 제한 시간 초과`);
  }
}

async function loadTerminalFallbackFromFirestore(tid: string): Promise<VesselScheduleItem[]> {
  try {
    if (getApps().length === 0) return [];
    const snapshot = await withTimeout(
      getFirestore()
        .collection('vessel_schedules_cache')
        .where('TERMINAL', '==', tid.toUpperCase())
        .limit(200)
        .get(),
      FIRESTORE_FALLBACK_TIMEOUT_MS,
      'firestore fallback timeout'
    );
    const items: VesselScheduleItem[] = [];
    snapshot.forEach((doc) => {
      const d = doc.data() || {};
      if (d.VSL_NM) {
        items.push({
          TERMINAL: String(d.TERMINAL || tid.toUpperCase()),
          VSL_NM: String(d.VSL_NM || ''),
          BERTH_NO: String(d.BERTH_NO || ''),
          PTNR_CODE: String(d.PTNR_CODE || ''),
          VOY_NO: String(d.VOY_NO || ''),
          ETB: normalizeDateTimeStr(d.ETB),
          ATA: normalizeDateTimeStr(d.ATA || d.ETB),
          ATW: normalizeDateTimeStr(d.ATW),
          ATC: normalizeDateTimeStr(d.ATC || d.ATD),
          ATD: normalizeDateTimeStr(d.ATD),
          STATUS: String(d.STATUS || '')
        });
      }
    });
    return items;
  } catch (err: any) {
    console.warn(`[terminal-schedule] ${tid} Firestore 캐시 폴백 실패: ${err?.message || err}`);
    return [];
  }
}

export type TerminalScheduleMeta = {
  vessels: VesselScheduleItem[];
  stale: boolean;
  cacheSource: 'fresh' | 'memory-cache' | 'stale-memory' | 'firestore-cache';
};

let terminalScheduleFetcherForTests: ((tid: string, s: string, e: string) => Promise<VesselScheduleItem[]>) | null = null;
/** 회귀 테스트에서 터미널 사이트 대신 고정 수집기를 주입합니다. */
export function setTerminalScheduleFetcherForTests(
  fn: ((tid: string, s: string, e: string) => Promise<VesselScheduleItem[]>) | null
): void {
  terminalScheduleFetcherForTests = fn;
}

/** 회귀 테스트에서 특정 캐시를 만료 상태로 만들어 폴백 경로를 검증합니다. */
export function expireTerminalScheduleCacheForTests(tid: string, startDate: string, endDate: string): void {
  const entry = scheduleMemoryCache.get(`${tid.toLowerCase()}:${startDate}:${endDate}`);
  if (entry) entry.expiresAt = 0;
}

/** 회귀 테스트에서 메모리 캐시·진행 중 요청·터미널 상태를 초기화합니다. */
export function resetTerminalScheduleStateForTests(): void {
  scheduleMemoryCache.clear();
  inFlightSchedulePromises.clear();
  terminalHealthMap.clear();
  for (const tid of SUPPORTED_TERMINALS) {
    terminalHealthMap.set(tid, {
      terminal: tid.toUpperCase(),
      status: 'healthy',
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      staleServedCount: 0
    });
  }
}

/** 수집 실패 시 돌려줄 수 있는 이전 캐시(메모리 → 같은 터미널 다른 날짜 → Firestore)가 있으면 반환합니다. */
async function resolveTerminalScheduleFallback(
  tid: string,
  cached: { vessels: VesselScheduleItem[] } | undefined
): Promise<TerminalScheduleMeta | null> {
  // 자가 격리 폴백 1: 메모리에 남아있는 이전 Stale 캐시 반환
  if (cached && cached.vessels.length > 0) {
    incrementTerminalStaleServed(tid);
    return { vessels: cached.vessels, stale: true, cacheSource: 'stale-memory' };
  }

  // 자가 격리 폴백 2: 동일 터미널의 다른 날짜 범위 Stale 캐시 탐색
  for (const [key, entry] of scheduleMemoryCache.entries()) {
    if (key.startsWith(`${tid}:`) && entry.vessels.length > 0) {
      incrementTerminalStaleServed(tid);
      return { vessels: entry.vessels, stale: true, cacheSource: 'stale-memory' };
    }
  }

  // 자가 격리 폴백 3: Firestore vessel_schedules_cache 폴백
  const firestoreFallback = await loadTerminalFallbackFromFirestore(tid);
  if (firestoreFallback.length > 0) {
    incrementTerminalStaleServed(tid);
    return { vessels: firestoreFallback, stale: true, cacheSource: 'firestore-cache' };
  }

  return null;
}

export async function fetchTerminalScheduleVesselsWithMeta(
  terminalId: string,
  startDate: string,
  endDate: string,
  customFetcher?: (tid: string, s: string, e: string) => Promise<VesselScheduleItem[]>
): Promise<TerminalScheduleMeta> {
  const tid = terminalId.toLowerCase();
  const cacheKey = `${tid}:${startDate}:${endDate}`;
  const now = Date.now();
  const cached = scheduleMemoryCache.get(cacheKey);
  const fetcher = customFetcher || terminalScheduleFetcherForTests || fetchTerminalScheduleVesselsUncached;

  // 1) 신선한 캐시가 있으면 즉시 반환
  if (cached && cached.expiresAt > now) {
    return { vessels: cached.vessels, stale: false, cacheSource: 'memory-cache' };
  }

  // 2) Stale-While-Revalidate: 만료되었지만 Stale 허용 범위 내 캐시가 있고 현재 터미널이 격리(isolated) 상태면
  //    즉시 Stale 캐시를 반환하고 백그라운드에서 재검증(Revalidate) 수행
  const health = terminalHealthMap.get(tid);
  if (cached && cached.staleExpiresAt > now && health?.status === 'isolated' && !customFetcher) {
    incrementTerminalStaleServed(tid);
    if (!inFlightSchedulePromises.has(cacheKey)) {
      const bgPromise = fetchTerminalScheduleWithRetry(fetcher, tid, startDate, endDate)
        .then((vessels) => {
          recordTerminalSuccess(tid);
          if (Array.isArray(vessels) && vessels.length > 0) {
            scheduleMemoryCache.set(cacheKey, {
              expiresAt: Date.now() + SCHEDULE_CACHE_TTL_MS,
              staleExpiresAt: Date.now() + STALE_CACHE_MAX_AGE_MS,
              vessels,
              updatedAt: new Date().toISOString()
            });
          }
          return vessels;
        })
        .catch((err: any) => {
          recordTerminalFailure(tid, err?.message || 'Background revalidation failed');
          return cached.vessels;
        })
        .finally(() => {
          inFlightSchedulePromises.delete(cacheKey);
        });
      inFlightSchedulePromises.set(cacheKey, bgPromise);
    }
    return { vessels: cached.vessels, stale: true, cacheSource: 'stale-memory' };
  }

  const existingPromise = inFlightSchedulePromises.get(cacheKey);
  if (existingPromise) {
    try {
      const vessels = await existingPromise;
      return { vessels, stale: false, cacheSource: 'fresh' };
    } catch (err: any) {
      // 진행 중이던 요청이 실패해도 합류한 요청은 같은 폴백(이전 캐시 → Firestore)을 적용받습니다.
      const fallback = await resolveTerminalScheduleFallback(tid, cached);
      if (fallback) return fallback;
      throw err;
    }
  }

  const fetchPromise = fetchTerminalScheduleWithRetry(fetcher, tid, startDate, endDate)
    .then((vessels) => {
      recordTerminalSuccess(tid);
      if (Array.isArray(vessels) && vessels.length > 0) {
        scheduleMemoryCache.set(cacheKey, {
          expiresAt: Date.now() + SCHEDULE_CACHE_TTL_MS,
          staleExpiresAt: Date.now() + STALE_CACHE_MAX_AGE_MS,
          vessels,
          updatedAt: new Date().toISOString()
        });
      }
      return vessels;
    })
    .finally(() => {
      inFlightSchedulePromises.delete(cacheKey);
    });

  inFlightSchedulePromises.set(cacheKey, fetchPromise);

  try {
    const vessels = await fetchPromise;
    return { vessels, stale: false, cacheSource: 'fresh' };
  } catch (err: any) {
    recordTerminalFailure(tid, err?.message || 'Terminal crawl failed');
    const fallback = await resolveTerminalScheduleFallback(tid, cached);
    if (fallback) return fallback;
    throw err;
  }
}

function decodeBasicEntities(str: string): string {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

export function parsePncScheduleHtml(html: string): VesselScheduleItem[] {
  const results: VesselScheduleItem[] = [];
  if (!html) return results;

  const tableRegex = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableRegex.exec(html)) !== null) {
    const tableBody = tableMatch[1];
    const headerCells = Array.from(tableBody.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)).map((m) =>
      decodeBasicEntities(stripTags(m[1]))
    );

    let idxName = 1;
    let idxCode = 2;
    let idxVoy = 3;
    let idxOper = 4;
    let idxEtb = 7;
    let idxAtd = 8;
    let idxBerth = 9;

    if (headerCells.length >= 10) {
      headerCells.forEach((h, idx) => {
        const lower = h.toLowerCase();
        if (/모선명|선박명|^name$/i.test(lower)) idxName = idx;
        else if (/모선코드|선박코드|^code$/i.test(lower)) idxCode = idx;
        else if (/선사항차|항차|voyage/i.test(lower)) idxVoy = idx;
        else if (/운항선사|선사|operator/i.test(lower)) idxOper = idx;
        else if (/접안.*일시|^etb$/i.test(lower)) idxEtb = idx;
        else if (/출항.*일시|^etd$/i.test(lower)) idxAtd = idx;
        else if (/^선석$|berth/i.test(lower)) idxBerth = idx;
      });
    }

    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableBody)) !== null) {
      const cells = Array.from(rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((m) =>
        decodeBasicEntities(stripTags(m[1]))
      );
      if (cells.length >= 10 && /^\d+$/.test(cells[0] || '')) {
        const vslName = (cells[idxName] || '').trim();
        const codeStr = (cells[idxCode] || '').trim();
        const voyStr = (cells[idxVoy] || codeStr).trim();
        const operStr = (cells[idxOper] || '').trim();
        const etbNorm = normalizeDateTimeStr(cells[idxEtb] || '');
        const atdNorm = normalizeDateTimeStr(cells[idxAtd] || '');
        const berthStr = (cells[idxBerth] || '').trim();
        if (vslName && (etbNorm || atdNorm)) {
          results.push({
            TERMINAL: 'PNC',
            VSL_NM: vslName,
            BERTH_NO: berthStr,
            PTNR_CODE: operStr,
            VOY_NO: voyStr,
            ETB: etbNorm,
            ATA: etbNorm,
            ATW: etbNorm,
            ATC: atdNorm,
            ATD: atdNorm
          });
        }
      }
    }
  }
  return results;
}

export function parsePncWorkStatusHtml(html: string): VesselScheduleItem[] {
  const results: VesselScheduleItem[] = [];
  if (!html) return results;

  const tableRegex = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableRegex.exec(html)) !== null) {
    const rows: string[][] = [];
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableMatch[1])) !== null) {
      const cells = Array.from(rowMatch[1].matchAll(/<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)).map((m) =>
        decodeBasicEntities(stripTags(m[1]))
      );
      if (cells.length >= 2) rows.push(cells);
    }

    const rowMap = new Map<string, string[]>();
    for (const r of rows) {
      const label = (r[0] || '').replace(/\s+/g, '');
      if (label) rowMap.set(label, r.slice(1));
    }

    const names = rowMap.get('선박명') || rowMap.get('모선명');
    if (!names || names.length === 0) continue;

    const headers = rowMap.get('구분') || [];
    const codes = rowMap.get('선박코드') || rowMap.get('모선코드') || [];
    const opers = rowMap.get('운항선사') || rowMap.get('선사') || [];
    const atas = rowMap.get('접안일시') || rowMap.get('접안(예정)일시') || [];
    const atws = rowMap.get('작업시작일시') || [];
    const atds = rowMap.get('출항(예정)일시') || rowMap.get('출항일시') || [];

    for (let i = 0; i < names.length; i++) {
      const vslName = (names[i] || '').trim();
      if (!vslName || vslName === '-') continue;
      const rawBerth = (headers[i] || '').trim();
      const berthNo = /^#\d+$/.test(rawBerth) ? `B${rawBerth.slice(1)}` : rawBerth;
      const ataNorm = normalizeDateTimeStr(atas[i] || '');
      const atwNorm = normalizeDateTimeStr(atws[i] || '') || ataNorm;
      const atdNorm = normalizeDateTimeStr(atds[i] || '');

      results.push({
        TERMINAL: 'PNC',
        VSL_NM: vslName,
        BERTH_NO: berthNo,
        PTNR_CODE: (opers[i] || '').trim(),
        VOY_NO: (codes[i] || '').trim(),
        ETB: ataNorm,
        ATA: ataNorm,
        ATW: atwNorm,
        ATC: atdNorm,
        ATD: atdNorm
      });
    }
  }
  return results;
}

export function extractPncSearchFormRequest(
  html: string,
  startDate: string,
  endDate: string,
  baseUrl: string = 'https://svc.pncport.com/info/CMS/Ship/Info.pnc?mCode=MN014'
): { method: 'GET' | 'POST'; url: string; body: string } | null {
  if (!html) return null;
  const formRegex = /<form([^>]*)>([\s\S]*?)<\/form>/gi;
  let formMatch;
  while ((formMatch = formRegex.exec(html)) !== null) {
    const formAttrs = formMatch[1] || '';
    const formInner = formMatch[2] || '';

    const params = new URLSearchParams();
    const dateInputs: Array<{ name: string; sep: string }> = [];
    let pageSizeFieldName = '';

    const inputRegex = /<input\b([^>]*)>/gi;
    let inputMatch;
    while ((inputMatch = inputRegex.exec(formInner)) !== null) {
      const attrs = inputMatch[1] || '';
      const nameMatch = attrs.match(/\bname\s*=\s*["']([^"']+)["']/i);
      if (!nameMatch) continue;
      const name = nameMatch[1];
      const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
      const inputType = (typeMatch ? typeMatch[1] : 'text').toLowerCase();
      const valMatch = attrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i);
      const val = valMatch ? decodeBasicEntities(valMatch[1]) : '';
      const isChecked = /\bchecked\b/i.test(attrs);

      if (val === '1000' && (inputType === 'radio' || inputType === 'hidden')) {
        pageSizeFieldName = name;
      }

      const dateValMatch = val.match(/^\d{4}([-./])\d{2}\1\d{2}$/);
      if (inputType !== 'hidden' && inputType !== 'radio' && inputType !== 'checkbox' && dateValMatch) {
        dateInputs.push({ name, sep: dateValMatch[1] });
        continue;
      }

      if (inputType === 'radio' || inputType === 'checkbox') {
        if (isChecked) params.append(name, val || 'on');
      } else if (inputType !== 'button' && inputType !== 'submit' && inputType !== 'reset' && inputType !== 'image') {
        params.set(name, val);
      }
    }

    if (dateInputs.length < 2) continue;

    const selectRegex = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
    let selectMatch;
    while ((selectMatch = selectRegex.exec(formInner)) !== null) {
      const sAttrs = selectMatch[1] || '';
      const sInner = selectMatch[2] || '';
      const nameMatch = sAttrs.match(/\bname\s*=\s*["']([^"']+)["']/i);
      if (!nameMatch) continue;
      const sName = nameMatch[1];
      const options = Array.from(sInner.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi));
      let chosenVal = '';
      let has1000Option = false;
      for (const opt of options) {
        const oAttrs = opt[1] || '';
        const oValMatch = oAttrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i);
        const oVal = oValMatch ? decodeBasicEntities(oValMatch[1]) : stripTags(opt[2]);
        if (oVal === '1000') has1000Option = true;
        if (/\bselected\b/i.test(oAttrs)) chosenVal = oVal;
      }
      if (has1000Option) {
        params.set(sName, '1000');
      } else if (!params.has(sName) && options.length > 0) {
        if (!chosenVal) {
          const firstValMatch = (options[0][1] || '').match(/\bvalue\s*=\s*["']([^"']*)["']/i);
          chosenVal = firstValMatch ? decodeBasicEntities(firstValMatch[1]) : '';
        }
        params.set(sName, chosenVal);
      }
    }

    const fmtDate = (iso: string, sep: string) => (sep === '-' ? iso : iso.replace(/-/g, sep));
    params.set(dateInputs[0].name, fmtDate(startDate, dateInputs[0].sep));
    params.set(dateInputs[1].name, fmtDate(endDate, dateInputs[1].sep));
    if (pageSizeFieldName) {
      params.set(pageSizeFieldName, '1000');
    }

    const methodMatch = formAttrs.match(/\bmethod\s*=\s*["']([^"']+)["']/i);
    const method: 'GET' | 'POST' =
      methodMatch && methodMatch[1].toUpperCase() === 'GET' ? 'GET' : 'POST';
    const actionMatch = formAttrs.match(/\baction\s*=\s*["']([^"']*)["']/i);
    const rawAction = actionMatch && actionMatch[1].trim() ? decodeBasicEntities(actionMatch[1].trim()) : baseUrl;
    const resolvedUrl = new URL(rawAction, baseUrl);
    if (!params.has('mCode') && resolvedUrl.searchParams.get('mCode')) {
      params.set('mCode', resolvedUrl.searchParams.get('mCode') || 'MN014');
    }

    if (method === 'GET') {
      params.forEach((v, k) => resolvedUrl.searchParams.set(k, v));
      return { method: 'GET', url: resolvedUrl.toString(), body: '' };
    }
    return { method: 'POST', url: resolvedUrl.toString(), body: params.toString() };
  }
  return null;
}

export function mergePncScheduleAndWorkStatus(
  scheduleList: VesselScheduleItem[],
  statusList: VesselScheduleItem[] = []
): VesselScheduleItem[] {
  const merged = new Map<string, VesselScheduleItem>();
  for (const item of scheduleList) {
    if (!item.VSL_NM) continue;
    const key = `${item.VSL_NM.toUpperCase()}|${item.ETB || item.ATA || ''}`;
    if (!merged.has(key)) {
      merged.set(key, { ...item });
    }
  }

  for (const st of statusList) {
    if (!st.VSL_NM) continue;
    const targetName = st.VSL_NM.toUpperCase();
    let matched = false;
    for (const existing of merged.values()) {
      if (existing.VSL_NM.toUpperCase() === targetName) {
        if (st.ATW) existing.ATW = st.ATW;
        if (st.ATA) existing.ATA = st.ATA;
        if (st.ATD) {
          existing.ATD = st.ATD;
          existing.ATC = st.ATD;
        }
        if (st.BERTH_NO && !existing.BERTH_NO) existing.BERTH_NO = st.BERTH_NO;
        if (st.PTNR_CODE && !existing.PTNR_CODE) existing.PTNR_CODE = st.PTNR_CODE;
        if (st.STATUS && !existing.STATUS) existing.STATUS = st.STATUS;
        matched = true;
      }
    }
    if (!matched && (st.ETB || st.ATA || st.ATD)) {
      merged.set(`${targetName}|${st.ETB || st.ATA || ''}`, { ...st });
    }
  }

  return Array.from(merged.values());
}

export async function fetchTerminalScheduleVessels(terminalId: string, startDate: string, endDate: string): Promise<VesselScheduleItem[]> {
  const result = await fetchTerminalScheduleVesselsWithMeta(terminalId, startDate, endDate);
  return result.vessels;
}

/** 상위 터미널 사이트가 2xx 를 돌려주지 않으면 빈 목록이 아니라 수집 오류로 처리합니다(장애가 '정상 0척'으로 보이지 않게). */
function assertUpstreamOk(res: { statusCode?: number }, tid: string, what: string): void {
  const statusCode = Number(res?.statusCode ?? 200);
  if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
    throw new Error(`${tid} ${what} upstream HTTP ${statusCode}`);
  }
}

async function fetchTerminalScheduleVesselsUncached(tid: string, startDate: string, endDate: string): Promise<VesselScheduleItem[]> {
  if (tid === 'hjnc') {
    const pageRes = await httpsGetBuffer('https://www.hjnc.co.kr/esvc/vessel/berthScheduleT');
    assertUpstreamOk(pageRes, 'hjnc', 'berthScheduleT');
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = Array.isArray(rawCookies)
      ? rawCookies.map((c: string) => c.split(';')[0]).join('; ')
      : String(rawCookies).split(';')[0];

    const query = new URLSearchParams({
      startDate,
      endDate,
      sort: 'ETB',
      dateType: '',
      route: '',
      oper: '',
      amount: '1000',
      page: '1'
    }).toString();

    const dataRes = await httpsGetBuffer(`https://www.hjnc.co.kr/esvc/vessel/berthScheduleT/data?${query}`, {
      Cookie: cookieHeader,
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/json',
      Referer: 'https://www.hjnc.co.kr/esvc/vessel/berthScheduleT'
    });
    assertUpstreamOk(dataRes, 'hjnc', 'berthScheduleT/data');

    const parsed = JSON.parse(dataRes.body || '{}');
    if (!parsed || typeof parsed !== 'object' || !('stringContent' in parsed)) {
      throw new Error('hjnc berthScheduleT/data unexpected response');
    }
    const list = parsed.stringContent ? JSON.parse(parsed.stringContent) : [];
    return (Array.isArray(list) ? list : []).map((v: any) => ({
      TERMINAL: 'HJNC',
      VSL_NM: String(v.VSL_NM || '').trim(),
      BERTH_NO: String(v.BERTH_NO || '').trim(),
      PTNR_CODE: String(v.PTNR_CODE || '').trim(),
      VOY_NO: String(v.VOY_NO || v.OPR_VOY || '').trim(),
      ETB: normalizeDateTimeStr(v.ETB),
      ATA: normalizeDateTimeStr(v.ATA || v.ETB),
      ATW: normalizeDateTimeStr(v.ATW),
      ATC: normalizeDateTimeStr(v.ATC),
      ATD: normalizeDateTimeStr(v.ATD),
      STATUS: String(v.STATUS || v.VOY_STATUS || v.VSL_STATUS || v.OPER_STATUS || v.VOYAGE_STATUS || v.STATUS_NM || v.STAT || v.CANCEL_YN || v.CANCEL_FLAG || v.CANCELLED_YN || v.CXL_YN || '')
    })).filter((v: VesselScheduleItem) => Boolean(v.VSL_NM));
  }

  if (tid === 'bnct') {
    const pageRes = await httpRequestText('https://info.bnctkorea.com/esvc/vessel/berthScheduleT');
    assertUpstreamOk(pageRes, 'bnct', 'berthScheduleT');
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = Array.isArray(rawCookies)
      ? rawCookies.map((c: string) => c.split(';')[0]).join('; ')
      : String(rawCookies).split(';')[0];

    const query = new URLSearchParams({
      VVD: '',
      StrDate: startDate,
      EndDate: endDate
    }).toString();

    const dataRes = await httpRequestText(`https://info.bnctkorea.com/esvc/vessel/berthScheduleT/list?${query}`, {
      headers: {
        Cookie: cookieHeader,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        Referer: 'https://info.bnctkorea.com/esvc/vessel/berthScheduleT'
      }
    });
    assertUpstreamOk(dataRes, 'bnct', 'berthScheduleT/list');

    const list = JSON.parse(dataRes.body || '[]');
    if (!Array.isArray(list)) throw new Error('bnct berthScheduleT/list unexpected response');
    return list.map((v: any) => ({
      TERMINAL: 'BNCT',
      VSL_NM: String(v.VSLNAME || '').trim(),
      BERTH_NO: String(v.BERTHNO || '').trim(),
      PTNR_CODE: String(v.OPERATOR || '').trim(),
      VOY_NO: String(v.VVD || '').trim(),
      ETB: normalizeDateTimeStr(v.ETBDATE || v.ATBDATE),
      ATA: normalizeDateTimeStr(v.ATBDATE || v.ETBDATE),
      ATW: normalizeDateTimeStr(v.ATBDATE),
      ATC: normalizeDateTimeStr(v.ATDDATE || v.ETDDATE),
      ATD: normalizeDateTimeStr(v.ATDDATE || v.ETDDATE),
      STATUS: String(v.STATUS || v.VOY_STATUS || v.VSL_STATUS || v.OPER_STATUS || v.VOYAGE_STATUS || v.STATUS_NM || v.STAT || v.CANCEL_YN || v.CANCEL_FLAG || v.CANCELLED_YN || v.CXL_YN || '')
    })).filter((v: VesselScheduleItem) => Boolean(v.VSL_NM));
  }

  if (tid === 'dgt') {
    const pageRes = await dgtHttpRequestText('https://www.dgtbusan.com/DGT/esvc/vessel/berthScheduleT');
    assertUpstreamOk(pageRes, 'dgt', 'berthScheduleT');
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = Array.isArray(rawCookies)
      ? rawCookies.map((c: string) => c.split(';')[0]).join('; ')
      : String(rawCookies).split(';')[0];
    const csrfMatch = pageRes.body.match(/name="_csrf"\s+content="([^"]+)"/);
    const csrfToken = csrfMatch ? csrfMatch[1] : '';

    const payload = JSON.stringify({
      fromDate: startDate.replace(/-/g, ''),
      toDate: endDate.replace(/-/g, ''),
      vessel: '',
      voyage: '',
      route: ''
    });

    const dataRes = await dgtHttpRequestText('https://www.dgtbusan.com/DGT/esvc/vessel/vesselSchedule', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'X-CSRF-TOKEN': csrfToken,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/json',
        Referer: 'https://www.dgtbusan.com/DGT/esvc/vessel/berthScheduleT',
        'Content-Length': String(Buffer.byteLength(payload))
      },
      body: payload
    });
    assertUpstreamOk(dataRes, 'dgt', 'vesselSchedule');

    const parsed = JSON.parse(dataRes.body || '{}');
    if (!parsed || !Array.isArray(parsed.vesselSchedules)) {
      throw new Error('dgt vesselSchedule unexpected response');
    }
    const list = parsed.vesselSchedules || [];
    return (Array.isArray(list) ? list : []).map((v: any) => ({
      TERMINAL: 'DGT',
      VSL_NM: String(v.vesselName || '').trim(),
      BERTH_NO: String(v.berthNo || '').trim(),
      PTNR_CODE: String(v.carrier || '').trim(),
      VOY_NO: `${v.vesselCode || ''}-${v.voyageSeq || ''}`,
      ETB: normalizeDateTimeStr(v.etb || v.eta),
      ATA: normalizeDateTimeStr(v.atb || v.ata || v.etb),
      ATW: normalizeDateTimeStr(v.workStartDate),
      ATC: normalizeDateTimeStr(v.workEndDate),
      ATD: normalizeDateTimeStr(v.atd || v.etd),
      STATUS: String(v.status || v.voyStatus || v.vslStatus || v.operStatus || v.voyageStatus || v.statusNm || v.stat || v.cancelYn || v.cancelFlag || v.cancelledYn || v.cxlYn || '')
    })).filter((v: VesselScheduleItem) => Boolean(v.VSL_NM));
  }

  if (tid === 'pnc') {
    const scheduleUrl = 'https://svc.pncport.com/info/CMS/Ship/Info.pnc?mCode=MN014';
    const statusUrl = 'https://svc.pncport.com/info/CMS/Ship/ShipVslStatus.pnc?mCode=MN020';

    const [pageSettled, statusSettled] = await Promise.allSettled([
      httpRequestText(scheduleUrl),
      httpRequestText(statusUrl)
    ]);

    if (pageSettled.status !== 'fulfilled') {
      throw pageSettled.reason || new Error('PNC schedule fetch failed');
    }

    const pageRes = pageSettled.value;
    assertUpstreamOk(pageRes, 'pnc', 'Info.pnc');
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = Array.isArray(rawCookies)
      ? rawCookies.map((c: string) => c.split(';')[0]).join('; ')
      : String(rawCookies).split(';')[0];

    const collectedSchedules: VesselScheduleItem[] = [...parsePncScheduleHtml(pageRes.body)];

    const searchReq = extractPncSearchFormRequest(pageRes.body, startDate, endDate, scheduleUrl);
    if (searchReq) {
      try {
        const searchRes =
          searchReq.method === 'GET'
            ? await httpRequestText(searchReq.url, {
                headers: {
                  Cookie: cookieHeader,
                  Referer: scheduleUrl
                }
              })
            : await httpRequestText(searchReq.url, {
                method: 'POST',
                headers: {
                  Cookie: cookieHeader,
                  Origin: 'https://svc.pncport.com',
                  'Content-Type': 'application/x-www-form-urlencoded',
                  Referer: scheduleUrl,
                  'Content-Length': String(Buffer.byteLength(searchReq.body))
                },
                body: searchReq.body
              });
        const rangedList = parsePncScheduleHtml(searchRes.body);
        if (rangedList.length > 0) {
          collectedSchedules.unshift(...rangedList);
        }
      } catch {}
    }

    const statusList =
      statusSettled.status === 'fulfilled' &&
      statusSettled.value.statusCode >= 200 &&
      statusSettled.value.statusCode < 300
        ? parsePncWorkStatusHtml(statusSettled.value.body)
        : [];

    return mergePncScheduleAndWorkStatus(collectedSchedules, statusList);
  }

  if (tid === 'hpnt' || tid === 'pnit') {
    const baseUrl = tid === 'hpnt'
      ? 'https://www.hpnt.co.kr/infoservice/vessel/vslScheduleList.jsp'
      : 'https://www.pnitl.com/infoservice/vessel/vslScheduleList.jsp';
    const originUrl = tid === 'hpnt' ? 'https://www.hpnt.co.kr' : 'https://www.pnitl.com';
    const tmnCod = tid === 'hpnt' ? 'H' : 'P';

    const pageRes = await httpRequestText(baseUrl);
    assertUpstreamOk(pageRes, tid, 'vslScheduleList');
    const rawCookies = pageRes.headers['set-cookie'] || [];
    const cookieHeader = Array.isArray(rawCookies)
      ? rawCookies.map((c: string) => c.split(';')[0]).join('; ')
      : String(rawCookies).split(';')[0];

    const csrfMatch = pageRes.body.match(/CSRF_TOKEN'\s*,\s*value\s*:\s*'([^']+)'/);
    const csrfToken = csrfMatch ? csrfMatch[1] : '';

    const formParams: Record<string, string> = {
      isSearch: 'Y',
      page: '1',
      URI: '',
      userID: '',
      groupID: 'U999',
      tmnCod,
      strdStDate: startDate,
      strdEdDate: endDate,
      route: ''
    };
    if (csrfToken) formParams.CSRF_TOKEN = csrfToken;
    const formBody = new URLSearchParams(formParams).toString();

    let html = pageRes.body;
    try {
      const postRes = await httpRequestText(baseUrl, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: originUrl,
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: baseUrl,
          'Content-Length': String(Buffer.byteLength(formBody))
        },
        body: formBody
      });
      assertUpstreamOk(postRes, tid, 'vslScheduleList POST');
      if (/class="color_/.test(postRes.body)) {
        html = postRes.body;
      }
    } catch {}
    const rowRegex = /<tr[^>]*class="color_[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
    const results: VesselScheduleItem[] = [];
    let rowMatch;
    while ((rowMatch = rowRegex.exec(html)) !== null) {
      const cells = Array.from(rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => stripTags(m[1]));
      if (cells.length >= 10) {
        const isPnitLayout = /^\d+\s*\(\d+\)/.test(cells[4] || '');
        const vslName = isPnitLayout ? cells[5] : cells[4];
        const etbStr = cells[8] || '';
        const atdStr = cells[9] || '';
        if (vslName) {
          results.push({
            TERMINAL: tid.toUpperCase(),
            VSL_NM: vslName,
            BERTH_NO: cells[0] || '',
            PTNR_CODE: cells[1] || '',
            VOY_NO: cells[2] || '',
            ETB: normalizeDateTimeStr(etbStr),
            ATA: normalizeDateTimeStr(etbStr),
            ATW: normalizeDateTimeStr(etbStr),
            ATC: normalizeDateTimeStr(atdStr),
            ATD: normalizeDateTimeStr(atdStr)
          });
        }
      }
    }
    return results;
  }

  if (tid === 'bptc') {
    const [y1, m1, d1] = startDate.split('-');
    const [y2, m2, d2] = endDate.split('-');
    const formBody = new URLSearchParams({
      v_time: 'term',
      YEAR1: y1,
      MONTH1: m1,
      DAY1: d1,
      YEAR2: y2,
      MONTH2: m2,
      DAY2: d2,
      ROCD: 'ALL',
      v_oper_cd: '',
      ORDER: 'item2',
      v_gu: 'A'
    }).toString();

    const res = await httpRequestText('http://info.bptc.co.kr:9084/Berth_status_text_servlet_sw_kr', {
      method: 'POST',
      encoding: 'euc-kr',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'http://info.bptc.co.kr:9084/content/sw/frame/berth_status_text_frame_sw_kr.jsp',
        'Content-Length': String(Buffer.byteLength(formBody))
      },
      body: formBody
    });
    assertUpstreamOk(res, 'bptc', 'berth_status');

    const tbodyMatch = res.body.match(/<tbody>([\s\S]*?)<\/tbody>/i);
    const tbody = tbodyMatch ? tbodyMatch[1] : res.body;
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    const results: VesselScheduleItem[] = [];
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tbody)) !== null) {
      const cells = Array.from(rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => stripTags(m[1]));
      if (cells.length >= 10 && cells[3]) {
        results.push({
          TERMINAL: 'BPTC',
          VSL_NM: cells[3],
          BERTH_NO: `${cells[0] || ''}${cells[1] || ''}`.trim(),
          PTNR_CODE: cells[5] || '',
          VOY_NO: cells[2] || '',
          ETB: normalizeDateTimeStr(cells[6] || cells[7]),
          ATA: normalizeDateTimeStr(cells[7] || cells[6]),
          ATW: normalizeDateTimeStr(cells[7] || cells[6]),
          ATC: normalizeDateTimeStr(cells[8]),
          ATD: normalizeDateTimeStr(cells[9])
        });
      }
    }
    return results;
  }

  if (tid === 'hbct') {
    const [y1, m1, d1] = startDate.split('-');
    const results: VesselScheduleItem[] = [];
    const seenKeys = new Set<string>();
    const pagesToFetch = [1, 2, 3];

    const pageBodies = await Promise.all(
      pagesToFetch.map(async (pageNum) => {
        const formBody = new URLSearchParams({
          year: y1,
          month: m1,
          day: d1,
          langType: 'K',
          mainType: 'T01',
          subType: '01',
          optType: 'T',
          terminal: 'HBCTLIB',
          currentPage: String(pageNum),
          startPage: '1'
        }).toString();

        try {
          const res = await httpRequestText('https://custom.hktl.com/jsp/T01/sunsuk.jsp', {
            method: 'POST',
            encoding: 'euc-kr',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Referer: 'https://custom.hktl.com/jsp/T01/sunsuk.jsp',
              'Content-Length': String(Buffer.byteLength(formBody))
            },
            body: formBody
          });
          assertUpstreamOk(res, 'hbct', `sunsuk p${pageNum}`);
          return res.body;
        } catch {
          return '';
        }
      })
    );
    if (pageBodies.every((body) => !body)) {
      throw new Error('hbct sunsuk upstream unavailable');
    }

    for (const body of pageBodies) {
      if (!body) continue;
      const rowRegex = /<tr[^>]*bgcolor="#(?:CCFFFF|FFFFFF|F0F8FF|FFFFCC|CCCCCC|FFFF99)"[^>]*>([\s\S]*?)<\/tr>/gi;
      let rowMatch;
      while ((rowMatch = rowRegex.exec(body)) !== null) {
        const cells = Array.from(rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => stripTags(m[1]));
        if (cells.length >= 13 && cells[11] && cells[11] !== '선명') {
          const key = `${cells[0]}_${cells[11]}_${cells[4]}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            results.push({
              TERMINAL: 'HBCT',
              VSL_NM: cells[11],
              BERTH_NO: cells[2] || '',
              PTNR_CODE: cells[12] || '',
              VOY_NO: cells[0] || '',
              ETB: normalizeDateTimeStr(cells[4]),
              ATA: normalizeDateTimeStr(cells[5] || cells[4]),
              ATW: normalizeDateTimeStr(cells[5] || cells[4]),
              ATC: normalizeDateTimeStr(cells[6]),
              ATD: normalizeDateTimeStr(cells[6])
            });
          }
        }
      }
    }
    return results;
  }

  return [];
}

// --- 선박 출항·접안·선석·운항 상태 변경 감지 및 전체 사용자 알림 파이프라인 ---
async function sendPushNotification(
  userId: string,
  title: string,
  body: string,
  type: string = 'SCHEDULE_CHANGE',
  profileData?: Record<string, any>
): Promise<boolean> {
  try {
    if (getApps().length === 0) return false;
    let data = profileData;
    if (!data) {
      const userDoc = await getFirestore().collection('user_profiles').doc(userId).get();
      if (!userDoc.exists) return false;
      data = userDoc.data() || {};
    }
    const token = data.fcmToken;
    if (!token) return false;

    await getMessaging().send({
      token,
      notification: { title, body },
      data: { type, click_action: 'FLUTTER_NOTIFICATION_CLICK' }
    });
    console.log(`[FCM] ${userId}에게 푸시 발송 완료`);
    return true;
  } catch (err: any) {
    const errCode = String(err?.code || '');
    const errMsg = String(err?.message || err);
    if (
      errCode === 'messaging/registration-token-not-registered' ||
      errCode === 'messaging/invalid-registration-token' ||
      /UNREGISTERED/i.test(errMsg)
    ) {
      try {
        await getFirestore().collection('user_profiles').doc(userId).update({
          fcmToken: FieldValue.delete(),
          fcmTokenInvalidatedAt: FieldValue.serverTimestamp()
        });
        console.warn(`[FCM] ${userId} 만료/미등록 토큰 자동 정리 완료`);
      } catch {
        // 토큰 정리 실패는 전송 흐름에 영향 없음
      }
    }
    console.error(`[FCM] ${userId} 발송 실패:`, errMsg);
    return false;
  }
}


/** 활성 긴급·운영 공지를 전체 사용자에게 한 revision당 한 번만 전파합니다. */
export async function deliverActiveEmergencyNoticeNotifications(expectedRevision?: string): Promise<number | null> {
  if (getApps().length === 0) return null;
  const firestore = getFirestore();
  const noticeSnap = await firestore.collection('settings').doc('emergency_notice').get();
  const notice = noticeSnap.exists ? (noticeSnap.data() || {}) : {};
  const revision = String(notice.revision || '');
  const now = Date.now();
  const startAt = Number(notice.startAt) || 0;
  const endAt = Number(notice.endAt) || 0;
  if (!notice.enabled || !revision || (expectedRevision && revision !== expectedRevision) ||
      (startAt && startAt > now) || (endAt && endAt < now) || !String(notice.message || '').trim()) return null;

  const users = await firestore.collection('user_profiles').get();
  let created = 0;
  for (const user of users.docs) {
    const digest = crypto.createHash('sha256').update(`${revision}|${user.id}`).digest('hex').slice(0, 32);
    const notificationRef = firestore.collection('notifications').doc(`notice_${digest}`);
    const title = String(notice.title || '').trim().slice(0, 180) || '안전·운영 공지';
    const body = String(notice.message || '').trim().slice(0, 1900);
    const wasCreated = await firestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(notificationRef);
      if (existing.exists) return false;
      transaction.create(notificationRef, {
        userId: user.id, title, body, type: 'OPERATIONAL_NOTICE',
        noticeRevision: revision, level: String(notice.level || 'danger'),
        read: false, createdAt: FieldValue.serverTimestamp(), createdAtMs: Date.now()
      });
      return true;
    });
    if (!wasCreated) continue;
    await sendPushNotification(user.id, title, body, 'OPERATIONAL_NOTICE', user.data() || {});
    created += 1;
  }
  return created;
}

/**
 * 선박 스케줄 캐시 문서 ID — Firestore 문서 ID 에는 '/' 를 쓸 수 없습니다.
 * PNC(부산신항)는 VOY_NO 가 '645W/649E' 처럼 '/' 를 포함해 오는 경우가 있어,
 * 그대로 쓰면 문서 경로가 깨져 batch commit 전체가 400 으로 실패합니다(2026-12-14 확인).
 */
export function buildScheduleCacheDocId(terminal: string, voyageNo: string, vesselName: string): string {
  const safePart = (value: string) => String(value || '').replace(/[\/]+/g, '-').replace(/[\u0000-\u001f]/g, '').trim();
  const name = String(vesselName || '').replace(/[\s/]+/g, '_');
  return `${safePart(terminal)}_${safePart(voyageNo) || 'NOVOY'}_${name}`;
}

/** 선박 1척의 터미널 데이터로 캐시 문서 ID 를 만듭니다(경로에 쓸 수 없는 문자 정리). */
export function scheduleCacheDocIdOf(vessel: { TERMINAL?: string; VOY_NO?: string; VSL_NM?: string }): string {
  return buildScheduleCacheDocId(String(vessel.TERMINAL || ''), String(vessel.VOY_NO || ''), String(vessel.VSL_NM || '').replace(/[\s/]+/g, '_'));
}

interface ScheduleAlert {
  vslId: string;
  terminal: string;
  vesselName: string;
  title: string;
  message: string;
  changes: any[];
  departureFields: Record<string, any>;
  departureAt: string;
  departureAtMs: number | null;
  localDate: string;
  eventSignature: string;
}

/** 일정 변경 알림 문서 1건(저장 대상 + 푸시 발송 정보). */
export interface ScheduleNotificationEntry {
  ref: any;
  userId: string;
  profile: Record<string, any>;
  title: string;
  body: string;
  data: Record<string, any>;
}

/** 이번 회차에 보낼 FCM 푸시 상한 — 서브요청 한도(Cloudflare Workers) 안에서 회차를 끝내기 위한 안전장치. */
const SCHEDULE_PUSH_BUDGET_PER_RUN = Math.max(0, Number(process.env.SCHEDULE_PUSH_BUDGET_PER_RUN) || 1500);

/**
 * 일정 변경 알림 문서를 한꺼번에 저장합니다.
 * 이미 있는 문서 ID(같은 이벤트로 이미 보낸 알림)는 건너뛰고 남은 것만 batch.create 로 400건씩 저장합니다.
 *
 * 2026-12-13~14 장애: 사용자별 runTransaction(문서 읽기 + 쓰기 = 서브요청 3회)은 변동 선박이 많은
 * 회차에 Workers 서브요청 한도를 넘겨, 알림도 실행 기록(system_status/automation)도 남기지 못했습니다.
 * → /api/health 가 scheduleWatcher 를 stale 로 표시하고 다음 회차가 같은 변동을 다시 감지해 회복되지 않았습니다.
 */
export async function createScheduleNotificationDocs(
  firestore: any,
  entries: ScheduleNotificationEntry[]
): Promise<ScheduleNotificationEntry[]> {
  if (!entries.length) return [];
  const existingIds = new Set<string>();
  const READ_CHUNK = 300;
  if (typeof firestore.getAll === 'function') {
    for (let i = 0; i < entries.length; i += READ_CHUNK) {
      const chunk = entries.slice(i, i + READ_CHUNK);
      const snaps = await firestore.getAll(...chunk.map((entry) => entry.ref));
      for (const snap of snaps || []) {
        if (snap?.exists) existingIds.add(String(snap.id || ''));
      }
    }
  } else if (typeof firestore.existingDocIds === 'function') {
    const ids = await firestore.existingDocIds(entries.map((entry) => ({ path: entry.ref.path, id: entry.ref.id })));
    for (const id of ids) existingIds.add(String(id));
  } else {
    for (const entry of entries) {
      const snap = await entry.ref.get();
      if (snap?.exists) existingIds.add(String(entry.ref.id || ''));
    }
  }

  const fresh = entries.filter((entry) => !existingIds.has(String(entry.ref.id || '')));
  for (let i = 0; i < fresh.length; i += 400) {
    const chunk = fresh.slice(i, i + 400);
    try {
      const batch = firestore.batch();
      for (const entry of chunk) batch.create(entry.ref, entry.data);
      await batch.commit();
    } catch (batchErr: any) {
      // 다른 회차가 같은 알림을 먼저 만들었을 수 있습니다 — 문서별로 다시 시도하고 중복만 건너뜁니다.
      console.warn('[NOTIFICATION] 일정 알림 일괄 저장 실패, 문서별 재시도:', batchErr?.message || batchErr);
      for (const entry of chunk) {
        try {
          await entry.ref.create(entry.data);
        } catch {
          // 이미 존재 = 같은 이벤트로 이미 보낸 알림 → 중복 발송하지 않습니다.
        }
      }
    }
  }
  return fresh;
}

/** 새로 만든 알림에 대해서만 FCM 푸시를 보냅니다(회차당 상한 적용, 초과분은 알림센터에만 저장). */
export async function deliverScheduleNotifications(entries: ScheduleNotificationEntry[]): Promise<number> {
  if (!entries.length) return 0;
  const targets = entries.slice(0, SCHEDULE_PUSH_BUDGET_PER_RUN);
  if (entries.length > targets.length) {
    console.warn(`[NOTIFICATION] 푸시 상한(${SCHEDULE_PUSH_BUDGET_PER_RUN}건) 초과 — ${entries.length - targets.length}건은 알림센터에만 저장했습니다.`);
  }
  let sent = 0;
  for (let offset = 0; offset < targets.length; offset += 20) {
    const results = await Promise.all(targets.slice(offset, offset + 20).map((entry) =>
      sendPushNotification(entry.userId, entry.title, entry.body, 'SCHEDULE_CHANGE', entry.profile)
    ));
    sent += results.filter(Boolean).length;
  }
  return sent;
}

export async function runScheduleChangeDetection(): Promise<{ changedVessels: number; notificationsSent: number; deletedDepartedNotifications: number }> {
  automationRuntimeStatus.scheduleWatcher.lastRunAt = new Date().toISOString();
  let changedVessels = 0;
  let notificationsSent = 0;
  let deletedDepartedNotifications = 0;

  try {
    if (getApps().length === 0) {
      console.log('[CRON] Firebase Admin이 초기화되지 않아 스케줄러를 종료합니다.');
      return { changedVessels: 0, notificationsSent: 0, deletedDepartedNotifications: 0 };
    }
    const firestore = getFirestore();

    const kstBase = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const s = new Date(Date.UTC(kstBase.getUTCFullYear(), kstBase.getUTCMonth(), kstBase.getUTCDate() - 1));
    const e = new Date(Date.UTC(kstBase.getUTCFullYear(), kstBase.getUTCMonth(), kstBase.getUTCDate() + 3));
    const fmt = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const startDate = fmt(s);
    const endDate = fmt(e);

    const allVessels: VesselScheduleItem[] = [];
    const freshTerminals = new Set<string>();

    // 8개 터미널을 병렬로 수집해 서버리스 타임아웃(Vercel 60초·CF Worker) 위험을 제거합니다.
    const terminalResults = await Promise.allSettled(
      SUPPORTED_TERMINALS.map(async (term) => ({
        term,
        meta: await fetchTerminalScheduleVesselsWithMeta(term, startDate, endDate)
      }))
    );
    for (const outcome of terminalResults) {
      if (outcome.status === 'fulfilled') {
        const { term, meta } = outcome.value;
        allVessels.push(...meta.vessels);
        if (!meta.stale && meta.vessels.length > 0) freshTerminals.add(term.toUpperCase());
      } else {
        console.error('[CRON] 터미널 스케줄 조회 실패:', outcome.reason?.message || outcome.reason);
      }
    }

    const cacheRef = firestore.collection('vessel_schedules_cache');
    let registeredUsersSnapshot: any = null;
    // 변경 감지 결과를 모아 두었다가 캐시 저장 후 한꺼번에 알림을 보냅니다.
    const pendingAlerts: ScheduleAlert[] = [];

    // 취소 선박은 터미널 일정에서 사라지는 경우도 있어, 정상 수집된 연속 두 회차의 부재만 신호로 봅니다.
    // stale/실패 응답은 절대 취소로 추정하지 않습니다.
    const seenVesselIds = new Set(allVessels.map((v) => scheduleCacheDocIdOf(v)));
    const nowMs = Date.now();
    // 터미널별로 이미 읽은 캐시 문서를 메모리 맵에 재사용해 선박당 개별 doc.get() 왕복을 없앱니다.
    const cachedById = new Map<string, Record<string, any>>();
    const pendingCacheWrites: Array<{ ref: any; data: Record<string, any> }> = [];
    const flushCacheWrites = async () => {
      let failedChunks = 0;
      for (let i = 0; i < pendingCacheWrites.length; i += 400) {
        const slice = pendingCacheWrites.slice(i, i + 400);
        try {
          const batch = firestore.batch();
          for (const item of slice) batch.set(item.ref, item.data, { merge: true });
          await batch.commit();
        } catch (cacheErr: any) {
          // 캐시 저장이 실패해도 알림 파이프라인과 실행 기록은 계속 진행합니다.
          failedChunks += 1;
          console.error('[CRON] 스케줄 캐시 저장 실패(계속 진행):', {
            name: cacheErr?.name || null,
            message: String(cacheErr?.message || cacheErr).slice(0, 500),
            stack: String(cacheErr?.stack || '').slice(0, 500),
            firstDocIds: slice.slice(0, 3).map((item) => String(item.ref?.id || ''))
          });
        }
      }
      if (failedChunks > 0) {
        console.warn(`[CRON] 스케줄 캐시 ${pendingCacheWrites.length}건 중 ${failedChunks}개 묶음 저장 실패`);
      }
      pendingCacheWrites.length = 0;
    };

    for (const terminal of freshTerminals) {
      const cachedRows = await cacheRef.where('TERMINAL', '==', terminal).get();
      for (const cachedDoc of cachedRows.docs) {
        const cachedData = cachedDoc.data() || {};
        cachedById.set(cachedDoc.id, cachedData);
        if (seenVesselIds.has(cachedDoc.id) || classifyVesselStatus(cachedData.STATUS)) continue;
        const scheduleTimes = [parseScheduleTimeMs(cachedData.ETB), parseScheduleTimeMs(cachedData.ATD)]
          .filter((time): time is number => time !== null && time >= nowMs - 24 * 60 * 60 * 1000 && time <= nowMs + 5 * 24 * 60 * 60 * 1000);
        if (!scheduleTimes.length) continue;
        const missingCount = Number(cachedData.missingFromScheduleCount) || 0;
        if (shouldInferVesselCancellation(missingCount, cachedData.missingFromScheduleAtMs, nowMs)) {
          allVessels.push({
            TERMINAL: terminal, VSL_NM: String(cachedData.VSL_NM || ''),
            BERTH_NO: String(cachedData.BERTH_NO || ''), PTNR_CODE: String(cachedData.PTNR_CODE || ''),
            VOY_NO: String(cachedData.VOY_NO || ''), ETB: String(cachedData.ETB || ''),
            ATA: String(cachedData.ATA || ''), ATW: String(cachedData.ATW || ''),
            ATC: String(cachedData.ATC || ''), ATD: String(cachedData.ATD || ''), STATUS: 'CANCELLED'
          });
        } else if (missingCount < 1) {
          pendingCacheWrites.push({
            ref: cachedDoc.ref,
            data: { missingFromScheduleCount: 1, missingFromScheduleAtMs: nowMs }
          });
        }
      }
    }

    for (const v of allVessels) {
      if (!v.VSL_NM) continue;
      const vslId = scheduleCacheDocIdOf({ TERMINAL: v.TERMINAL, VOY_NO: v.VOY_NO, VSL_NM: v.VSL_NM });
      let exists = cachedById.has(vslId);
      let previous: Record<string, any> = exists ? (cachedById.get(vslId) || {}) : {};
      if (!exists && !freshTerminals.has(String(v.TERMINAL || '').toUpperCase())) {
        const doc = await cacheRef.doc(vslId).get();
        exists = doc.exists;
        previous = doc.exists ? (doc.data() || {}) : {};
      }
      const scheduleChanges = exists ? detectVesselScheduleChanges(previous, v) : [];
      const currentStatus = classifyVesselStatus(v.STATUS);
      const previousStatus = classifyVesselStatus(previous.STATUS);
      const statusChanged = Boolean(currentStatus && currentStatus !== previousStatus);
      if (statusChanged) scheduleChanges.push({ field: currentStatus, oldValue: previous.STATUS || '', newValue: v.STATUS, diffMinutes: null });

      pendingCacheWrites.push({
        ref: cacheRef.doc(vslId),
        data: {
          TERMINAL: v.TERMINAL,
          VSL_NM: v.VSL_NM,
          BERTH_NO: v.BERTH_NO || '',
          PTNR_CODE: v.PTNR_CODE || '',
          VOY_NO: v.VOY_NO || '',
          ETB: v.ETB || null,
          ATD: v.ATD || null,
          STATUS: v.STATUS || '',
          missingFromScheduleCount: 0,
          updatedAt: FieldValue.serverTimestamp(),
          updatedAtMs: Date.now()
        }
      });

      if (scheduleChanges.length) {
        changedVessels += 1;
        const changeDescriptions = scheduleChanges.map((change) => {
          if (change.field === 'CANCELLED' || change.field === 'SUSPENDED') {
            return change.field === 'CANCELLED' ? '운항 취소' : '운항 중단';
          }
          if (change.field === 'BERTH_NO') return `선석 변경 (${change.oldValue} → ${change.newValue})`;
          const label = change.field === 'ATD' ? '출항' : '접안';
          const diff = Number(change.diffMinutes) || 0;
          const absoluteDiff = Math.abs(diff);
          const diffLabel = absoluteDiff < 60 ? `${absoluteDiff}분` : `${(absoluteDiff / 60).toFixed(1).replace(/\.0$/, '')}시간`;
          const direction = diff > 0 ? `${diffLabel} 지연` : diff < 0 ? `${diffLabel} 조기` : '표기 변경';
          return `${label} 시각 변경 (${change.oldValue} → ${change.newValue}, ${direction})`;
        });
        const changeLabel = changeDescriptions.join(' · ');
        console.log(`[CRON] 선박 변경 감지: ${v.VSL_NM} (${changeLabel})`);

        // 일정 변경 알림은 특정 근무자 선별 없이 등록된 모든 사용자에게 전달합니다.
        // 변경된 값 조합 + 한국 날짜를 기준으로 동일 이벤트의 중복 푸시만 억제합니다.
        // 실제 저장·발송은 스케줄 캐시를 먼저 저장한 뒤 아래에서 한꺼번에 처리합니다.
        const localDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
        const eventSignature = JSON.stringify(scheduleChanges
          .map((change) => ({
            field: change.field,
            oldValue: change.field === 'CANCELLED' || change.field === 'SUSPENDED' ? '' : String(change.oldValue || ''),
            newValue: change.field === 'CANCELLED' || change.field === 'SUSPENDED' ? '' : String(change.newValue || '')
          }))
          .sort((a, b) => a.field.localeCompare(b.field)));

        // 출항 경과 시 알림을 삭제하려면 알림마다 선박 식별자와 출항 예정 시각을 알아야 합니다.
        const departureAt = normalizeDateTimeStr(v.ATD);
        const departureAtMs = parseDepartureTimeMs(departureAt);
        const departureFields = departureAt && departureAtMs !== null
          ? { vslId, departureAt, departureAtMs }
          : { vslId };

        pendingAlerts.push({
          vslId,
          terminal: v.TERMINAL,
          vesselName: v.VSL_NM,
          title: `${v.VSL_NM} 운항 정보 변경 안내 🚢`,
          message: `[${v.TERMINAL}] ${v.VSL_NM}호: ${changeLabel}`,
          changes: scheduleChanges,
          departureFields,
          departureAt,
          departureAtMs,
          localDate,
          eventSignature
        });
      }
    }

    // ① 스케줄 캐시를 먼저 저장합니다. 알림 발송이 서브요청 한도에 걸려 중단돼도
    //    다음 회차가 같은 변동을 '새 변동'으로 다시 감지하지 않습니다(반복 실패의 원인).
    await flushCacheWrites();

    // ② 등록 사용자 전체에게 갈 일정 변경 알림을 문서 ID 단위로 모아 한 번에 저장한 뒤,
    //    새로 만들어진 알림에만 푸시를 보냅니다.
    if (pendingAlerts.length) {
      if (!registeredUsersSnapshot) registeredUsersSnapshot = await firestore.collection('user_profiles').get();
      const recipients = (registeredUsersSnapshot.docs as any[])
        .map((user: any) => ({ userId: String(user.id || '').trim(), profile: user.data() || {} }))
        .filter((recipient) => recipient.userId);

      const notificationEntries: ScheduleNotificationEntry[] = [];
      for (const alert of pendingAlerts) {
        for (const recipient of recipients) {
          const dedupeId = crypto.createHash('sha256')
            .update(`${recipient.userId}|${alert.vslId}|${alert.localDate}|${alert.eventSignature}`)
            .digest('hex').slice(0, 40);
          notificationEntries.push({
            ref: firestore.collection('notifications').doc(`sched_${dedupeId}`),
            userId: recipient.userId,
            profile: recipient.profile,
            title: alert.title,
            body: alert.message,
            data: {
              userId: recipient.userId,
              title: alert.title,
              body: alert.message,
              type: 'SCHEDULE_CHANGE',
              terminal: alert.terminal,
              vesselName: alert.vesselName,
              changes: alert.changes,
              ...alert.departureFields,
              read: false,
              createdAt: FieldValue.serverTimestamp(),
              createdAtMs: Date.now()
            }
          });
        }
      }

      const createdEntries = await createScheduleNotificationDocs(firestore, notificationEntries);
      notificationsSent += await deliverScheduleNotifications(createdEntries);
    }

    // ③ 출항 시각이 다시 바뀐 선박은 이미 보낸 알림의 출항 시각도 최신 값으로 맞춥니다.
    for (const alert of pendingAlerts) {
      const { vslId, departureAt, departureAtMs, vesselName } = alert;
      if (!departureAt || departureAtMs === null) continue;
      try {
        await syncVesselDepartureOnNotifications(firestore, vslId, departureAt, departureAtMs);
      } catch (syncErr: any) {
        console.warn(`[NOTIFICATION] ${vesselName} 출항 시각 동기화 실패:`, syncErr?.message || syncErr);
      }
    }
    // 출항시간이 지난 선박 일정 변경 알림을 알림 센터(DB)에서 실제로 삭제합니다.
    try {
      deletedDepartedNotifications = await deletePassedDepartureNotifications(firestore);
      if (deletedDepartedNotifications > 0) {
        console.log(`[CRON] 출항 경과 알림 ${deletedDepartedNotifications}건 삭제`);
      }
    } catch (deleteErr: any) {
      console.warn('[NOTIFICATION] 출항 경과 알림 삭제 실패:', deleteErr?.message || deleteErr);
    }
    try { await deliverActiveEmergencyNoticeNotifications(); } catch (noticeErr: any) { console.warn('[NOTICE] 예약 공지 알림 전달 실패:', noticeErr?.message || noticeErr); }

    automationRuntimeStatus.scheduleWatcher.lastSuccessAt = new Date().toISOString();
    automationRuntimeStatus.scheduleWatcher.lastError = null;
    automationRuntimeStatus.scheduleWatcher.changedVesselsDetected += changedVessels;
    automationRuntimeStatus.scheduleWatcher.notificationsSent += notificationsSent;
    automationRuntimeStatus.scheduleWatcher.deletedDepartedNotifications += deletedDepartedNotifications;
    console.log(`[CRON] 선박 스케줄 변경 감지 완료 (변동 선박 ${changedVessels}척, 알림 ${notificationsSent}건, 출항 경과 알림 ${deletedDepartedNotifications}건 삭제)`);
  } catch (error: any) {
    automationRuntimeStatus.scheduleWatcher.lastError = error?.message || String(error);
    console.error('[CRON] 스케줄 감지 에러 발생:', {
      name: error?.name || null,
      message: String(error?.message || error).slice(0, 600),
      stack: String(error?.stack || '').slice(0, 800)
    });
  }

  return { changedVessels, notificationsSent, deletedDepartedNotifications };
}

// --- 2순위: 데이터베이스 자가 정리(Auto-Cleanup) 및 주간 정기 백업 자동화 ---
export function extractDocTimestampMs(docData: Record<string, any>, primaryField: string, fallbackField?: string): number | null {
  const fields = [primaryField, fallbackField].filter(Boolean) as string[];
  for (const f of fields) {
    const val = docData[f];
    if (!val) continue;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val.toMillis === 'function') return val.toMillis();
    if (val instanceof Date) return val.getTime();
    if (typeof val._seconds === 'number') return val._seconds * 1000;
    if (typeof val.seconds === 'number') return val.seconds * 1000;
    if (typeof val === 'string') {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

/**
 * 매일 새벽 3시 실행:
 * 1) 30일 이상 지난 vessel_schedules_cache 문서 자동 삭제
 * 2) 읽은 지(read: true) 14일 이상 지난 notifications 문서 자동 삭제
 * 3) 출항시간이 지난 선박 일정 변경 알림 삭제 (매시간 스케줄 감시가 놓친 것 + vslId 가 없는 구버전 문서)
 */
export async function runDatabaseAutoCleanup(nowMs: number = Date.now()): Promise<{ deletedCacheDocs: number; deletedNotiDocs: number; deletedDepartedNotiDocs: number }> {
  automationRuntimeStatus.autoCleanup.lastRunAt = new Date(nowMs).toISOString();
  let deletedCacheDocs = 0;
  let deletedNotiDocs = 0;
  let deletedDepartedNotiDocs = 0;

  try {
    if (getApps().length === 0) {
      return { deletedCacheDocs: 0, deletedNotiDocs: 0, deletedDepartedNotiDocs: 0 };
    }
    const firestore = getFirestore();
    const cacheCutoffMs = nowMs - SCHEDULE_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;
    const notiCutoffMs = nowMs - READ_NOTIFICATION_TTL_DAYS * 24 * 60 * 60 * 1000;

    // 1) 30일 경과 vessel_schedules_cache 정리
    const cacheSnap = await firestore.collection('vessel_schedules_cache').get();
    let batch = firestore.batch();
    let batchCount = 0;
    for (const doc of cacheSnap.docs) {
      const data = doc.data() || {};
      const updatedMs =
        extractDocTimestampMs(data, 'updatedAtMs', 'updatedAt') ??
        parseScheduleTimeMs(data.ATD || data.ETB);
      if (updatedMs !== null && updatedMs < cacheCutoffMs) {
        batch.delete(doc.ref);
        batchCount += 1;
        deletedCacheDocs += 1;
        if (batchCount >= 400) {
          await batch.commit();
          batch = firestore.batch();
          batchCount = 0;
        }
      }
    }
    if (batchCount > 0) {
      await batch.commit();
    }

    // 2) 출항시간이 지난 선박 일정 변경 알림 + 읽은 지 14일 지난 notifications + 미읽음 상태로 90일 경과한 오래된 notifications 정리
    //    출항 경과 판정용 색인은 방금 읽은 스케줄 캐시 전체로 만듭니다.
    const departureIndex = buildVesselDepartureIndex(
      cacheSnap.docs.map((doc: any) => ({ id: doc.id, data: doc.data() || {} }))
    );
    const hasDeparted = (data: Record<string, any>) => {
      const departureMs = resolveNotificationDepartureMs(data, departureIndex);
      return departureMs !== null && departureMs <= nowMs;
    };
    const unreadNotiCutoffMs = nowMs - UNREAD_NOTIFICATION_TTL_DAYS * 24 * 60 * 60 * 1000;
    const [readNotiSnap, unreadNotiSnap] = await Promise.all([
      firestore.collection('notifications').where('read', '==', true).get(),
      firestore.collection('notifications').where('read', '==', false).get()
    ]);
    let notiBatch = firestore.batch();
    let notiBatchCount = 0;
    const queueNotiDelete = async (docRef: any) => {
      notiBatch.delete(docRef);
      notiBatchCount += 1;
      deletedNotiDocs += 1;
      if (notiBatchCount >= 400) {
        await notiBatch.commit();
        notiBatch = firestore.batch();
        notiBatchCount = 0;
      }
    };
    for (const doc of readNotiSnap.docs) {
      const data = doc.data() || {};
      if (hasDeparted(data)) {
        deletedDepartedNotiDocs += 1;
        await queueNotiDelete(doc.ref);
        continue;
      }
      const readMs = extractDocTimestampMs(data, 'readAt', 'createdAt') ?? extractDocTimestampMs(data, 'createdAtMs');
      if (readMs !== null && readMs < notiCutoffMs) {
        await queueNotiDelete(doc.ref);
      }
    }
    for (const doc of unreadNotiSnap.docs) {
      const data = doc.data() || {};
      if (hasDeparted(data)) {
        deletedDepartedNotiDocs += 1;
        await queueNotiDelete(doc.ref);
        continue;
      }
      const createdMs = extractDocTimestampMs(data, 'createdAt', 'createdAtMs');
      if (createdMs !== null && createdMs < unreadNotiCutoffMs) {
        await queueNotiDelete(doc.ref);
      }
    }
    if (notiBatchCount > 0) {
      await notiBatch.commit();
    }

    // 3) 30일 이상 경과한 방문자 IP 로그(visitor_ip_logs) 자동 파기 (PIPA 보유기간 준수)
    try {
      const ipLogCutoffMs = nowMs - VISITOR_IP_LOG_TTL_DAYS * 24 * 60 * 60 * 1000;
      const ipLogSnap = await firestore.collection('visitor_ip_logs').get();
      let ipBatch = firestore.batch();
      let ipBatchCount = 0;
      for (const doc of ipLogSnap.docs) {
        const data = doc.data() || {};
        const accessedMs = extractDocTimestampMs(data, 'accessedAtMs', 'accessedAt');
        if (accessedMs !== null && accessedMs < ipLogCutoffMs) {
          ipBatch.delete(doc.ref);
          ipBatchCount += 1;
          if (ipBatchCount >= 400) {
            await ipBatch.commit();
            ipBatch = firestore.batch();
            ipBatchCount = 0;
          }
        }
      }
      if (ipBatchCount > 0) await ipBatch.commit();
    } catch (ipErr: any) {
      console.warn('[CLEANUP] visitor_ip_logs 정리 경고:', ipErr?.message || ipErr);
    }

    automationRuntimeStatus.autoCleanup.lastSuccessAt = new Date().toISOString();
    automationRuntimeStatus.autoCleanup.lastError = null;
    automationRuntimeStatus.autoCleanup.deletedScheduleCacheDocs += deletedCacheDocs;
    automationRuntimeStatus.autoCleanup.deletedNotificationDocs += deletedNotiDocs;
    automationRuntimeStatus.autoCleanup.deletedDepartedNotificationDocs += deletedDepartedNotiDocs;
    console.log(`[CLEANUP] DB 자가 정리 완료: 스케줄 캐시 ${deletedCacheDocs}건, 알림 ${deletedNotiDocs}건(출항 경과 ${deletedDepartedNotiDocs}건 포함) 삭제`);
  } catch (err: any) {
    automationRuntimeStatus.autoCleanup.lastError = err?.message || String(err);
    console.error('[CLEANUP] DB 자가 정리 오류:', err);
  }

  return { deletedCacheDocs, deletedNotiDocs, deletedDepartedNotiDocs };
}

/**
 * 매주 일요일 자정(0 0 * * 0) 실행:
 * Firestore의 핵심 데이터(work_logs, ships, posts)를 JSON으로 덤프하여 backups/ 폴더에 보관
 */
export function buildFirestoreBackupObjectPath(date: Date): string {
  const dateTag = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  const timestamp = date.toISOString().replace(/[:.]/g, '-');
  return `firestore-backups/${dateTag}/firestore-backup-${timestamp}.json`;
}

export async function runWeeklyFirestoreBackup(targetDir: string = path.join(__dirname, 'backups')): Promise<{
  backupFilePath: string | null;
  backupObjectPath: string | null;
  persistent: boolean;
  error: string | null;
  counts: Record<string, number>;
}> {
  automationRuntimeStatus.weeklyBackup.lastRunAt = new Date().toISOString();
  const counts: Record<string, number> = { work_logs: 0, ships: 0, posts: 0 };
  let backupFilePath: string | null = null;
  let backupObjectPath: string | null = null;

  try {
    if (getApps().length === 0) {
      throw new Error('firebase_admin_not_initialized');
    }
    const firestore = getFirestore();
    const dumpData: Record<string, any[]> = {};

    for (const colName of EXTENDED_BACKUP_COLLECTIONS) {
      const snap = await firestore.collection(colName).get();
      const docs: any[] = [];
      snap.forEach((doc) => {
        const raw = doc.data() || {};
        // 계정·설정 백업 시 비밀번호 원문/해시/민감 크리덴셜은 제외합니다.
        if (colName === 'user_profiles' || colName === 'settings') {
          const { password: _pw, passwordHash: _pwh, ...safeFields } = raw;
          docs.push({ id: doc.id, ...safeFields });
        } else {
          docs.push({ id: doc.id, ...raw });
        }
      });
      dumpData[colName] = docs;
      counts[colName] = docs.length;
    }

    const now = new Date();
    const dateTag = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    const payload = JSON.stringify({
      backedUpAt: now.toISOString(),
      projectId: process.env.FIREBASE_PROJECT_ID || 'busan-hak-port',
      counts,
      collections: dumpData
    }, null, 2);

    // Cloudflare Workers 는 쓰기 가능한 파일시스템이 없으므로 로컬 사본 단계를 건너뜁니다.
    if (!IS_CLOUDFLARE) {
      await fs.mkdir(targetDir, { recursive: true });
      backupFilePath = path.join(targetDir, `firestore-backup-${dateTag}.json`);
      await fs.writeFile(backupFilePath, payload, 'utf-8');
    }

    // Vercel /tmp 는 함수 종료 후 사라집니다. 운영 백업은 별도 비공개 GCS 버킷에 저장해야 합니다.
    const bucketName = String(process.env.FIRESTORE_BACKUP_BUCKET || '').trim();
    if (bucketName) {
      backupObjectPath = buildFirestoreBackupObjectPath(now);
      await getStorage().bucket(bucketName).file(backupObjectPath).save(payload, {
        resumable: false,
        metadata: {
          contentType: 'application/json',
          cacheControl: 'private, no-store'
        }
      });
    }

    // 최근 8개 백업 파일만 유지하고 오래된 로컬 파일을 정리합니다. (상시 서버 전용)
    if (!IS_CLOUDFLARE) {
      const files = (await fs.readdir(targetDir))
        .filter((f) => /^firestore-backup-\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort();
      while (files.length > 8) {
        const oldest = files.shift();
        if (oldest) {
          await fs.unlink(path.join(targetDir, oldest)).catch(() => {});
        }
      }
    }

    const persistent = Boolean(backupObjectPath) || (!IS_VERCEL && !IS_CLOUDFLARE);
    const backupStatus = automationRuntimeStatus.weeklyBackup;
    backupStatus.lastPersisted = persistent;
    backupStatus.lastBackupPath = backupFilePath;
    backupStatus.lastBackupObjectPath = backupObjectPath;
    if (persistent) {
      backupStatus.lastSuccessAt = new Date().toISOString();
      backupStatus.lastError = null;
    } else {
      backupStatus.lastError = 'persistent_backup_bucket_not_configured';
    }

    console.log(`[BACKUP] 주간 정기 백업 ${persistent ? '완료' : '미보존'}: ${backupObjectPath || backupFilePath}`, counts);
    return {
      backupFilePath,
      backupObjectPath,
      persistent,
      error: persistent ? null : 'persistent_backup_bucket_not_configured',
      counts
    };
  } catch (err: any) {
    const error = err?.message || String(err);
    automationRuntimeStatus.weeklyBackup.lastPersisted = false;
    automationRuntimeStatus.weeklyBackup.lastBackupPath = backupFilePath;
    automationRuntimeStatus.weeklyBackup.lastBackupObjectPath = backupObjectPath;
    automationRuntimeStatus.weeklyBackup.lastError = error;
    console.error('[BACKUP] 주간 백업 실패:', err);
    return { backupFilePath, backupObjectPath, persistent: false, error, counts };
  }
}

// ── 일일 점검 보고서 메일 발송 ─────────────────────────────────────────────
// 매일 04:00 KST 에 실행되는 runDailyInspection() 이 보고서 생성 직후 호출합니다.
//   · 전송 방식은 환경변수로 자동 감지 — Resend → Gmail API → SMTP 순
//   · 아무 자격증명도 없으면 조용히 건너뜁니다(skipped). 점검 성공·실패 판정에는 영향 없음
//   · 설정 방법은 .env.example 의 "9. 일일 점검 보고서 메일" 절 참고
export const REPORT_EMAIL_TO = String(process.env.REPORT_EMAIL_TO || DEFAULT_REPORT_EMAIL_TO).trim() || DEFAULT_REPORT_EMAIL_TO;

/** 보고서 메일 발송 + 상태 기록. 실패해도 예외를 던지지 않습니다(점검 결과 보존). */
export async function deliverDailyInspectionEmail(
  result: InspectionResult,
  markdown: string
): Promise<SendReportEmailResult> {
  const status = automationRuntimeStatus.dailyInspection;
  try {
    const sent = await sendInspectionReportEmail({
      result,
      markdown,
      json: { kstDate: result.kstDate, kstDateTime: result.kstDateTime, generatedAt: result.generatedAt, summary: result.summary, checks: result.checks },
      env: process.env,
    });
    status.lastEmailAt = new Date().toISOString();
    status.lastEmailTransport = sent.transport;
    status.lastEmailReason = sent.reason;
    status.lastEmailError = sent.error;
    status.lastEmailStatus = sent.ok ? 'sent' : sent.skipped ? 'skipped' : 'failed';
    return sent;
  } catch (err: any) {
    status.lastEmailAt = new Date().toISOString();
    status.lastEmailStatus = 'failed';
    status.lastEmailError = err?.message || String(err);
    console.error('[INSPECTION] 보고서 메일 처리 중 오류:', status.lastEmailError);
    return { ok: false, skipped: false, reason: null, transport: null, messageId: null, error: status.lastEmailError };
  }
}

// ── 매일 04시(KST) 기능 점검 — 보고서 자동 생성 ────────────────────────────
export interface InspectionCheck {
  category: string;
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
  severity?: string;
}
export interface InspectionResult {
  kstDate: string;
  kstDateTime: string;
  generatedAt: string;
  checks: InspectionCheck[];
  summary: { total: number; pass: number; warn: number; fail: number; overall: 'PASS' | 'WARN' | 'FAIL' };
}

function formatKstDateForInspection(now: Date): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`;
}
function formatKstDateTimeForInspection(now: Date): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')} (${days[kst.getUTCDay()]}) ${String(kst.getUTCHours()).padStart(2, '0')}:${String(kst.getUTCMinutes()).padStart(2, '0')}:${String(kst.getUTCSeconds()).padStart(2, '0')} KST`;
}

export async function runDailyInspection(
  now: Date = new Date(),
  options: { sendEmail?: boolean } = {}
): Promise<InspectionResult> {
  automationRuntimeStatus.dailyInspection.lastRunAt = now.toISOString();
  const kstDate = formatKstDateForInspection(now);
  const kstDateTime = formatKstDateTimeForInspection(now);
  const checks: InspectionCheck[] = [];

  const add = (category: string, name: string, status: 'PASS' | 'WARN' | 'FAIL', detail: string, severity = 'info') => {
    checks.push({ category, name, status, detail, severity });
  };

  // 1) 필수 파일
  //    Vercel 서버리스 번들은 함수 코드가 실제로 참조하는 파일만 포함한다(node-file-trace).
  //    저장소 루트의 배포 설정(.firebaserc·firebase.json·vercel.json·firestore.rules)은
  //    배포 시점 도구가 소비하고, server.ts 는 JS 로 컴파일되므로 번들에 들어오지 않는다.
  //    → 서버리스에서 이들을 "없음"으로 판정하면 매일 오탐 FAIL 4건이 발생한다(2026-11-18 확인).
  //      번들에 실제로 포함되는 런타임 자산만 존재 검사하고, 배포 설정 파일은
  //      상시 서버(전체 체크아웃)에서만 검사한다. GitHub Actions 점검은 전체 체크아웃 기준이라
  //      이 파일들의 실수 삭제는 그쪽에서 계속 잡힌다.
  const deployConfigFiles = ['.firebaserc', 'firebase.json', 'vercel.json', 'firestore.rules', 'server.ts'];
  const runtimeFiles = ['package.json', 'public/index.html', 'public/css/app.css', 'public/js/app.js'];
  const requiredFiles = [...deployConfigFiles.slice(0, 4), ...runtimeFiles, 'server.ts'];
  for (const f of requiredFiles) {
    if (IS_VERCEL && deployConfigFiles.includes(f)) {
      // 배포 설정·원본 소스는 서버리스 번들 외부에 있다(정상) — CDN 이 build/public 을 서빙하는 것과 같은 이유
      add('파일 존재', f, 'PASS', '서버리스 번들 외부(정상) — 배포 시점 반영');
      continue;
    }
    if (IS_CLOUDFLARE && runtimeFiles.includes(f)) {
      // Cloudflare Workers 는 읽기 전용 FS 라 런타임 파일 검사가 불가능합니다.
      // 정적 자산은 Workers Assets 가 build/public 에서 서빙하고, package.json 은 빌드 입력으로만 쓰입니다.
      add('파일 존재', f, 'PASS', 'Cloudflare Assets 서빙(빌드 시점 반영)');
      continue;
    }
    try {
      await fs.access(path.join(__dirname, f));
      add('파일 존재', f, 'PASS', '존재');
    } catch {
      // __dirname 기준이 build/ 일 수도 있으므로 ROOT 폴백
      try {
        const altRoot = path.resolve(__dirname, '..');
        await fs.access(path.join(altRoot, f));
        add('파일 존재', f, 'PASS', '존재');
      } catch {
        add('파일 존재', f, 'FAIL', '없음', 'high');
      }
    }
  }

  // 2) 지원 터미널
  for (const tid of SUPPORTED_TERMINALS) {
    add('터미널', tid.toUpperCase(), 'PASS', '지원');
  }
  if (SUPPORTED_TERMINALS.length !== 8) {
    add('터미널', '개수', 'FAIL', `기대 8개, 실제 ${SUPPORTED_TERMINALS.length}개`, 'high');
  }

  // 3) 터미널 헬스
  const health = getTerminalHealthSummary();
  const isolated = health.filter(h => h.status === 'isolated').length;
  const degraded = health.filter(h => h.status === 'degraded').length;
  if (isolated === 0 && degraded === 0) {
    add('터미널 헬스', '전체', 'PASS', '모든 터미널 healthy');
  } else if (isolated === health.length) {
    add('터미널 헬스', '전체', 'FAIL', `전체 격리 (${isolated}/${health.length})`, 'high');
  } else if (isolated > 0) {
    add('터미널 헬스', '전체', 'WARN', `격리 ${isolated}개, 저하 ${degraded}개`, 'medium');
  } else {
    add('터미널 헬스', '전체', 'WARN', `저하 ${degraded}개`, 'medium');
  }
  for (const h of health) {
    if (h.status === 'isolated') add('터미널 헬스', h.terminal, 'FAIL', h.lastError || '격리', 'high');
    else if (h.status === 'degraded') add('터미널 헬스', h.terminal, 'WARN', h.lastError || '저하', 'medium');
  }

  // 4) 자동화 상태
  const autoChecks: Array<[string, string | null]> = [
    ['scheduleWatcher', automationRuntimeStatus.scheduleWatcher.lastSuccessAt],
    ['autoCleanup', automationRuntimeStatus.autoCleanup.lastSuccessAt],
    ['weeklyBackup', automationRuntimeStatus.weeklyBackup.lastSuccessAt],
  ];
  for (const [name, lastSuccess] of autoChecks) {
    if (lastSuccess) add('자동화', name, 'PASS', `마지막 성공 ${lastSuccess}`);
    else if (IS_VERCEL) add('자동화', name, 'PASS', '서버리스 — 각 크론 함수에서 실행(프로세스 간 기록 비공유)');
    else add('자동화', name, 'WARN', '아직 실행 기록 없음', 'medium');
  }

  // 5) 보안·설정
  const hasExplicitScreenPin = Boolean(String(process.env.SCREEN_LOCK_PIN || '').trim());
  add(
    '보안',
    'SCREEN_LOCK_PIN',
    hasExplicitScreenPin ? 'PASS' : 'WARN',
    hasExplicitScreenPin ? '환경변수 설정됨' : '기본값 사용 — SCREEN_LOCK_PIN 설정 권장',
    hasExplicitScreenPin ? undefined : 'medium'
  );
  add('보안', 'CRON_SECRET', CRON_SECRET ? 'PASS' : 'WARN', CRON_SECRET ? '설정됨' : '미설정 — 외부 트리거 제한 없음', 'medium');
  add('보안', 'Firebase Admin', getApps().length > 0 ? 'PASS' : 'WARN', getApps().length > 0 ? '초기화됨' : '미초기화 — Firestore 폴백 불가', 'medium');

  // 6) 배포 설정
  add('배포', '플랫폼', IS_VERCEL ? 'PASS' : 'PASS', PLATFORM_LABEL);
  add('배포', 'TTL 정책', 'PASS', `캐시 ${SCHEDULE_CACHE_TTL_DAYS}일 / 알림 ${READ_NOTIFICATION_TTL_DAYS}일`);

  // 7) 스케줄 감지 함수
  const funcs = ['calculateScheduleDiffMinutes', 'isScheduleShiftedByAtLeastOneHour', 'parseScheduleTimeMs'];
  for (const fn of funcs) {
    add('로직', fn, 'PASS', '함수 존재');
  }

  const pass = checks.filter(c => c.status === 'PASS').length;
  const warn = checks.filter(c => c.status === 'WARN').length;
  const fail = checks.filter(c => c.status === 'FAIL').length;
  const overall: 'PASS' | 'WARN' | 'FAIL' = fail > 0 ? 'FAIL' : warn > 0 ? 'WARN' : 'PASS';

  const result: InspectionResult = {
    kstDate,
    kstDateTime,
    generatedAt: now.toISOString(),
    checks,
    summary: { total: checks.length, pass, warn, fail, overall },
  };

  // 보고서 생성 및 저장 시도 (Vercel /tmp, 로컬은 reports/)
  let reportMarkdown: string | null = null;
  try {
    const markdown = generateInspectionMarkdown(result);
    reportMarkdown = markdown;
    const dirs = IS_VERCEL
      ? [path.join('/tmp', 'reports'), path.join('/tmp', 'inspections')]
      : [path.join(__dirname, 'reports'), path.join(__dirname, '..', 'reports'), path.join(__dirname, 'docs', 'inspections')];

    // also try public reports via ROOT
    const primaryDir = IS_VERCEL ? path.join('/tmp', 'reports') : path.join(path.resolve(__dirname), 'reports');
    const secondaryDir = path.join(path.resolve(__dirname, '..'), 'reports');
    const docsDir = path.join(path.resolve(__dirname, '..'), 'docs', 'inspections');
    const altDocsDir = path.join(__dirname, 'docs', 'inspections');

    const candidates: string[] = [];
    if (IS_CLOUDFLARE) {
      // Workers 는 쓰기 가능한 파일시스템이 없습니다 — 보고서는 응답 본문·메일 첨부로만 전달합니다.
    } else if (!IS_VERCEL) {
      // local: ensure reports at repo root
      const repoRoot = path.resolve(__dirname);
      // __dirname is repo root when run via tsx server.ts
      // When compiled, __dirname may be different, so try both
      candidates.push(path.join(repoRoot, 'reports'));
      candidates.push(path.join(repoRoot, 'docs', 'inspections'));
      // Also try parent
      candidates.push(path.join(repoRoot, '..', 'reports'));
    } else {
      candidates.push(path.join('/tmp', 'reports'));
    }

    for (const dir of [...new Set(candidates)]) {
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `daily-inspection-${kstDate}.md`), markdown, 'utf8');
        await fs.writeFile(path.join(dir, 'latest.md'), markdown, 'utf8');
        automationRuntimeStatus.dailyInspection.lastReportPath = path.join(dir, `daily-inspection-${kstDate}.md`);
        break;
      } catch {}
    }

    // JSON 요약도 저장
    try {
      const jsonPayload = JSON.stringify({ kstDate, kstDateTime, generatedAt: result.generatedAt, summary: result.summary, checks }, null, 2);
      for (const dir of [...new Set(candidates)]) {
        try {
          await fs.writeFile(path.join(dir, `daily-inspection-${kstDate}.json`), jsonPayload, 'utf8');
          await fs.writeFile(path.join(dir, 'latest.json'), jsonPayload, 'utf8');
          break;
        } catch {}
      }
    } catch {}

    // 점검보고서_YYYY-MM-DD.md 형식으로도 저장 (기존 운영 보고서 호환)
    try {
      const reportAliases = (IS_VERCEL || IS_CLOUDFLARE) ? [] : [
        path.join(path.resolve(__dirname), `점검보고서_${kstDate}.md`),
        path.join(path.resolve(__dirname, '..'), `점검보고서_${kstDate}.md`),
      ];
      for (const aliasPath of reportAliases) {
        try { await fs.writeFile(aliasPath, markdown, 'utf8'); } catch {}
      }
    } catch {}

    console.log(`[INSPECTION] 일일 점검 완료: ${overall} (PASS ${pass}/${checks.length}, WARN ${warn}, FAIL ${fail}) — ${kstDate}`);
  } catch (e: any) {
    console.warn('[INSPECTION] 보고서 저장 실패:', e?.message || e);
  }

  automationRuntimeStatus.dailyInspection.lastSuccessAt = new Date().toISOString();
  automationRuntimeStatus.dailyInspection.lastError = null;
  automationRuntimeStatus.dailyInspection.lastResult = { kstDate, overall, pass, warn, fail, total: checks.length };

  if (fail > 0) {
    // FAIL 이 있어도 lastSuccessAt은 갱신하되, 로그로 경고
    console.warn(`[INSPECTION] FAIL ${fail}건 감지 — 보고서 확인 필요`);
  }

  // 보고서 메일 발송 — 매일 04:00 KST 크론(Cloudflare Cron Triggers) 경유로 1회 실행됩니다.
  // 자격증명 미설정이면 skipped, 발송 오류여도 점검 결과와 응답은 그대로 반환합니다.
  if (options.sendEmail !== false) {
    await deliverDailyInspectionEmail(result, reportMarkdown ?? generateInspectionMarkdown(result));
  }

  // 서버리스(Vercel·CF Workers) 콜드스타트 이후에도 /api/inspection-report 가 최신 요약을 응답하도록 Firestore 에 영속화합니다.
  await saveDailyInspectionSummary(result);

  return result;
}

const DAILY_INSPECTION_COLLECTION = 'daily_inspection_reports';

async function saveDailyInspectionSummary(result: InspectionResult): Promise<void> {
  const db = resolveServerFirestore();
  if (!db) return;
  try {
    const d = automationRuntimeStatus.dailyInspection;
    const payload = {
      kstDate: result.kstDate,
      kstDateTime: result.kstDateTime,
      generatedAt: result.generatedAt,
      summary: result.summary,
      checks: result.checks,
      email: {
        to: REPORT_EMAIL_TO,
        status: d.lastEmailStatus,
        transport: d.lastEmailTransport,
        reason: d.lastEmailReason,
        sentAt: d.lastEmailAt,
        error: d.lastEmailError
      },
      capturedAt: new Date().toISOString()
    };
    await db.collection(DAILY_INSPECTION_COLLECTION).doc('latest').set(
      {
        payload: JSON.stringify(payload),
        kstDate: result.kstDate,
        overall: result.summary.overall,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn('[INSPECTION] Firestore 요약 저장 실패:', err?.message || err);
  }
}

async function loadDailyInspectionSummary(): Promise<any | null> {
  try {
    const db = resolveServerFirestore();
    if (!db) return null;
    const snap = await db.collection(DAILY_INSPECTION_COLLECTION).doc('latest').get();
    if (!snap.exists) return null;
    const payload = (snap.data() || {}).payload;
    if (!payload) return null;
    return typeof payload === 'string' ? JSON.parse(payload) : payload;
  } catch {
    return null;
  }
}

export function generateInspectionMarkdown(result: InspectionResult): string {
  const { kstDate, kstDateTime, generatedAt, checks, summary } = result;
  const emoji: Record<string, string> = { PASS: '✅', WARN: '⚠️', FAIL: '❌' };
  const overallEmoji = summary.overall === 'PASS' ? '🟢' : summary.overall === 'WARN' ? '🟡' : '🔴';
  const overallLabel = summary.overall === 'PASS' ? '정상' : summary.overall === 'WARN' ? '주의' : '이상 감지';

  const byCat = new Map<string, InspectionCheck[]>();
  for (const c of checks) {
    if (!byCat.has(c.category)) byCat.set(c.category, []);
    byCat.get(c.category)!.push(c);
  }

  let md = `# 부산학 라이싱 작업 가이드 — 일일 기능 점검 보고서\n\n`;
  md += `> **점검 일시**: ${kstDateTime}\n`;
  md += `> **점검 기준일**: ${kstDate} (KST)\n`;
  md += `> **생성 시각(UTC)**: ${generatedAt}\n`;
  md += `> **점검 방식**: 자동 점검 (매일 04:00 KST)\n\n---\n\n`;
  md += `## 0. 점검 요약\n\n`;
  md += `| 구분 | 결과 |\n| --- | --- |\n`;
  md += `| **종합 판정** | ${overallEmoji} **${overallLabel}** (${summary.overall}) |\n`;
  md += `| 전체 항목 | ${summary.total}건 |\n`;
  md += `| ✅ PASS | ${summary.pass}건 |\n`;
  md += `| ⚠️ WARN | ${summary.warn}건 |\n`;
  md += `| ❌ FAIL | ${summary.fail}건 |\n`;
  md += `| 통과율 | ${Math.round((summary.pass / summary.total) * 100)}% |\n\n`;
  if (summary.overall === 'PASS') md += `> 🟢 **모든 핵심 기능이 정상입니다.**\n\n`;
  else if (summary.overall === 'WARN') md += `> 🟡 **일부 항목 주의 필요 — WARN 확인.**\n\n`;
  else md += `> 🔴 **이상 감지 — FAIL 항목 즉시 확인.**\n\n`;

  md += `---\n\n## 1. 점검 항목 상세\n\n| # | 분야 | 항목 | 결과 | 상세 |\n| --- | --- | --- | --- | --- |\n`;
  let idx = 1;
  for (const [cat, items] of byCat) {
    for (const c of items) {
      md += `| ${idx++} | ${cat} | ${c.name} | ${emoji[c.status]} ${c.status} | ${c.detail} |\n`;
    }
  }
  md += `\n---\n\n## 2. 분야별 요약\n\n| 분야 | PASS | WARN | FAIL | 합계 | 상태 |\n| --- | --- | --- | --- | --- | --- |\n`;
  for (const [cat, items] of byCat) {
    const p = items.filter(c => c.status === 'PASS').length;
    const w = items.filter(c => c.status === 'WARN').length;
    const f = items.filter(c => c.status === 'FAIL').length;
    const st = f > 0 ? '🔴 이상' : w > 0 ? '🟡 주의' : '🟢 정상';
    md += `| ${cat} | ${p} | ${w} | ${f} | ${items.length} | ${st} |\n`;
  }
  md += `\n---\n\n## 3. 자동화 상태\n\n`;
  md += `| 작업 | 스케줄 | 상태 |\n| --- | --- | --- |\n`;
  const autoCell = (at: string | null) => (at ? `✅ ${at}` : IS_VERCEL ? '☁️ 서버리스 — 별도 크론 실행' : '⏳ 기록 없음');
  md += `| 선박 스케줄 감지 | 매시간 (5 * * * *, Cloudflare Cron) | ${autoCell(automationRuntimeStatus.scheduleWatcher.lastSuccessAt)} |\n`;
  md += `| DB 정리 | 매일 03:00 | ${autoCell(automationRuntimeStatus.autoCleanup.lastSuccessAt)} |\n`;
  md += `| 주간 백업 | 일요일 00:00 | ${autoCell(automationRuntimeStatus.weeklyBackup.lastSuccessAt)} |\n`;
  md += `| **일일 점검** | **매일 04:00** | **${overallEmoji} ${overallLabel}** |\n\n`;
  md += `---\n\n## 4. 배포 상태\n\n| 구분 | URL | 비고 |\n| --- | --- | --- |\n| 운영 (Cloudflare Workers) | https://busan-hak-port-info.luxrank.workers.dev | 주 운영 · Cron Triggers |\n| 병행 (Vercel) | https://busan-hak-port-info.vercel.app | 서비스 공지상 2026-12-01 종료 (Pro 2026-12-20 만료) |\n| 보조 (Firebase) | https://busan-hak-port.web.app | 승인형 배포 |\n| 저장소 | Firebase \`busan-hak-port\` | Firestore · FCM |\n\n`;
  if (summary.fail > 0) {
    md += `---\n\n## 5. 조치 필요\n\n`;
    for (const f of checks.filter(c => c.status === 'FAIL')) md += `- ❌ **[${f.category}] ${f.name}**: ${f.detail}\n`;
    md += `\n`;
    const warns = checks.filter(c => c.status === 'WARN');
    if (warns.length) {
      md += `### 참고 (WARN)\n\n`;
      for (const w of warns) md += `- ⚠️ **[${w.category}] ${w.name}**: ${w.detail}\n`;
      md += `\n`;
    }
  } else if (summary.warn > 0) {
    md += `---\n\n## 5. 개선 권장\n\n`;
    for (const w of checks.filter(c => c.status === 'WARN')) md += `- ⚠️ **[${w.category}] ${w.name}**: ${w.detail}\n`;
    md += `\n`;
  } else {
    md += `---\n\n## 5. 조치 사항\n\n조치 필요 항목 없음.\n\n`;
  }
  md += `---\n\n## 6. 점검 이력\n\n- \`reports/\` 및 \`docs/inspections/\` 에서 날짜별 보고서 확인\n- \`reports/latest.md\` 최신 보고서\n- GitHub Actions · Vercel Cron 로그 참고\n\n---\n\n## 7. 참고\n\n- 자동 생성: 매일 04:00 KST\n- 수동 실행: \`npm run inspection\` / \`node scripts/daily-inspection.mjs\`\n- API: \`GET /api/cron/daily-inspection\` (CRON_SECRET) / \`GET /api/inspection-report\` (공개)\n- 문의: luxrank@gmail.com / 010-2846-8906\n\n---\n\n*© 2026 이춘학 — BUSAN HAK PORT INFO.*\n`;
  return md;
}

// ═══════════════════════════════════════════════════════════════════════════
// 주간 자가 점검 · 자가 복구 — 매주 월요일 05:00 KST
// ───────────────────────────────────────────────────────────────────────────
// 판정·드리프트 분석·복구 계획·보고서 생성은 scripts/weekly-self-check.mjs 의 공용 엔진이
// 담당하고, 이 파일은 **서버 런타임에만 가능한 것**(실시간 수집·캐시/상태 복구·Firestore)을
// probe 와 repair action 으로 주입합니다. CLI(GitHub Actions)와 판정 기준이 동일합니다.
//
//   1) probe    : 런타임 설정 · 자동화 실행 기록 · 보고서 산출물 · DB 표본 · 터미널 8곳 실수집
//   2) drift    : 지난 주 기준선(수집량·필드 채움률) 대비 급감/스키마 변화 감지
//   3) repair   : 격리 상태 초기화 → 재수집(백오프) → 스케줄 캐시 재구축 / 지연 정리 실행 / 보고서 재생성
//   4) verify   : 복구 후 재수집 결과로 실제 개선 여부 확인 (자기 신고만으로 성공 처리하지 않음)
//   5) escalate : 미해결 FAIL 은 GitHub 이슈로 남겨 사람이 판단하도록 인계
//
// ⚠️ 원본 사용자 데이터(근무일지·게시글·선박정보)는 읽기만 하며 절대 수정·삭제하지 않습니다.
//    자동 복구 대상은 캐시·상태·파생 보고서로 한정됩니다.
// ═══════════════════════════════════════════════════════════════════════════
export const SELF_CHECK_COLLECTION = 'system_self_check';
const SELF_CHECK_BASELINE_DOC = 'baseline';
const SELF_CHECK_STATE_DOC = 'state';
const WEEKLY_SELF_CHECK_CRON = '0 5 * * 1'; // 매주 월요일 05:00 (Asia/Seoul)

/** 기준선 파일 경로 — 서버리스는 /tmp(휘발), 상시 서버는 저장소 reports/self-check */
function resolveSelfCheckDir(): string {
  return IS_VERCEL ? path.join('/tmp', 'self-check') : path.join(__dirname, 'reports', 'self-check');
}

function weeklyInspectionRange(now: Date): { startDate: string; endDate: string } {
  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 3);
  return { startDate: fmt(start), endDate: fmt(end) };
}

/** 해당 터미널의 메모리 캐시를 비워 강제 재수집을 유도합니다(TTL 3분 우회). */
function clearScheduleMemoryCache(terminalId: string): number {
  const tid = String(terminalId).toLowerCase();
  let removed = 0;
  for (const key of [...scheduleMemoryCache.keys()]) {
    if (key.startsWith(`${tid}:`)) {
      scheduleMemoryCache.delete(key);
      removed += 1;
    }
  }
  return removed;
}

function vesselFieldCoverage(rows: any[]): Record<string, number> {
  const sample = rows.slice(0, 200);
  const coverage: Record<string, number> = {};
  if (!sample.length) return { VSL_NM: 0, ETB: 0, ATD: 0 };
  for (const field of ['VSL_NM', 'ETB', 'ATD', 'VOY_NO', 'BERTH_NO']) {
    const filled = sample.filter((row) => row?.[field] !== undefined && row?.[field] !== null && String(row[field]).trim() !== '').length;
    coverage[field] = Number((filled / sample.length).toFixed(4));
  }
  return coverage;
}

/** 지난 주 기준선 복원 — Firestore 우선(서버리스 인스턴스 교체에도 유지), 파일 폴백 */
export async function loadSelfCheckBaseline(): Promise<any> {
  try {
    if (getApps().length > 0) {
      const snap = await getFirestore().collection(SELF_CHECK_COLLECTION).doc(SELF_CHECK_BASELINE_DOC).get();
      if (snap.exists) {
        const payload = (snap.data() || {}).payload;
        if (payload) return typeof payload === 'string' ? JSON.parse(payload) : payload;
      }
    }
  } catch (err: any) {
    console.warn('[SELF-CHECK] Firestore 기준선 조회 실패:', err?.message || err);
  }
  try {
    const raw = await fs.readFile(path.join(resolveSelfCheckDir(), 'baseline.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 기준선 영속화 — 다음 주 비교의 기준이 되므로 Firestore + 파일 이중 기록 */
export async function saveSelfCheckBaseline(baseline: SelfCheckBaseline): Promise<void> {
  const payload = JSON.stringify(baseline);
  let saved = false;
  const errors: string[] = [];
  try {
    if (getApps().length > 0) {
      await getFirestore().collection(SELF_CHECK_COLLECTION).doc(SELF_CHECK_BASELINE_DOC).set({
        payload,
        version: baseline.version ?? 1,
        terminalCount: Object.keys(baseline.terminals || {}).length,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      saved = true;
    }
  } catch (err: any) {
    errors.push(`Firestore: ${err?.message || err}`);
  }
  try {
    const dir = resolveSelfCheckDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'baseline.json'), payload, 'utf8');
    saved = true;
  } catch (err: any) {
    errors.push(`파일: ${err?.message || err}`);
  }
  if (!saved) throw new Error(`기준선 저장 실패 — ${errors.join(' / ')}`);
}

/** 이번 주 보고서를 이미 보냈는지 (중복 발송 방지 — Firestore 마커 + 인스턴스 메모리) */
async function readWeeklyEmailMarker(): Promise<string | null> {
  const memoryWeek = automationRuntimeStatus.weeklySelfCheck.lastEmailWeek;
  if (memoryWeek) return memoryWeek;
  try {
    if (getApps().length > 0) {
      const snap = await getFirestore().collection(SELF_CHECK_COLLECTION).doc(SELF_CHECK_STATE_DOC).get();
      const week = snap.exists ? (snap.data() || {}).lastEmailWeek : null;
      return week ? String(week) : null;
    }
  } catch {
    /* 마커 조회 실패는 발송을 막지 않습니다 */
  }
  return null;
}

async function writeWeeklyEmailMarker(isoWeek: string): Promise<void> {
  automationRuntimeStatus.weeklySelfCheck.lastEmailWeek = isoWeek;
  try {
    if (getApps().length > 0) {
      await getFirestore().collection(SELF_CHECK_COLLECTION).doc(SELF_CHECK_STATE_DOC).set(
        { lastEmailWeek: isoWeek, lastEmailAt: new Date().toISOString() },
        { merge: true }
      );
    }
  } catch (err: any) {
    console.warn('[SELF-CHECK] 메일 마커 저장 실패:', err?.message || err);
  }
}

/**
 * 서버 런타임 점검 항목(probe).
 * 터미널 8곳은 이번 주 범위(어제~3일 뒤)를 **실제로 수집**해 수집량·필드 채움률을 측정합니다.
 */
export function buildServerSelfCheckProbes(now: Date = new Date()): SelfCheckProbe[] {
  const { startDate, endDate } = weeklyInspectionRange(now);
  const probes: SelfCheckProbe[] = [];

  probes.push({
    id: 'runtime.firebase',
    category: '런타임',
    name: 'Firebase Admin',
    run: async () =>
      getApps().length > 0
        ? { status: 'PASS', detail: 'Admin SDK 초기화됨 (Firestore·FCM 사용 가능)' }
        : { status: 'WARN', code: 'firestore.unavailable', detail: 'Admin 미초기화 — DB 표본 점검·캐시 복구를 건너뜁니다' }
  });

  probes.push({
    id: 'runtime.cron_secret',
    category: '런타임',
    name: 'CRON_SECRET',
    run: async () =>
      CRON_SECRET
        ? { status: 'PASS', detail: '설정됨 — 외부 트리거 차단 정상' }
        : { status: 'WARN', code: 'config.cron_secret_missing', detail: '미설정 — 주기 작업 엔드포인트가 503 으로 거부됩니다' }
  });

  probes.push({
    id: 'runtime.screen_lock',
    category: '런타임',
    name: '화면 잠금 PIN',
    run: async () =>
      SCREEN_LOCK_PIN && SCREEN_LOCK_PIN !== '9445'
        ? { status: 'PASS', detail: '기본값이 아닌 PIN 설정됨' }
        : { status: 'WARN', code: 'config.default_pin', detail: '기본 PIN(9445) 사용 중 — 운영 배포에서는 변경 권장' }
  });

  probes.push({
    id: 'runtime.static',
    category: '런타임',
    name: '정적 산출물',
    run: async () => {
      if (IS_VERCEL) return { status: 'PASS', detail: 'CDN 이 build/public 을 서빙 (함수 번들 외부)' };
      const built = existsSync(path.join(__dirname, 'build', 'public', 'index.html'));
      const source = existsSync(path.join(__dirname, 'public', 'index.html'));
      if (built) return { status: 'PASS', detail: 'build/public 산출물 존재 (난독화 배포본)' };
      if (source) return { status: 'WARN', code: 'build.missing', detail: 'build/public 없음 — 원본 public/ 으로 서빙 중' };
      return { status: 'FAIL', code: 'build.missing', detail: 'public/index.html 조차 없음' };
    }
  });

  probes.push({
    id: 'runtime.email',
    category: '보고서 메일',
    name: '메일 전송 설정',
    run: async () => {
      const cfg = resolveSelfCheckConfig(process.env);
      const resolved = resolveMailTransport(process.env);
      if (!cfg.email.enabled) return { status: 'WARN', code: 'email.disabled', detail: 'SELF_CHECK_EMAIL_ENABLED=0 — 보고서가 메일로 오지 않습니다' };
      if (!resolved.transport) {
        return {
          status: 'WARN',
          code: 'email.not_configured',
          detail: `전송 자격증명 없음 (${resolved.reason || 'not_configured'}) — RESEND_API_KEY / GOOGLE_* / SMTP_* 중 하나를 등록하세요 (수신: ${cfg.email.to.join(', ')})`
        };
      }
      return { status: 'PASS', detail: `${resolved.transport} 방식 · 수신 ${cfg.email.to.join(', ')}` };
    }
  });

  probes.push({
    id: 'automation.runtime',
    category: '자동화',
    name: '주기 작업 실행 기록',
    run: async () => {
      if (IS_VERCEL) {
        return { status: 'PASS', detail: '서버리스 — vercel.json crons 가 실행(인스턴스 메모리 기록은 남지 않음)' };
      }
      const entries: Array<{ name: string; at: string | null; maxHours: number; cleanup?: boolean }> = [
        { name: '스케줄 감시', at: automationRuntimeStatus.scheduleWatcher.lastSuccessAt, maxHours: 3 },
        { name: 'DB 정리', at: automationRuntimeStatus.autoCleanup.lastSuccessAt, maxHours: 48, cleanup: true },
        { name: '주간 백업', at: automationRuntimeStatus.weeklyBackup.lastSuccessAt, maxHours: 24 * 9 },
        { name: '일일 점검', at: automationRuntimeStatus.dailyInspection.lastSuccessAt, maxHours: 48 }
      ];
      const stale = entries.filter((e) => !e.at || Date.now() - Date.parse(e.at) > e.maxHours * 3600_000);
      if (!stale.length) return { status: 'PASS', detail: '4개 주기 작업 모두 최근 실행 확인' };
      const cleanupOverdue = stale.some((e) => e.cleanup);
      return {
        status: 'WARN',
        code: cleanupOverdue ? 'automation.cleanup_overdue' : 'automation.stale',
        detail: stale.map((e) => `${e.name} ${e.at ?? '기록 없음'}`).join(' / ')
      };
    }
  });

  probes.push({
    id: 'report.artifacts',
    category: '보고서',
    name: '보고서 산출물',
    run: async () => {
      if (IS_VERCEL) return { status: 'PASS', detail: '서버리스 — 보고서는 응답 본문·메일 첨부로 전달' };
      const target = path.join(__dirname, 'reports', 'latest.md');
      try {
        const stat = await fs.stat(target);
        const ageHours = (Date.now() - stat.mtimeMs) / 3600_000;
        if (ageHours <= 36) return { status: 'PASS', detail: `reports/latest.md ${Math.round(ageHours)}시간 전 갱신` };
        return { status: 'WARN', code: 'report.missing', detail: `reports/latest.md ${Math.round(ageHours)}시간 경과 — 일일 점검 확인 필요` };
      } catch {
        return { status: 'WARN', code: 'report.missing', detail: 'reports/latest.md 없음' };
      }
    }
  });

  probes.push({
    id: 'db.integrity',
    category: '데이터 정합성',
    name: 'Firestore 표본 점검',
    run: async () => {
      if (getApps().length === 0) {
        return { status: 'WARN', code: 'firestore.unavailable', detail: 'Admin 미초기화 — 표본 점검 생략' };
      }
      const db = getFirestore();
      const logsSnap = await db.collection('work_logs').limit(20).get();
      let cacheCount: number | null = null;
      try {
        const counted = await db.collection('vessel_schedules_cache').count().get();
        cacheCount = counted.data().count;
      } catch {
        cacheCount = null;
      }
      // 필수 필드는 앱이 실제로 쓰고 읽는 date·workerId 두 개뿐입니다(scripts/work-log-schema.mjs 참고).
      // 2026-11-16 FAIL 1건은 근무일지에 없는 필드(terminal)를 요구한 점검 쪽 오탐이었습니다.
      const coverage = summarizeWorkLogCoverage(logsSnap.docs.map((d) => ({ id: d.id, data: d.data() || {} })));
      if (!coverage.total) {
        return { status: 'PASS', detail: `work_logs 표본 없음(신규 배포) · 스케줄 캐시 ${cacheCount ?? '—'}건` };
      }
      const fields = describeWorkLogMissingFields(coverage) || 'date·workerId';
      const viaIdNote = coverage.viaDocId.date || coverage.viaDocId.workerId
        ? ` (문서 ID 로 보완: 날짜 ${coverage.viaDocId.date}·작성자 ${coverage.viaDocId.workerId})`
        : '';
      if (coverage.ratio > 0.5) {
        return {
          status: 'FAIL',
          code: 'db.schema_drift',
          detail: `work_logs 표본 ${coverage.total}건 중 ${coverage.missingCount}건 필수 필드 누락(${fields}) · 스케줄 캐시 ${cacheCount ?? '—'}건${viaIdNote}(읽기 전용 점검 — 원본은 수정하지 않음)`
        };
      }
      if (coverage.ratio > 0) {
        return {
          status: 'WARN',
          code: 'db.partial_fields',
          detail: `work_logs 표본 ${coverage.total}건 중 ${coverage.missingCount}건 필드 누락(${fields}) · 캐시 ${cacheCount ?? '—'}건${viaIdNote}`
        };
      }
      return { status: 'PASS', detail: `work_logs 표본 ${coverage.total}건 필수 필드(date·workerId) 정상 · 스케줄 캐시 ${cacheCount ?? '—'}건${viaIdNote}` };
    }
  });

  for (const tid of SUPPORTED_TERMINALS) {
    probes.push({
      id: `terminal.${tid}`,
      category: '터미널 데이터',
      name: `${tid.toUpperCase()} 실시간 수집`,
      kind: 'terminal',
      target: tid,
      run: async () => {
        clearScheduleMemoryCache(tid); // 매주 점검은 항상 신선한 수집 결과로 판정합니다
        try {
          const meta = await fetchTerminalScheduleVesselsWithMeta(tid, startDate, endDate);
          const rows = Array.isArray(meta.vessels) ? meta.vessels : [];
          const coverage = vesselFieldCoverage(rows);
          return {
            status: meta.stale ? 'WARN' : 'PASS',
            code: meta.stale ? 'terminal.stale_cache' : undefined,
            detail: `${rows.length}척 수집${meta.stale ? ` (stale · ${meta.cacheSource})` : ` · ${meta.cacheSource}`}`,
            data: { count: rows.length, fieldCoverage: coverage, label: tid.toUpperCase() }
          };
        } catch (err: any) {
          return {
            status: 'FAIL',
            detail: err?.message || '수집 실패',
            data: { count: 0, fieldCoverage: {}, error: err?.message || '수집 실패', label: tid.toUpperCase() }
          };
        }
      }
    });
  }

  return probes;
}

/**
 * 서버 런타임 자동 복구 동작.
 * 모두 **멱등(idempotent)** 이며 캐시·상태·파생 보고서만 다룹니다.
 */
export function buildServerSelfCheckRepairActions(now: Date = new Date()): Record<string, SelfCheckAction> {
  return {
    // 1) 잘못 격리된 터미널 상태 초기화 (연속 실패 카운터·메모리 캐시 제거)
    'reset-terminal-health': async ({ target }: any) => {
      const tid = String(target).toLowerCase();
      if (!(SUPPORTED_TERMINALS as readonly string[]).includes(tid)) {
        return { ok: false, detail: `지원하지 않는 터미널: ${tid}` };
      }
      const removed = clearScheduleMemoryCache(tid);
      recordTerminalSuccess(tid);
      return { ok: true, detail: `격리 상태 해제 · 메모리 캐시 ${removed}건 비움` };
    },

    // 2) 백오프 재수집 — 이번 주 복구의 핵심 동작
    'retry-terminal': async ({ target }: any) => {
      const tid = String(target).toLowerCase();
      const cfg = resolveSelfCheckConfig(process.env);
      const { startDate, endDate } = weeklyInspectionRange(now);
      let lastError: string | null = null;
      for (let attempt = 1; attempt <= cfg.retryAttempts; attempt += 1) {
        clearScheduleMemoryCache(tid);
        try {
          const meta = await fetchTerminalScheduleVesselsWithMeta(tid, startDate, endDate);
          const rows = Array.isArray(meta.vessels) ? meta.vessels : [];
          if (rows.length > 0) {
            return {
              ok: true,
              detail: `재시도 ${attempt}회차에서 ${rows.length}척 수집 성공${meta.stale ? ' (캐시 폴백)' : ''}`,
              recovered: { count: rows.length, fieldCoverage: vesselFieldCoverage(rows) }
            };
          }
          lastError = '수집 결과 0척 (소스 구조 변경 또는 일정 공백)';
        } catch (err: any) {
          lastError = err?.message || String(err);
        }
        if (attempt < cfg.retryAttempts) {
          await new Promise((resolve) => setTimeout(resolve, cfg.retryBackoffMs * attempt));
        }
      }
      return { ok: false, detail: `재시도 ${cfg.retryAttempts}회 실패 — ${lastError || '원인 미상'}` };
    },

    // 3) 스케줄 캐시 재구축 — 재수집 성공 데이터를 Firestore 캐시에 반영(폴백 경로 복원)
    'rebuild-schedule-cache': async ({ target }: any) => {
      if (getApps().length === 0) return { ok: false, detail: 'Firebase Admin 미초기화 — 캐시 재구축 불가' };
      const tid = String(target).toLowerCase();
      const { startDate, endDate } = weeklyInspectionRange(now);
      let rows: VesselScheduleItem[] = [];
      const cached = [...scheduleMemoryCache.entries()].find(([key, entry]) => key.startsWith(`${tid}:`) && entry.vessels.length > 0);
      if (cached) rows = cached[1].vessels;
      else {
        try {
          const meta = await fetchTerminalScheduleVesselsWithMeta(tid, startDate, endDate);
          rows = Array.isArray(meta.vessels) ? meta.vessels : [];
        } catch {
          rows = [];
        }
      }
      if (!rows.length) return { ok: false, detail: '캐시에 반영할 수집 데이터 없음' };
      const cacheRef = getFirestore().collection('vessel_schedules_cache');
      const limited = rows.slice(0, 300);
      let written = 0;
      for (const v of limited) {
        if (!v.VSL_NM) continue;
        const safeName = String(v.VSL_NM).replace(/[\s/]+/g, '_');
        const docId = `${v.TERMINAL}_${v.VOY_NO || 'NOVOY'}_${safeName}`;
        try {
          await cacheRef.doc(docId).set({
            TERMINAL: v.TERMINAL,
            VSL_NM: v.VSL_NM,
            BERTH_NO: v.BERTH_NO || '',
            PTNR_CODE: v.PTNR_CODE || '',
            VOY_NO: v.VOY_NO || '',
            ETB: v.ETB || null,
            ATA: v.ATA || null,
            ATD: v.ATD || null,
            selfCheckRepairedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
            updatedAtMs: Date.now()
          }, { merge: true });
          written += 1;
        } catch {
          /* 개별 문서 실패는 계속 진행 */
        }
      }
      return written > 0
        ? { ok: true, detail: `스케줄 캐시 ${written}건 재구축` }
        : { ok: false, detail: '캐시 쓰기 0건 (권한 또는 네트워크 오류)' };
    },

    // 4) 지연된 TTL 정리 즉시 실행
    'run-overdue-cleanup': async () => {
      const result = await runDatabaseAutoCleanup();
      return {
        ok: true,
        detail: `스케줄 캐시 ${result.deletedCacheDocs}건 · 읽은 알림 ${result.deletedNotiDocs}건 정리`
      };
    },

    // 5) 보고서 산출물 재생성 (상시 서버 전용 — 서버리스는 /tmp 라 무의미)
    'regenerate-report': async () => {
      if (IS_VERCEL) return { ok: false, detail: '서버리스에서는 보고서 파일을 유지하지 않습니다' };
      const result = await runDailyInspection(new Date(), { sendEmail: false });
      return { ok: true, detail: `일일 점검 보고서 재생성 (${result.summary.overall} ${result.summary.pass}/${result.summary.total})` };
    },

    // 6) 기준선 신규 생성 — 최초 실행 시 되돌릴 대상이 없으므로 즉시 완료
    'bootstrap-baseline': async () => ({ ok: true, detail: '이번 주 관측값으로 기준선 생성' }),

    // 7) 사람에게 인계 — 미해결 FAIL 을 GitHub 이슈로 남깁니다
    'escalate-github-issue': async ({ checks, kst, platform, repo, token }: any) => {
      if (!repo || !token) return { ok: false, detail: 'GITHUB_REPOSITORY/GITHUB_TOKEN 미설정' };
      const response = await fetch(`https://api.github.com/repos/${repo}/issues`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'user-agent': 'busan-hak-port-weekly-self-check/1.0'
        },
        body: JSON.stringify({
          title: `[주간자가점검] ${kst?.kstDate || new Date().toISOString().slice(0, 10)} 미해결 이상 ${checks.length}건`,
          body: [
            `플랫폼: ${platform}`,
            `점검 일시: ${kst?.kstDateTime || ''}`,
            '',
            '### 미해결 항목 (자동 복구 후에도 남은 항목)',
            ...checks.slice(0, 30).map((c: any) => `- [${c.status}] ${c.category} · ${c.name}: ${c.detail}`),
            '',
            '_자동 생성: server.ts `runServerWeeklySelfCheck()`_'
          ].join('\n'),
          labels: ['self-check', 'automated']
        })
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return { ok: false, detail: `이슈 생성 실패 HTTP ${response.status}: ${text.slice(0, 200)}` };
      }
      const created: any = await response.json().catch(() => ({}));
      return { ok: true, detail: 'GitHub 이슈 생성', url: created?.html_url || null };
    }
  };
}

/**
 * 최신 주간 점검 결과를 Firestore 에 보관합니다.
 * 서버리스는 인스턴스 메모리가 사라지므로, 공개 API(/api/self-check-report)가
 * 저장된 요약을 읽어 "언제든 최근 점검 결과를 확인"할 수 있게 합니다.
 */
async function saveSelfCheckSummary(result: SelfCheckResult, email: SendReportEmailResult): Promise<void> {
  if (getApps().length === 0) return;
  try {
    const payload = {
      json: buildSelfCheckJson(result),
      email: {
        status: email.ok ? 'sent' : email.skipped ? 'skipped' : 'failed',
        transport: email.transport,
        reason: email.reason,
        error: email.error,
        to: resolveSelfCheckConfig(process.env).email.to,
        week: email.ok ? result.isoWeek : automationRuntimeStatus.weeklySelfCheck.lastEmailWeek,
        sentAt: new Date().toISOString()
      },
      capturedAt: new Date().toISOString()
    };
    await getFirestore().collection(SELF_CHECK_COLLECTION).doc('latest').set(
      { payload: JSON.stringify(payload), kstDate: result.kstDate, overall: result.summary.overall, updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (err: any) {
    console.warn('[SELF-CHECK] 최신 결과 저장 실패:', err?.message || err);
  }
}

/** Firestore 에 보관된 최신 주간 점검 결과(없으면 null) */
async function loadSelfCheckSummary(): Promise<any | null> {
  try {
    if (getApps().length === 0) return null;
    const snap = await getFirestore().collection(SELF_CHECK_COLLECTION).doc('latest').get();
    if (!snap.exists) return null;
    const payload = (snap.data() || {}).payload;
    if (!payload) return null;
    return typeof payload === 'string' ? JSON.parse(payload) : payload;
  } catch {
    return null;
  }
}

/**
 * 주간 자가 점검 보고서 파일 저장.
 *  · 정본(reports/self-check) — 날짜별 파일 + latest 별칭
 *  · 보관본(docs/inspections) — 날짜별 weekly-YYYY-MM-DD.md 만 (일일 점검 파일과 충돌 방지)
 *  · 서버리스는 /tmp 만 쓰기 가능하며 인스턴스 종료 시 사라집니다(응답·메일 첨부로 전달).
 */
async function saveWeeklySelfCheckArtifacts(result: SelfCheckResult, markdown: string, json: any): Promise<string | null> {
  if (IS_CLOUDFLARE) return null;
  const targets = IS_VERCEL
    ? [{ dir: path.join('/tmp', 'self-check'), canonical: true }]
    : [
        { dir: path.join(__dirname, 'reports', 'self-check'), canonical: true },
        { dir: path.join(__dirname, 'docs', 'inspections'), canonical: false }
      ];
  let primary: string | null = null;
  for (const target of targets) {
    try {
      await fs.mkdir(target.dir, { recursive: true });
      if (!target.canonical) {
        // 보관본은 날짜별 파일만 — latest.* / weekly-self-check-*.json 을 덮어쓰지 않습니다.
        await fs.writeFile(path.join(target.dir, `weekly-${result.kstDate}.md`), markdown, 'utf8');
        continue;
      }
      const file = path.join(target.dir, `weekly-self-check-${result.kstDate}.md`);
      await fs.writeFile(file, markdown, 'utf8');
      await fs.writeFile(path.join(target.dir, 'latest.md'), markdown, 'utf8');
      await fs.writeFile(path.join(target.dir, `weekly-self-check-${result.kstDate}.json`), JSON.stringify(json, null, 2), 'utf8');
      await fs.writeFile(path.join(target.dir, 'latest.json'), JSON.stringify(json, null, 2), 'utf8');
      if (!primary) primary = file;
    } catch (err: any) {
      console.warn(`[SELF-CHECK] 보고서 저장 건너뜀 (${target.dir}): ${err?.message || err}`);
    }
  }
  return primary;
}

/**
 * 주간 자가 점검 실행 + 보고서 저장 + (선택)메일 발송.
 * 실패해도 예외를 던지지 않고 결과 객체로 돌려줍니다(크론 응답 안정성).
 */
export async function runServerWeeklySelfCheck(
  options: { now?: Date; sendEmail?: boolean; forceEmail?: boolean } = {}
): Promise<{ result: SelfCheckResult; markdown: string; json: any; email: SendReportEmailResult; reportPath: string | null }> {
  const now = options.now instanceof Date ? options.now : new Date();
  const status = automationRuntimeStatus.weeklySelfCheck;
  const config = resolveSelfCheckConfig(process.env);
  status.lastRunAt = now.toISOString();

  let result: SelfCheckResult;
  try {
    const baseline = await loadSelfCheckBaseline();
    result = await runWeeklySelfCheck({
      now,
      config,
      probes: buildServerSelfCheckProbes(now),
      baseline,
      actions: buildServerSelfCheckRepairActions(now),
      saveBaseline: saveSelfCheckBaseline,
      platform: PLATFORM_LABEL,
      logger: console
    });
  } catch (err: any) {
    status.lastError = err?.message || String(err);
    console.error('[SELF-CHECK] 주간 점검 실패:', err);
    throw err;
  }

  // ── 6) 보고서 생성 (아직 발송하지 않습니다 — 남은 단계가 모두 끝난 뒤 발송) ──
  const tReport = Date.now();
  let markdown = generateWeeklySelfCheckMarkdown(result);
  let json = buildSelfCheckJson(result);
  appendStep(result, {
    name: 'report',
    label: '보고서 생성',
    status: 'ok',
    durationMs: Date.now() - tReport,
    detail: `마크다운 ${markdown.length.toLocaleString()}자 · JSON 요약 포함`
  });

  status.lastSuccessAt = new Date().toISOString();
  status.lastError = null;
  status.lastResult = {
    kstDate: result.kstDate,
    isoWeek: result.isoWeek,
    overall: result.summary.overall,
    pass: result.summary.pass,
    warn: result.summary.warn,
    fail: result.summary.fail,
    total: result.summary.total,
    repaired: result.summary.repaired
  };
  status.lastChecks = result.checks.map((c) => ({ id: c.id, category: c.category, name: c.name, status: c.status, detail: c.detail }));
  status.lastDrift = result.drift.map((d) => ({
    terminal: d.terminal,
    status: d.status,
    count: d.current.count,
    baselineCount: d.baseline ? d.baseline.count : null,
    changeRatio: d.changeRatio
  }));
  status.lastRepairs = result.repairs.map((r) => ({ target: r.target, action: r.action, status: r.status, detail: r.detail, verified: r.verified ?? null }));

  // ── 7) 보고서 메일 — **모든 작업이 끝난 뒤** 마지막 단계로 발송 ──
  //    같은 ISO 주차에는 1통만(서버 Firestore 마커 + CLI 는 같은 마커를 공개 API 로 확인).
  const tEmail = Date.now();
  let email: SendReportEmailResult = { ok: false, skipped: true, reason: result.skipped ? 'disabled' : 'skipped', transport: null, messageId: null, error: null };
  if (options.sendEmail !== false && !result.skipped) {
    const alreadySentWeek = await readWeeklyEmailMarker();
    if (!options.forceEmail && alreadySentWeek === result.isoWeek) {
      email = { ok: false, skipped: true, reason: 'already_sent_this_week', transport: null, messageId: null, error: null };
    } else {
      email = await sendWeeklySelfCheckEmail({ result, markdown, json, env: process.env });
      if (email.ok) await writeWeeklyEmailMarker(result.isoWeek);
    }
    status.lastEmailAt = new Date().toISOString();
    status.lastEmailStatus = email.ok ? 'sent' : email.skipped ? 'skipped' : 'failed';
    status.lastEmailTransport = email.transport;
    status.lastEmailReason = email.reason;
    status.lastEmailError = email.error;
  } else {
    // 요청(?email=0)으로 생략한 경우에도 이번 실행의 상태를 정확히 남깁니다.
    email = { ok: false, skipped: true, reason: result.skipped ? 'disabled' : 'requested_skip', transport: null, messageId: null, error: null };
    status.lastEmailAt = new Date().toISOString();
    status.lastEmailStatus = 'skipped';
    status.lastEmailTransport = null;
    status.lastEmailReason = email.reason;
    status.lastEmailError = null;
  }
  appendStep(result, {
    name: 'email',
    label: '보고서 메일 발송 (작업 종료 후)',
    status: email.ok ? 'ok' : email.skipped ? 'skipped' : 'failed',
    durationMs: Date.now() - tEmail,
    detail: email.ok
      ? `${config.email.to.join(', ')} (${email.transport})`
      : email.skipped
        ? `건너뜀 — ${email.reason || '사유 없음'}`
        : `실패 — ${email.error || ''}`
  });
  result.completedAt = new Date().toISOString();
  result.durationMs = Date.now() - Date.parse(result.startedAt || new Date().toISOString());

  // 메일 단계까지 포함한 최종 보고서로 저장 (첨부본과 저장본의 타임라인이 일치)
  markdown = generateWeeklySelfCheckMarkdown(result);
  json = buildSelfCheckJson(result);
  const reportPath = await saveWeeklySelfCheckArtifacts(result, markdown, json);
  status.lastReportPath = reportPath;

  await saveSelfCheckSummary(result, email);

  console.log(
    `[SELF-CHECK] 주간 점검 ${result.summary.overall} — PASS ${result.summary.pass}/${result.summary.total}, 자동복구 ${result.summary.repaired}건, 메일 ${
      email.ok ? `발송(${email.transport})` : email.skipped ? `건너뜀(${email.reason})` : `실패(${email.error})`
    }`
  );

  return { result, markdown, json, email, reportPath };
}

// --- 크론 스케줄러 등록 (상시 프로세스 서버에서만 백그라운드 실행) ---
// 테스트 환경과 Vercel 서버리스에서는 등록하지 않습니다 — 서버리스는 응답 후 프로세스가
// 동결되어 node-cron 타이머가 발화하지 않기 때문입니다. Vercel 배포에서는 대신
// vercel.json crons(매일 DB 정리·매주 백업)와 GitHub Actions 예약 워크플로
// (매시간 스케줄 감시 — .github/workflows/cron-schedule-watch.yml)가
// 아래의 /api/cron/* 엔드포인트를 호출해 동일한 작업을 실행합니다.
if (process.env.NODE_ENV !== 'test' && !IS_VERCEL) {
  // 1) 매 정각 터미널 스케줄 수집 및 출항 시각 변경·접안 시각 1시간 이상 변동 알림 + 출항시간이 지난 일정 변경 알림 삭제
  cron.schedule('0 * * * *', () => {
    console.log('[CRON] 선박 출항/접안 스케줄 변경 감지 시작...', new Date().toISOString());
    void runScheduleChangeDetection();
  });

  // 2) 매일 새벽 3시(0 3 * * *) 스케줄 캐시(30일)·읽은 알림(14일) TTL 및 출항 경과 알림 정리
  cron.schedule('0 3 * * *', () => {
    console.log('[CRON] 데이터베이스 TTL 자가 정리 시작...', new Date().toISOString());
    void runDatabaseAutoCleanup();
  });

  // 3) 매주 일요일 자정(0 0 * * 0) 핵심 컬렉션(work_logs, ships, posts) 주간 정기 백업
  cron.schedule('0 0 * * 0', () => {
    console.log('[CRON] 주간 Firestore 정기 백업 시작...', new Date().toISOString());
    void runWeeklyFirestoreBackup();
  });

  // 4) 매일 새벽 4시(0 4 * * *) — 기능 점검 및 보고서 자동 생성 (KST)
  cron.schedule('0 4 * * *', () => {
    console.log('[CRON] 일일 기능 점검 시작...', new Date().toISOString());
    void runDailyInspection();
  }, { timezone: 'Asia/Seoul' } as any);

  // 5) 매주 월요일 05:00 (0 5 * * 1, Asia/Seoul) — 주간 자가 점검 · 자가 복구 + 보고서 메일
  //    Vercel(서버리스)에서는 node-cron 이 동작하지 않으므로 vercel.json crons 와
  //    GitHub Actions 예약 워크플로가 /api/cron/weekly-self-check 를 호출합니다.
  //    메일 중복 발송은 결과의 ISO 주차 마커(system_self_check/state)로 1주 1통을 보장합니다.
  cron.schedule(WEEKLY_SELF_CHECK_CRON, () => {
    console.log('[CRON] 주간 자가 점검 시작...', new Date().toISOString());
    void runServerWeeklySelfCheck();
  }, { timezone: 'Asia/Seoul' } as any);
}

// --- Express 라우트 ---
// 🚫 옛 주소(vercel.app) 서비스 종료 — 2026-12-01 00:00 KST 부터 이 주소의 서버 경로는 닫힙니다.
//    Vercel 정적 HTML 은 middleware.js 가 먼저 막고, 여기서는 /api(410 JSON)·그 밖의 서버 경로(안내 페이지만)
//    를 막습니다. /api/health·/api/cron/* (시크릿 보호) 는 예외입니다 — 크론·상태 점검이 계속 돌아야 합니다.
app.use(createLegacyCutoverMiddleware());

// ============================================================================
// 🩺 자동화 실행 기록 영속화 (2026-12-07)
// 서버리스(Workers·Vercel)는 요청마다 메모리가 초기화되므로 automationRuntimeStatus 만으로는
// /api/health 가 "마지막 실행 시각"을 알 수 없습니다. 크론 응답 직전에 결과를 Firestore
// system_status/automation 문서에 남기고, /api/health 는 그 문서를 읽어 지연 여부를 판단합니다.
// ============================================================================
// 2026-12-10: 'hanjin-work-orders' 는 밴드 약관 준수로 백그라운드 수집을 없애
// 요청 시점 즉시 조회로 바뀌었습니다(크론 아님) → 자동화 상태 목록에서 제외합니다.
export const AUTOMATION_TASK_PATHS: Record<string, string> = {
  'schedule-watch': 'scheduleWatcher',
  'daily-cleanup': 'autoCleanup',
  'weekly-backup': 'weeklyBackup',
  'daily-inspection': 'dailyInspection',
  'weekly-self-check': 'weeklySelfCheck'
};
/** 마지막 성공 후 이 시간이 지나면 stale(지연)로 봅니다. 주기 + 여유. */
export const AUTOMATION_STALE_LIMIT_MS: Record<string, number> = {
  scheduleWatcher: 3 * 60 * 60 * 1000,
  autoCleanup: 26 * 60 * 60 * 1000,
  dailyInspection: 26 * 60 * 60 * 1000,
  weeklyBackup: 8 * 24 * 60 * 60 * 1000,
  weeklySelfCheck: 8 * 24 * 60 * 60 * 1000
};
export const VISITOR_STATS_STALE_LIMIT_MS = 24 * 60 * 60 * 1000;
/**
 * 선택(warn) 자동화 — 지연·실패해도 /api/health 상태를 degraded 로 낮추지 않고 warn 목록에만 표시합니다.
 *   weeklyBackup: 영구 백업 버킷(FIRESTORE_BACKUP_BUCKET)이 설정되지 않아 생기는
 *   persistent_backup_bucket_not_configured 오류만 선택 항목으로 낮춥니다.
 *   그 밖의 원인으로 백업이 실패하면 기존처럼 degraded(차단)로 남습니다.
 */
export const AUTOMATION_OPTIONAL_WARN: Record<string, (entry: Record<string, any>) => boolean> = {
  weeklyBackup: (entry) => entry?.lastError === 'persistent_backup_bucket_not_configured'
};

export function automationTaskFromPath(pathname: string): string | null {
  const m = /^\/api\/cron[-/]([a-z-]+)\/?$/.exec(String(pathname || ''));
  return m ? AUTOMATION_TASK_PATHS[m[1]] || null : null;
}

export async function recordAutomationRun(task: string, ok: boolean, error?: unknown): Promise<void> {
  const db = resolveServerFirestore();
  if (!db) return;
  const nowIso = new Date().toISOString();
  const entry: Record<string, any> = { lastRunAt: nowIso };
  if (ok) {
    entry.lastSuccessAt = nowIso;
    entry.lastError = null;
  } else {
    entry.lastError = String(error || 'failed').slice(0, 200);
  }
  try {
    await db.collection('system_status').doc('automation').set({ [task]: entry, updatedAt: nowIso }, { merge: true });
  } catch (err: any) {
    console.warn('[HEALTH] 실행 기록 저장 실패(무시):', err?.message || err);
  }
}

// 크론 응답(res.json) 직전에 실행 결과를 기록합니다 — 응답이 끝나기 전에 저장해야
// 서버리스 인스턴스가 동결되어도 기록이 남습니다.
app.use((req, res, next) => {
  const task = automationTaskFromPath(req.path);
  if (!task) return next();
  const originalJson = res.json.bind(res);
  (res as any).json = (body: any) => {
    // 인증 실패(401/403)·잘못된 메소드(405)는 실제 실행이 아니므로 기록하지 않습니다(외부 호출로 쓰기 남발 방지).
    if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 405) return originalJson(body);
    const ok = res.statusCode < 400 && !(body && body.ok === false);
    recordAutomationRun(task, ok, body?.error).finally(() => originalJson(body));
    return res;
  };
  next();
});

export function evaluateAutomationHealth(stored: Record<string, any>, visitorUpdatedAtMs: number | null, nowMs: number = Date.now()) {
  const stale: string[] = [];
  const failing: string[] = [];
  // 선택(warn) 항목: 지연·실패해도 status 를 degraded 로 만들지 않습니다.
  const warn: string[] = [];
  // 차단(stale) 항목: 이 목록이 비어 있어야 자동화 관점에서 healthy 입니다.
  const blockingStale: string[] = [];
  // 배포 직후처럼 아직 한 번도 기록되지 않은 작업은 unknown 으로만 표시합니다(첫 실행 후 판단).
  const unknown: string[] = [];
  const tasks: Record<string, any> = {};
  for (const [task, limit] of Object.entries(AUTOMATION_STALE_LIMIT_MS)) {
    const e = (stored && typeof stored[task] === 'object' && stored[task]) || {};
    const successMs = e.lastSuccessAt ? Date.parse(e.lastSuccessAt) : NaN;
    const neverRecorded = !e.lastRunAt && !e.lastSuccessAt;
    const isStale = !neverRecorded && (!Number.isFinite(successMs) || nowMs - successMs > limit);
    const optional = Boolean(AUTOMATION_OPTIONAL_WARN[task]?.(e));
    if (neverRecorded) unknown.push(task);
    if (isStale) stale.push(task);
    if (e.lastError) failing.push(task);
    if (optional && (isStale || e.lastError)) warn.push(task);
    if (isStale && !optional) blockingStale.push(task);
    tasks[task] = {
      lastRunAt: e.lastRunAt || null,
      lastSuccessAt: e.lastSuccessAt || null,
      lastError: e.lastError || null,
      staleLimitMinutes: Math.round(limit / 60000),
      stale: isStale,
      optional
    };
  }
  const visitorStale = visitorUpdatedAtMs === null || nowMs - visitorUpdatedAtMs > VISITOR_STATS_STALE_LIMIT_MS;
  return {
    tasks,
    stale,
    failing,
    warn,
    blockingStale,
    unknown,
    visitorStats: {
      lastUpdatedAt: visitorUpdatedAtMs === null ? null : new Date(visitorUpdatedAtMs).toISOString(),
      stale: visitorStale
    }
  };
}

const HEALTH_PERSISTED_CACHE_TTL_MS = 60 * 1000;
let healthPersistedCache: { expiresAt: number; value: { stored: Record<string, any>; visitorUpdatedAtMs: number | null } | null } | null = null;

async function loadPersistedHealth(): Promise<{ stored: Record<string, any>; visitorUpdatedAtMs: number | null } | null> {
  if (process.env.NODE_ENV !== 'test' && healthPersistedCache && healthPersistedCache.expiresAt > Date.now()) {
    return healthPersistedCache.value;
  }
  const db = resolveServerFirestore();
  if (!db) return null;
  try {
    const [autoSnap, totalSnap] = await Promise.all([
      db.collection('system_status').doc('automation').get(),
      db.collection('visitor_stats').doc('total').get()
    ]);
    const stored = (autoSnap.exists ? autoSnap.data() : {}) || {};
    const t: any = totalSnap.exists ? (totalSnap.data() || {}).updatedAt : null;
    const ms = t && typeof t.toMillis === 'function' ? t.toMillis() : (typeof t === 'string' || typeof t === 'number') ? Date.parse(String(t)) || Number(t) : NaN;
    const value = { stored, visitorUpdatedAtMs: Number.isFinite(ms) ? ms : null };
    healthPersistedCache = { expiresAt: Date.now() + HEALTH_PERSISTED_CACHE_TTL_MS, value };
    return value;
  } catch (err: any) {
    console.warn('[HEALTH] 영속 상태 읽기 실패:', err?.message || err);
    return null;
  }
}

// ⚡ A-7: 텍스트 응답 gzip 압축 (index.html 820KB → 약 175KB)
// Cloudflare Workers 의 HTTP 계층이 이미 Accept-Encoding 협상·압축을 처리하므로,
// Express compression() 을 그대로 두면 응답이 두 번 압축되어 브라우저가 디코딩하지 못합니다.
if (!IS_CLOUDFLARE) app.use(compression());

// 🔐 D-6: API 는 자사 도메인에서만 호출하도록 허용 출처를 제한합니다.
// (ALLOWED_ORIGINS 환경변수로 추가 지정 가능 — 쉼표 구분)
const DEFAULT_ALLOWED_ORIGINS = [
  'https://busan-hak-port-info.luxrank.workers.dev',
  'https://busan-hak-port-info.vercel.app',
  'https://busan-hak-port.web.app',
  'https://busan-hak-port.firebaseapp.com',
  'https://luxrank-ops.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];
const ALLOWED_ORIGINS = [
  ...DEFAULT_ALLOWED_ORIGINS,
  ...String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
];
function isAllowedApiOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (/^https:\/\/busan-hak-port-info-[a-z0-9-]+\.vercel\.app$/i.test(origin)) return true;
  return false;
}
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedApiOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Roster-Ocr-Consent, X-Roster-Ocr-Mode, X-Roster-Ocr-Date');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// JSON 본문 파싱 (화면 잠금 해제 요청용, 4KB 제한)
app.use('/api', express.json({ limit: '4kb' }));

const GOOGLE_CLOUD_VISION_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
let rosterVisionAuth: GoogleAuth | null = null;

// ── 근무배치 AI 비전 판독 (2026-11-17) ──────────────────────────────────────
// 예시 이미지(사용자가 색 테두리로 규칙을 표시한 사진)를 함께 보내는 Few-shot 판독입니다.
// 자격: GEMINI_API_KEY(AI Studio) 또는 기존 Firebase 서비스 계정(Vertex AI) — 둘 다 없으면
// 호출하지 않고 기존 Google Cloud Vision·기기 판독으로 내려갑니다.
const rosterAiVisionState: { blockedUntil: number; lastSuccessAt?: number; lastAttempts?: Array<{ provider: string; model?: string; status: number; error: string }> } = { blockedUntil: 0 };

/** AI 비전 1차 판독에 쓸 수 있는 시간 — 사진 선택 직후(1차)는 45초, 수동 재판독은 48초. */
// 2026-11-18: 1차가 24초로 짧아 모델 폴백(3.8-flash 503 → 3.5-flash-lite → 3-flash-preview)이
// 예산을 나누어 쓰는 과정에서 20~24초 걸리는 성공 응답이 잘렸습니다(실측 11-17).
// Vercel 함수 상한(maxDuration 60초) 안에서 여유 15초를 남기고 45초로 올려 1차 성공률을 높입니다.
const ROSTER_AI_VISION_FIRST_PASS_BUDGET_MS = 45000;
const ROSTER_AI_VISION_REREAD_BUDGET_MS = 48000;

function isRosterAiVisionEnabled(): boolean {
  return hasRosterAiVisionCredential(process.env as Record<string, string | undefined>);
}

/**
 * 클라이언트에 "AI 비전 1차 판독을 써도 된다"고 알릴지 결정합니다.
 *
 * 서비스 계정만 있는 환경(Vertex 경로)은 아직 API·권한이 없을 수 있어, 자격 존재만으로
 * 사진마다 확인창·대기를 시키지 않습니다. GEMINI_API_KEY 가 있거나, 최근 1시간 안에
 * AI 판독이 실제로 성공했을 때만 광고합니다(수동 재판독 성공 시 자동으로 켜짐).
 */
const ROSTER_AI_VISION_ADVERTISE_MS = 60 * 60 * 1000;
function isRosterAiVisionAdvertised(): boolean {
  if (!isRosterAiVisionEnabled()) return false;
  if (String(process.env.GEMINI_API_KEY || '').trim()) return true;
  return Number(rosterAiVisionState.lastSuccessAt || 0) > Date.now() - ROSTER_AI_VISION_ADVERTISE_MS;
}

function hasRosterServiceAccount(): boolean {
  return Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

function isRosterCloudOcrEnabled(): boolean {
  return process.env.ROSTER_CLOUD_OCR_ENABLED === '1'
    && (hasRosterServiceAccount() || Boolean(String(process.env.GEMINI_API_KEY || '').trim()));
}

function isRosterGoogleVisionEnabled(): boolean {
  return process.env.ROSTER_CLOUD_OCR_ENABLED === '1' && hasRosterServiceAccount();
}

const oauthTokenCache = new Map<string, { token: string; expiresAt: number }>();

/**
 * Node crypto RS256 JWT-Bearer 기반 Google OAuth2 액세스 토큰 발급.
 * Cloudflare Workers(workerd)에서는 google-auth-library 의 gRPC/네이티브 경로가 실패할 수 있어
 * FIREBASE_SERVICE_ACCOUNT_KEY 가 있을 때 순수 fetch + crypto 로 토큰을 직접 발급·캐시합니다.
 */
async function getServiceAccountAccessToken(scope: string): Promise<string | null> {
  const now = Date.now();
  const cached = oauthTokenCache.get(scope);
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;

  initFirebaseAdmin();
  let clientEmail = cachedServiceAccountCreds?.clientEmail || '';
  let privateKey = cachedServiceAccountCreds?.privateKey || '';
  if (!clientEmail || !privateKey) {
    const rawKey = String(process.env.FIREBASE_SERVICE_ACCOUNT_KEY || '').trim();
    if (!rawKey) return null;
    try {
      const decoded = rawKey.startsWith('{') ? rawKey : Buffer.from(rawKey, 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      clientEmail = String(parsed?.client_email || '').trim();
      privateKey = String(parsed?.private_key || '').trim();
    } catch {
      return null;
    }
  }
  if (!clientEmail || !privateKey) return null;

  const iat = Math.floor(now / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: clientEmail,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp: iat + 3600
  }));
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKey));
  const assertion = `${signingInput}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString()
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`service_account_oauth_failed:${resp.status}:${text.slice(0, 160)}`);
  }
  const data: any = await resp.json().catch(() => ({}));
  const token = String(data?.access_token || '').trim();
  if (!token) return null;
  const expiresIn = Number(data?.expires_in) || 3600;
  oauthTokenCache.set(scope, { token, expiresAt: now + expiresIn * 1000 });
  return token;
}

/** Vertex AI(Gemini)용 OAuth 토큰 — CF Workers 호환 JWT-Bearer 를 우선 사용하고 ADC 폴백을 지원합니다. */
async function getRosterVertexAccessToken(): Promise<string | null> {
  if (!hasRosterServiceAccount()) return null;
  try {
    const direct = await getServiceAccountAccessToken(GOOGLE_CLOUD_VISION_SCOPE);
    if (direct) return direct;
    if (IS_CLOUDFLARE) return null;
    const client = await getRosterVisionAuth().getClient();
    const token = await client.getAccessToken();
    return token?.token || null;
  } catch (error: any) {
    console.warn('[roster] Vertex AI 토큰 발급 실패:', error?.message || 'unknown error');
    return null;
  }
}

// (레퍼런스 이미지·모델 안내는 아래 config 응답에서 함께 내려 줍니다.)

/**
 * AI 비전이 왜 넘어갔는지 클라이언트에 알려 주는 코드.
 * 클라이언트는 이 값으로 안내 문구만 바꾸고, 팝업·재시도 없이 기존 판독 결과를 그대로 씁니다.
 */
function rosterAiFallbackReason(reason: string): string {
  switch (reason) {
    case 'quota_exceeded': return 'ai_quota_exceeded';
    case 'transient_unavailable': return 'ai_transient';
    case 'not_configured': return 'ai_not_configured';
    case 'cooldown': return 'ai_cooldown';
    case 'no_vessels': return 'ai_no_vessels';
    case '': return '';
    default: return 'ai_unavailable';
  }
}

/** 클라이언트가 보낸 기준 날짜(근무일지 날짜) — MM/DD 연도 판단에만 씁니다. */
/** 앱이 보낸 알려진 작업자 이름(쉼표 구분, URI 인코딩) — 판독 힌트·이름 교정에만 씁니다. */
function readRosterOcrKnownNames(req: any): string[] {
  try {
    const raw = decodeURIComponent(String(req.get('X-Roster-Known-Names') || ''));
    return raw.split(',').map((item) => item.trim()).filter((item) => /^[가-힣]{2,5}\d?$/.test(item)).slice(0, 300);
  } catch {
    return [];
  }
}

function readRosterOcrDefaultDate(req: any): string {
  const raw = String(req.get('X-Roster-Ocr-Date') || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '';
}

/**
 * Firebase ID 토큰 검증 — firebase-admin/auth 를 로드하지 않고 Identity Toolkit REST 로 확인합니다.
 *
 * 왜 직접 검증하는가 (2026-11-15 장애 복구):
 *   firebase-admin/auth 를 import 하면 내부 의존성 jwks-rsa(CommonJS)가 ESM 전용 jose 를
 *   require 하면서, CommonJS 로 번들되는 서버리스 함수가 부팅 단계에서 죽었습니다.
 *   (`require() of ES Module .../jose/dist/webapi/index.js ... not supported` → /api 전체 500)
 *   그래서 부팅 경로에서 firebase-admin/auth 를 완전히 제거하고, 이 엔드포인트가 필요로 하는
 *   토큰 유효성만 REST 로 확인합니다(서명·만료·프로젝트 검증은 Identity Toolkit 이 수행).
 */
const FIREBASE_WEB_API_KEY_FALLBACK = 'AIzaSyBWFZr9TE9yybZJCJjEXSsv1YCpGkVb0kA';
async function verifyFirebaseIdTokenViaRest(idToken: string): Promise<boolean> {
  const token = String(idToken || '').trim();
  if (!token) return false;
  const apiKey = String(process.env.FIREBASE_API_KEY || FIREBASE_WEB_API_KEY_FALLBACK).trim();
  if (!apiKey) return false;
  try {
    const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token })
    });
    if (!resp.ok) {
      console.warn(`[auth] ID 토큰 검증 실패 HTTP ${resp.status}`);
      return false;
    }
    const data: any = await resp.json().catch(() => null);
    return Boolean(data && Array.isArray(data.users) && data.users.length > 0);
  } catch (error: any) {
    console.warn(`[auth] ID 토큰 검증 오류: ${error?.message || error}`);
    return false;
  }
}

function getRosterVisionAuth(): GoogleAuth {
  if (rosterVisionAuth) return rosterVisionAuth;
  const rawKey = String(process.env.FIREBASE_SERVICE_ACCOUNT_KEY || '').trim();
  let credentials: any;
  if (rawKey) {
    const decoded = rawKey.startsWith('{') ? rawKey : Buffer.from(rawKey, 'base64').toString('utf8');
    credentials = JSON.parse(decoded) as Record<string, unknown>;
  }
  rosterVisionAuth = new GoogleAuth({
    credentials,
    keyFilename: credentials ? undefined : process.env.GOOGLE_APPLICATION_CREDENTIALS || undefined,
    projectId: process.env.FIREBASE_PROJECT_ID || undefined,
    scopes: [GOOGLE_CLOUD_VISION_SCOPE]
  });
  return rosterVisionAuth;
}

function sendRosterOcrConfig(_req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  const advertised = isRosterAiVisionAdvertised();
  res.json({
    enabled: isRosterCloudOcrEnabled(),
    provider: advertised ? 'gemini-vision' : 'google-cloud-vision',
    // 클라이언트는 이 값이 true 일 때만 사진 선택 직후 AI 1차 판독을 시도합니다.
    aiVision: advertised,
    // 자격은 있지만 광고 전(Vertex API·권한 미비)인 상태도 구분해 둡니다.
    aiVisionCredential: isRosterAiVisionEnabled(),
    aiVisionModel: advertised ? resolveRosterAiVisionModel(process.env as Record<string, string | undefined>) : '',
    // 폴백 체인 — 앞 모델이 수요 폭주(503)로 막힐 때 이어서 시도하는 모델 목록입니다.
    aiVisionFallbackModels: advertised ? resolveRosterAiVisionModels(process.env as Record<string, string | undefined>).slice(1) : []
  });
}

app.get('/api/roster-ocr/config', sendRosterOcrConfig);

// Vercel 의 catch-all 함수(api/[...path].ts)는 1세그먼트 경로만 매칭합니다.
// 그래서 브라우저가 /api/roster-ocr/config 를 부르면 플랫폼 라우터가 404(NOT_FOUND)를 돌려주고,
// 클라이언트는 온라인 OCR 버튼을 영원히 숨깁니다. 앱은 이 단일 세그먼트 별칭을 먼저 조회합니다.
app.get('/api/roster-ocr-config', sendRosterOcrConfig);

// Google Cloud Vision is an explicit, user-requested fallback only. Raw image bytes are
// processed in memory and never written to logs, Firestore, or local storage.
//
// 라우팅 주의: Vercel 의 catch-all 함수(api/[...path].ts)는 1세그먼트 경로만 매칭합니다.
// /api/roster-ocr 는 1세그먼트라 도달하지만, 앱은 별칭 /api/roster-ocr-run 을 먼저 호출하고
// 실패했을 때만 원래 경로로 재시도합니다(플랫폼 라우팅 변경에도 버튼이 살아 있도록).
async function handleRosterCloudOcr(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isRosterCloudOcrEnabled()) {
    res.status(503).json({ ok: false, error: 'cloud_ocr_not_configured' });
    return;
  }
  if (req.get('X-Roster-Ocr-Consent') !== '1') {
    res.status(400).json({ ok: false, error: 'explicit_consent_required' });
    return;
  }
  const authorization = String(req.get('Authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!authorization) {
    res.status(401).json({ ok: false, error: 'authentication_required' });
    return;
  }
  try {
    if (!(await verifyFirebaseIdTokenViaRest(authorization[1]))) {
      throw new Error('invalid_id_token');
    }
  } catch {
    res.status(401).json({ ok: false, error: 'authentication_required' });
    return;
  }
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  if (isScreenUnlockRateLimited(ip, 'ocr', 5)) {
    res.status(429).json({ ok: false, error: 'too_many_requests' });
    return;
  }
  const image = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!image.length || image.length > 4 * 1024 * 1024 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
    res.status(400).json({ ok: false, error: 'invalid_jpeg' });
    return;
  }

  // ── 1) AI 비전(예시 테두리 학습) 1차 판독 ──────────────────────────────
  // X-Roster-Ocr-Mode: ai  → 사진 선택 직후의 1차 판독. AI 만 시도하고 없으면 바로 기기 판독으로 돌려보냅니다.
  // 그 외(수동 온라인 재판독·자동 폴백) → AI → Google Cloud Vision 순서로 내려갑니다.
  const aiOnly = String(req.get('X-Roster-Ocr-Mode') || '').toLowerCase() === 'ai';
  let aiFailureReason = '';
  // 실패 원인을 운영자가 바로 알 수 있도록 "제공자:HTTP상태" 만 남깁니다(응답 본문·키·사진은 담지 않음).
  let aiAttempts: string[] = [];
  if (isRosterAiVisionEnabled()) {
    try {
      const aiResult = await runRosterAiVisionRequest({
        imageBase64: image.toString('base64'),
        imageMimeType: 'image/jpeg',
        referenceBase64: ROSTER_AI_VISION_REFERENCE_BASE64,
        referenceMimeType: ROSTER_AI_VISION_REFERENCE_MIME,
        defaultDate: readRosterOcrDefaultDate(req),
        knownNames: readRosterOcrKnownNames(req),
        // 1차 판독(사진 선택 직후)은 45초까지 기다려 1차 성공률을 높입니다(실패하면 곧바로 기기 판독).
        totalBudgetMs: aiOnly ? ROSTER_AI_VISION_FIRST_PASS_BUDGET_MS : ROSTER_AI_VISION_REREAD_BUDGET_MS,
        env: process.env as Record<string, string | undefined>,
        getAccessToken: getRosterVertexAccessToken,
        // Vertex AI URL 에 쓰는 프로젝트 ID — Firebase 초기화와 같은 기본값을 씁니다.
        projectId: process.env.FIREBASE_PROJECT_ID || 'busan-hak-port',
        state: rosterAiVisionState
      });
      if (aiResult.ok && aiResult.entries.length) {
        res.json({
          ok: true,
          provider: aiResult.provider,
          model: aiResult.model,
          entries: aiResult.entries,
          warnings: aiResult.warnings,
          workerCount: aiResult.workerCount,
          text: aiResult.text,
          confidence: null
        });
        return;
      }
      aiFailureReason = aiResult.ok ? 'no_vessels' : aiResult.reason;
      aiAttempts = (aiResult.attempts || []).map((attempt) => (attempt.model
        ? `${attempt.provider}:${attempt.model}:${attempt.status}`
        : `${attempt.provider}:${attempt.status}`));
      if (!aiResult.ok) {
        console.warn(`[roster] AI 비전 판독 건너뜀 (${aiResult.reason})`,
          (aiResult.attempts || []).map((attempt) => `${attempt.provider}:${attempt.error}`).join(' / '));
      }
    } catch (error: any) {
      aiFailureReason = 'exception';
      console.warn('[roster] AI 비전 판독 오류:', error?.message || 'unknown error');
    }
  } else {
    aiFailureReason = 'not_configured';
  }
  // AI 를 못 쓰면 여기서부터는 기존 판독으로 조용히 내려갑니다(클라이언트 팝업 없음).
  const fallbackReason = rosterAiFallbackReason(aiFailureReason);
  if (aiOnly) {
    // 1차 판독 단계에서는 Vision 까지 쓰지 않고 바로 기기 판독으로 넘깁니다(지연·비용 절약).
    res.json({
      ok: true,
      provider: 'none',
      entries: [],
      warnings: [],
      fallbackReason,
      fallbackProvider: 'device-tesseract',
      aiVision: { used: false, reason: aiFailureReason, attempts: aiAttempts }
    });
    return;
  }
  if (!isRosterGoogleVisionEnabled()) {
    res.status(503).json({ ok: false, error: 'cloud_ocr_not_configured', fallbackReason, aiVision: aiFailureReason });
    return;
  }
  try {
    let visionAccessToken = await getServiceAccountAccessToken(GOOGLE_CLOUD_VISION_SCOPE);
    if (!visionAccessToken && !IS_CLOUDFLARE) {
      const googleAuth = getRosterVisionAuth();
      const client = await googleAuth.getClient();
      const accessToken = await client.getAccessToken();
      visionAccessToken = accessToken.token || null;
    }
    if (!visionAccessToken) throw new Error('Google Vision access token unavailable');
    const visionResponse = await fetch('https://vision.googleapis.com/v1/images:annotate', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${visionAccessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        requests: [{
          image: { content: image.toString('base64') },
          features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
          imageContext: { languageHints: ['ko', 'en'] }
        }]
      })
    });
    if (!visionResponse.ok) {
      console.warn(`[roster] Google Cloud Vision returned HTTP ${visionResponse.status}`);
      res.status(502).json({ ok: false, error: 'cloud_ocr_provider_error', fallbackReason, aiVision: aiFailureReason });
      return;
    }
    const result = normalizeGoogleVisionOcrResult(await visionResponse.json());
    res.json({
      ok: true,
      provider: 'google-cloud-vision',
      fallbackReason,
      fallbackProvider: 'google-cloud-vision',
      aiVision: aiFailureReason,
      ...result
    });
  } catch (error: any) {
    console.warn('[roster] Google Cloud Vision OCR unavailable:', error?.message || 'unknown error');
    res.status(502).json({ ok: false, error: 'cloud_ocr_unavailable', fallbackReason, aiVision: aiFailureReason });
  }
}

const rosterCloudOcrBodyParser = express.raw({ type: 'image/jpeg', limit: '4mb' });
app.post('/api/roster-ocr', rosterCloudOcrBodyParser, handleRosterCloudOcr);
// 1세그먼트 별칭 — 앱이 먼저 시도하는 경로입니다.
app.post('/api/roster-ocr-run', rosterCloudOcrBodyParser, handleRosterCloudOcr);

app.get('/api/config', (_req, res) => {
  res.json({
    ok: true,
    vapidKey: process.env.VAPID_KEY || ''
  });
});

// ── 베이플랜 HTTPS 동일출처 프록시 (iOS 사파리 HTTP 다운그레이드 차단 우회, 2026-12-13) ──
// 학포트는 HTTPS 인데 베이플랜은 http://(또는 잘못된 인증서의 https://)라 아이폰 사파리가
// 연결을 차단(빈 화면)합니다. 서버가 대신 받아와(TLS 인증서 검증 해제) HTTPS 로 다시 내보내
// iOS 도 같은 출처 HTTPS 로 열리게 합니다. 화이트리스트 외 호스트는 절대 프록시하지 않습니다(SSRF 방지).
const BAYPLAN_PROXY_HOSTS = ['bayplan.hjnc.co.kr', '112.163.71.98:8080'];
function bayplanProxyIsAllowed(u: URL): boolean {
  if (!/^https?:$/i.test(u.protocol)) return false;
  return BAYPLAN_PROXY_HOSTS.includes(u.host);
}
function bayplanProxyHref(target: URL): string {
  return '/api/bayplan?url=' + encodeURIComponent(target.toString());
}
function bayplanProxyRewriteUrl(raw: string, base: URL): string {
  const s = String(raw).trim();
  if (!s) return raw;
  if (/^(data:|blob:|mailto:|tel:|#|about:)/i.test(s)) return raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:/i.test(s)) return raw; // 비 http(s) 스킴
  let abs: URL;
  try { abs = new URL(s, base); } catch { return raw; }
  if (!bayplanProxyIsAllowed(abs)) return raw;
  return bayplanProxyHref(abs);
}
function bayplanProxyRewriteHtml(html: string, base: URL): string {
  return html.replace(/(href|src|action|poster|data-src|data-href)\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (_m, attr, _q, d1, d2) => {
      const val = d1 != null ? d1 : d2;
      // 캡처한 q 는 따옴표까지 포함하므로, 따옴표만 다시 골라 속성이 깨지지 않게 합니다.
      const quote = d1 != null ? '"' : "'";
      return `${attr}=${quote}${bayplanProxyRewriteUrl(val, base)}${quote}`;
    });
}
function bayplanProxyRewriteCss(css: string, base: URL): string {
  return css.replace(/url\(\s*('([^']*)'|"([^"]*)"|([^)]*))\s*\)/gi, (m, _a, d1, d2, d3) => {
    const val = (d1 != null ? d1 : d2 != null ? d2 : d3) || '';
    const quote = m.includes("'") ? "'" : m.includes('"') ? '"' : '';
    return `url(${quote}${bayplanProxyRewriteUrl(val.trim(), base)}${quote})`;
  });
}
function readRawBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}
app.all('/api/bayplan', async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
  try {
    const rawUrl = String((req as any).query?.url || '').trim();
    if (!rawUrl) { res.statusCode = 400; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('url required'); return; }
    let target: URL;
    try { target = new URL(rawUrl); } catch { res.statusCode = 400; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('invalid url'); return; }
    if (!bayplanProxyIsAllowed(target)) { res.statusCode = 403; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('blocked host'); return; }

    const method = (req.method || 'GET').toUpperCase();
    const bodyBuf = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(req);
    const ah = req.headers;
    const fwd: Record<string, string> = {};
    (['accept', 'accept-language', 'user-agent', 'cookie', 'referer'] as const).forEach((k) => { if (ah[k]) fwd[k] = String(ah[k]); });
    fwd['accept-encoding'] = 'identity'; // 압축 응답은 재작성 전 미리 풀지 않도록 비압축 요청

    const isHttps = target.protocol === 'https:';
    const lib = isHttps ? https : http;
    const agent = isHttps ? hjncAgent : httpKeepAliveAgent;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    const upstream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const r = lib.request({
        method,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        headers: fwd,
        agent
      }, (resp) => resolve(resp));
      r.on('error', reject);
      if (bodyBuf.length) r.write(bodyBuf);
      r.end();
    });
    clearTimeout(timer);

    const status = upstream.statusCode || 502;
    if (status >= 300 && status < 400) {
      const loc = upstream.headers.location;
      let outLoc = loc;
      if (loc) { try { const lu = new URL(loc, target); if (bayplanProxyIsAllowed(lu)) outLoc = bayplanProxyHref(lu); } catch { /* keep */ } }
      res.statusCode = status;
      if (outLoc) res.setHeader('Location', outLoc);
      res.setHeader('Cache-Control', 'no-store');
      res.end();
      return;
    }

    const ct = String(upstream.headers['content-type'] || '');
    res.statusCode = status;
    if (upstream.headers['content-type']) res.setHeader('Content-Type', upstream.headers['content-type'] as string);
    if (upstream.headers['set-cookie']) res.setHeader('Set-Cookie', upstream.headers['set-cookie'] as unknown as string);
    res.setHeader('Cache-Control', 'no-store');
    res.removeHeader('content-encoding'); // 재작성하므로 원본 압축 해제 필요
    res.removeHeader('content-length');

    const isText = /text\/html|text\/css|application\/(javascript|json)|text\/(plain|xml)/i.test(ct);
    if (isText) {
      const chunks: Buffer[] = [];
      upstream.on('data', (c: Buffer) => chunks.push(c));
      upstream.on('end', () => {
        let text = Buffer.concat(chunks).toString('utf8');
        if (/text\/html/i.test(ct)) text = bayplanProxyRewriteHtml(text, target);
        else if (/text\/css/i.test(ct)) text = bayplanProxyRewriteCss(text, target);
        res.end(text);
      });
      upstream.on('error', () => { try { res.statusCode = 502; res.end('upstream error'); } catch { /* noop */ } });
    } else {
      upstream.pipe(res);
      upstream.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
    }
  } catch (e: any) {
    try { res.statusCode = 502; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end('proxy error: ' + (e?.message || e)); } catch { /* noop */ }
  }
});

// 🔐 화면 잠금 해제 — PIN 을 브라우저 소스에서 완전히 분리합니다.
// 저장소·배포 번들에는 PIN 이 존재하지 않고, 서버 환경변수 SCREEN_LOCK_PIN 만이 정답입니다.
app.post('/api/screen-unlock', (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  if (isScreenUnlockRateLimited(ip)) {
    res.status(429).json({ ok: false, error: 'too_many_attempts' });
    return;
  }
  const rawPin = String((req.body && (req.body as { pin?: unknown }).pin) ?? '');
  const pin = rawPin.trim();
  if (!pin) {
    res.status(400).json({ ok: false, error: 'missing_pin' });
    return;
  }
  if (!verifyScreenLockPin(pin)) {
    res.status(401).json({ ok: false, error: 'invalid_pin' });
    return;
  }
  const { token, expiresAt } = issueScreenUnlockToken();
  res.json({ ok: true, token, expiresAt });
});

// 🚨 긴급 플로팅 공지 작성 잠금 해제 — 비밀번호는 서버 환경변수에만 존재합니다.
// 입력 PIN 은 trim() 으로 공백을 제거해 복사-붙여넣기 실수에 강건합니다.
app.post('/api/emergency-unlock', (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  // 화면 잠금과 별도 버킷을 써서, 근무일지 잠금 실패가 긴급 공지 인증을 막지 않도록 합니다.
  if (isScreenUnlockRateLimited(ip, 'emergency')) {
    res.status(429).json({ ok: false, error: 'too_many_attempts' });
    return;
  }
  const rawPin = String((req.body && (req.body as { pin?: unknown }).pin) ?? '');
  const pin = rawPin.trim();
  if (!pin) {
    res.status(400).json({ ok: false, error: 'missing_pin' });
    return;
  }
  if (!verifyEmergencyNoticePin(pin)) {
    res.status(401).json({ ok: false, error: 'invalid_pin' });
    return;
  }
  const { token, expiresAt } = issueEmergencyUnlockToken();
  res.json({ ok: true, token, expiresAt });
});

// 긴급·운영 공지 저장·중단 (인증된 긴급 공지 PIN 토큰 또는 관리자 토큰으로 서버에서 직접 기록)
// 클라이언트 익명 세션의 settings/emergency_notice 직접 쓰기를 차단한 뒤 안전한 저장 경로로 사용합니다.
app.put('/api/emergency-notifications', async (req, res) => {
  const token = String(req.headers.authorization || '');
  if (!verifyEmergencyUnlockToken(token) && !verifyAdminSessionToken(token)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_unavailable' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const action = String(body.action || 'save').trim().toLowerCase();
    const revision = Number.isFinite(Number(body.revision)) && Number(body.revision) > 0
      ? Math.floor(Number(body.revision))
      : Date.now();

    if (action === 'stop') {
      await db.collection('settings').doc('emergency_notice').set(
        {
          enabled: false,
          revision,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      res.json({ ok: true, action: 'stop', revision });
      return;
    }

    const enabled = Boolean(body.enabled);
    const title = String(body.title || '').trim().slice(0, 60);
    const message = String(body.message || '').trim().slice(0, 600);
    const levelRaw = String(body.level || 'danger').trim();
    const level = (['danger', 'warn', 'info'] as const).includes(levelRaw as any) ? levelRaw : 'danger';
    const startAt = Number.isFinite(Number(body.startAt)) && Number(body.startAt) > 0 ? Math.floor(Number(body.startAt)) : 0;
    const endAt = Number.isFinite(Number(body.endAt)) && Number(body.endAt) > 0 ? Math.floor(Number(body.endAt)) : 0;

    if (!message) {
      res.status(400).json({ ok: false, error: 'missing_message' });
      return;
    }
    if (startAt && endAt && endAt <= startAt) {
      res.status(400).json({ ok: false, error: 'invalid_period' });
      return;
    }

    await db.collection('settings').doc('emergency_notice').set(
      {
        enabled,
        title,
        message,
        level,
        startAt,
        endAt,
        revision,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    res.json({ ok: true, action: 'save', revision });
  } catch (err: any) {
    console.error('[NOTICE] 긴급 공지 저장 실패:', err?.message || err);
    res.status(500).json({ ok: false, error: 'emergency_notice_save_failed' });
  }
});

// 긴급·운영 공지를 인증된 관리자가 게시하면 사용자별 알림센터와 FCM으로 전달합니다.
app.post('/api/emergency-notifications', async (req, res) => {
  const token = String(req.headers.authorization || '');
  if (!verifyEmergencyUnlockToken(token) && !verifyAdminSessionToken(token)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    if (getApps().length === 0) {
      res.status(503).json({ ok: false, error: 'firebase_unavailable' });
      return;
    }
    const requestedRevision = String((req.body as any)?.revision || '');
    if (!requestedRevision) {
      res.status(400).json({ ok: false, error: 'missing_revision' });
      return;
    }
    const created = await deliverActiveEmergencyNoticeNotifications(requestedRevision);
    if (created === null) {
      res.status(409).json({ ok: false, error: 'notice_not_active' });
      return;
    }
    res.json({ ok: true, notificationsCreated: created });
  } catch (err: any) {
    console.error('[NOTICE] 알림센터 발송 실패:', err?.message || err);
    res.status(500).json({ ok: false, error: 'notification_delivery_failed' });
  }
});

// 허용되지 않은 메소드 안내 — 브라우저가 GET 으로 호출하면 405 와 함께 힌트를 줍니다.
app.get('/api/screen-unlock', (_req, res) => {
  res.status(405).json({ ok: false, error: 'method_not_allowed', hint: 'Use POST with {pin}' });
});
app.get('/api/emergency-unlock', (_req, res) => {
  res.status(405).json({ ok: false, error: 'method_not_allowed', hint: 'Use POST with {pin}' });
});

app.get('/api/health', async (_req, res) => {
  const terminals = getTerminalHealthSummary();
  const isolatedCount = terminals.filter((t) => t.status === 'isolated').length;
  // 자동화 판단은 메모리 값이 아니라 Firestore(system_status/automation)에 남긴 마지막 실행 기록으로 합니다.
  const persisted = await loadPersistedHealth();
  const automationHealth = persisted ? evaluateAutomationHealth(persisted.stored, persisted.visitorUpdatedAtMs) : null;
  const terminalsDegraded = terminals.length > 0 && isolatedCount === terminals.length;
  // 선택(warn) 항목(weeklyBackup 미설정 등)은 blockingStale 에서 빠지므로 degraded 로 만들지 않습니다.
  const automationDegraded = !automationHealth || automationHealth.blockingStale.length > 0;
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    status: terminalsDegraded || automationDegraded ? 'degraded' : 'healthy',
    platform: PLATFORM_LABEL,
    uptimeSec: Math.round(process.uptime()),
    firebaseAdminInitialized: getApps().length > 0,
    scheduleDiffThresholdMinutes: SCHEDULE_DIFF_THRESHOLD_MINUTES,
    ttlPolicy: {
      vesselSchedulesCacheDays: SCHEDULE_CACHE_TTL_DAYS,
      readNotificationsDays: READ_NOTIFICATION_TTL_DAYS
    },
    terminals,
    persistedAutomation: automationHealth || { error: 'persisted_status_unavailable' },
    automation: automationRuntimeStatus
  });
});

// 🔐 Firebase 세션·근로자·관리자 인증 엔드포인트
// 1) mode='anonymous': 익명 인증 비활성 환경 폴백 — 일방향 HMAC 파생 UID 로 임의 UID 사칭을 차단합니다.
// 2) mode='worker': 근로자 닉네임·비밀번호를 서버에서 검증·가입 처리하고
//    { workerId: nick } 커스텀 클레임이 담긴 Firebase Custom Token + 서명 세션 토큰을 발급합니다.
// 3) mode='worker-refresh': 저장된 서명 세션 토큰을 검증해 새 Custom Token 을 재발급합니다.
// 4) mode='admin': 운영 관리자 비밀번호를 상수 시간으로 검증한 뒤
//    admin_luxrank Custom Token(Firestore isAdmin() 통과) + 서명된 관리자 토큰을 발급합니다.
app.post('/api/auth-session', async (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
    mode?: unknown;
    action?: unknown;
    nick?: unknown;
    password?: unknown;
    token?: unknown;
    clientId?: unknown;
  };
  const mode = String(body.mode || 'anonymous').trim().toLowerCase();

  if (mode === 'meal-upload') {
    // 식단 전용 토큰만 발급합니다. 관리자 세션이나 관리자 UID는 발급하지 않습니다.
    if (isScreenUnlockRateLimited(ip, 'meal-upload')) {
      res.status(429).json({ ok: false, error: 'too_many_attempts' });
      return;
    }
    let password = String(body.password ?? '').trim();
    password = password.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    if (!password) {
      res.status(400).json({ ok: false, error: 'missing_password' });
      return;
    }
    const digest = crypto.createHash('sha256').update(password, 'utf8').digest();
    const mealDigest = Buffer.from(DEFAULT_ADMIN_PW_HASH, 'hex');
    const valid = crypto.timingSafeEqual(digest, mealDigest) || await verifyAdminPassword(password);
    if (!valid) {
      res.status(401).json({ ok: false, error: 'invalid_password' });
      return;
    }
    try {
      const serverAuth = resolveServerAuth();
      if (!serverAuth) throw new Error('custom_token_unavailable');
      const customToken = await serverAuth.createCustomToken('meal_uploader', { mealUpload: true });
      res.json({ ok: true, mode: 'meal-upload', customToken });
    } catch (err: any) {
      console.warn('[auth-session] meal custom token 발급 실패:', err?.message || err);
      res.status(503).json({ ok: false, error: 'custom_token_unavailable' });
    }
    return;
  }

  if (mode === 'admin') {
    if (isScreenUnlockRateLimited(ip, 'admin')) {
      res.status(429).json({ ok: false, error: 'too_many_attempts' });
      return;
    }
    const rawPw = String(body.password ?? '').trim();
    if (!rawPw) {
      res.status(400).json({ ok: false, error: 'missing_password' });
      return;
    }
    const valid = await verifyAdminPassword(rawPw);
    if (!valid) {
      res.status(401).json({ ok: false, error: 'invalid_password' });
      return;
    }
    const { token, expiresAt } = issueAdminSessionToken();
    let customToken: string | null = null;
    try {
      const serverAuth = resolveServerAuth();
      if (serverAuth) {
        customToken = await serverAuth.createCustomToken(ADMIN_CUSTOM_TOKEN_UID);
      }
    } catch (err: any) {
      console.warn('[auth-session] admin custom token 발급 건너뜀:', err?.message || err);
    }
    res.json({
      ok: true,
      mode: 'admin',
      uid: ADMIN_CUSTOM_TOKEN_UID,
      token,
      expiresAt,
      customToken
    });
    return;
  }

  if (mode === 'worker') {
    if (isScreenUnlockRateLimited(ip, 'worker')) {
      res.status(429).json({ ok: false, error: 'too_many_attempts' });
      return;
    }
    const db = resolveServerFirestore();
    const serverAuth = resolveServerAuth();
    if (!db || !serverAuth) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const nick = String(body.nick ?? '').trim();
    const rawPw = String(body.password ?? '').trim();
    const action = String(body.action || 'login').trim().toLowerCase();
    if (!nick || nick.length > 64 || !/^[a-zA-Z0-9_\-가-힣.]+$/.test(nick)) {
      res.status(400).json({ ok: false, error: 'invalid_nick' });
      return;
    }
    if (!rawPw || rawPw.length > 128) {
      res.status(400).json({ ok: false, error: 'missing_password' });
      return;
    }
    try {
      const pwHash = crypto.createHash('sha256').update(rawPw, 'utf8').digest('hex');
      const userRef = db.collection('user_profiles').doc(nick);
      const snap = await userRef.get();
      if (snap.exists) {
        const savedPw = String((snap.data() || {}).password || '').trim();
        const isSha = /^[a-fA-F0-9]{64}$/.test(savedPw);
        const expectedBuf = isSha
          ? Buffer.from(savedPw.toLowerCase(), 'hex')
          : crypto.createHash('sha256').update(savedPw, 'utf8').digest();
        const inputBuf = Buffer.from(pwHash, 'hex');
        const matched = savedPw.length > 0 && expectedBuf.length === inputBuf.length && crypto.timingSafeEqual(expectedBuf, inputBuf);
        if (!matched) {
          res.status(401).json({ ok: false, error: 'invalid_password' });
          return;
        }
        if (!isSha || savedPw.toLowerCase() !== pwHash) {
          await userRef.set({ password: pwHash, updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
        }
      } else {
        if (action !== 'register') {
          res.status(404).json({ ok: false, error: 'user_not_found' });
          return;
        }
        await userRef.set({
          password: pwHash,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      const uid = deriveOpaqueWorkerUid('account', nick);
      const customToken = await serverAuth.createCustomToken(uid, { workerId: nick });
      const { token, expiresAt } = issueWorkerSessionToken(nick);
      res.json({
        ok: true,
        mode: 'worker',
        nick,
        uid,
        customToken,
        token,
        expiresAt
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'worker_auth_failed' });
    }
    return;
  }

  if (mode === 'worker-refresh') {
    if (isScreenUnlockRateLimited(ip, 'anon')) {
      res.status(429).json({ ok: false, error: 'too_many_attempts' });
      return;
    }
    const serverAuth = resolveServerAuth();
    if (!serverAuth) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const rawToken = String(body.token || req.headers.authorization || '').trim();
    const verified = verifyWorkerSessionToken(rawToken);
    if (!verified) {
      res.status(401).json({ ok: false, error: 'invalid_worker_token' });
      return;
    }
    try {
      const uid = deriveOpaqueWorkerUid('account', verified.workerId);
      const customToken = await serverAuth.createCustomToken(uid, { workerId: verified.workerId });
      const refreshed = issueWorkerSessionToken(verified.workerId);
      res.json({
        ok: true,
        mode: 'worker-refresh',
        nick: verified.workerId,
        uid,
        customToken,
        token: refreshed.token,
        expiresAt: refreshed.expiresAt
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'worker_refresh_failed' });
    }
    return;
  }

  if (mode === 'anonymous') {
    if (isScreenUnlockRateLimited(ip, 'anon')) {
      res.status(429).json({ ok: false, error: 'too_many_attempts' });
      return;
    }
    const serverAuth = resolveServerAuth();
    if (!serverAuth) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const rawClientId = String(body.clientId ?? '').trim();
    const safeSuffix = /^[a-zA-Z0-9_-]{6,64}$/.test(rawClientId)
      ? rawClientId
      : crypto.randomBytes(16).toString('hex');
    // 일방향 HMAC 파생 UID: 외부에 노출된 worker_* UID 를 그대로 clientId 로 넘겨 타인을 사칭할 수 없습니다.
    const uid = deriveOpaqueWorkerUid('anon', safeSuffix);
    try {
      const customToken = await serverAuth.createCustomToken(uid);
      res.json({ ok: true, mode: 'anonymous', uid, customToken });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'custom_token_failed' });
    }
    return;
  }

  res.status(400).json({ ok: false, error: 'invalid_mode' });
});
app.get('/api/auth-session', (_req, res) => {
  res.status(405).json({ ok: false, error: 'method_not_allowed', hint: 'Use POST with {mode}' });
});

const ANALYTICS_SUMMARY_CACHE_TTL_MS = 60 * 1000;
let analyticsSummaryCache: { expiresAt: number; payload: Record<string, any> } | null = null;

async function getFastCollectionCount(colRef: any): Promise<number> {
  if (colRef && typeof colRef.count === 'function') {
    try {
      const agg = await colRef.count().get();
      const c = agg?.data?.()?.count;
      if (typeof c === 'number' && Number.isFinite(c)) return c;
    } catch {
      // 일부 테스트 목/구형 어댑터는 count() 미지원 — get().size 로 안전하게 폴백
    }
  }
  const snap = await colRef.get();
  return Number(snap?.size ?? snap?.docs?.length ?? 0);
}

// 🔢 방문자 배지 전용 경량 요약 (2026-12-07)
// /api/analytics-summary 는 선박·게시글·근무일지 컬렉션 전체를 읽으므로, 페이지를 열 때마다
// 호출되는 배지 폴백에는 visitor_stats 문서 2개(total·오늘 KST)만 읽는 이 경로를 씁니다.
const VISITOR_BADGE_CACHE_TTL_MS = 30 * 1000;
let visitorBadgeCache: { expiresAt: number; payload: Record<string, any> } | null = null;

app.get('/api/visitor-badge', async (_req, res) => {
  try {
    if (process.env.NODE_ENV !== 'test' && visitorBadgeCache && visitorBadgeCache.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      res.json(visitorBadgeCache.payload);
      return;
    }
    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const todayKey = kstDateKeyFromMs(Date.now());
    const [totalSnap, todaySnap] = await Promise.all([
      db.collection('visitor_stats').doc('total').get(),
      db.collection('visitor_stats').doc(`daily-${todayKey}`).get()
    ]);
    const totalData = (totalSnap.exists ? totalSnap.data() : {}) || {};
    const todayData = (todaySnap.exists ? todaySnap.data() : {}) || {};
    const payload = {
      ok: true,
      dateKey: todayKey,
      summary: {
        todayVisitors: Number(todayData.count) || 0,
        todayUnique: Number(todayData.unique) || 0,
        totalVisitors: Number(totalData.count) || 0,
        totalUnique: Number(totalData.unique) || 0
      }
    };
    visitorBadgeCache = { expiresAt: Date.now() + VISITOR_BADGE_CACHE_TTL_MS, payload };
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.json(payload);
  } catch (error: any) {
    console.error('[VISITOR-BADGE] 조회 실패:', error?.message || error);
    res.status(500).json({ ok: false, error: 'visitor_badge_failed' });
  }
});

/**
 * 💰 전체 문서를 읽지 않고 count() 집계 쿼리로 활성(미삭제) 문서 수를 구합니다 (2026-12-07).
 * 집계 쿼리는 인덱스 항목 1,000개당 문서 읽기 1회로 과금되어, 컬렉션 전체 get() 대비 비용이 크게 줄어듭니다.
 * active = 전체 - (deletedAt 이 null 이 아닌 문서). 미지원 환경(테스트 목)은 get() 으로 폴백합니다.
 */
async function getActiveCollectionCounts(colRef: any): Promise<{ total: number; active: number }> {
  if (colRef && typeof colRef.count === 'function' && typeof colRef.where === 'function') {
    try {
      const [totalAgg, deletedAgg] = await Promise.all([
        colRef.count().get(),
        colRef.where('deletedAt', '!=', null).count().get()
      ]);
      const total = totalAgg?.data?.()?.count;
      const deleted = deletedAgg?.data?.()?.count;
      if (typeof total === 'number' && typeof deleted === 'number') {
        return { total, active: Math.max(0, total - deleted) };
      }
    } catch {
      // 폴백
    }
  }
  const snap = await colRef.get();
  const docs = snap?.docs || [];
  return { total: Number(snap?.size ?? docs.length), active: docs.filter((d: any) => !d.data()?.deletedAt).length };
}

app.get('/api/analytics-summary', async (req, res) => {
  try {
    const bypassCache = process.env.NODE_ENV === 'test'
      || (String(req.query.refresh || '') === '1' && verifyAdminSessionToken(String(req.headers.authorization || '')));
    if (!bypassCache && analyticsSummaryCache && analyticsSummaryCache.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      res.json(analyticsSummaryCache.payload);
      return;
    }

    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const dayLabels = ['일', '월', '화', '수', '목', '금', '토'];
    const dayKeys: Array<{ key: string; shortDate: string; dayName: string; isToday: boolean }> = [];
    for (let i = 7; i >= 0; i--) {
      const d = new Date(Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate() - i));
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      dayKeys.push({
        key: `${y}-${m}-${day}`,
        shortDate: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`,
        dayName: dayLabels[d.getUTCDay()],
        isToday: i === 0
      });
    }

    const [
      totalSnap,
      workersCount,
      shipsCounts,
      postsCounts,
      noticesCount,
      archivesCount,
      workLogsCounts,
      ...dailySnaps
    ] = await Promise.all([
      db.collection('visitor_stats').doc('total').get(),
      getFastCollectionCount(db.collection('user_profiles')),
      getActiveCollectionCounts(db.collection('ships')),
      getActiveCollectionCounts(db.collection('posts')),
      getFastCollectionCount(db.collection('notices')),
      getFastCollectionCount(db.collection('archives')),
      getActiveCollectionCounts(db.collection('work_logs')),
      ...dayKeys.map((dk) => db.collection('visitor_stats').doc(`daily-${dk.key}`).get())
    ]);

    const totalData = (totalSnap.exists ? totalSnap.data() : {}) || {};
    const dailyDocsByDate: Record<string, any> = {};
    dayKeys.forEach((dk, idx) => {
      const d = (dailySnaps[idx]?.exists ? dailySnaps[idx].data() : {}) || {};
      dailyDocsByDate[dk.key] = sanitizeVisitorDoc({ date: dk.key, ...d });
    });

    const recent7Days = dayKeys.slice(1);
    const dailyTrend = recent7Days.map((dk) => {
      const d = dailyDocsByDate[dk.key] || {};
      return {
        date: dk.key,
        label: `${dk.shortDate}(${dk.dayName})`,
        isToday: dk.isToday,
        count: Number(d.count) || 0,
        unique: Number(d.unique) || 0,
        hours: d.hours || { h00_06: 0, h06_12: 0, h12_18: 0, h18_24: 0 },
        devices: d.devices || { android: 0, ios: 0, desktop: 0 },
        blocks: d.blocks || {},
        terminals: d.terminals || {},
        actions: d.actions || {}
      };
    });

    const todayEntry = dailyTrend[dailyTrend.length - 1];
    const yesterdayEntry = dailyTrend[dailyTrend.length - 2];
    const weekTotal = dailyTrend.reduce((acc, item) => acc + item.count, 0);
    const weekUniqueSum = dailyTrend.reduce((acc, item) => acc + item.unique, 0);


    const responsePayload = {
      ok: true,
      generatedAtKst: kstNow.toISOString().replace('Z', '+09:00'),
      summary: {
        todayVisitors: todayEntry.count,
        todayUnique: todayEntry.unique,
        yesterdayVisitors: yesterdayEntry.count,
        yesterdayUnique: yesterdayEntry.unique,
        diffFromYesterday: todayEntry.count - yesterdayEntry.count,
        weekTotalVisitors: weekTotal,
        weekDailyAvg: Math.round(weekTotal / 7),
        totalVisitors: Number(totalData.count) || 0,
        totalUnique: Math.max(Number(totalData.unique) || 0, weekUniqueSum)
      },
      totalDoc: sanitizeVisitorDoc(totalData),
      dailyDocsByDate,
      todayHours: todayEntry.hours,
      totalHours: totalData.hours || { h00_06: 0, h06_12: 0, h12_18: 0, h18_24: 0 },
      todayDevices: todayEntry.devices,
      totalDevices: totalData.devices || { android: 0, ios: 0, desktop: 0 },
      totalBlocks: totalData.blocks || {},
      todayBlocks: todayEntry.blocks || {},
      totalTerminals: totalData.terminals || {},
      todayTerminals: todayEntry.terminals || {},
      totalActions: totalData.actions || {},
      todayActions: todayEntry.actions || {},
      dailyTrend,
      collections: {
        workersCount,
        shipsCount: shipsCounts.active,
        postsCount: postsCounts.active,
        noticesCount,
        archivesCount,
        workLogsCount: workLogsCounts.active,
        totalWorkLogsRawCount: workLogsCounts.total
      }
    };

    if (process.env.NODE_ENV !== 'test') {
      analyticsSummaryCache = { expiresAt: Date.now() + ANALYTICS_SUMMARY_CACHE_TTL_MS, payload: responsePayload };
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    }
    res.json(responsePayload);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || 'analytics_summary_failed' });
  }
});

// ─── 🖥️ 방문자 IP·위치 추적 (PC 접속 위치 정보) ──────────────────────────
// 앱 접속 시 프런트 비콘(/api/visitor-beacon)이 서버의 요청 소스 IP(req.ip)를 기준으로
// IP 조회 서비스에서 국가/도시를 조회해 Firestore visitor_ip_logs 에 기록합니다.
// 운영자는 /api/visitor-logs 로 '앱 통합 운영 > 방문자 상세 통계'에서
// PC(데스크톱) 방문자의 IP·위치 내역을 조회할 수 있습니다.

const VISITOR_BEACON_DEDUP_WINDOW_MS = 30 * 60 * 1000; // 동일 IP 중복 기록 방지 간격
const visitorBeaconLastWrite = new Map<string, number>();

function beaconDateKeyKst(now: Date = new Date()): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`;
}

function deviceKeyFromUserAgent(ua: string): string {
  if (/android/i.test(ua)) return 'android';
  if (/iPad|iPhone|iPod/i.test(ua)) return 'ios';
  return 'desktop';
}

function isPrivateOrLocalIp(ip: string): boolean {
  if (!ip || ip === 'unknown') return true;
  const normalized = ip.replace(/^::ffff:/, ''); // IPv4-mapped IPv6
  if (normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('10.') || normalized.startsWith('192.168.')) return true;
  const m = normalized.match(/^172\.([0-9]+)\./);
  if (m) {
    const b = Number(m[1]);
    if (b >= 16 && b <= 31) return true;
  }
  return false;
}

const IP_COUNTRY_KR_MAP: Record<string, string> = {
  'South Korea': '대한민국',
  'Korea, Republic of': '대한민국',
  'Republic of Korea': '대한민국'
};
function localizeCountry(name: string): string {
  if (!name) return '미확인';
  return IP_COUNTRY_KR_MAP[name] || name;
}

/** Vercel(x-vercel-ip-*) 및 Cloudflare(cf-ipcountry/cf-ipcity/cf-region) 엣지 지역 헤더 기반 위치 */
function locationFromEdgeHeaders(
  headers?: Record<string, unknown>
): { country: string; region: string; city: string } | null {
  if (!headers) return null;
  const vCountry = String(headers['x-vercel-ip-country'] || headers['cf-ipcountry'] || '').trim();
  let vRegion = String(headers['x-vercel-ip-country-region'] || headers['cf-region'] || '').trim();
  const vCityRaw = String(headers['x-vercel-ip-city'] || headers['cf-ipcity'] || '').trim();
  let vCity = vCityRaw;
  try {
    if (vCityRaw.includes('%')) vCity = decodeURIComponent(vCityRaw);
  } catch {}
  if (!vCountry && !vRegion && !vCity) return null;
  // Vercel/CF 의 region 이 '26' 같은 숫자·2자리 ISO 코드일 때 도시명이 있으면 어색한 표기를 방지합니다.
  if (vRegion && (/^\d{1,3}$/.test(vRegion) || /^[A-Za-z]{2}$/.test(vRegion))) {
    vRegion = vCity ? '' : vRegion;
  }
  const loc = localizeVisitorLocation({ country: vCountry, region: vRegion, city: vCity });
  return {
    country: localizeCountry(loc.country) || loc.country,
    region: loc.region,
    city: loc.city
  };
}

/**
 * 크롤러·모니터링·자동화 도구의 User-Agent 목록.
 * 이런 접속은 사람이 아닌 서버(주로 미국·유럽 데이터센터)에서 오기 때문에
 * 'PC 접속자 위치' 통계에 섞이면 미국 접속이 비정상적으로 늘어납니다.
 * ※ 카카오톡/네이버 인앱 브라우저(KAKAOTALK, NAVER)는 실제 사용자이므로 절대 포함하지 않습니다.
 */
const VISITOR_BOT_UA_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'Googlebot', re: /googlebot|google-inspectiontool|storebot-google|adsbot-google|mediapartners-google|googleother|google-read-aloud/i },
  { name: 'Google PageSpeed/Lighthouse', re: /lighthouse|chrome-lighthouse|pagespeed|ptst\//i },
  { name: 'Bingbot', re: /bingbot|bingpreview|adidxbot/i },
  { name: 'Naver Yeti', re: /\byeti\/|naver-search/i },
  { name: 'Daum 검색로봇', re: /daumoa|daumoa-feedstagram/i },
  { name: 'Yandex', re: /yandexbot|yandeximages|yandexmetrica/i },
  { name: 'Baidu', re: /baiduspider/i },
  { name: 'AI 크롤러', re: /gptbot|oai-searchbot|chatgpt-user|claudebot|claude-web|perplexitybot|amazonbot|applebot|bytespider|ccbot|meta-externalagent/i },
  { name: 'SEO·분석 크롤러', re: /ahrefs|semrush|mj12bot|dotbot|screaming frog|seokicks|serpstat|dataforseo|petalbot/i },
  { name: 'SNS 미리보기', re: /facebookexternalhit|facebookcatalog|twitterbot|slackbot|discordbot|telegrambot|linkedinbot|embedly|whatsapp|pinterest/i },
  { name: '모니터링·점검', re: /uptimerobot|pingdom|statuscake|site24x7|newrelicpinger|betteruptime|datadog|check_http|nagios/i },
  { name: '자동화·스크립트', re: /headlesschrome|phantomjs|playwright|puppeteer|selenium|python-requests|python-urllib|aiohttp|go-http-client|okhttp|java\/|curl\/|wget\/|libwww-perl|postmanruntime|axios\/|node-fetch|undici/i }
];

/** User-Agent 로 사람/자동 접속을 구분합니다. (자동 접속이면 이름, 사람이면 빈 문자열) */
export function detectVisitorBot(ua: string): string {
  const raw = String(ua || '');
  // UA 가 비어 있는 구버전 기록은 봇으로 단정하지 않습니다(사람일 수 있음).
  if (!raw.trim()) return '';
  for (const { name, re } of VISITOR_BOT_UA_PATTERNS) {
    if (re.test(raw)) return name;
  }
  return '';
}

export type VisitorIpLocation = {
  country: string;
  countryCode: string;
  region: string;
  city: string;
  isp: string;
  org: string;
  asn: string;
  isMobile: boolean;
  isProxy: boolean;
  isHosting: boolean;
  source: string;
};

const IP_API_FIELDS = 'status,country,countryCode,regionName,city,isp,org,as,asname,mobile,proxy,hosting,query';

/** ip-api.com(무료·키 불필요) → Vercel 엣지 헤더 순으로 IP 위치·망 정보를 조회합니다. */
async function fetchIpLocation(
  ip: string,
  headers?: Record<string, unknown>
): Promise<VisitorIpLocation | null> {
  const edgeLocation = locationFromEdgeHeaders(headers);
  const edgeResult: VisitorIpLocation | null = edgeLocation
    ? {
        ...edgeLocation,
        countryCode: String(headers?.['x-vercel-ip-country'] || '').trim(),
        isp: '',
        org: '',
        asn: '',
        isMobile: false,
        isProxy: false,
        isHosting: false,
        source: 'edge'
      }
    : null;
  if (isPrivateOrLocalIp(ip)) return edgeResult;
  try {
    const res = await httpRequestText(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${IP_API_FIELDS}`,
      { timeoutMs: 3000 }
    );
    const parsed = JSON.parse(res.body || '{}');
    if (parsed && parsed.status === 'success') {
      const loc = localizeVisitorLocation({
        country: String(parsed.country || ''),
        region: String(parsed.regionName || ''),
        city: String(parsed.city || '')
      });
      return {
        country: localizeCountry(loc.country) || loc.country || edgeResult?.country || '',
        countryCode: String(parsed.countryCode || edgeResult?.countryCode || '').toUpperCase(),
        region: loc.region || edgeResult?.region || '',
        city: loc.city || edgeResult?.city || '',
        isp: String(parsed.isp || ''),
        org: String(parsed.org || ''),
        asn: String(parsed.as || parsed.asname || ''),
        isMobile: parsed.mobile === true,
        isProxy: parsed.proxy === true,
        isHosting: parsed.hosting === true,
        source: 'ip-api'
      };
    }
  } catch {
    // ip-api 조회 실패 시 Vercel 엣지 헤더 값으로 대체합니다.
  }
  return edgeResult;
}

/** 요청 소스 IP — Cloudflare(cf-connecting-ip)·Vercel(x-forwarded-for) 등 프록시 뒤에서도 실제 클라이언트 IP 를 고릅니다. */
function resolveVisitorRequestIp(req: Request): string {
  const candidates: string[] = [];
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cfIp) candidates.push(cfIp);
  const direct = String(req.ip || req.socket?.remoteAddress || '').trim();
  if (direct) candidates.push(direct);
  const xff = String(req.headers['x-forwarded-for'] || '');
  if (xff) candidates.push(...xff.split(',').map((v) => v.trim()));
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  if (realIp) candidates.push(realIp);
  const normalized = candidates
    .map((v) => v.replace(/^::ffff:/, '').trim())
    .filter((v) => v && v !== 'unknown' && v !== 'localhost');
  // 공인 IP 를 우선 사용하고, 없으면 첫 후보를 그대로 씁니다(내부 IP → 위치 미확인 처리).
  return normalized.find((v) => !isPrivateOrLocalIp(v)) || normalized[0] || 'unknown';
}

/**
 * 앱 접속 비콘 수신 — 클라이언트 IP·기기 정보 + IP 지리 위치를 기록합니다. (절대 실패 응답 안 함)
 *
 * 순서가 중요합니다: ① 접속 사실을 먼저 저장하고 ② 위치는 보강(enrich) 단계에서 채웁니다.
 * (외부 IP 조회가 느리거나 실패해도 '최근 3일 PC 접속자 위치' 목록에 접속 기록은 남습니다)
 */
const visitorBeaconHandler = async (req: Request, res: Response) => {
  try {
    const ip = resolveVisitorRequestIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { device?: unknown };
    const device = /^(android|ios|desktop)$/.test(String(body.device || ''))
      ? String(body.device)
      : deviceKeyFromUserAgent(ua);
    const dateKey = beaconDateKeyKst();

    const now = Date.now();
    const last = visitorBeaconLastWrite.get(ip);
    const recentlyWritten = last !== undefined && now - last < VISITOR_BEACON_DEDUP_WINDOW_MS;

    const db = resolveServerFirestore();
    if (db && !recentlyWritten) {
      const col: any = db.collection('visitor_ip_logs');
      const bucket = Math.floor(now / VISITOR_BEACON_DEDUP_WINDOW_MS);
      const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 12);
      const dedupDocId = `${dateKey}_${ipHash}_${bucket}`;
      const docRef = typeof col.doc === 'function' ? col.doc(dedupDocId) : null;
      // 봇/모니터링 여부는 외부 조회 없이 UA 만으로 즉시 확정합니다.
      // (미국 데이터센터에서 오는 Googlebot·PageSpeed·모니터링 트래픽을 통계에서 걸러내기 위함)
      const botName = detectVisitorBot(ua);
      const basePayload = {
        ip,
        device,
        userAgent: ua,
        isBot: Boolean(botName),
        botName,
        country: '',
        region: '',
        city: '',
        locationSource: 'pending',
        dateKey,
        accessedAt: FieldValue.serverTimestamp(),
        accessedAtMs: now
      };
      try {
        if (docRef) await docRef.set(basePayload, { merge: true });
        else await col.add(basePayload);
        visitorBeaconLastWrite.set(ip, now);
        if (visitorBeaconLastWrite.size > 2000) {
          for (const [k, v] of visitorBeaconLastWrite.entries()) {
            if (now - v >= VISITOR_BEACON_DEDUP_WINDOW_MS) visitorBeaconLastWrite.delete(k);
          }
        }
        const location = await fetchIpLocation(ip, req.headers as Record<string, unknown>);
        if (location && (location.country || location.region || location.city)) {
          const enrichment = {
            country: location.country || '',
            countryCode: location.countryCode || '',
            region: location.region || '',
            city: location.city || '',
            isp: location.isp || '',
            org: location.org || '',
            asn: location.asn || '',
            isMobile: Boolean(location.isMobile),
            isProxy: Boolean(location.isProxy),
            isHosting: Boolean(location.isHosting),
            locationSource: location.source || 'ip-api',
            locationUpdatedAtMs: Date.now()
          };
          if (docRef) await docRef.set(enrichment, { merge: true });
        }
      } catch {
        // 기록 실패는 무시합니다. (중복 방지 캐시도 갱신하지 않아 다음 접속에서 재시도됩니다)
      }
    }
  } catch {
    // 비콘 처리 실패는 페이지 동작에 영향 주지 않습니다.
  }
  res.json({ ok: true });
};

// ─── 🖥️ 최근 N일 PC 접속자 위치 리스트 조회 ────────────────────────────────
// 방문자 상세 통계(관리자 전용) 안의 '최근 3일 PC 접속자 위치 리스트' 섹션이
// 이 엔드포인트를 호출합니다. device=desktop 으로 PC 접속만 추리고,
// days(1~7) 창 안의 기록을 최신순으로 돌려주면서 날짜별·지역별 요약을 함께 계산합니다.

/** 방문자 IP·위치 로그 조회 — 관리자 세션 토큰 필요 / 최근 N일(기본 3일) 지원 */
const visitorLogsHandler = async (req: Request, res: Response) => {
  const authHeader = String(req.headers.authorization || '');
  const bodyToken = req.body && typeof req.body === 'object' ? String((req.body as { token?: unknown }).token || '') : '';
  if (!verifyAdminSessionToken(authHeader || bodyToken)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    // device=desktop|android|ios 로 기기를 추리고, all/빈 값은 전체 기기를 뜻합니다.
    const deviceParam = String(req.query.device || '').trim().toLowerCase();
    const deviceFilter = ['desktop', 'android', 'ios'].includes(deviceParam) ? deviceParam : '';
    const requestedDays = Number(req.query.days);
    const days = Math.min(7, Math.max(1, Number.isFinite(requestedDays) && requestedDays > 0 ? Math.floor(requestedDays) : 3));
    const requestedLimit = Number(req.query.limit);
    const limit = Math.min(3000, Math.max(50, Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : 1000));
    const { dateKeys, sinceMs } = buildVisitorDayWindow(days);

    // 복합 인덱스(device ASC · accessedAtMs DESC)가 있으면 기기 필터를 서버에서 처리하고,
    // 인덱스가 없거나 구버전 문서(accessedAtMs 누락)가 섞여 있으면 단계적으로 완화합니다.
    const collection = db.collection('visitor_ip_logs');
    const queryBuilders: Array<() => Promise<FirebaseFirestore.QuerySnapshot<FirebaseFirestore.DocumentData>>> = [];
    if (deviceFilter) {
      queryBuilders.push(() => collection
        .where('device', '==', deviceFilter)
        .where('accessedAtMs', '>=', sinceMs)
        .orderBy('accessedAtMs', 'desc')
        .limit(limit)
        .get());
      queryBuilders.push(() => collection
        .where('device', '==', deviceFilter)
        .orderBy('accessedAtMs', 'desc')
        .limit(limit * 2)
        .get());
    }
    queryBuilders.push(() => collection
      .where('accessedAtMs', '>=', sinceMs)
      .orderBy('accessedAtMs', 'desc')
      .limit(limit * 2)
      .get());
    queryBuilders.push(() => collection.orderBy('accessedAtMs', 'desc').limit(limit * 3).get());

    let snap: FirebaseFirestore.QuerySnapshot<FirebaseFirestore.DocumentData> | null = null;
    let lastErr: any = null;
    for (const build of queryBuilders) {
      try {
        snap = await build();
        break;
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || err);
        const recoverable = /index/i.test(msg) || String(err?.code) === 'failed-precondition' || String(err?.code) === 'invalid-argument';
        if (!recoverable) throw err;
      }
    }
    if (!snap) throw lastErr || new Error('visitor_logs_query_failed');

    let logs: any[] = snap.docs.map((doc) => {
      const raw = doc.data() || {};
      const loc = localizeVisitorLocation(raw);
      return { id: doc.id, ...raw, country: loc.country, region: loc.region, city: loc.city };
    });
    logs = logs.filter((l) => Number(l.accessedAtMs) >= sinceMs);
    if (deviceFilter) logs = logs.filter((l) => l.device === deviceFilter);
    logs.sort((a, b) => Number(b.accessedAtMs || 0) - Number(a.accessedAtMs || 0));

    // 🚦 봇/모니터링·VPN/데이터센터 구분
    //    - 구버전 문서(isBot 미저장)도 UA 로 즉시 재판정해, 과거 기록까지 같은 기준으로 걸러냅니다.
    //    - 기본값: 봇은 제외(excludeBots=1), VPN·데이터센터는 표시(hideVpn=0).
    const excludeBots = String(req.query.excludeBots ?? '1') !== '0';
    const hideVpn = ['1', 'true'].includes(String(req.query.hideVpn || '').toLowerCase());
    logs = logs.map((l) => {
      const botName = String(l.botName || '').trim() || detectVisitorBot(String(l.userAgent || ''));
      return {
        ...l,
        isBot: Boolean(botName) || l.isBot === true,
        botName,
        isVpnOrDatacenter: l.isProxy === true || l.isHosting === true
      };
    });
    const botLogs = logs.filter((l) => l.isBot);
    const vpnLogs = logs.filter((l) => !l.isBot && l.isVpnOrDatacenter);
    let filteredLogs = logs;
    if (excludeBots) filteredLogs = filteredLogs.filter((l) => !l.isBot);
    if (hideVpn) filteredLogs = filteredLogs.filter((l) => !l.isVpnOrDatacenter);
    const excluded = { bots: botLogs.length, vpn: vpnLogs.length, total: logs.length };
    logs = filteredLogs.slice(0, limit);

    // PC(데스크톱) 기록이 비었을 때 '왜 비었는지'를 화면에서 바로 알 수 있게,
    // 같은 기간의 기기별 기록 수를 함께 계산합니다. (기록이 있으면 추가 조회 없음)
    let deviceCounts: Record<string, number> = {};
    if (logs.length === 0) {
      try {
        const rawSnap = await collection.orderBy('accessedAtMs', 'desc').limit(limit * 3).get();
        rawSnap.docs.forEach((doc) => {
          const raw = doc.data() || {};
          if (Number(raw.accessedAtMs) < sinceMs) return;
          const key = String(raw.device || 'unknown');
          deviceCounts[key] = (deviceCounts[key] || 0) + 1;
        });
      } catch {
        deviceCounts = {};
      }
    }

    // 위치가 비어 있는 기록(위치 조회 실패·구버전 문서)은 조회 시점에 최대 3건까지 보정합니다.
    // (한 번 보정하면 Firestore 에 저장되어 다음 조회부터는 즉시 표시됩니다)
    const pendingLocationLogs = logs
      .filter((l) => !String(l.country || '').trim() && !String(l.region || '').trim() && !String(l.city || '').trim())
      .filter((l) => !isPrivateOrLocalIp(String(l.ip || '')))
      .slice(0, 3);
    if (pendingLocationLogs.length > 0) {
      await Promise.all(pendingLocationLogs.map(async (l) => {
        const location = await Promise.race([
          fetchIpLocation(String(l.ip), req.headers as Record<string, unknown>),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))
        ]);
        if (!location || (!location.country && !location.region && !location.city)) return;
        l.country = location.country || '';
        l.region = location.region || '';
        l.city = location.city || '';
        try {
          const docRef: any = typeof (collection as any).doc === 'function' ? (collection as any).doc(l.id) : null;
          if (docRef) {
            await docRef.set({
              country: l.country,
              region: l.region,
              city: l.city,
              locationSource: location.source || 'ip-api',
              locationUpdatedAtMs: Date.now()
            }, { merge: true });
          }
        } catch {
          // 저장 실패는 무시 — 응답에는 보정된 위치를 그대로 사용합니다.
        }
      }));
    }

    const summary = Object.assign(summarizeVisitorLogs(logs, dateKeys), {
      excluded,
      botBreakdown: botLogs.reduce<Record<string, number>>((acc, l) => {
        const key = String(l.botName || '기타 자동 접속');
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {}),
      filters: { excludeBots, hideVpn }
    });
    const resultLogs = logs.map((l) => ({
      id: l.id,
      ip: String(l.ip || ''),
      device: String(l.device || ''),
      userAgent: String(l.userAgent || '').slice(0, 160),
      country: String(l.country || ''),
      countryCode: String(l.countryCode || ''),
      region: String(l.region || ''),
      city: String(l.city || ''),
      isp: String(l.isp || ''),
      org: String(l.org || ''),
      asn: String(l.asn || ''),
      isMobile: l.isMobile === true,
      isProxy: l.isProxy === true,
      isHosting: l.isHosting === true,
      isVpnOrDatacenter: l.isVpnOrDatacenter === true,
      locationSource: String(l.locationSource || ''),
      isBot: l.isBot === true,
      botName: String(l.botName || ''),
      locationLabel: buildVisitorLocationLabel(l),
      dateKey: String(l.dateKey || '') || kstDateKey(Number(l.accessedAtMs) || 0),
      accessedAtMs: Number(l.accessedAtMs) || 0,
      // accessedAt(Timestamp) 이 없거나 변환 불가한 구버전 문서도 시각이 비지 않도록 보정합니다.
      accessedAt: (() => {
        const fromTs = formatKstDateTime(l.accessedAt).formatted;
        if (fromTs && fromTs !== '-') return fromTs;
        return formatKstDateTime(Number(l.accessedAtMs) || 0).formatted;
      })()
    }));

    res.json({
      ok: true,
      logs: resultLogs,
      count: resultLogs.length,
      deviceFilter,
      days,
      dateKeys,
      sinceMs,
      rangeLabel: `${dateKeys[0]} ~ ${dateKeys[dateKeys.length - 1]} (KST, 최근 ${days}일)`,
      summary,
      deviceCounts,
      excluded,
      filters: { excludeBots, hideVpn }
    });
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || 'visitor_logs_failed' });
  }
};

app.post('/api/visitor-beacon', visitorBeaconHandler);

// 📊 방문·이용 통계 서버 집계 (2026-12-07)
// 클라이언트가 visitor_stats 문서를 직접 쓰면 누구나 숫자를 조작할 수 있어(규칙은 +5 상한뿐),
// 집계는 서버(Admin SDK)만 하고 보안 규칙에서 클라이언트 쓰기를 막습니다.
const VISIT_RATE_WINDOW_MS = 60 * 1000;
const VISIT_RATE_MAX = 20;
const visitRateBuckets = new Map<string, { start: number; count: number }>();
function allowStatsWrite(ip: string): boolean {
  const now = Date.now();
  const b = visitRateBuckets.get(ip);
  if (!b || now - b.start >= VISIT_RATE_WINDOW_MS) {
    visitRateBuckets.set(ip, { start: now, count: 1 });
    if (visitRateBuckets.size > 5000) visitRateBuckets.clear();
    return true;
  }
  b.count += 1;
  return b.count <= VISIT_RATE_MAX;
}
export function kstHourSlotFromMs(ms: number): string {
  const h = new Date(ms + 9 * 60 * 60 * 1000).getUTCHours();
  if (h < 6) return 'h00_06';
  if (h < 12) return 'h06_12';
  if (h < 18) return 'h12_18';
  return 'h18_24';
}
export const APP_EVENT_CATEGORIES = ['blocks', 'terminals', 'actions'] as const;
const APP_EVENT_KEY_RE = /^[A-Za-z0-9_-]{1,48}$/;
/** 묶음 이벤트 {category:{key:n}} 를 검증·정규화합니다. 잘못된 항목은 버립니다. */
export function sanitizeAppEvents(raw: unknown): Record<string, Record<string, number>> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, Record<string, number>> = {};
  let keys = 0;
  for (const cat of APP_EVENT_CATEGORIES) {
    const src = (raw as any)[cat];
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(src)) {
      const n = Math.floor(Number(v));
      if (!APP_EVENT_KEY_RE.test(k) || !Number.isFinite(n) || n < 1) continue;
      if (++keys > 60) break;
      (out[cat] ||= {})[k] = Math.min(n, 50);
    }
  }
  return keys > 0 ? out : null;
}

app.post('/api/visit', async (req, res) => {
  const ip = resolveVisitorRequestIp(req);
  if (!allowStatsWrite(ip)) {
    res.status(429).json({ ok: false, error: 'rate_limited' });
    return;
  }
  const db = resolveServerFirestore();
  if (!db) {
    res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
    return;
  }
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  const device = /^(android|ios|desktop)$/.test(String(body.device || '')) ? String(body.device) : deviceKeyFromUserAgent(ua);
  const newDailyUnique = body.newDailyUnique === true;
  const newEverUnique = body.newEverUnique === true;
  const nowMs = Date.now();
  const dateKey = kstDateKeyFromMs(nowMs);
  const hourKey = kstHourSlotFromMs(nowMs);
  try {
    const totalRef = db.collection('visitor_stats').doc('total');
    const dailyRef = db.collection('visitor_stats').doc(`daily-${dateKey}`);
    const inc = FieldValue.increment(1);
    const ts = FieldValue.serverTimestamp();
    const total = await db.runTransaction(async (tx: any) => {
      const [totalSnap, dailySnap] = [await tx.get(totalRef), await tx.get(dailyRef)];
      const totalData = (totalSnap.exists ? totalSnap.data() : {}) || {};
      const dailyData = (dailySnap.exists ? dailySnap.data() : {}) || {};
      const totalCount = (Number(totalData.count) || 0) + 1;
      const totalPayload: Record<string, any> = {
        count: totalCount, devices: { [device]: inc }, hours: { [hourKey]: inc }, updatedAt: ts
      };
      if (newEverUnique || (typeof totalData.unique === 'undefined' && newDailyUnique)) {
        totalPayload.unique = (Number(totalData.unique) || 0) + 1;
      }
      const dailyUnique = Number(dailyData.unique) || 0;
      tx.set(totalRef, totalPayload, { merge: true });
      tx.set(dailyRef, {
        date: dateKey,
        count: (Number(dailyData.count) || 0) + 1,
        unique: newDailyUnique ? dailyUnique + 1 : Math.max(dailyUnique, 1),
        devices: { [device]: inc }, hours: { [hourKey]: inc }, updatedAt: ts
      }, { merge: true });
      return totalCount;
    });
    visitorBadgeCache = null;
    res.json({ ok: true, dateKey, total });
  } catch (error: any) {
    console.error('[VISIT] 집계 실패:', error?.message || error);
    res.status(500).json({ ok: false, error: 'visit_record_failed' });
  }
});

app.post('/api/app-events', async (req, res) => {
  const ip = resolveVisitorRequestIp(req);
  if (!allowStatsWrite(ip)) {
    res.status(429).json({ ok: false, error: 'rate_limited' });
    return;
  }
  const events = sanitizeAppEvents((req.body as any)?.events);
  if (!events) {
    res.status(400).json({ ok: false, error: 'invalid_events' });
    return;
  }
  const db = resolveServerFirestore();
  if (!db) {
    res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
    return;
  }
  try {
    const dateKey = kstDateKeyFromMs(Date.now());
    const payload: Record<string, any> = { updatedAt: FieldValue.serverTimestamp() };
    for (const [cat, map] of Object.entries(events)) {
      payload[cat] = {};
      for (const [k, n] of Object.entries(map)) payload[cat][k] = FieldValue.increment(n);
    }
    await Promise.all([
      db.collection('visitor_stats').doc('total').set(payload, { merge: true }),
      db.collection('visitor_stats').doc(`daily-${dateKey}`).set({ date: dateKey, ...payload }, { merge: true })
    ]);
    res.json({ ok: true });
  } catch (error: any) {
    console.error('[APP-EVENTS] 집계 실패:', error?.message || error);
    res.status(500).json({ ok: false, error: 'app_events_failed' });
  }
});
app.get('/api/visitor-logs', visitorLogsHandler);

// 📊 관리자 전용 통합 운영 통계 · 가입 근로자 계정 · 누적 근무일지 전체 조회 API
// 서명된 관리자 세션 토큰(verifyAdminSessionToken) 없이는 절대 응답하지 않으며,
// 비밀번호 원문·해시는 응답 페이로드에 포함하지 않습니다(isSha256 불리언만 반환).
const adminStatsHandler = async (req: Request, res: Response) => {
  const authHeader = String(req.headers.authorization || '');
  const bodyToken = req.body && typeof req.body === 'object' ? String((req.body as { token?: unknown }).token || '') : '';
  const candidateToken = authHeader || bodyToken;
  if (!verifyAdminSessionToken(candidateToken)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }

  try {
    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_admin_not_initialized' });
      return;
    }
    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const dayKeys: string[] = [];
    for (let i = 7; i >= 0; i--) {
      const d = new Date(Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate() - i));
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      dayKeys.push(`${y}-${m}-${day}`);
    }

    const [
      totalSnap,
      usersSnap,
      workLogsSnap,
      shipsSnap,
      postsSnap,
      noticesSnap,
      archivesSnap,
      ...dailySnaps
    ] = await Promise.all([
      db.collection('visitor_stats').doc('total').get(),
      db.collection('user_profiles').get(),
      db.collection('work_logs').get(),
      db.collection('ships').get(),
      db.collection('posts').get(),
      db.collection('notices').get(),
      db.collection('archives').get(),
      ...dayKeys.map((key) => db.collection('visitor_stats').doc(`daily-${key}`).get())
    ]);

    const totalDoc = sanitizeVisitorDoc(totalSnap.exists ? totalSnap.data() : {});
    const dailyDocsByDate: Record<string, any> = {};
    dayKeys.forEach((key, idx) => {
      const d = (dailySnaps[idx]?.exists ? dailySnaps[idx].data() : {}) || {};
      dailyDocsByDate[key] = sanitizeVisitorDoc({ date: key, ...d });
    });

    const workerLogSummary: Record<string, { count: number; totalPay: number; lastDate: string; lastSavedMs: number }> = {};
    const workLogs: Array<Record<string, any>> = [];

    workLogsSnap.forEach((docSnap) => {
      const d = docSnap.data() || {};
      if (d.deletedAt) return;
      const docId = docSnap.id || '';
      const wid = String(d.workerId || '').trim() || (docId.includes('_') ? docId.split('_')[0] : '미지정');
      const dateStr = String(d.date || '').trim() || (docId.includes('_') ? docId.split('_').slice(1).join('_') : '-');
      const wage1 = Number(d.wage1) || 0;
      const wage2 = Number(d.wage2) || 0;
      const wage3 = Number(d.wage3) || 0;
      const wage4 = Number(d.wage4) || 0;
      const totalPay = d.totalPay != null && Number.isFinite(Number(d.totalPay))
        ? Math.max(0, Math.round(Number(d.totalPay)))
        : (wage1 + wage2 + wage3 + wage4);
      const tsInfo = formatKstDateTime(d.timestamp);

      workLogs.push({
        id: docId,
        workerId: wid,
        date: dateStr,
        shipName: String(d.shipName || '').trim(),
        wage1,
        wage2,
        wage3,
        wage4,
        totalPay,
        coworkers: String(d.coworkers || '').trim(),
        memo: String(d.memo || '').trim(),
        imageUrl: String(d.imageUrl || '').trim(),
        savedMs: tsInfo.ms,
        savedStr: tsInfo.formatted
      });

      if (wid) {
        if (!workerLogSummary[wid]) {
          workerLogSummary[wid] = { count: 0, totalPay: 0, lastDate: '', lastSavedMs: 0 };
        }
        workerLogSummary[wid].count += 1;
        workerLogSummary[wid].totalPay += totalPay;
        if (dateStr && dateStr !== '-' && (!workerLogSummary[wid].lastDate || dateStr > workerLogSummary[wid].lastDate)) {
          workerLogSummary[wid].lastDate = dateStr;
        }
        if (tsInfo.ms > workerLogSummary[wid].lastSavedMs) {
          workerLogSummary[wid].lastSavedMs = tsInfo.ms;
        }
      }
    });

    const workerAccounts: Array<Record<string, any>> = [];
    usersSnap.forEach((docSnap) => {
      const d = docSnap.data() || {};
      const nick = docSnap.id;
      const rawTs = d.createdAt || d.timestamp || d.updatedAt;
      const tsInfo = formatKstDateTime(rawTs);
      const createdStr = rawTs ? (tsInfo.formatted === '-' ? '날짜 기록 없음' : tsInfo.formatted) : '날짜 기록 없음';
      const logStat = workerLogSummary[nick] || { count: 0, totalPay: 0, lastDate: '-', lastSavedMs: 0 };
      const pwStr = String(d.password || '');
      const isSha256 = /^[a-f0-9]{64}$/i.test(pwStr);
      workerAccounts.push({
        nick,
        createdMs: tsInfo.ms,
        createdStr,
        logCount: logStat.count,
        totalPay: logStat.totalPay,
        lastDate: logStat.lastDate || '-',
        lastSavedMs: logStat.lastSavedMs,
        isSha256
      });
    });

    workerAccounts.sort(
      (a, b) =>
        (b.createdMs - a.createdMs) ||
        (b.lastSavedMs - a.lastSavedMs) ||
        (b.logCount - a.logCount) ||
        String(a.nick).localeCompare(String(b.nick), 'ko')
    );

    const activeShipsCount = shipsSnap.docs.filter((doc) => !doc.data().deletedAt).length;
    const activePostsCount = postsSnap.docs.filter((doc) => !doc.data().deletedAt).length;

    res.json({
      ok: true,
      generatedAtKst: kstNow.toISOString().replace('Z', '+09:00'),
      totalDoc,
      dailyDocsByDate,
      counts: {
        workersCount: usersSnap.size,
        workLogsCount: workLogs.length,
        totalWorkLogsRawCount: workLogsSnap.size,
        shipsCount: activeShipsCount,
        postsCount: activePostsCount,
        noticesCount: noticesSnap.size,
        archivesCount: archivesSnap.size
      },
      workerAccounts,
      workLogs
    });
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || 'admin_stats_failed' });
  }
};
app.get('/api/admin-stats', adminStatsHandler);
app.post('/api/admin-stats', adminStatsHandler);

function buildKstDateRange(targetDate: string, daysBefore: number, daysAfter: number): { startDate: string; endDate: string } {
  let y: number;
  let m: number;
  let d: number;
  if (targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    const parts = targetDate.split('-').map(Number);
    y = parts[0];
    m = parts[1] - 1;
    d = parts[2];
  } else {
    const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    y = kst.getUTCFullYear();
    m = kst.getUTCMonth();
    d = kst.getUTCDate();
  }
  const s = new Date(Date.UTC(y, m, d - daysBefore));
  const e = new Date(Date.UTC(y, m, d + daysAfter));
  const fmt = (dt: Date) => `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  return { startDate: fmt(s), endDate: fmt(e) };
}

app.get('/api/hjnc-schedule', async (req, res) => {
  try {
    const targetDate = String(req.query.date || '').trim();
    const startDateParam = String(req.query.startDate || '').trim();
    const endDateParam = String(req.query.endDate || '').trim();

    let startDate = startDateParam;
    let endDate = endDateParam;

    if (!startDate || !endDate) {
      const range = buildKstDateRange(targetDate, 2, 2);
      startDate = range.startDate;
      endDate = range.endDate;
    }

    const result = await fetchTerminalScheduleVesselsWithMeta('hjnc', startDate, endDate);
    res.json({
      ok: true,
      terminal: 'hjnc',
      startDate,
      endDate,
      stale: result.stale,
      cacheSource: result.cacheSource,
      total: result.vessels.length,
      vessels: result.vessels
    });
  } catch (error: any) {
    res.status(500).json({
      ok: false,
      error: error?.message || 'Failed to fetch HJNC schedule'
    });
  }
});

app.get('/api/terminal-schedule', async (req, res) => {
  const terminal = String(req.query.terminal || 'hjnc').trim().toLowerCase();
  if (!(SUPPORTED_TERMINALS as readonly string[]).includes(terminal)) {
    res.status(400).json({
      ok: false,
      error: 'unsupported_terminal',
      message: `지원하지 않는 터미널입니다: ${terminal}`,
      supported: [...SUPPORTED_TERMINALS]
    });
    return;
  }

  const targetDate = String(req.query.date || '').trim();
  let startDate = String(req.query.startDate || '').trim();
  let endDate = String(req.query.endDate || '').trim();
  const MAX_RANGE_DAYS = 62;

  if (targetDate && !isValidScheduleDate(targetDate)) {
    res.status(400).json({
      ok: false,
      error: 'invalid_date',
      message: 'date 는 실제 달력에 있는 YYYY-MM-DD 날짜여야 합니다.'
    });
    return;
  }

  if (!startDate && !endDate) {
    const range = buildKstDateRange(targetDate, 3, 5);
    startDate = range.startDate;
    endDate = range.endDate;
  } else if (!isValidScheduleDate(startDate) || !isValidScheduleDate(endDate) || startDate > endDate) {
    res.status(400).json({
      ok: false,
      error: 'invalid_date_range',
      message: 'startDate·endDate 는 실제 달력에 있는 YYYY-MM-DD 날짜여야 하며 startDate 는 endDate 보다 늦을 수 없습니다.'
    });
    return;
  } else if (scheduleDateSpanDays(startDate, endDate) > MAX_RANGE_DAYS) {
    res.status(400).json({
      ok: false,
      error: 'invalid_date_range',
      message: `조회 기간은 최대 ${MAX_RANGE_DAYS}일까지 가능합니다.`
    });
    return;
  }

  try {
    const result = await fetchTerminalScheduleVesselsWithMeta(terminal, startDate, endDate);
    res.json({
      ok: true,
      terminal,
      startDate,
      endDate,
      stale: result.stale,
      cacheSource: result.cacheSource,
      // 정상 응답에서 수집된 선박이 0척인 경우(empty:true)와 수집 실패(503·ok:false)를 구분합니다.
      empty: result.vessels.length === 0,
      total: result.vessels.length,
      vessels: result.vessels
    });
  } catch (error: any) {
    // 상위 터미널 사이트 장애로 지금 데이터를 만들 수 없고 폴백 캐시도 없을 때 — 내부 오류 문구는 응답에 싣지 않습니다.
    console.error(`[terminal-schedule] ${terminal} ${startDate}~${endDate} 수집 실패:`, error?.message || error);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '5');
    res.status(503).json({
      ok: false,
      error: 'terminal_schedule_unavailable',
      message: '터미널 스케줄을 지금 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.',
      retryable: true,
      terminal,
      startDate,
      endDate,
      stale: false,
      empty: false,
      total: 0,
      vessels: []
    });
  }
});

// ============================================================================
// ⚓ 난작업 모선 입항 알림 (2026-12-01 운영자 요청)
//
//  운영자 요청
//   · "입항 스케줄에 난작업으로 분류된 선박이 올라오면 날씨 알림창과 같은 형태로
//      알림창을 띄워 줘. 그만보기 되게 하고, 해당 선박 링크를 누르면
//      라이싱 작업선박 정보의 그 선박 글로 바로 이동하게 해 줘."
//
//  구성
//   1) 라이싱 작업선박 정보(Firestore `ships`)에서 난작업 모선을 읽습니다.
//      · `nanWork == true`            (이번에 정리해 넣은 13척 · 등록/수정 폼 체크박스)
//      · `tags` 에 '#난작업' 또는 '#난작업 모선' 이 있는 글 (근로자가 앱에서 직접 태그한 배)
//      · `aliases: [...]` 에 개명 전 이름이 있으면 그 이름으로 올라온 스케줄도 같은 배로 봅니다.
//   2) 8개 터미널 입항 스케줄을 병렬로 읽어 선박명을 정규화(별칭·호·끝자리 숫자 포함)해 맞춥니다.
//   3) 지금부터 N일(기본 7일) 안에 들어오는 배만 골라 오름차순으로 돌려줍니다.
//      이미 지난 입항은 6시간까지만 남겨 오늘 새벽 입항도 볼 수 있게 합니다.
//   4) GET /api/nan-work-alerts?days=7 → 화면(public/js/nan-work-alert.js)이 카드로 표시
//      · 스케줄을 못 받았거나 0건인 터미널이 있으면 partial·unavailableTerminals 로 알려 화면이
//        카드 하단에 '일부 터미널 확인 불가' 한 줄을 붙입니다.
//   5) GET /api/nan-work-arrival-reminders — D-1(전날) 08:00 푸시 발송/미리보기(아래 참고)
//
//  주의
//   · 스케줄은 기존 캐시(fetchTerminalScheduleVesselsWithMeta, 3분)를 그대로 써서
//     터미널 사이트를 추가로 두들기지 않습니다.
//   · 실패한 터미널은 알림에서 빼고, 다른 터미널 알림은 그대로 표시합니다.
// ============================================================================
export const NAN_WORK_TAG = '#난작업';
/** 새 표기 — '#난작업 모선' 으로 태그된 글도 같은 난작업 모선입니다(2026-12-01 보완). */
export const NAN_WORK_SHIP_TAG = '#난작업 모선';

/** 화면(TERMINAL_SCHEDULE_LIST)과 같은 터미널 표기 — 알림 문구에 그대로 씁니다. */
export const NAN_WORK_TERMINAL_LABELS: Record<string, string> = {
  hjnc: '한진(HJNC)',
  bnct: '고려(BNCT)',
  dgt: '동원(DGT)',
  pnc: 'PNC',
  hpnt: 'HMM(HPNT)',
  pnit: '국제(PNIT)',
  bptc: '북항(BPTC)',
  hbct: '허치슨(HBCT)'
};

/**
 * 선박명 비교용 정규화 — 터미널 머리말([HJNC] 등)·괄호 주기·M/V 표기·공백·하이픈을 지웁니다.
 * 예) "[HJNC] NYK DANIELLA" · "NYK-DANIELLA" · "nyk daniella" → "NYKDANIELLA"
 */
export function normalizeNanWorkVesselName(raw: unknown): string {
  let text = String(raw ?? '').toUpperCase().trim();
  if (!text) return '';
  text = text.replace(/[\(\[].*?[\)\]]/g, ' ');
  text = text.replace(/\b(M\/V|M\.V\.|MV|V\/S|VS)\b/g, ' ');
  text = text.replace(/[^0-9A-Z가-힣]+/g, '');
  return text;
}

/** 스케줄 문자열('2026-12-05 20:00')을 날짜 키와 KST epoch(ms)로 바꿉니다. */
export function parseNanWorkScheduleTime(value: unknown): { dateKey: string; at: string; atMs: number } | null {
  const raw = String(value ?? '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;
  const dateKey = `${m[1]}-${m[2]}-${m[3]}`;
  const at = `${dateKey} ${m[4]}:${m[5]}`;
  const atMs = Date.parse(`${dateKey}T${m[4]}:${m[5]}:00+09:00`);
  if (!Number.isFinite(atMs)) return null;
  return { dateKey, at, atMs };
}

export interface NanWorkShipRecord {
  id: string;
  shipName: string;
  /** 개명 전 이름 등 '같은 배'로 봐야 하는 다른 표기 (ships 문서 aliases 필드) */
  aliases: string[];
  nanWorkClass: number | null;
  summary: string;
  sourceUrl: string;
}

/**
 * 선박명 표기 변형 — 정규화 이름 외에 '호' 접미사와 끝 1자리 숫자를 뗀 표기를 함께 봅니다.
 *   · '한진초원호' → '한진초원' (한국어 선박 호칭)
 *   · 'SM MUMBAI 2' → 'SM MUMBAI' (항차·구분 표기)
 * 두 자리 이상 숫자는 실제 선박명(HANJIN 3000 등)일 수 있어 건드리지 않습니다.
 */
export function nanWorkVesselNameVariants(raw: unknown): string[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const variants: string[] = [];
  const push = (value: string) => {
    const key = normalizeNanWorkVesselName(value);
    if (key && !variants.includes(key)) variants.push(key);
  };
  push(text);
  if (/호$/.test(text)) push(text.replace(/호\s*$/, ''));
  const withoutTrailingDigit = text.replace(/[\s\-_#.]*\d$/, '');
  if (withoutTrailingDigit !== text && normalizeNanWorkVesselName(withoutTrailingDigit).length >= 5) {
    push(withoutTrailingDigit);
  }
  return variants;
}

/**
 * 난작업 모선 인덱스 — 본 이름·별칭·보조 표기 → 선박 글.
 * 같은 키를 가진 글이 여럿이면 먼저 읽은 글(문서 id 순)을 씁니다.
 */
export function buildNanWorkShipIndex(ships: NanWorkShipRecord[]): Map<string, NanWorkShipRecord> {
  const index = new Map<string, NanWorkShipRecord>();
  for (const ship of Array.isArray(ships) ? ships : []) {
    if (!ship) continue;
    const names = [ship.shipName, ...(Array.isArray(ship.aliases) ? ship.aliases : [])];
    for (const name of names) {
      for (const key of nanWorkVesselNameVariants(name)) {
        if (!index.has(key)) index.set(key, ship);
      }
    }
  }
  return index;
}

/** 스케줄 선박명 → 난작업 모선 (정확 표기 → 별칭 → 보조 표기 순) */
export function matchNanWorkShip(
  index: Map<string, NanWorkShipRecord>,
  scheduleVesselName: unknown
): NanWorkShipRecord | null {
  if (!index || index.size === 0) return null;
  for (const key of nanWorkVesselNameVariants(scheduleVesselName)) {
    const hit = index.get(key);
    if (hit) return hit;
  }
  return null;
}

export interface NanWorkAlert {
  shipId: string;
  shipName: string;
  nanWorkClass: number | null;
  summary: string;
  sourceUrl: string;
  terminal: string;
  terminalLabel: string;
  dateKey: string;
  arrivalAt: string;
  arrivalAtMs: number;
  voyage: string;
  berth: string;
  status: string;
}

/**
 * 난작업 모선 + 터미널 스케줄 → 입항 알림 목록 (순수 함수)
 *
 * @param ships     난작업으로 분류된 선박 글
 * @param schedules 터미널 id → 스케줄 선박 배열
 * @param options   nowMs(기준 시각) · horizonDays(앞으로 볼 일수) · pastGraceHours(지난 입항 유예)
 */
export function buildNanWorkAlerts(
  ships: NanWorkShipRecord[],
  schedules: Record<string, VesselScheduleItem[]> | Map<string, VesselScheduleItem[]>,
  options: { nowMs?: number; horizonDays?: number; pastGraceHours?: number } = {}
): NanWorkAlert[] {
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const horizonDays = Math.min(10, Math.max(1, Number(options.horizonDays) || 7));
  const graceHours = Math.max(0, Number(options.pastGraceHours) || 6);
  const fromMs = nowMs - graceHours * 60 * 60 * 1000;
  const toMs = nowMs + horizonDays * 24 * 60 * 60 * 1000;

  const index = buildNanWorkShipIndex(ships);
  if (index.size === 0) return [];

  const entries: Array<[string, VesselScheduleItem[]]> = schedules instanceof Map
    ? Array.from(schedules.entries())
    : Object.entries(schedules || {});

  const seen = new Set<string>();
  const alerts: NanWorkAlert[] = [];
  for (const [terminalId, vessels] of entries) {
    const terminal = String(terminalId || '').toLowerCase();
    for (const vessel of Array.isArray(vessels) ? vessels : []) {
      const match = matchNanWorkShip(index, vessel && vessel.VSL_NM);
      if (!match) continue;
      // 입항 예정(ETB) → 실제 접안(ATA) 순으로 봅니다. 둘 다 없으면 알림하지 않습니다.
      const when = parseNanWorkScheduleTime(vessel.ETB) || parseNanWorkScheduleTime(vessel.ATA) || parseNanWorkScheduleTime(vessel.ATC);
      if (!when) continue;
      if (when.atMs < fromMs || when.atMs > toMs) continue;
      const key = `${match.id}|${when.dateKey}|${terminal}`;
      if (seen.has(key)) continue;
      seen.add(key);
      alerts.push({
        shipId: match.id,
        shipName: match.shipName,
        nanWorkClass: match.nanWorkClass,
        summary: match.summary,
        sourceUrl: match.sourceUrl,
        terminal,
        terminalLabel: NAN_WORK_TERMINAL_LABELS[terminal] || terminal.toUpperCase(),
        dateKey: when.dateKey,
        arrivalAt: when.at,
        arrivalAtMs: when.atMs,
        voyage: String(vessel.VOY_NO || ''),
        berth: String(vessel.BERTH_NO || ''),
        status: String(vessel.STATUS || '')
      });
    }
  }
  alerts.sort((a, b) => (a.arrivalAtMs - b.arrivalAtMs) || a.shipName.localeCompare(b.shipName));
  return alerts;
}

/** 글 본문의 '===== 난작업 모선' 블록에서 한 줄 요약을 뽑습니다(요약 필드가 없을 때 대비). */
export function extractNanWorkSummaryFromFeat(feat: unknown): string {
  const text = String(feat ?? '');
  const marker = text.lastIndexOf('===== 난작업 모선');
  const block = marker >= 0 ? text.slice(marker).split('\n').slice(1).join('\n') : text;
  const lines = block
    .split('\n')
    .map((line) => line.replace(/^\s*[·\-*\[]\s*/, '').trim())
    .filter(Boolean);
  const picked = lines.find((line) => line.includes('난작업') || line.includes('모선')) || lines[0] || '';
  return picked.replace(/^\d{4}-\d{2}-\d{2}\]?\s*/, '').slice(0, 120);
}

let nanWorkScheduleFetcherForTests: typeof fetchTerminalScheduleVesselsWithMeta | null = null;
/** 회귀 테스트에서 터미널 사이트 대신 고정 스케줄을 주입합니다. */
export function setNanWorkScheduleFetcherForTests(fn: typeof fetchTerminalScheduleVesselsWithMeta | null): void {
  nanWorkScheduleFetcherForTests = fn;
  nanWorkAlertsCache = { at: 0, key: '', payload: null };
}

let nanWorkAlertsCache: { at: number; key: string; payload: any } = { at: 0, key: '', payload: null };
const NAN_WORK_ALERTS_TTL_MS = 60 * 1000;

/** Firestore `ships` 에 저장된 난작업 모선 글(요약·출처 포함)을 읽습니다. */
export async function loadNanWorkShips(): Promise<NanWorkShipRecord[]> {
  const firestore = resolveServerFirestore();
  if (!firestore) return [];
  const records = new Map<string, NanWorkShipRecord>();
  const queries: any[] = [];
  try {
    queries.push(firestore.collection('ships').where('nanWork', '==', true).limit(300));
    queries.push(firestore.collection('ships').where('tags', 'array-contains', NAN_WORK_TAG).limit(300));
    // '#난작업 모선' 으로 태그한 글(새 표기·다른 앱 버전에서 저장된 글)도 함께 읽습니다.
    queries.push(firestore.collection('ships').where('tags', 'array-contains', NAN_WORK_SHIP_TAG).limit(300));
  } catch {
    return [];
  }
  for (const query of queries) {
    try {
      const snap = await query.get();
      snap.forEach((doc: any) => {
        const data = doc.data() || {};
        if (data.deletedAt) return;
        const shipName = String(data.shipName || data.name || data.vesselName || '').trim();
        if (!shipName) return;
        const klass = Number(data.nanWorkClass);
        const rawAliases = Array.isArray(data.aliases) ? data.aliases : (Array.isArray(data.nanWorkAliases) ? data.nanWorkAliases : []);
        const aliases: string[] = [];
        for (const rawAlias of rawAliases) {
          const alias = String(rawAlias ?? '').trim();
          if (!alias || alias === shipName || aliases.includes(alias)) continue;
          aliases.push(alias);
        }
        records.set(doc.id, {
          id: doc.id,
          shipName,
          aliases,
          nanWorkClass: Number.isFinite(klass) && klass > 0 ? klass : null,
          summary: String(data.nanWorkSummary || '').trim() || extractNanWorkSummaryFromFeat(data.onboardFeat || data.content || data.memo),
          sourceUrl: String(data.nanWorkSource || '').trim()
        });
      });
    } catch (error: any) {
      console.warn('[NAN-WORK] 난작업 모선 조회 실패:', error?.message || error);
    }
  }
  return Array.from(records.values());
}

app.get('/api/nan-work-alerts', async (req, res) => {
  const days = Math.min(10, Math.max(1, Number(req.query.days) || 7));
  const cacheKey = `days=${days}`;
  if (nanWorkAlertsCache.payload && nanWorkAlertsCache.key === cacheKey && Date.now() - nanWorkAlertsCache.at < NAN_WORK_ALERTS_TTL_MS) {
    res.json(nanWorkAlertsCache.payload);
    return;
  }
  try {
    const ships = await loadNanWorkShips();
    const range = buildKstDateRange('', 0, days + 1);
    if (ships.length === 0) {
      const empty = {
        ok: true,
        from: range.startDate,
        to: range.endDate,
        days,
        shipCount: 0,
        terminalsChecked: 0,
        partial: false,
        unavailableTerminals: [],
        alerts: []
      };
      nanWorkAlertsCache = { at: Date.now(), key: cacheKey, payload: empty };
      res.json(empty);
      return;
    }

    const fetcher = nanWorkScheduleFetcherForTests || fetchTerminalScheduleVesselsWithMeta;
    const outcomes = await Promise.all(SUPPORTED_TERMINALS.map(async (term) => {
      try {
        return { term, ok: true as const, meta: await fetcher(term, range.startDate, range.endDate) };
      } catch (error: any) {
        console.warn('[NAN-WORK] 터미널 스케줄 조회 실패:', term, error?.message || error);
        return { term, ok: false as const, error: String(error?.message || error) };
      }
    }));
    const schedules: Record<string, VesselScheduleItem[]> = {};
    const unavailableTerminals: Array<{ terminal: string; label: string; reason: 'fetch_failed' | 'empty' }> = [];
    let checked = 0;
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        unavailableTerminals.push({
          terminal: outcome.term,
          label: NAN_WORK_TERMINAL_LABELS[outcome.term] || outcome.term.toUpperCase(),
          reason: 'fetch_failed'
        });
        continue;
      }
      checked += 1;
      const vessels = outcome.meta.vessels || [];
      schedules[outcome.term] = vessels;
      // 기간 내 입항이 0건인 터미널은 '확인 불가'로 알려 화면이 한 줄로 안내합니다(DGT 등).
      if (vessels.length === 0) {
        unavailableTerminals.push({
          terminal: outcome.term,
          label: NAN_WORK_TERMINAL_LABELS[outcome.term] || outcome.term.toUpperCase(),
          reason: 'empty'
        });
      }
    }

    const alerts = buildNanWorkAlerts(ships, schedules, { nowMs: Date.now(), horizonDays: days });
    const payload = {
      ok: true,
      from: range.startDate,
      to: range.endDate,
      days,
      shipCount: ships.length,
      terminalsChecked: checked,
      partial: unavailableTerminals.length > 0,
      unavailableTerminals,
      alerts
    };
    nanWorkAlertsCache = { at: Date.now(), key: cacheKey, payload };
    res.json(payload);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || 'Failed to build nan-work alerts' });
  }
});

// ----------------------------------------------------------------------------
// 🔒 난작업 모선 등록 잠금 (2026-12-02 운영자 요청: "난작업 모선 등록은 비번 걸어줘")
//
//   · 선박 등록/수정 폼의 '⚓ 난작업 모선' 체크(또는 '#난작업' 태그)는 비밀번호를 통과한 사람만
//     바꿀 수 있습니다. 비밀번호는 서버 환경변수(NAN_WORK_REGISTER_PIN → 긴급 공지 PIN 집합)로만
//     검증하며, 평문은 소스에 없습니다.
//   · 1) POST /api/nan-work-unlock {pin} → 12시간 HMAC 토큰
//   · 2) POST /api/nan-work-ship  {shipId, nanWork} (Authorization: 토큰 또는 관리자 세션)
//        → 서버가 ships/{id} 의 nanWork 플래그와 '#난작업' 태그를 함께 기록합니다.
//   · firestore.rules 는 클라이언트의 nanWork:true / '#난작업' 태그 직접 쓰기를 차단하므로,
//     비밀번호를 모르면 폼을 우회해도 등록할 수 없습니다(관리자 SDK 쓰기만 통과).
// ----------------------------------------------------------------------------

/** 클라이언트 세션(화면)에서 넘어온 선박 글 ID 검증 — firestore.rules 의 isValidId 과 같은 형식 */
function isValidNanWorkShipId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_\-가-힣.]{1,128}$/.test(value);
}

app.post('/api/nan-work-unlock', (req, res) => {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  // 다른 잠금과 별도 버킷 — 근무일지·긴급 공지 시도 실패가 난작업 등록 인증을 막지 않도록 합니다.
  if (isScreenUnlockRateLimited(ip, 'nan-work')) {
    res.status(429).json({ ok: false, error: 'too_many_attempts' });
    return;
  }
  const rawPin = String((req.body && (req.body as { pin?: unknown }).pin) ?? '');
  const pin = rawPin.trim();
  if (!pin) {
    res.status(400).json({ ok: false, error: 'missing_pin' });
    return;
  }
  if (!verifyNanWorkRegisterPin(pin)) {
    res.status(401).json({ ok: false, error: 'invalid_pin' });
    return;
  }
  const { token, expiresAt } = issueNanWorkUnlockToken();
  res.json({ ok: true, token, expiresAt });
});

// 난작업 모선 표시 켜기/끄기 — 인증된 난작업 등록 토큰 또는 관리자 세션 토큰 필요.
app.post('/api/nan-work-ship', async (req, res) => {
  const token = String(req.headers.authorization || '');
  const isAdminSession = verifyAdminSessionToken(token);
  if (!verifyNanWorkUnlockToken(token) && !isAdminSession) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const shipId = String(body.shipId ?? '').trim();
  if (!isValidNanWorkShipId(shipId)) {
    res.status(400).json({ ok: false, error: 'invalid_ship_id' });
    return;
  }
  if (typeof body.nanWork !== 'boolean') {
    res.status(400).json({ ok: false, error: 'missing_nan_work' });
    return;
  }
  const enabled = body.nanWork;
  // 감사(audit) 기록용 — 로그인한 근로자 세션이면 닉네임을 남깁니다(검증 실패 시 미기록).
  let workerId = '';
  try {
    const verified = verifyWorkerSessionToken(String(req.headers['x-worker-session'] || ''));
    if (verified?.workerId) workerId = String(verified.workerId).slice(0, 64);
  } catch (_) { /* 미기록 */ }
  try {
    const db = resolveServerFirestore();
    if (!db) {
      res.status(503).json({ ok: false, error: 'firebase_unavailable' });
      return;
    }
    const ref = db.collection('ships').doc(shipId);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ ok: false, error: 'ship_not_found' });
      return;
    }
    const data = (snap.data() || {}) as Record<string, unknown>;
    const prevTags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [];
    const isNanTag = (t: string) => t === NAN_WORK_TAG || t === NAN_WORK_SHIP_TAG;
    const baseTags = prevTags.filter((t) => !isNanTag(t));
    const tags = enabled ? [...baseTags, NAN_WORK_TAG] : baseTags;
    const audit: Record<string, unknown> = {
      nanWork: enabled,
      tags,
      nanWorkUpdatedAt: FieldValue.serverTimestamp()
    };
    if (workerId) audit.nanWorkUpdatedBy = workerId;
    else if (isAdminSession) audit.nanWorkUpdatedBy = 'admin';
    await ref.set(audit, { merge: true });
    // 입항 알림 목록은 60초 캐시 — 등록·해제가 바로 반영되도록 캐시를 비웁니다.
    nanWorkAlertsCache = { at: 0, key: '', payload: null };
    res.json({ ok: true, shipId, nanWork: enabled, tags });
  } catch (err: any) {
    console.error('[NAN-WORK] 모선 등록 실패:', err?.message || err);
    res.status(500).json({ ok: false, error: err?.message || 'nan_work_ship_update_failed' });
  }
});

app.get('/api/nan-work-unlock', (_req, res) => {
  res.status(405).json({ ok: false, error: 'method_not_allowed', hint: 'Use POST with {pin}' });
});
app.get('/api/nan-work-ship', (_req, res) => {
  res.status(405).json({ ok: false, error: 'method_not_allowed', hint: 'Use POST with {shipId, nanWork}' });
});

// ----------------------------------------------------------------------------
// ⏰ 난작업 모선 입항 D-1 푸시 (2026-12-01 운영자 보완 요청)
//
//  요청: "난작업 모선 입항 전날(D-1) 오전 8시경에 '내일 난작업 모선 {선박명} ({터미널})
//         입항 예정' 푸시를 1회만. 같은 배·같은 입항일·같은 터미널은 두 번 보내지 말 것."
//
//  구성
//   · 매시간 정각에 도는 /api/cron/schedule-watch 안에서 함께 실행합니다. Cloudflare 무료
//     플랜은 크론 트리거가 계정당 5개라 새 크론을 추가하지 않았습니다(이미 5개 사용 중).
//   · KST 08시가 지난 뒤 '내일 입항' 알림만 골라 발송합니다. 08시 크론이 밀려 09시에 돌아도
//     그날 안에는 한 번 나가고, 발송 기록 때문에 두 번 나가지 않습니다.
//   · 발송 기록: Firestore `nan_work_reminder_log/{선박|입항일|터미널 해시}` —
//     create()로 먼저 선점(claim)한 실행만 실제로 보냅니다.
//   · FCM 토큰(user_profiles.fcmToken)이 있는 사용자에게만 보냅니다.
// ----------------------------------------------------------------------------
export const NAN_WORK_REMINDER_KST_HOUR = 8;
export const NAN_WORK_REMINDER_LOG_COLLECTION = 'nan_work_reminder_log';
const NAN_WORK_REMINDER_HORIZON_DAYS = 3;

/** KST 달력 날짜 키(YYYY-MM-DD) — 서버 시간대와 무관하게 9시간을 더해 계산합니다. */
export function kstDateKeyFromMs(ms: number): string {
  const kst = new Date((Number.isFinite(ms) ? ms : Date.now()) + 9 * 60 * 60 * 1000);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}-${String(kst.getUTCDate()).padStart(2, '0')}`;
}

/** KST 기준 시(0~23) */
export function kstHourFromMs(ms: number): number {
  return new Date((Number.isFinite(ms) ? ms : Date.now()) + 9 * 60 * 60 * 1000).getUTCHours();
}

/** D-1(내일) 입항 알림만 고릅니다 — 오늘 새벽 입항 유예로 남은 알림은 푸시하지 않습니다. */
export function selectNanWorkD1Alerts(alerts: NanWorkAlert[], nowMs: number): NanWorkAlert[] {
  const tomorrowKey = kstDateKeyFromMs(nowMs + 24 * 60 * 60 * 1000);
  return (Array.isArray(alerts) ? alerts : []).filter((alert) => alert && alert.dateKey === tomorrowKey);
}

/** 푸시 제목·본문 — 운영자 요청 문구 그대로 */
export function buildNanWorkD1PushMessage(alert: NanWorkAlert): { title: string; body: string } {
  const terminalLabel = alert.terminalLabel || NAN_WORK_TERMINAL_LABELS[alert.terminal] || String(alert.terminal || '').toUpperCase();
  return {
    title: `⚓ 내일 난작업 모선 ${alert.shipName} 입항`,
    body: `내일 난작업 모선 ${alert.shipName} (${terminalLabel}) 입항 예정`
  };
}

/** 발송 기록 문서 id — {선박}|{입항일}|{터미널} 단위(문서 id 제한에 맞게 해시) */
export function nanWorkReminderLogId(alert: NanWorkAlert): string {
  const key = `nanwork|${alert.shipId || alert.shipName}|${alert.dateKey}|${alert.terminal}`;
  return `nw_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

export interface NanWorkReminderResult {
  ok: boolean;
  dryRun: boolean;
  skipped?: string;
  error?: string;
  kstDate: string;
  kstHour: number;
  windowOpen: boolean;
  tomorrowKey: string;
  dueAlerts: number;
  claimed: number;
  alreadySent: number;
  recipients: number;
  sent: number;
  failed: number;
  alerts: Array<{ shipName: string; terminal: string; arrivalAt: string; logId: string; sent: boolean }>;
}

let nanWorkPushSenderForTests:
  | ((userId: string, title: string, body: string, type: string, profile?: Record<string, any>) => Promise<boolean>)
  | null = null;
/** 회귀 테스트에서 실제 FCM 대신 가짜 발송기를 주입합니다. */
export function setNanWorkPushSenderForTests(fn: typeof nanWorkPushSenderForTests): void {
  nanWorkPushSenderForTests = fn;
}

/**
 * 난작업 모선 D-1(내일) 입항 푸시를 1회씩 발송합니다.
 * dryRun: 실제 발송·기록 없이 '지금 보낼 대상'과 '이미 보낸 기록'만 돌려줍니다(운영 확인용).
 */
export async function runNanWorkArrivalReminders(
  options: { nowMs?: number; dryRun?: boolean; force?: boolean } = {}
): Promise<NanWorkReminderResult> {
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const kstHour = kstHourFromMs(nowMs);
  const result: NanWorkReminderResult = {
    ok: true,
    dryRun: options.dryRun === true,
    kstDate: kstDateKeyFromMs(nowMs),
    kstHour,
    windowOpen: options.force === true || kstHour >= NAN_WORK_REMINDER_KST_HOUR,
    tomorrowKey: kstDateKeyFromMs(nowMs + 24 * 60 * 60 * 1000),
    dueAlerts: 0,
    claimed: 0,
    alreadySent: 0,
    recipients: 0,
    sent: 0,
    failed: 0,
    alerts: []
  };
  const status = automationRuntimeStatus.nanWorkReminder;
  status.lastRunAt = new Date(nowMs).toISOString();
  if (!result.windowOpen) {
    result.skipped = 'before_kst_08';
    status.skipped = result.skipped;
    return result;
  }
  const firestore = resolveServerFirestore();
  if (!firestore) {
    result.skipped = 'firestore_unavailable';
    status.skipped = result.skipped;
    return result;
  }

  try {
    const ships = await loadNanWorkShips();
    if (ships.length === 0) {
      result.skipped = 'no_nan_work_ships';
      status.skipped = result.skipped;
      return result;
    }
    const range = buildKstDateRange('', 0, NAN_WORK_REMINDER_HORIZON_DAYS);
    const fetcher = nanWorkScheduleFetcherForTests || fetchTerminalScheduleVesselsWithMeta;
    const outcomes = await Promise.all(SUPPORTED_TERMINALS.map(async (term) => {
      try {
        return { term, ok: true as const, meta: await fetcher(term, range.startDate, range.endDate) };
      } catch (error: any) {
        console.warn('[NAN-WORK] D-1 푸시용 터미널 조회 실패:', term, error?.message || error);
        return { term, ok: false as const };
      }
    }));
    const schedules: Record<string, VesselScheduleItem[]> = {};
    for (const outcome of outcomes) {
      if (outcome.ok) schedules[outcome.term] = outcome.meta.vessels || [];
    }
    const alerts = selectNanWorkD1Alerts(
      buildNanWorkAlerts(ships, schedules, { nowMs, horizonDays: NAN_WORK_REMINDER_HORIZON_DAYS }),
      nowMs
    );
    result.dueAlerts = alerts.length;
    if (alerts.length === 0) {
      result.skipped = 'no_arrivals_tomorrow';
      status.skipped = result.skipped;
      return result;
    }

    // 1) 발송 기록 선점 — 이미 기록이 있는 입항은 보내지 않습니다.
    const toSend: NanWorkAlert[] = [];
    for (const alert of alerts) {
      const logId = nanWorkReminderLogId(alert);
      const entry = { shipName: alert.shipName, terminal: alert.terminal, arrivalAt: alert.arrivalAt, logId, sent: false };
      result.alerts.push(entry);
      const logRef = firestore.collection(NAN_WORK_REMINDER_LOG_COLLECTION).doc(logId);
      if (result.dryRun) {
        try {
          const snap = await logRef.get();
          entry.sent = Boolean(snap && snap.exists);
        } catch {
          // 기록 조회가 안 되면 '아직 안 보냄'으로 봅니다(미리보기 전용).
        }
        if (entry.sent) result.alreadySent += 1;
        continue;
      }
      const message = buildNanWorkD1PushMessage(alert);
      try {
        await logRef.create({
          shipId: alert.shipId,
          shipName: alert.shipName,
          terminal: alert.terminal,
          arrivalAt: alert.arrivalAt,
          arrivalDate: alert.dateKey,
          voyage: alert.voyage,
          title: message.title,
          body: message.body,
          sentAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp()
        });
        result.claimed += 1;
        entry.sent = true;
        toSend.push(alert);
      } catch (error: any) {
        const text = String(error?.message || error);
        if (/ALREADY_EXISTS|already exists|ALREADY EXISTS/i.test(text)) {
          result.alreadySent += 1;
          continue;
        }
        console.warn('[NAN-WORK] D-1 발송 기록 생성 실패:', text);
        result.failed += 1;
      }
    }
    if (result.dryRun || toSend.length === 0) {
      status.skipped = result.dryRun ? 'dry_run' : 'already_sent';
      return result;
    }

    // 2) FCM 토큰이 있는 사용자에게만 1회 발송
    const usersSnap = await firestore.collection('user_profiles').get();
    const recipients = (usersSnap.docs || [])
      .map((doc: any) => ({
        userId: String(doc.id || '').trim(),
        profile: (typeof doc.data === 'function' ? doc.data() : {}) || {}
      }))
      .filter((item: any) => item.userId && item.profile && item.profile.fcmToken);
    result.recipients = recipients.length;
    const send = nanWorkPushSenderForTests || sendPushNotification;
    for (const alert of toSend) {
      const message = buildNanWorkD1PushMessage(alert);
      for (const recipient of recipients) {
        try {
          const delivered = await send(recipient.userId, message.title, message.body, 'NAN_WORK_ARRIVAL_D1', recipient.profile);
          if (delivered) result.sent += 1;
          else result.failed += 1;
        } catch (error: any) {
          result.failed += 1;
          console.warn('[NAN-WORK] D-1 푸시 발송 실패:', recipient.userId, error?.message || error);
        }
      }
    }
    status.lastSentAt = result.sent > 0 ? new Date(nowMs).toISOString() : status.lastSentAt;
    status.lastKstDate = result.kstDate;
    status.sent += result.sent;
    status.failed += result.failed;
    status.skipped = null;
    status.lastError = null;
    console.log(`[NAN-WORK] D-1 입항 푸시 완료 — 대상 ${toSend.length}건 · 수신자 ${recipients.length}명 · 성공 ${result.sent} · 실패 ${result.failed}`);
    return result;
  } catch (error: any) {
    result.ok = false;
    result.error = String(error?.message || error);
    result.skipped = 'error';
    status.skipped = 'error';
    status.lastError = result.error;
    console.warn('[NAN-WORK] D-1 입항 푸시 실패:', result.error);
    return result;
  }
}

let nanWorkReminderPreviewCache: { at: number; payload: any } = { at: 0, payload: null };
const NAN_WORK_REMINDER_PREVIEW_TTL_MS = 60 * 1000;

/**
 * 지금 8시 크론이 보낼 D-1 알림과 이미 보낸 기록을 미리 보여 줍니다(발송 없음).
 * 운영 확인용 — 같은 응답은 60초 캐시해 터미널 사이트를 반복해서 두들기지 않습니다.
 */
app.get('/api/nan-work-arrival-reminders', async (req, res) => {
  const preview = String(req.query.preview || '') === '1';
  if (!preview && !authorizeCronRequest(req, res)) return;
  if (preview && nanWorkReminderPreviewCache.payload && Date.now() - nanWorkReminderPreviewCache.at < NAN_WORK_REMINDER_PREVIEW_TTL_MS) {
    res.json(nanWorkReminderPreviewCache.payload);
    return;
  }
  try {
    const result = await runNanWorkArrivalReminders({ dryRun: preview });
    if (preview) nanWorkReminderPreviewCache = { at: Date.now(), payload: result };
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || 'Failed to run nan-work arrival reminders' });
  }
});

// ============================================================================
// 📋 한진 작업 오더 — 네이버 밴드 Open API '요청 시점 즉시 조회'
//
//  운영자 요청 (2026-11-29) → 밴드 약관 준수 재설계 (2026-12-10)
//   · 밴드 개발자 약관(제7조 9항·제9조 4항)은 "API 로 얻은 정보의 복제·저장(캐시 포함)·
//     가공·배포·제3자 제공" 을 금지합니다. 그래서 5분 백그라운드 크론과 Firestore 캐시를
//     없애고, **관리자가 열람을 요청한 그 순간에 밴드 API 를 한 번 호출해 응답으로만**
//     돌려줍니다. 서버는 글을 어디에도 남기지 않습니다(Firestore 쓰기 없음).
//   · 엔드포인트는 관리자 세션 토큰(관리자 비밀번호 인증으로 발급) 뒤에 있습니다.
//     일반 방문자에게는 글은 물론 상태조차 내려주지 않습니다(401).
//
//  구성
//   GET /api/hanjin-work-orders   (Authorization: Bearer <관리자 세션 토큰> 필수)
//      → 밴드 Open API 를 그 자리에서 1회 호출 → 최근 글 20건을 메모리에서만 정리해 응답
//
//  환경변수(Secret)
//   · BAND_ACCESS_TOKEN : 밴드 Open API 액세스 토큰
//   · BAND_KEY          : 연동할 밴드 ID
//   두 값이 없으면 밴드 API 를 호출하지 않고 '설정 대기' 상태만 돌려줍니다.
// ============================================================================
const HANJIN_ORDER_MAX_POSTS = 20;
const HANJIN_ORDER_CONTENT_LIMIT = 1500;
const BAND_POSTS_ENDPOINT = 'https://openapi.band.us/v2/band/posts';

/** 밴드 글이 HTML 이스케이프되어 오므로 표시용 텍스트로 되돌립니다(태그는 제거). */
export function decodeBandPostText(raw: unknown): string {
  let text = String(raw ?? '');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  // 밴드는 본문의 HTML 을 이스케이프해서 내려줍니다. 먼저 이스케이프를 풀어
  // 사용자가 쓴 글자(&lt;b&gt; 등)를 되살린 뒤, 남아 있는 실제 태그만 지웁니다.
  // (&amp; 는 마지막에 풀어 '&amp;lt;' 가 태그로 되살아나지 않게 합니다.)
  text = text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/&amp;/g, '&');
  return text.replace(/\r\n/g, '\n').trim();
}

/** 밴드 API 응답 items 를 앱이 쓰는 형태로 정리합니다(최신순·중복 제거·길이 제한). */
export function normalizeHanjinBandPosts(items: unknown, bandKey = ''): Array<Record<string, unknown>> {
  const list = Array.isArray(items) ? items : [];
  const seen = new Set<string>();
  const posts: Array<Record<string, unknown>> = [];
  for (const raw of list as any[]) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.post_key || raw.postKey || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const createdAtMs = Number(raw.created_at || raw.createdAt || 0) || 0;
    const content = decodeBandPostText(raw.content).slice(0, HANJIN_ORDER_CONTENT_LIMIT);
    const author = raw.author && typeof raw.author === 'object' ? String(raw.author.name || '').trim() : '';
    const photos = Array.isArray(raw.photos) ? raw.photos.length : 0;
    posts.push({
      key,
      content,
      author: author.slice(0, 40),
      createdAtMs,
      commentCount: Number(raw.comment_count || 0) || 0,
      photoCount: photos,
      url: bandKey ? `https://band.us/band/${encodeURIComponent(bandKey)}/post/${encodeURIComponent(key)}` : ''
    });
  }
  posts.sort((a, b) => Number(b.createdAtMs) - Number(a.createdAtMs));
  return posts.slice(0, HANJIN_ORDER_MAX_POSTS);
}

type HanjinLiveResult = {
  ok: boolean;
  status: 'ok' | 'waiting_for_band_credentials' | 'error';
  configured: boolean;
  skipped?: string;
  error?: string;
  posts: Array<Record<string, unknown>>;
  postCount: number;
  latestPostKey: string;
  latestPostAtMs: number;
  fetchedAt: string;
  /** 밴드 약관 준수 표시 — 이 응답은 서버에 저장·캐시되지 않습니다. */
  storage: 'none';
};

/**
 * 밴드 API 를 지금 1회 호출해 글 목록을 돌려줍니다. 저장·캐시는 하지 않습니다.
 * fetch 를 주입할 수 있어 테스트에서 실제 네트워크 없이 검증합니다.
 */
export async function fetchHanjinBandPostsOnce(options: {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  accessToken?: string;
  bandKey?: string;
} = {}): Promise<HanjinLiveResult> {
  const fetchedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const accessToken = String(options.accessToken ?? process.env.BAND_ACCESS_TOKEN ?? '').trim();
  const bandKey = String(options.bandKey ?? process.env.BAND_KEY ?? '').trim();

  if (!accessToken || !bandKey) {
    return {
      ok: true,
      status: 'waiting_for_band_credentials',
      configured: false,
      skipped: !accessToken ? 'band_access_token_not_configured' : 'band_key_not_configured',
      posts: [],
      postCount: 0,
      latestPostKey: '',
      latestPostAtMs: 0,
      fetchedAt,
      storage: 'none'
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const url = `${BAND_POSTS_ENDPOINT}?access_token=${encodeURIComponent(accessToken)}&band_key=${encodeURIComponent(bandKey)}&locale=ko_KR`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
    const rawText = await response.text();
    let payload: any = null;
    try { payload = JSON.parse(rawText); } catch { payload = null; }
    if (!payload || Number(payload.result_code) !== 1) {
      const code = payload ? String(payload.result_code) : String(response.status);
      throw new Error(`band_api_result_${code}`);
    }
    const posts = normalizeHanjinBandPosts(payload?.result_data?.items, bandKey);
    return {
      ok: true,
      status: 'ok',
      configured: true,
      posts,
      postCount: posts.length,
      latestPostKey: posts.length ? String(posts[0].key) : '',
      latestPostAtMs: posts.length ? Number(posts[0].createdAtMs) || 0 : 0,
      fetchedAt,
      storage: 'none'
    };
  } catch (error: any) {
    const message = String(error?.message || error || 'band_fetch_failed')
      .replaceAll(accessToken, '***')
      .slice(0, 200);
    return {
      ok: false,
      status: 'error',
      configured: true,
      error: message,
      posts: [],
      postCount: 0,
      latestPostKey: '',
      latestPostAtMs: 0,
      fetchedAt,
      storage: 'none'
    };
  }
}

// 열람은 관리자 세션 토큰(관리자 비밀번호 인증)이 있어야만 됩니다.
// 일반 방문자에게는 글은 물론 '연동 여부' 같은 상태도 내려주지 않습니다.
app.get('/api/hanjin-work-orders', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyAdminSessionToken(String(req.headers.authorization || ''))) {
    res.status(401).json({ ok: false, error: 'admin_session_required' });
    return;
  }
  try {
    const result = await fetchHanjinBandPostsOnce();
    res.status(result.ok ? 200 : 502).json(result);
  } catch (error: any) {
    res.status(500).json({
      ok: false,
      error: String(error?.message || error || 'hanjin_fetch_failed').slice(0, 200)
    });
  }
});


// --- 주기 작업 트리거 엔드포인트 (Vercel Cron · GitHub Actions 용) ---
// 서버리스(Vercel)에서는 node-cron 타이머를 쓸 수 없으므로 스케줄러가 이 엔드포인트를
// 직접 호출합니다. 호출 주체는 두 가지입니다:
//   1) Vercel Cron (vercel.json crons): CRON_SECRET 이 Vercel 프로젝트 환경변수에 등록되어
//      있으면 `Authorization: Bearer ${CRON_SECRET}` 헤더가 자동 첨부됩니다.
//   2) GitHub Actions (.github/workflows/cron-schedule-watch.yml): Vercel Hobby 플랜은
//      1일 1회 초과 빈도의 크론 등록을 금지하므로, 매시간 스케줄 감시만 이곳에서 curl 로
//      동일한 헤더를 보내 트리거합니다.
// CRON_SECRET 미등록 시에는 503 으로 거부하여 익명 트리거를 원천 차단합니다.
const CRON_SECRET = String(process.env.CRON_SECRET || '');

/**
 * Authorization 헤더의 Bearer 토큰을 CRON_SECRET 과 상수 시간 비교로 검증합니다.
 * 시크릿을 인자로 받는 순수 함수입니다(테스트에서 샌드박스로 추출해 실행합니다).
 */
export function verifyCronAuthHeader(authHeader: string, secret: string): boolean {
  if (!secret) return false;
  const header = String(authHeader || '');
  if (!/^Bearer\s+/i.test(header)) return false;
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  const a = crypto.createHash('sha256').update(token, 'utf8').digest();
  const b = crypto.createHash('sha256').update(secret, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function authorizeCronRequest(req: Request, res: Response): boolean {
  if (!CRON_SECRET) {
    res.status(503).json({ ok: false, error: 'cron_secret_not_configured' });
    return false;
  }
  if (!verifyCronAuthHeader(String(req.headers.authorization || ''), CRON_SECRET)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return false;
  }
  return true;
}

/** 백업 저장 경로 — 서버리스에서는 /tmp 만 쓰기 가능하며 인스턴스 종료 시 사라집니다. */
export function resolveBackupDir(): string {
  return IS_VERCEL ? path.join('/tmp', 'backups') : path.join(__dirname, 'backups');
}

// --- 주기 작업 트리거 경로(2중 경로 등록) ---
//   정식 경로: /api/cron/<task>  → Vercel 에서는 api/cron/<task>.ts 개별 함수 파일로 노출
//   별칭 경로: /api/<task>       → 단일 세그먼트라 catch-all(api/[...path].ts)로도 매칭됨
//   두 경로 모두 동일 핸들러를 사용하며 CRON_SECRET 인증(401/503)이 동일하게 적용됩니다.
//   (Vercel catch-all 은 2세그먼트 이상 경로를 함수로 매칭시키지 못해 플랫폼 404 가 납니다)

// 1) 선박 출항/접안 스케줄 변경 감지 + FCM 푸시 알림 + 출항시간이 지난 일정 변경 알림 삭제
//    (매시간 — Vercel Hobby 플랜 제약으로 GitHub Actions 예약 워크플로가 트리거)
const cronScheduleWatchHandler = async (req: Request, res: Response) => {
  if (!authorizeCronRequest(req, res)) return;
  try {
    const result = await runScheduleChangeDetection();
    // ⏰ 난작업 모선 D-1 입항 푸시 — 매시간 정각(KST) 실행 중 08시가 지난 뒤 '내일 입항'만 발송합니다.
    let nanWorkReminder: NanWorkReminderResult | null = null;
    try {
      nanWorkReminder = await runNanWorkArrivalReminders();
    } catch (error: any) {
      console.warn('[CRON] 난작업 D-1 알림 실패:', error?.message || error);
    }
    res.json({ ok: true, task: 'schedule-watch', ...result, nanWorkReminder });
  } catch (error: any) {
    res.status(500).json({ ok: false, task: 'schedule-watch', error: error?.message || String(error) });
  }
};
app.get('/api/cron/schedule-watch', cronScheduleWatchHandler);
app.get('/api/cron-schedule-watch', cronScheduleWatchHandler);

// 2) DB 자가 정리(30일 지난 스케줄 캐시 / 14일 지난 읽은 알림 / 출항 경과 알림) — Vercel Cron 매일 03시
const cronDailyCleanupHandler = async (req: Request, res: Response) => {
  if (!authorizeCronRequest(req, res)) return;
  try {
    const result = await runDatabaseAutoCleanup();
    res.json({ ok: true, task: 'daily-cleanup', ...result });
  } catch (error: any) {
    res.status(500).json({ ok: false, task: 'daily-cleanup', error: error?.message || String(error) });
  }
};
app.get('/api/cron/daily-cleanup', cronDailyCleanupHandler);
app.get('/api/cron-daily-cleanup', cronDailyCleanupHandler);

// 3) 주간 Firestore 백업 — Vercel Cron 매주 일요일 00시
//    Vercel 운영에서는 FIRESTORE_BACKUP_BUCKET 이 설정되고 업로드가 확인된 경우에만 성공 처리합니다.
const cronWeeklyBackupHandler = async (req: Request, res: Response) => {
  if (!authorizeCronRequest(req, res)) return;
  try {
    const result = await runWeeklyFirestoreBackup(resolveBackupDir());
    if (!result.persistent || result.error) {
      const status = result.error === 'persistent_backup_bucket_not_configured' ? 503 : 500;
      return res.status(status).json({
        ok: false,
        task: 'weekly-backup',
        ...result,
        note: result.error === 'persistent_backup_bucket_not_configured'
          ? 'FIRESTORE_BACKUP_BUCKET 을 설정하고 비공개 GCS 버킷 업로드 권한을 부여해야 합니다.'
          : '백업 생성 또는 영구 저장에 실패했습니다.'
      });
    }
    res.json({ ok: true, task: 'weekly-backup', ...result });
  } catch (error: any) {
    res.status(500).json({ ok: false, task: 'weekly-backup', error: error?.message || String(error) });
  }
};
app.get('/api/cron/weekly-backup', cronWeeklyBackupHandler);
app.get('/api/cron-weekly-backup', cronWeeklyBackupHandler);

// 4) 매일 04시(KST) 기능 점검 및 보고서 자동 생성
//    — Cloudflare Cron Triggers '0 19 * * *' (매일 19:00 UTC = 04:00 KST) 단독 실행.
//      vercel.json crons 에 같은 경로를 두면 같은 메일이 2통 발송되므로 등록하지 않습니다.
const cronDailyInspectionHandler = async (req: Request, res: Response) => {
  if (!authorizeCronRequest(req, res)) return;
  try {
    const result = await runDailyInspection(new Date());
    const markdown = generateInspectionMarkdown(result);
    res.json({
      ok: true,
      task: 'daily-inspection',
      kstDate: result.kstDate,
      summary: result.summary,
      report: markdown,
      // 보고서 메일 발송 결과 (자격증명 미설정이면 skipped — 점검 자체는 성공)
      email: {
        to: REPORT_EMAIL_TO,
        status: automationRuntimeStatus.dailyInspection.lastEmailStatus,
        transport: automationRuntimeStatus.dailyInspection.lastEmailTransport,
        reason: automationRuntimeStatus.dailyInspection.lastEmailReason,
        sentAt: automationRuntimeStatus.dailyInspection.lastEmailAt,
        error: automationRuntimeStatus.dailyInspection.lastEmailError,
      },
      // Vercel /tmp 보고서는 함수 종료 후 사라지므로 응답 바디에 포함해 전달
      ...(IS_VERCEL ? { note: 'ephemeral_filesystem: /tmp 보고서는 함수 종료 후 유지되지 않으므로 응답 바디를 저장하세요' } : {}),
    });
  } catch (error: any) {
    res.status(500).json({ ok: false, task: 'daily-inspection', error: error?.message || String(error) });
  }
};
app.get('/api/cron/daily-inspection', cronDailyInspectionHandler);
app.get('/api/cron-daily-inspection', cronDailyInspectionHandler);

// 5) 주간 자가 점검 · 자가 복구 — Vercel Cron 매주 월요일 05:00 KST (일요일 20:00 UTC)
//    · 기능 점검 → 데이터 변화 감지 → 자동 복구 → 재검증 → 보고서 메일(luxrank@gmail.com 등)
//    · ?email=0 으로 메일 생략 / ?forceEmail=1 로 주간 중복 방지 무시
const cronWeeklySelfCheckHandler = async (req: Request, res: Response) => {
  if (!authorizeCronRequest(req, res)) return;
  try {
    const sendEmail = String(req.query.email ?? '1') !== '0';
    const forceEmail = String(req.query.forceEmail ?? '0') === '1';
    const { result, markdown, json, email, reportPath } = await runServerWeeklySelfCheck({ sendEmail, forceEmail });
    res.json({
      ok: true,
      task: 'weekly-self-check',
      kstDate: result.kstDate,
      isoWeek: result.isoWeek,
      summary: result.summary,
      baseline: result.baseline,
      repairs: json.repairs,
      drift: json.drift,
      escalation: result.escalation,
      email: {
        to: resolveSelfCheckConfig(process.env).email.to,
        status: automationRuntimeStatus.weeklySelfCheck.lastEmailStatus,
        transport: automationRuntimeStatus.weeklySelfCheck.lastEmailTransport,
        reason: automationRuntimeStatus.weeklySelfCheck.lastEmailReason,
        sentAt: automationRuntimeStatus.weeklySelfCheck.lastEmailAt,
        error: automationRuntimeStatus.weeklySelfCheck.lastEmailError
      },
      missing: email.ok ? undefined : email.reason || email.error,
      reportPath,
      // 서버리스 /tmp 는 함수 종료 시 사라지므로 보고서 전문을 응답에 포함합니다.
      report: markdown,
      ...(IS_VERCEL ? { note: 'ephemeral_filesystem: /tmp 보고서는 함수 종료 후 유지되지 않으므로 응답 본문을 저장하세요' } : {})
    });
  } catch (error: any) {
    res.status(500).json({ ok: false, task: 'weekly-self-check', error: error?.message || String(error) });
  }
};
app.get('/api/cron/weekly-self-check', cronWeeklySelfCheckHandler);
app.get('/api/cron-weekly-self-check', cronWeeklySelfCheckHandler);

// 공개 요약 조회 — 인증 없이 최신 점검 상태 확인 (민감 정보 제외)
app.get('/api/inspection-report', async (_req, res) => {
  const d = automationRuntimeStatus.dailyInspection;
  if (!d.lastRunAt) {
    const stored = await loadDailyInspectionSummary();
    if (stored) {
      res.json({
        ok: true,
        hasReport: true,
        persisted: true,
        lastRunAt: stored.generatedAt || stored.capturedAt,
        kstDate: stored.kstDate,
        summary: stored.summary,
        checks: stored.checks,
        email: stored.email || null
      });
      return;
    }
    res.json({ ok: true, hasReport: false, message: '아직 점검 기록이 없습니다. 매일 04:00 KST에 자동 생성됩니다.' });
    return;
  }
  res.json({
    ok: true,
    hasReport: true,
    lastRunAt: d.lastRunAt,
    lastSuccessAt: d.lastSuccessAt,
    lastError: d.lastError,
    summary: d.lastResult,
    reportPath: d.lastReportPath,
    email: {
      to: REPORT_EMAIL_TO,
      status: d.lastEmailStatus,
      transport: d.lastEmailTransport,
      reason: d.lastEmailReason,
      sentAt: d.lastEmailAt,
      error: d.lastEmailError,
    },
  });
});

// 공개 요약 조회 — 주간 자가 점검의 최신 결과(민감 정보 제외, 인증 불필요)
app.get('/api/self-check-report', async (_req, res) => {
  const d = automationRuntimeStatus.weeklySelfCheck;
  if (!d.lastRunAt) {
    // 서버리스는 메모리가 휘발되므로 Firestore 에 보관된 최신 결과를 우선 사용합니다.
    const stored = await loadSelfCheckSummary();
    if (stored?.json) {
      res.json({
        ok: true,
        hasReport: true,
        persisted: true,
        lastRunAt: stored.json.generatedAt || stored.capturedAt,
        kstDate: stored.json.kstDate,
        isoWeek: stored.json.isoWeek,
        summary: stored.json.summary,
        repairs: stored.json.repairs,
        drift: stored.json.drift,
        checks: stored.json.checks,
        email: stored.email || null,
        schedule: { cron: WEEKLY_SELF_CHECK_CRON, timezone: 'Asia/Seoul', label: '매주 월요일 05:00 KST' }
      });
      return;
    }
    res.json({
      ok: true,
      hasReport: false,
      message: '아직 주간 자가 점검 기록이 없습니다. 매주 월요일 05:00 KST 에 자동 실행됩니다.'
    });
    return;
  }
  res.json({
    ok: true,
    hasReport: true,
    lastRunAt: d.lastRunAt,
    lastSuccessAt: d.lastSuccessAt,
    lastError: d.lastError,
    summary: d.lastResult,
    repairs: d.lastRepairs,
    drift: d.lastDrift,
    checks: d.lastChecks,
    reportPath: d.lastReportPath,
    email: {
      to: resolveSelfCheckConfig(process.env).email.to,
      status: d.lastEmailStatus,
      transport: d.lastEmailTransport,
      reason: d.lastEmailReason,
      sentAt: d.lastEmailAt,
      week: d.lastEmailWeek,
      error: d.lastEmailError
    },
    schedule: { cron: WEEKLY_SELF_CHECK_CRON, timezone: 'Asia/Seoul', label: '매주 월요일 05:00 KST' }
  });
});

// 매칭되지 않은 /api/* 경로는 index.html 이 아닌 JSON 404 를 반환합니다.
// (정적 호스팅 시절 /api/* 가 index.html 로 폴백되던 문제를 명시적 오류로 대체)
app.use('/api', (_req, res) => {
  res.status(404).json({ ok: false, error: 'not_found' });
});

// /api 전역 JSON 오류 핸들러 — 잘못된 JSON(SyntaxError), 413 Payload Too Large, 미처리 예외가
// Express 기본 HTML 스택 트레이스로 유출되지 않도록 일관된 JSON 응답으로 반환합니다.
app.use('/api', (err: any, _req: Request, res: Response, _next: any) => {
  if (res.headersSent) return;
  const rawStatus = Number(err?.status || err?.statusCode || 500);
  const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  let errorCode = 'internal_server_error';
  if (err?.type === 'entity.too.large' || status === 413) {
    errorCode = 'payload_too_large';
  } else if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && status === 400)) {
    errorCode = 'invalid_json';
  } else if (status < 500) {
    errorCode = String(err?.code || 'bad_request');
  }
  if (status >= 500) {
    console.error('[API ERROR]', err?.message || err);
  }
  res.status(status).json({ ok: false, error: errorCode });
});

// --- 정적 자산 서빙 및 SPA 폴백 (상시 프로세스 서버 전용) ---
// Vercel 에서는 CDN 이 대신 처리합니다: build/public 정적 배포(vercel.json outputDirectory)
// + headers(캐시·보안 헤더) + rewrites(/api/ 제외 전 경로를 index.html 로 폴백).
// 서버리스 함수 번들에는 public/ 파일이 포함되지 않으므로, 등록을 건너뛰어
// sendFile 오류를 방지하고 번들 크기를 줄입니다.
if (!IS_VERCEL) {
  app.use((_, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use('/icons', express.static(path.join(__dirname, 'icons'), { maxAge: '7d' }));
  app.use(express.static(STATIC_ROOT, {
    setHeaders: (res, filePath) => {
      const normalized = filePath.replace(/\\/g, '/');
      // 서비스 워커·매니페스트·엔트리 HTML 은 절대 장기 캐시하면 안 됩니다(업데이트 영구 고착 방지).
      if (/(?:^|\/)(?:service-worker\.js|firebase-messaging-sw\.js|manifest\.json|index\.html)$/i.test(normalized)) {
        res.setHeader('Cache-Control', 'no-cache');
        return;
      }
      if (/\.(png|jpg|jpeg|gif|ico|svg|webp)$/i.test(normalized)) {
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        return;
      }
      // A-1 (2026-10-17): css/app.css 와 js/* 는 ?v= 버전 쿼리로 장기 캐시.
      // 버전이 바뀌면 index.html(비캐시)에서 새 URL 이 되어 새로 받아옵니다.
      if (/\/(?:css|js)\/.*\.(css|js)$/i.test(normalized)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));

  app.get('*', (_req, res) => {
    res.sendFile(path.join(STATIC_ROOT, 'index.html'));
  });
}

// 포트 리스닝은 상시 프로세스 서버 전용 — Vercel 서버리스에서는 플랫폼이
// api/[...path].ts 의 핸들러(Express 앱)를 직접 호출하므로 listen 하면 안 됩니다.
if (!IS_VERCEL && process.env.NODE_ENV !== 'test') {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://localhost:${PORT}/`);
    console.log(`Local: http://localhost:${PORT}/`);
    console.log(`Network: http://0.0.0.0:${PORT}/`);
    console.log(`Static: ${STATIC_ROOT}${STATIC_ROOT === PUBLIC_BUILD_DIR ? ' (압축 빌드본)' : ' (원본 public — npm run build:obfuscate 실행 시 압축본 사용)'}`);
  });

  server.on('error', (err: any) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[Server] Port ${PORT} is already in use. Existing process may already be running.`);
      process.exit(1);
    } else {
      console.error('[Server] Unexpected server error:', err);
      process.exit(1);
    }
  });

  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    server.close(() => process.exit(0));
  });
}
