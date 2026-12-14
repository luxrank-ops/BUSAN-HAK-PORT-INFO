import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { readAppJs, readAppHtml, extractFunction, extractDeclaration } from './app-source.mjs';

// A-1 (2026-10-17): 커뮤니티 검증 로직은 인라인 스크립트 → public/js/app.js 로 이동.
// 라이브 소스에서 필요한 함수·상태만 추출해 샌드박스에 실행합니다.
const appJs = readAppJs();
const communityCode = [
  extractDeclaration(appJs, 'COMMUNITY_BANNED_WORDS'),
  extractDeclaration(appJs, 'recentCommunitySubmissions'),
  extractDeclaration(appJs, 'COMMUNITY_FLOOD_WINDOW_MS'),
  extractFunction(appJs, 'normalizeModerationText'),
  extractFunction(appJs, 'inspectCommunityContent'),
  extractFunction(appJs, 'notifyAdminAutoBlind'),
  extractFunction(appJs, 'compressImageForUpload')
].filter(Boolean).join('\n');
for (const part of [
  'COMMUNITY_BANNED_WORDS', 'recentCommunitySubmissions', 'COMMUNITY_FLOOD_WINDOW_MS',
  'normalizeModerationText', 'inspectCommunityContent', 'notifyAdminAutoBlind', 'compressImageForUpload'
]) {
  if (!communityCode.includes(part)) throw new Error(`커뮤니티 검증 코드 추출 실패: ${part}`);
}

const notificationsCode = fs.readFileSync(new URL('../public/js/notifications.js', import.meta.url), 'utf8');
const notificationsCss = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
const firestoreIndexes = JSON.parse(fs.readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8'));
const serverCode = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');

function createCommunitySandbox() {
  const addedNotifications = [];
  const sandbox = {
    console,
    Date,
    Math,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    Promise,
    setTimeout,
    clearTimeout,
    alert: () => {},
    confirm: () => true,
    showToast: () => {},
    firebase: {
      firestore: {
        FieldValue: {
          serverTimestamp: () => 'SERVER_TIMESTAMP'
        }
      }
    },
    db: {
      collection: (name) => ({
        add: async (doc) => {
          if (name === 'notifications') addedNotifications.push(doc);
          return { id: 'mock-id' };
        }
      })
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(communityCode, sandbox, { filename: 'public/js/community.js' });
  return { sandbox, addedNotifications };
}

test('출항·접안 시각의 모든 변경은 알림 대상이며 알림은 모든 사용자에게 전파된다', () => {
  assert.doesNotMatch(serverCode, /\/\/\s*@ts-nocheck/, 'server.ts에 @ts-nocheck가 없어야 합니다');
  assert.match(serverCode, /import\s+'dotenv\/config'/, '.env 자동 로드가 포함되어야 합니다');
  assert.match(serverCode, /SCHEDULE_DIFF_THRESHOLD_MINUTES\s*=\s*Number\(process\.env\.SCHEDULE_DIFF_THRESHOLD_MINUTES\)\s*\|\|\s*60/);
  assert.match(serverCode, /export\s+function\s+calculateScheduleDiffMinutes/);
  assert.match(serverCode, /export\s+function\s+isScheduleShiftedByAtLeastOneHour/);
  assert.match(serverCode, /export\s+function\s+hasDepartureTimeChanged/);
  assert.match(serverCode, /hasDepartureTimeChanged\(oldAtd, newAtd\)/, '출항 시각은 1시간 미만 변경도 감지해야 합니다');
  assert.match(serverCode, /hasDepartureTimeChanged\(oldEtb, newEtb\)/, '접안 시각도 임계값 없이 실제 변경을 감지해야 합니다');
  const watcherSource = serverCode.match(/export async function runScheduleChangeDetection[\s\S]*?^\/\/ --- 2순위/m)?.[0] || '';
  assert.match(watcherSource, /collection\('user_profiles'\)\.get\(\)/, '일정 변경 알림은 모든 등록 사용자에게 발송해야 합니다');
  assert.doesNotMatch(watcherSource, /collection\('work_logs'\)|savedShipName|targetShipName/, '근무일지에 기반한 개인별 수신자 선별을 하지 않아야 합니다');
  assert.match(watcherSource, /eventSignature/, '중복 알림은 변경 내용이 같은 이벤트에 한정해 억제해야 합니다');
  assert.match(serverCode, /field: 'BERTH_NO'/, '선석 변경도 스케줄 변경으로 분류해야 합니다');
  assert.match(serverCode, /classifyVesselStatus\(v\.STATUS\)/, '취소·운항중단 상태를 감지해야 합니다');
  assert.match(serverCode, /sched_\$\{dedupeId\}/, '선박별 반복 수정은 안정적인 알림 문서 ID로 억제해야 합니다');
  assert.match(serverCode, /app\.get\('\/api\/config'/);

  // 스케줄 시간 차이 계산 검증을 위해 순수 함수 추출 실행
  const fnSandbox = { Date, Math, Number, String };
  vm.createContext(fnSandbox);
  const normalizeMatch = serverCode.match(/export function normalizeDateTimeStr[\s\S]*?^}/m);
  const departureChangedMatch = serverCode.match(/export function hasDepartureTimeChanged[\s\S]*?^}/m);
  const parseMatch = serverCode.match(/export function parseScheduleTimeMs[\s\S]*?^}/m);
  const diffMatch = serverCode.match(/export function calculateScheduleDiffMinutes[\s\S]*?^}/m);
  const shiftMatch = serverCode.match(/export function isScheduleShiftedByAtLeastOneHour[\s\S]*?^}/m);
  assert.ok(normalizeMatch && departureChangedMatch && parseMatch && diffMatch && shiftMatch, '스케줄 비교 함수가 모두 존재해야 합니다');

  const runnable = [
    'const SCHEDULE_DIFF_THRESHOLD_MINUTES = 60;',
    normalizeMatch[0].replace(/^export\s+/, '').replace(/:\s*any/g, '').replace(/:\s*string/g, ''),
    departureChangedMatch[0]
      .replace(/^export\s+/, '')
      .replace(/oldTime:\s*any,\s*newTime:\s*any/, 'oldTime, newTime')
      .replace(/:\s*boolean/g, ''),
    parseMatch[0].replace(/^export\s+/, '').replace(/:\s*any/g, '').replace(/:\s*number\s*\|\s*null/g, ''),
    diffMatch[0].replace(/^export\s+/, '').replace(/:\s*any/g, '').replace(/:\s*number\s*\|\s*null/g, ''),
    shiftMatch[0]
      .replace(/^export\s+/, '')
      .replace(/oldTime:\s*any,\s*newTime:\s*any,\s*thresholdMinutes:\s*number\s*=\s*SCHEDULE_DIFF_THRESHOLD_MINUTES/, 'oldTime, newTime, thresholdMinutes = SCHEDULE_DIFF_THRESHOLD_MINUTES')
      .replace(/:\s*boolean/g, '')
  ].join('\n');
  vm.runInContext(runnable, fnSandbox);

  assert.equal(fnSandbox.calculateScheduleDiffMinutes('2026-10-13 14:00', '2026-10-13 14:30'), 30);
  assert.equal(fnSandbox.hasDepartureTimeChanged('2026-10-13 14:00', '2026-10-13 14:01'), true, '1분 변경도 출항 알림 대상');
  assert.equal(fnSandbox.hasDepartureTimeChanged('2026-10-13 14:00', '2026-10-13 14:00'), false, '시각이 같으면 중복 알림하지 않음');
  assert.equal(fnSandbox.hasDepartureTimeChanged('', '2026-10-13 14:01'), false, '이전 기준이 없으면 신규 스케줄 알림하지 않음');
  assert.equal(fnSandbox.isScheduleShiftedByAtLeastOneHour('2026-10-13 14:00', '2026-10-13 14:30'), false);
  assert.equal(fnSandbox.calculateScheduleDiffMinutes('2026-10-13 14:00', '2026-10-13 15:00'), 60);
  assert.equal(fnSandbox.isScheduleShiftedByAtLeastOneHour('2026-10-13 14:00', '2026-10-13 15:00'), true);
  assert.equal(fnSandbox.calculateScheduleDiffMinutes('2026-10-13 14:00', '2026-10-13 12:30'), -90);
  assert.equal(fnSandbox.isScheduleShiftedByAtLeastOneHour('2026-10-13 14:00', '2026-10-13 12:30'), true);
});

test('선박 알림 분류기는 시각·선석 변경과 명시적인 취소·중단 상태를 구분한다', async () => {
  const names = [
    'normalizeDateTimeStr', 'parseScheduleTimeMs', 'calculateScheduleDiffMinutes',
    'isScheduleShiftedByAtLeastOneHour', 'hasDepartureTimeChanged', 'shouldInferVesselCancellation',
    'classifyVesselStatus', 'detectVesselScheduleChanges'
  ];
  const chunks = names.map((name) => {
    const match = serverCode.match(new RegExp(`export function ${name}[\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} 함수가 존재해야 합니다`);
    return match[0];
  });
  const transformed = await esbuild.transform(`const SCHEDULE_DIFF_THRESHOLD_MINUTES = 60;\n${chunks.join('\n')}`, { loader: 'ts', format: 'cjs' });
  const sandbox = { exports: {}, module: { exports: {} }, Date, Math, Number, String };
  vm.createContext(sandbox);
  vm.runInContext(transformed.code, sandbox);
  const f = sandbox.module.exports;
  assert.deepEqual(JSON.parse(JSON.stringify(f.detectVesselScheduleChanges(
    { ATD: '2026-10-13 14:00', ETB: '2026-10-13 10:00', BERTH_NO: 'A-1' },
    { ATD: '2026-10-13 14:01', ETB: '2026-10-13 11:00', BERTH_NO: 'B-2' }
  ).map(({ field }) => field))), ['ATD', 'ETB', 'BERTH_NO']);
  assert.deepEqual(JSON.parse(JSON.stringify(f.detectVesselScheduleChanges(
    { ATD: '2026-10-13 14:00', ETB: '2026-10-13 10:00', BERTH_NO: 'A-1' },
    { ATD: '2026-10-13 14:00', ETB: '2026-10-13 10:30', BERTH_NO: 'a-1' }
  ).map(({ field }) => field))), ['ETB'], '접안 30분 변경도 전체 사용자 알림 대상');
  assert.deepEqual(JSON.parse(JSON.stringify(f.detectVesselScheduleChanges(
    { ATD: '2026-10-13 14:00', ETB: '2026-10-13 10:00', BERTH_NO: 'A-1' },
    { ATD: '2026-10-13 14:00', ETB: '2026-10-13 10:00', BERTH_NO: 'a-1' }
  ))), [], '시간 표기와 대소문자만 다른 값은 변경으로 오인하지 않음');
  assert.equal(f.shouldInferVesselCancellation(1, 1_000, 1_000 + 30 * 60 * 1000), true);
  assert.equal(f.shouldInferVesselCancellation(1, 1_000, 1_000 + 5 * 60 * 1000), false, '한 번의 짧은 누락만으로 취소 처리하지 않음');
  assert.equal(f.shouldInferVesselCancellation(0, 1_000, 1_000 + 60 * 60 * 1000), false);
  assert.equal(f.classifyVesselStatus('CANCELLED'), 'CANCELLED');
  assert.equal(f.classifyVesselStatus('운항 중단'), 'SUSPENDED');
  assert.equal(f.classifyVesselStatus('정상'), '');
});

test('읽지 않은 알림이 없으면 CSS가 hidden 배지를 실제 화면에서 감춘다', () => {
  assert.match(notificationsCss, /\.noti-badge\[hidden\]\s*\{\s*display:\s*none\s*!important;/,
    '배지 자체가 inline-flex 이므로 hidden 상태의 display:none 규칙이 필요합니다');
});

test('좁은 화면(≤380px)에서도 미확인 배지가 종 버튼 위에 붙어 보인다', () => {
  const narrow = notificationsCss.match(/@media \(max-width: 380px\) \{([\s\S]*?)\n    \}/);
  assert.ok(narrow, '380px 이하 헤더 레이아웃 미디어 쿼리가 있어야 합니다');
  assert.match(narrow[1], /\.noti-toggle\s*\{\s*position:\s*relative;/,
    '종 버튼이 static 이면 absolute 배지가 헤더 모서리(화면 밖)로 밀려나므로 relative 기준점이 필요합니다');
});

test('알림 창을 처음 열 때 이미 받은 미확인 알림 목록과 배지 개수를 바로 그린다', async () => {
  const makeClassList = () => {
    const values = new Set();
    return {
      add: (...n) => n.forEach((x) => values.add(x)),
      remove: (...n) => n.forEach((x) => values.delete(x)),
      contains: (x) => values.has(x),
      toggle: (x, force) => { const on = force === undefined ? !values.has(x) : Boolean(force); if (on) values.add(x); else values.delete(x); return on; }
    };
  };
  const elements = {
    notiToggle: { setAttribute() {} },
    notiBadge: { classList: makeClassList(), hidden: true, textContent: '0' }
  };
  const createdElement = () => {
    const el = { classList: makeClassList(), setAttribute() {}, _html: '' };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html; },
      set(value) {
        el._html = value;
        // 패널 템플릿이 들어오면 내부 요소를 id 로 찾을 수 있게 등록합니다.
        if (/id="notiList"/.test(value)) {
          elements.notiList = { innerHTML: '' };
          elements.notiPanelUnread = { textContent: '' };
        }
      }
    });
    return el;
  };
  let snapshotListener = null;
  const query = {
    where: () => query, orderBy: () => query, limit: () => query,
    onSnapshot: (listener) => { snapshotListener = listener; return () => {}; },
    get: async () => ({ empty: true })
  };
  const sandbox = {
    console, Date, String, Set, Promise, Math, Number,
    currentWorkerId: '작업자B',
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: () => createdElement(),
      body: { appendChild: (el) => { elements.notiPanel = el; } }
    },
    firebase: { firestore: { FieldValue: { serverTimestamp: () => 'TS' } } },
    db: { collection: () => query, batch: () => ({ update() {}, commit: async () => {} }) }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });
  await sandbox.initNotifications('작업자B');

  // 최신 1건만 미확인, 나머지 2건은 이미 읽음
  const docs = [1, 2, 3].map((n) => ({ id: `n${n}`, data: () => ({ title: `알림${n}`, body: '본문', read: n !== 1, type: 'SCHEDULE_CHANGE', createdAtMs: Date.now() - n }) }));
  snapshotListener({ forEach: (fn) => docs.forEach(fn), docChanges: () => [] });
  assert.equal(elements.notiBadge.hidden, false, '알림이 있으면 종 배지가 보여야 합니다');
  assert.equal(elements.notiBadge.textContent, '3', '종 배지는 알림 센터의 전체 알림 수(읽음 포함)를 표시');
  assert.equal(elements.notiBadge.classList.contains('has-unread'), true, '안 읽은 알림이 있으면 빨간 강조');
  assert.equal(elements.notiList, undefined, '패널은 아직 만들어지지 않은 상태');

  sandbox.openNotificationPanel({ markRead: false });
  assert.match(elements.notiList.innerHTML, /알림1/, '창을 처음 열어도 기존 알림이 바로 보여야 합니다');
  assert.match(elements.notiList.innerHTML, /is-unread/);
  assert.equal(elements.notiPanelUnread.textContent, '알림 3개 · 새 알림 1개');
  assert.equal(elements.notiBadge.textContent, '3');
});

test('모두 읽은 알림만 남아 있어도 종에 알림 개수가 회색 숫자로 계속 보이고, 알림이 없을 때만 숨긴다', async () => {
  const makeClassList = () => {
    const values = new Set();
    return {
      add: (...n) => n.forEach((x) => values.add(x)),
      remove: (...n) => n.forEach((x) => values.delete(x)),
      contains: (x) => values.has(x),
      toggle: (x, force) => { const on = force === undefined ? !values.has(x) : Boolean(force); if (on) values.add(x); else values.delete(x); return on; }
    };
  };
  const titles = [];
  const elements = {
    notiToggle: { setAttribute: (name, value) => { if (name === 'title') titles.push(value); } },
    notiList: { innerHTML: '' },
    notiPanelUnread: { textContent: '' },
    notiBadge: { classList: makeClassList(), hidden: true, textContent: '0' }
  };
  let snapshotListener = null;
  const query = {
    where: () => query, orderBy: () => query, limit: () => query,
    onSnapshot: (listener) => { snapshotListener = listener; return () => {}; }
  };
  const sandbox = {
    console, Date, String, Set, Promise,
    document: { getElementById: (id) => elements[id] || null },
    db: { collection: () => query }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });
  await sandbox.initNotifications('작업자C');

  const readDocs = [1, 2].map((n) => ({ id: `r${n}`, data: () => ({ title: `읽은 알림${n}`, body: '본문', read: true, createdAtMs: 1000 - n }) }));
  snapshotListener({ forEach: (fn) => readDocs.forEach(fn), docChanges: () => [] });
  assert.equal(elements.notiBadge.hidden, false, '읽은 알림만 있어도 배지는 보여야 합니다');
  assert.equal(elements.notiBadge.textContent, '2');
  assert.equal(elements.notiBadge.classList.contains('is-read'), true, '모두 읽었으면 회색(is-read)');
  assert.equal(elements.notiBadge.classList.contains('has-unread'), false);
  assert.equal(elements.notiPanelUnread.textContent, '알림 2개 · 모두 확인함');
  assert.match(titles.at(-1), /알림 2개/);

  snapshotListener({ forEach: () => {}, docChanges: () => [] });
  assert.equal(elements.notiBadge.hidden, true, '알림이 하나도 없을 때만 배지를 숨깁니다');
  assert.equal(elements.notiBadge.classList.contains('is-read'), false);
});

test('모두 읽은 상태의 회색 배지 스타일이 있다', () => {
  assert.match(notificationsCss, /\.noti-badge\.is-read\s*\{[^}]*background:/);
});

test('1순위 & 2순위: notifications.js가 문법 오류 없이 동작하며 읽음 처리 시 readAt 타임스탬프를 기록한다', async () => {
  const updatedDocs = [];
  const sandbox = {
    console,
    Date,
    String,
    currentWorkerId: '작업자A',
    firebase: {
      firestore: {
        FieldValue: {
          serverTimestamp: () => 'READ_AT_TIMESTAMP'
        }
      }
    },
    db: {
      batch: () => ({
        update: (ref, data) => updatedDocs.push({ ref, data }),
        commit: async () => {}
      }),
      collection: () => ({
        where: () => ({
          where: () => ({
            get: async () => ({
              empty: false,
              forEach: (cb) => cb({ ref: 'noti-doc-1' })
            })
          })
        })
      })
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });

  sandbox.markAllNotisAsRead();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(updatedDocs.length, 1);
  assert.equal(updatedDocs[0].data.read, true);
  assert.equal(updatedDocs[0].data.readAt, 'READ_AT_TIMESTAMP');
});

test('알림 센터는 별도 FCM 워커를 등록해 토큰과 연결하고, 로그인 직후 구독을 시작한다', async () => {
  const registrations = [];
  const tokenOptions = [];
  const savedProfiles = [];
  const messaging = {
    getToken: async (options) => {
      tokenOptions.push(options);
      return 'fcm-token-123';
    },
    onMessage() {},
    onTokenRefresh() {}
  };
  const sandbox = {
    console,
    Date,
    String,
    Promise,
    window: { Notification: true },
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    navigator: {
      serviceWorker: {
        getRegistration: async () => null,
        register: async (url, options) => {
          const registration = { url, scope: options.scope };
          registrations.push(registration);
          return registration;
        }
      }
    },
    ensureFirebaseMessagingLoaded: async () => true,
    fetch: async () => ({
      ok: true,
      headers: { get: () => 'application/json; charset=utf-8' },
      json: async () => ({ vapidKey: 'public-vapid-key' })
    }),
    firebase: {
      messaging: () => messaging,
      firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' } }
    },
    db: {
      collection: () => ({
        doc: () => ({
          set: async (value) => { savedProfiles.push(value); }
        })
      })
    },
    showToast() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });

  assert.equal(await sandbox.initMessagingPush('작업자A'), true);
  assert.deepEqual(registrations, [{ url: '/firebase-messaging-sw.js', scope: '/firebase-cloud-messaging-push-scope' }]);
  assert.equal(tokenOptions[0].vapidKey, 'public-vapid-key');
  assert.equal(tokenOptions[0].serviceWorkerRegistration, registrations[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(savedProfiles)), [{ fcmToken: 'fcm-token-123', updatedAt: 'SERVER_TIMESTAMP' }]);

  const loginCode = extractFunction(appJs, 'confirmLoginAndSave');
  assert.match(loginCode, /loginSuccess\(nick\)/, '새 로그인도 즉시 initNotifications 경로를 타야 합니다');
  assert.match(appJs, /typeof stopNotifications === 'function'\) stopNotifications\(\)/, '로그아웃 시 이전 사용자 알림 구독을 해제해야 합니다');
});

test('새 Firestore 알림은 초기 목록과 구분해 알림 창을 자동으로 띄운다', async () => {
  const classes = () => {
    const values = new Set();
    return {
      add: (...names) => names.forEach((name) => values.add(name)),
      remove: (...names) => names.forEach((name) => values.delete(name)),
      contains: (name) => values.has(name),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !values.has(name) : Boolean(force);
        if (shouldAdd) values.add(name); else values.delete(name);
        return shouldAdd;
      }
    };
  };
  const elements = {
    notiPanel: { classList: classes() },
    notiToggle: { setAttribute() {} },
    notiList: { innerHTML: '' },
    notiBadge: { classList: classes(), hidden: true, textContent: '' },
    notiPanelUnread: { textContent: '' }
  };
  let snapshotListener = null;
  let readQueryCount = 0;
  const query = {
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    onSnapshot: (listener) => {
      snapshotListener = listener;
      return () => { snapshotListener = null; };
    },
    get: async () => {
      readQueryCount += 1;
      return { empty: true };
    }
  };
  const toasts = [];
  const sandbox = {
    console,
    Date,
    String,
    Set,
    Promise,
    currentWorkerId: '작업자A',
    document: { getElementById: (id) => elements[id] || null },
    showToast: (message) => toasts.push(message),
    firebase: { firestore: { FieldValue: { serverTimestamp: () => 'READ_AT_TIMESTAMP' } } },
    db: {
      collection: () => query,
      batch: () => ({ update() {}, commit: async () => {} })
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });
  sandbox.initNotifications('작업자A');

  const oldDoc = { id: 'old-noti', data: () => ({ title: '기존 알림', body: '처음 목록', read: false, type: 'SCHEDULE_CHANGE', createdAtMs: Date.now() - 5_000 }) };
  snapshotListener({ empty: false, forEach: (fn) => fn(oldDoc), docChanges: () => [{ type: 'added', doc: oldDoc }] });
  assert.equal(elements.notiPanel.classList.contains('is-open'), false, '로그인 직후의 기존 알림은 창을 강제로 열지 않아야 합니다');
  assert.equal(toasts.length, 0);

  const newDoc = { id: 'new-noti', data: () => ({ title: '출항 시간 변경', body: '선박 출항 시각이 변경되었습니다.', read: false, type: 'SCHEDULE_CHANGE', createdAtMs: Date.now() }) };
  snapshotListener({ empty: false, forEach: (fn) => fn(newDoc), docChanges: () => [{ type: 'added', doc: newDoc }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.notiPanel.classList.contains('is-open'), true);
  assert.match(elements.notiList.innerHTML, /출항 시간 변경/);
  assert.match(elements.notiList.innerHTML, /선박 일정 변경/);
  assert.match(toasts[0], /출항 시간 변경/);
  assert.equal(elements.notiBadge.textContent, '1', '새 알림이 자동 표시되어도 미확인 배지는 실제 개수를 유지해야 합니다');
  assert.equal(elements.notiBadge.hidden, false);
  assert.equal(readQueryCount, 0, '알림 수신만으로 읽음 처리 쿼리를 실행하면 안 됩니다');
});

test('알림 센터의 userId + createdAt 실시간 조회용 Firestore 복합 색인이 선언되어 있다', () => {
  const notificationIndex = firestoreIndexes.indexes.find((index) => index.collectionGroup === 'notifications');
  assert.deepEqual(notificationIndex, {
    collectionGroup: 'notifications',
    queryScope: 'COLLECTION',
    fields: [
      { fieldPath: 'userId', order: 'ASCENDING' },
      { fieldPath: 'createdAt', order: 'DESCENDING' }
    ]
  });
});

test('알림 복합 색인이 아직 없으면 사용자별 대체 실시간 조회로 전환하고 최신 20건을 화면에서 정렬한다', async () => {
  const classes = () => {
    const values = new Set();
    return {
      add: (...names) => names.forEach((name) => values.add(name)),
      remove: (...names) => names.forEach((name) => values.delete(name)),
      contains: (name) => values.has(name),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !values.has(name) : Boolean(force);
        if (shouldAdd) values.add(name); else values.delete(name);
        return shouldAdd;
      }
    };
  };
  const elements = {
    notiList: { innerHTML: '' },
    notiBadge: { classList: classes(), hidden: true, textContent: '' },
    notiPanelUnread: { textContent: '' }
  };
  let primaryErrorListener = null;
  let fallbackSnapshotListener = null;
  let queryBuildCount = 0;
  let authCalls = 0;
  const primaryQuery = {
    where: () => primaryQuery,
    orderBy: () => primaryQuery,
    limit: () => primaryQuery,
    onSnapshot: (_snapshotListener, errorListener) => {
      primaryErrorListener = errorListener;
      return () => {};
    }
  };
  const fallbackQuery = {
    where: () => fallbackQuery,
    onSnapshot: (snapshotListener) => {
      fallbackSnapshotListener = snapshotListener;
      return () => {};
    }
  };
  const toasts = [];
  const sandbox = {
    console: { warn() {} },
    Date,
    String,
    Number,
    Set,
    Promise,
    document: { getElementById: (id) => elements[id] || null },
    ensureAnonymousAuth: async () => {
      authCalls += 1;
      return { uid: 'anonymous-user' };
    },
    showToast: (message) => toasts.push(message),
    db: {
      collection: () => (++queryBuildCount === 1 ? primaryQuery : fallbackQuery)
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });

  await sandbox.initNotifications('작업자A');
  assert.equal(authCalls, 1, '실시간 구독은 Firebase 인증 준비 뒤에 시작해야 합니다');
  assert.equal(typeof primaryErrorListener, 'function');

  primaryErrorListener({ code: 'failed-precondition', message: 'The query requires an index.' });
  assert.equal(typeof fallbackSnapshotListener, 'function', '색인 오류 뒤 단일 userId 조건으로 즉시 다시 구독해야 합니다');

  const olderDoc = { id: 'old-noti', data: () => ({ title: '이전 알림', body: '먼저 생성됨', read: true, createdAtMs: 100 }) };
  const newerDoc = { id: 'new-noti', data: () => ({ title: '새 알림', body: '나중 생성됨', read: false, createdAtMs: 200 }) };
  fallbackSnapshotListener({
    forEach: (fn) => [olderDoc, newerDoc].forEach(fn),
    docChanges: () => [{ type: 'added', doc: olderDoc }, { type: 'added', doc: newerDoc }]
  });

  assert.ok(elements.notiList.innerHTML.indexOf('새 알림') < elements.notiList.innerHTML.indexOf('이전 알림'),
    '대체 조회 결과도 화면에서는 최신순이어야 합니다');
  assert.equal(elements.notiBadge.textContent, '2', '배지는 읽음 포함 전체 알림 수');
  assert.equal(toasts.length, 0, '색인 오류 자체로 연결 실패 토스트를 보여서는 안 됩니다');
});

test('2순위: DB 자가 정리(30일 스케줄 캐시 / 14일 읽은 알림 TTL) 및 주간 정기 백업 크론이 설정되어 있다', () => {
  assert.match(serverCode, /SCHEDULE_CACHE_TTL_DAYS\s*=\s*30/);
  assert.match(serverCode, /READ_NOTIFICATION_TTL_DAYS\s*=\s*14/);
  assert.match(serverCode, /BACKUP_COLLECTIONS\s*=\s*\['work_logs',\s*'ships',\s*'posts'\]/);
  assert.match(serverCode, /cron\.schedule\('0 3 \* \* \*'/);
  assert.match(serverCode, /cron\.schedule\('0 0 \* \* 0'/);
  assert.match(serverCode, /export\s+async\s+function\s+runDatabaseAutoCleanup/);
  assert.match(serverCode, /export\s+async\s+function\s+runWeeklyFirestoreBackup/);
});

test('3순위: 커뮤니티 금칙어·욕설 및 도배 패턴을 자동 감지하여 블라인드(hidden: true) 및 관리자 알림을 생성한다', () => {
  const { sandbox, addedNotifications } = createCommunitySandbox();

  // 1) 정상 게시글은 통과
  const normalRes = sandbox.inspectCommunityContent({
    title: '신항 2부두 오늘 작업 수월합니다',
    text: '바람이 조금 불지만 야드 상태 양호합니다.',
    author: '부산항 도선사',
    category: '왁자지껄 게시판',
    nowMs: 1000
  });
  assert.equal(normalRes.hidden, false);
  assert.equal(normalRes.reason, null);

  // 2) 금칙어/욕설(특수문자 우회 포함) 감지
  const profanityRes = sandbox.inspectCommunityContent({
    title: '테스트',
    text: '야 이 시.발 진짜 너무하네',
    author: '익명',
    category: '왁자지껄 게시판',
    nowMs: 2000
  });
  assert.equal(profanityRes.hidden, true);
  assert.match(profanityRes.reason, /금칙어/);

  // 3) 단시간 동일 내용 반복 등록(도배) 감지
  const firstPost = sandbox.inspectCommunityContent({
    title: '동일 도배 테스트',
    text: '같은 내용을 연속으로 올립니다',
    author: '도배러',
    category: '게시판 댓글',
    nowMs: 10_000
  });
  assert.equal(firstPost.hidden, false);

  const duplicatePost = sandbox.inspectCommunityContent({
    title: '동일 도배 테스트',
    text: '같은 내용을 연속으로 올립니다',
    author: '도배러',
    category: '게시판 댓글',
    nowMs: 20_000
  });
  assert.equal(duplicatePost.hidden, true);
  assert.equal(duplicatePost.matchedTerm, 'DUPLICATE_FLOOD');

  // 4) 관리자 알림 발송 확인
  sandbox.notifyAdminAutoBlind({
    category: '왁자지껄 게시판',
    author: '익명',
    title: '문제 게시글',
    reason: profanityRes.reason
  });
  assert.equal(addedNotifications.length, 1);
  assert.equal(addedNotifications[0].userId, 'ADMIN');
  assert.equal(addedNotifications[0].type, 'AUTO_BLIND');
});

test('3순위: 고화질 이미지 업로드 전 자동 압축 함수(compressImageForUpload)가 소형 파일은 통과시키고 대형 이미지는 리사이징한다', async () => {
  const { sandbox } = createCommunitySandbox();

  // 1) 900KB 이하 이미지는 재압축 없이 즉시 원본 반환
  const smallFile = { name: 'small.jpg', type: 'image/jpeg', size: 300 * 1024 };
  const outSmall = await sandbox.compressImageForUpload(smallFile);
  assert.equal(outSmall, smallFile);

  // 2) 이미지가 아닌 일반 파일(PDF 등)은 즉시 원본 반환
  const pdfFile = { name: 'manual.pdf', type: 'application/pdf', size: 5 * 1024 * 1024 };
  const outPdf = await sandbox.compressImageForUpload(pdfFile);
  assert.equal(outPdf, pdfFile);
});

test('4순위: 서버 헬스체크(/api/health) 및 터미널 장애 시 Stale-While-Revalidate 자가 격리가 구성되어 있다', () => {
  assert.match(serverCode, /app\.get\('\/api\/health'/);
  assert.match(serverCode, /export\s+async\s+function\s+fetchTerminalScheduleVesselsWithMeta/);
  assert.match(serverCode, /cacheSource:\s*'stale-memory'/);
  assert.match(serverCode, /cacheSource:\s*'firestore-cache'/);
  assert.match(serverCode, /failures\s*>=\s*2\s*\?\s*'isolated'\s*:\s*'degraded'/);
});

test('PNC 점검 1: SUPPORTED_TERMINALS에 pnc가 포함되고 Info.pnc·ShipVslStatus.pnc HTML 파서 및 검색 폼 추출기가 정확히 동작한다', () => {
  assert.match(serverCode, /SUPPORTED_TERMINALS\s*=\s*\[[^\]]*'pnc'[^\]]*\]/);

  const stripTagsMatch = serverCode.match(/function stripTags[\s\S]*?^}/m);
  const normalizeMatch = serverCode.match(/export function normalizeDateTimeStr[\s\S]*?^}/m);
  const pncBlockMatch = serverCode.match(
    /function decodeBasicEntities[\s\S]*?export function mergePncScheduleAndWorkStatus[\s\S]*?^}/m
  );
  assert.ok(stripTagsMatch && normalizeMatch && pncBlockMatch, 'PNC 파서 함수 블록이 존재해야 합니다');

  const tsSnippet = [stripTagsMatch[0], normalizeMatch[0], pncBlockMatch[0]].join('\n');
  const compiled = esbuild.transformSync(tsSnippet, { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  const ctx = vm.createContext({ module: mod, exports: mod.exports, URL, URLSearchParams, String, Number, Array, Map, RegExp });
  vm.runInContext(compiled, ctx, { filename: 'pnc-parser.cjs' });

  const {
    parsePncScheduleHtml,
    parsePncWorkStatusHtml,
    extractPncSearchFormRequest,
    mergePncScheduleAndWorkStatus
  } = mod.exports;

  const sampleInfoHtml = `
    <form method="post" action="/info/CMS/Ship/Info.pnc?mCode=MN014">
      <input type="hidden" name="mCode" value="MN014">
      <input type="text" name="sDate" value="2026-10-21"> ~
      <input type="text" name="eDate" value="2026-10-30">
      <select name="route"><option value="" selected>ROUTE</option></select>
      <select name="oper"><option value="">OPER</option></select>
      <input type="radio" name="gubun" value="ETB" checked>
      <input type="radio" name="pageUnit" value="100" checked>
      <input type="radio" name="pageUnit" value="500">
      <input type="radio" name="pageUnit" value="1000">
    </form>
    <table>
      <thead>
        <tr>
          <th>No.</th><th>모선명</th><th>모선코드</th><th>선사항차</th><th>운항선사</th>
          <th>항로</th><th>접안방향</th><th>접안(예정)일시</th><th>출항(예정)일시</th><th>선석</th>
          <th>반입마감일시</th><th>양하수량</th><th>선적수량</th><th>Shift</th><th>줄잡이업체</th><th>작업서류</th><th>업데이트일시</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>1</td><td>MISSOURI EXPRESS</td><td>MISX-007/2026</td><td>640W/642E</td><td>HLC</td>
          <td>GUSWC5E</td><td>Port</td><td>2026-10-21 20:45</td><td>2026-10-23 14:00</td><td>B6</td>
          <td>2026-10-21 03:00</td><td>1413</td><td>1628</td><td>124</td><td>New Port Marine</td><td></td><td>2026-10-21 22:35</td>
        </tr>
        <tr>
          <td>2</td><td>CELSIUS EMMEN</td><td>MCSE-003/2026</td><td>642W</td><td>ONE</td>
          <td>JPH</td><td>Star</td><td>2026-10-22 18:10</td><td>2026-10-23 20:00</td><td>B4</td>
          <td>2026-10-22 10:00</td><td>800</td><td>920</td><td>40</td><td>ENS MARINE</td><td></td><td></td>
        </tr>
      </tbody>
    </table>
  `;

  const formReq = extractPncSearchFormRequest(sampleInfoHtml, '2026-10-01', '2026-10-31');
  assert.ok(formReq, '검색 폼 요청이 추출되어야 합니다');
  assert.equal(formReq.method, 'POST');
  assert.equal(formReq.url, 'https://svc.pncport.com/info/CMS/Ship/Info.pnc?mCode=MN014');
  const parsedBody = new URLSearchParams(formReq.body);
  assert.equal(parsedBody.get('sDate'), '2026-10-01');
  assert.equal(parsedBody.get('eDate'), '2026-10-31');
  assert.equal(parsedBody.get('pageUnit'), '1000');
  assert.equal(parsedBody.get('mCode'), 'MN014');

  const scheduleItems = parsePncScheduleHtml(sampleInfoHtml);
  assert.equal(scheduleItems.length, 2);
  assert.equal(scheduleItems[0].TERMINAL, 'PNC');
  assert.equal(scheduleItems[0].VSL_NM, 'MISSOURI EXPRESS');
  assert.equal(scheduleItems[0].BERTH_NO, 'B6');
  assert.equal(scheduleItems[0].PTNR_CODE, 'HLC');
  assert.equal(scheduleItems[0].VOY_NO, '640W/642E');
  assert.equal(scheduleItems[0].ETB, '2026-10-21 20:45');
  assert.equal(scheduleItems[0].ATD, '2026-10-23 14:00');

  const sampleStatusHtml = `
    <table>
      <tr><th>구분</th><th>#4</th><th>#5</th><th>#6</th><th>#9</th></tr>
      <tr><th>선박코드</th><td>MCSE-003/2026</td><td>MXPS-005/2026</td><td>MISX-007/2026</td><td></td></tr>
      <tr><th>선박명</th><td>CELSIUS EMMEN</td><td>X-PRESS SHANNON</td><td>MISSOURI EXPRESS</td><td></td></tr>
      <tr><th>운항선사</th><td>ONE</td><td>HLC</td><td>HLC</td><td></td></tr>
      <tr><th>접안일시</th><td>2026-10-22 18:10</td><td>2026-10-23 02:30</td><td>2026-10-21 20:45</td><td></td></tr>
      <tr><th>작업시작일시</th><td>2026-10-22 20:12</td><td>2026-10-23 03:30</td><td>2026-10-21 21:30</td><td></td></tr>
      <tr><th>출항(예정)일시</th><td>2026-10-23 20:00</td><td>2026-10-23 19:00</td><td>2026-10-23 14:00</td><td></td></tr>
    </table>
  `;

  const statusItems = parsePncWorkStatusHtml(sampleStatusHtml);
  assert.equal(statusItems.length, 3);
  assert.equal(statusItems[0].BERTH_NO, 'B4');
  assert.equal(statusItems[0].ATW, '2026-10-22 20:12');

  const merged = mergePncScheduleAndWorkStatus(scheduleItems, statusItems);
  assert.equal(merged.length, 3);
  const missouri = merged.find((v) => v.VSL_NM === 'MISSOURI EXPRESS');
  assert.equal(missouri.ATW, '2026-10-21 21:30', '본선작업현황의 실제 작업시작일시(ATW)가 보강되어야 합니다');
});

test('PNC 점검 2: 프론트엔드 PNC 실시간 활성화(live: true), 셔틀버스 모달 폴백·초기화, 손상 아이콘 정리가 완료되어 있다', async () => {
  const termListCode = extractDeclaration(appJs, 'TERMINAL_SCHEDULE_LIST');
  const termCtx = vm.createContext({});
  vm.runInContext(`${termListCode}\nglobalThis.list = TERMINAL_SCHEDULE_LIST;`, termCtx);
  const pncEntry = termCtx.list.find((t) => t.id === 'pnc');
  assert.ok(pncEntry, 'TERMINAL_SCHEDULE_LIST에 pnc 항목이 존재해야 합니다');
  assert.equal(pncEntry.live, true, 'PNC 스케줄이 live: true 상태여야 합니다');

  // 백그라운드 SWR 갱신이 getWageScheduleDate()를 참조하는지 검증
  const fetchMonthFn = extractFunction(appJs, 'fetchHjncScheduleForMonth');
  assert.match(fetchMonthFn, /const\s+wageDate\s*=\s*getWageScheduleDate\(\)/);

  // PNC 셔틀버스 모달 동작 검증 (커스텀 이미지 깨짐 시 기본 이미지 자동 폴백 + 닫기 시 초기화)
  const elements = {
    imageModal: { style: { display: 'none' }, classList: { add() {}, remove() {} } },
    modalImage: { src: '', style: { display: 'block' }, onload: null, onerror: null },
    modalImageTitle: { textContent: '', classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } },
    modalImageStatus: { textContent: '', classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } },
    pncBusAdminBtn: { classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } }
  };

  const busCode = [
    extractDeclaration(appJs, 'DEFAULT_PNC_BUS_IMAGE_URL'),
    extractDeclaration(appJs, 'BUS_SCHEDULE_TERMINAL_IDS'),
    extractDeclaration(appJs, 'BUS_SCHEDULE_EMPTY_NOTICE'),
    extractDeclaration(appJs, 'isPncBusModalActive'),
    extractDeclaration(appJs, 'currentBusTerminalId'),
    extractFunction(appJs, 'normalizeBusTerminalId'),
    extractFunction(appJs, 'getBusTerminalName'),
    extractFunction(appJs, 'resetPncBusModalState'),
    extractFunction(appJs, 'openBusSchedule'),
    extractFunction(appJs, 'closeImageModal')
  ].join('\n');

  const events = [];
  const busSandbox = vm.createContext({
    document: { getElementById: (id) => elements[id] || null },
    trackAppEvent: (cat, act) => events.push(`${cat}:${act}`),
    scheduleAppHistoryRecord: () => {},
    console,
    String,
    db: {
      collection: () => ({
        doc: () => ({
          get: async () => ({
            exists: true,
            data: () => ({ imageUrl: 'https://example.com/broken-bus.jpg' })
          })
        })
      })
    }
  });
  vm.runInContext(busCode, busSandbox);

  await busSandbox.openBusSchedule();
  assert.equal(elements.imageModal.style.display, 'flex');
  assert.equal(elements.modalImageTitle.classList.hidden, false);
  assert.equal(elements.pncBusAdminBtn.classList.hidden, false);
  assert.equal(elements.modalImage.src, 'https://example.com/broken-bus.jpg');

  // 커스텀 URL 로드 오류 발생 시 기본 PNC 셔틀 이미지로 자동 폴백
  elements.modalImage.onerror();
  assert.match(elements.modalImage.src, /KakaoTalk_20260129_001114789\.jpg/);

  // 닫기 호출 시 일반 사진 뷰어 오염 방지를 위해 모든 상태 초기화
  busSandbox.closeImageModal();
  assert.equal(elements.imageModal.style.display, 'none');
  assert.equal(elements.modalImageTitle.classList.hidden, true);
  assert.equal(elements.pncBusAdminBtn.classList.hidden, true);

  // icons/ 내 1바이트 깨진 파일이 없어야 함
  const iconsDir = new URL('../icons/', import.meta.url);
  for (const name of fs.readdirSync(iconsDir)) {
    const stat = fs.statSync(new URL(name, iconsDir));
    assert.ok(stat.size > 100, `icons/${name} 파일이 손상되었습니다 (${stat.size} bytes)`);
  }
});

test('셔틀 시간표 1·2·3항업 9개 터미널 전체 지원: 블록 버튼·단골 빠른 바·미등록 안내·터미널별 업로드 대상', async () => {
  const BUS_IDS = ['hjnc', 'bnct', 'dgt', 'bct', 'pnc', 'hpnt', 'pnit', 'bptc', 'hbct'];
  const html = readAppHtml();

  // (1) 각 터미널 블록 안에 셔틀버스 시간표 버튼이 있다 (PNC 는 인자 없는 기존 호출 유지)
  for (const id of BUS_IDS) {
    const blockMatch = html.match(new RegExp(`<div id="term-${id}" class="terminal-body">[\\s\\S]*?</div>\\s*</div>`));
    assert.ok(blockMatch, `term-${id} 블록을 찾을 수 없습니다`);
    const block = blockMatch[0];
    assert.match(block, /🚌 셔틀버스 시간표/, `term-${id} 블록에 셔틀버스 시간표 버튼이 없습니다`);
    if (id === 'pnc') {
      assert.match(block, /onclick="openBusSchedule\(\)"/, 'PNC 버튼은 기존 인자 없는 호출을 유지해야 합니다');
    } else {
      assert.ok(block.includes(`openBusSchedule('${id}')`), `term-${id} 버튼이 openBusSchedule('${id}') 를 호출해야 합니다`);
    }
  }

  // (2) 단골 터미널 빠른 실행 바: 모든 터미널 bus: true + 자기 id 로 호출
  const quickConfigCode = extractDeclaration(appJs, 'terminalQuickConfig');
  const configCtx = vm.createContext({});
  vm.runInContext(`${quickConfigCode}\nglobalThis.cfg = terminalQuickConfig;`, configCtx);
  for (const id of BUS_IDS) {
    assert.equal(configCtx.cfg[id]?.bus, true, `terminalQuickConfig.${id}.bus 가 true 여야 합니다`);
  }
  const quickBarCode = extractFunction(appJs, 'renderFavoriteQuickBar');
  assert.ok(quickBarCode.includes("openBusSchedule('") && quickBarCode.includes('${id}'), '빠른 실행 바는 열린 터미널 id 로 셔틀 시간표를 열어야 합니다');

  // (3) 공용 샌드박스: 터미널별 문서·표시 분기 검증
  const events = [];
  const makeElements = () => ({
    imageModal: { style: { display: 'none' }, classList: { add() {}, remove() {} } },
    modalImage: { src: '', style: { display: 'none' }, onload: null, onerror: null },
    modalImageTitle: { textContent: '', classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } },
    modalImageStatus: { textContent: '', classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } },
    pncBusAdminBtn: { classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; } } }
  });
  const docs = {};
  const createSandbox = (elements, docStore) => {
    const code = [
      extractDeclaration(appJs, 'DEFAULT_PNC_BUS_IMAGE_URL'),
      extractDeclaration(appJs, 'BUS_SCHEDULE_TERMINAL_IDS'),
      extractDeclaration(appJs, 'BUS_SCHEDULE_EMPTY_NOTICE'),
      extractDeclaration(appJs, 'isPncBusModalActive'),
      extractDeclaration(appJs, 'currentBusTerminalId'),
      extractDeclaration(appJs, 'officialTerminalNames'),
      extractFunction(appJs, 'normalizeBusTerminalId'),
      extractFunction(appJs, 'getBusTerminalName'),
      extractFunction(appJs, 'resetPncBusModalState'),
      extractFunction(appJs, 'openBusSchedule'),
      extractFunction(appJs, 'requestPncBusUpload'),
      extractFunction(appJs, 'uploadPncBusImage'),
      extractFunction(appJs, 'closeImageModal')
    ].join('\n');
    const sandbox = vm.createContext({
      document: {
        getElementById: (id) => {
          if (id === 'pncBusFileInput') return elements.pncBusFileInput;
          return elements[id] || null;
        }
      },
      trackAppEvent: (cat, act) => events.push(`${cat}:${act}`),
      scheduleAppHistoryRecord: () => {},
      showToast: (msg) => events.push(`toast:${msg}`),
      verifyAdmin: async () => true,
      compressImageForUpload: async (file) => file,
      Date,
      String,
      console,
      db: {
        collection: () => ({
          doc: (id) => ({
            get: async () => ({
              exists: Boolean(docStore[id]),
              data: () => docStore[id] || {}
            }),
            set: async (payload) => { docStore[id] = { ...payload, __written: true }; }
          })
        })
      },
      storage: {
        ref: (storagePath) => ({
          put: async () => ({ ref: { getDownloadURL: async () => `https://files.example.com/${storagePath}` } })
        })
      },
      firebase: { firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TS' } } }
    });
    vm.runInContext(code, sandbox);
    return sandbox;
  };

  // 3-1) 미등록 터미널(HJNC): 이미지 숨김 + 안내 문구 + 관리자 버튼 노출 + 통계 이벤트
  {
    const elements = makeElements();
    elements.pncBusFileInput = { value: '', click() {}, files: null };
    const sandbox = createSandbox(elements, docs);
    await sandbox.openBusSchedule('hjnc');
    assert.equal(elements.imageModal.style.display, 'flex');
    assert.equal(elements.modalImageTitle.textContent, '🚌 한진부산컨테이너터미널(HJNC) 셔틀버스 시간표');
    assert.equal(elements.modalImage.style.display, 'none', '미등록 터미널은 이미지 영역을 숨겨야 합니다');
    assert.match(elements.modalImageStatus.textContent, /아직 등록된 셔틀버스 시간표가 없습니다/, '미등록 안내 문구가 보여야 합니다');
    assert.equal(elements.modalImageStatus.classList.hidden, false);
    assert.equal(elements.pncBusAdminBtn.classList.hidden, false, '관리자 변경 버튼이 보여야 합니다');
    assert.ok(events.includes('actions:bus_view'), 'bus_view 통계 이벤트');
    assert.ok(events.includes('terminals:hjnc'), '터미널별 통계 이벤트');
    sandbox.closeImageModal();
  }

  // 3-2) 등록된 터미널(DGT): settings/dgt_bus 이미지 표시
  docs.dgt_bus = { imageUrl: 'https://files.example.com/dgt-schedule.jpg' };
  {
    const elements = makeElements();
    elements.pncBusFileInput = { value: '', click() {}, files: null };
    const sandbox = createSandbox(elements, docs);
    await sandbox.openBusSchedule('dgt');
    assert.equal(elements.modalImageTitle.textContent, '🚌 동원글로벌터미널부산(DGT) 셔틀버스 시간표');
    assert.equal(elements.modalImage.style.display, 'block');
    assert.equal(elements.modalImage.src, 'https://files.example.com/dgt-schedule.jpg');
    sandbox.closeImageModal();
  }

  // 3-3) PNC 하위 호환: 인자 없음/알 수 없는 id 모두 PNC 기본 이미지
  for (const callArg of ['none', 'unknown-terminal']) {
    const elements = makeElements();
    elements.pncBusFileInput = { value: '', click() {}, files: null };
    const sandbox = createSandbox(elements, docs);
    await (callArg === 'none' ? sandbox.openBusSchedule() : sandbox.openBusSchedule('unknown-terminal'));
    assert.equal(elements.modalImageTitle.textContent, '🚌 부산신항만(PNC) 셔틀버스 시간표');
    assert.match(elements.modalImage.src, /KakaoTalk_20260129_001114789\.jpg/);
    sandbox.closeImageModal();
  }

  // 3-4) 업로드 대상 분기: 모달을 연 터미널의 문서·Storage 경로로 저장
  {
    docs.bnct_bus = undefined;
    const elements = makeElements();
    elements.pncBusFileInput = { value: '', click() {}, files: null };
    const sandbox = createSandbox(elements, docs);
    await sandbox.openBusSchedule('bnct');
    await sandbox.uploadPncBusImage({ files: [{ name: 'bnct bus.png' }] });
    assert.ok(docs.bnct_bus, 'settings/bnct_bus 문서에 저장되어야 합니다');
    assert.equal(docs.bnct_bus.terminalId, 'bnct');
    assert.match(docs.bnct_bus.imageUrl, /^https:\/\/files\.example\.com\/terminal-bus\/bnct_\d+_bnct_bus\.png$/, 'Storage 경로는 terminal-bus/<터미널>_<시각>_<파일명> 이어야 합니다');
    assert.equal(docs.bnct_bus.updatedAt, 'SERVER_TS');
    assert.equal(elements.modalImage.src, docs.bnct_bus.imageUrl);
    assert.ok(events.some((e) => e.includes('부산신항컨테이너터미널(BNCT) 셔틀버스 시간표 이미지가 변경되었습니다')), '터미널 이름이 담긴 토스트');
    sandbox.closeImageModal();
  }
});

test('출항 경과 알림 정리: 출항 시각은 한국 표준시로 해석하고 선박별 최신 출항 시각을 따른다', async () => {
  const names = [
    'normalizeDateTimeStr', 'parseScheduleTimeMs', 'parseDepartureTimeMs',
    'extractNotificationDepartureAt', 'vesselDepartureNameKey',
    'buildVesselDepartureIndex', 'resolveNotificationDepartureMs'
  ];
  const chunks = names.map((name) => {
    const match = serverCode.match(new RegExp(`export function ${name}[\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} 함수가 존재해야 합니다`);
    return match[0];
  });
  const transformed = await esbuild.transform(
    `const KST_OFFSET_MS = 9 * 60 * 60 * 1000;\n${chunks.join('\n')}`,
    { loader: 'ts', format: 'cjs' }
  );
  const sandbox = { exports: {}, module: { exports: {} }, Date, Math, Number, String, Map };
  vm.createContext(sandbox);
  vm.runInContext(transformed.code, sandbox);
  const f = sandbox.module.exports;

  // KST 14:00 은 05:00Z — parseScheduleTimeMs(시각 차이 계산용)와 달리 실제 경과 시각과 비교할 수 있어야 합니다.
  assert.equal(f.parseDepartureTimeMs('2026-12-03 14:00'), Date.UTC(2026, 11, 3, 5, 0));
  assert.equal(f.parseDepartureTimeMs('2026-12-03'), Date.UTC(2026, 11, 3, 14, 59), '시각이 없으면 그 날 23:59 KST 로 봅니다');
  assert.equal(f.parseDepartureTimeMs(''), null);
  assert.equal(f.parseDepartureTimeMs('미정'), null);

  assert.equal(f.extractNotificationDepartureAt({ departureAt: '2026-12-03 14:00' }), '2026-12-03 14:00');
  assert.equal(
    f.extractNotificationDepartureAt({ changes: [{ field: 'ETB', newValue: '2026-12-03 10:00' }, { field: 'ATD', newValue: '2026-12-03 14:00' }] }),
    '2026-12-03 14:00',
    '출항 변경 알림은 변경 후 시각을 씁니다'
  );
  assert.equal(
    f.extractNotificationDepartureAt({ body: '[HJNC] 테스트선호: 출항 시각 변경 (2026-12-03 12:00 → 2026-12-03 14:00, 2시간 지연) · 선석 변경 (A1 → A2)' }),
    '2026-12-03 14:00',
    '구조화 필드가 없는 구버전 문서는 본문에서 해석합니다'
  );
  assert.equal(f.extractNotificationDepartureAt({ changes: [{ field: 'ETB', newValue: '2026-12-03 10:00' }] }), '');

  const index = f.buildVesselDepartureIndex([
    { id: 'HJNC_V1_테스트선', data: { TERMINAL: 'HJNC', VSL_NM: '테스트선', ATD: '2026-12-03 14:00' } },
    { id: 'HJNC_V2_테스트선', data: { TERMINAL: 'HJNC', VSL_NM: '테스트선', ATD: '2026-12-04 09:00' } },
    { id: 'BNCT_V1_출항시각없는선', data: { TERMINAL: 'BNCT', VSL_NM: '출항시각없는선', ATD: '' } }
  ]);
  assert.equal(index.byVslId.get('HJNC_V1_테스트선'), f.parseDepartureTimeMs('2026-12-03 14:00'));
  assert.equal(index.byName.get('HJNC|테스트선'), f.parseDepartureTimeMs('2026-12-04 09:00'), '같은 선박명이면 가장 늦은 출항을 씁니다');
  assert.equal(index.byVslId.has('BNCT_V1_출항시각없는선'), false, '출항 시각이 없는 선박은 색인에 넣지 않습니다');

  assert.equal(
    f.resolveNotificationDepartureMs({ type: 'SCHEDULE_CHANGE', vslId: 'HJNC_V1_테스트선', departureAt: '2026-12-03 12:00' }, index),
    f.parseDepartureTimeMs('2026-12-03 14:00'),
    '출항이 다시 미뤄지면 선박의 최신 출항 시각을 따릅니다'
  );
  assert.equal(
    f.resolveNotificationDepartureMs({ type: 'SCHEDULE_CHANGE', vslId: 'DGT_V9_없는선', departureAt: '2026-12-03 12:00' }, index),
    f.parseDepartureTimeMs('2026-12-03 12:00'),
    '스케줄 캐시에 없는 선박은 알림에 저장된 출항 시각을 씁니다'
  );
  assert.equal(
    f.resolveNotificationDepartureMs({ type: 'SCHEDULE_CHANGE', terminal: 'HJNC', vesselName: '테스트선', changes: [{ field: 'ATD', newValue: '2026-12-03 12:00' }] }, index),
    f.parseDepartureTimeMs('2026-12-03 12:00'),
    '구버전 문서는 문서 자체의 출항 시각을 우선합니다'
  );
  assert.equal(
    f.resolveNotificationDepartureMs({ type: 'SCHEDULE_CHANGE', terminal: 'hjnc', vesselName: ' 테스트선 ', changes: [{ field: 'BERTH_NO', newValue: 'A2' }] }, index),
    f.parseDepartureTimeMs('2026-12-04 09:00'),
    '자체 출항 시각이 없는 구버전 문서는 같은 터미널·선박명의 가장 늦은 출항을 씁니다'
  );
  assert.equal(f.resolveNotificationDepartureMs({ type: 'SCHEDULE_CHANGE', terminal: 'BNCT', vesselName: '출항시각없는선' }, index), null, '출항 시각을 모르면 삭제하지 않습니다');
  assert.equal(f.resolveNotificationDepartureMs({ type: 'OPERATIONAL_NOTICE' }, index), null, '공지 등 다른 유형은 출항과 무관합니다');
});

test('출항 경과 알림 정리: 서버가 출항이 지난 일정 변경 알림을 삭제하고, 출항 시각이 바뀌면 기존 알림도 갱신한다', async () => {
  const extractAsync = (name) => {
    const match = serverCode.match(new RegExp(`export async function ${name}[\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} 함수가 존재해야 합니다`);
    return match[0];
  };
  const transformed = await esbuild.transform(
    [extractAsync('deletePassedDepartureNotifications'), extractAsync('syncVesselDepartureOnNotifications')].join('\n'),
    { loader: 'ts', format: 'cjs' }
  );
  const sandbox = { exports: {}, module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(transformed.code, sandbox);
  const f = sandbox.module.exports;

  const docs = [
    { id: 'a', ref: 'ref-a', data: () => ({ type: 'SCHEDULE_CHANGE', vslId: 'HJNC_V1_테스트선', departureAtMs: 1000 }) },
    { id: 'b', ref: 'ref-b', data: () => ({ type: 'SCHEDULE_CHANGE', vslId: 'HJNC_V1_테스트선', departureAtMs: 500 }) },
    { id: 'c', ref: 'ref-c', data: () => ({ type: 'SCHEDULE_CHANGE', vslId: 'HJNC_V1_테스트선', departureAtMs: 12345 }) },
    { id: 'd', ref: 'ref-d', data: () => ({ type: 'OPERATIONAL_NOTICE', vslId: 'HJNC_V1_테스트선', departureAtMs: 10 }) }
  ];
  const deleted = [];
  const updated = [];
  const firestore = {
    collection: () => ({
      where: (field, _op, value) => ({
        get: async () => ({
          docs: docs.filter((doc) => (field === 'departureAtMs' ? doc.data().departureAtMs <= value : doc.data()[field] === value))
        })
      })
    }),
    batch: () => ({
      delete: (ref) => deleted.push(ref),
      update: (ref, data) => updated.push({ ref, data }),
      commit: async () => {}
    })
  };

  assert.equal(await f.deletePassedDepartureNotifications(firestore, 2000), 2, '출항이 지난 일정 변경 알림만 삭제합니다');
  assert.deepEqual(deleted, ['ref-a', 'ref-b']);
  assert.equal(await f.deletePassedDepartureNotifications(firestore, 100), 0, '아직 출항 전이면 삭제하지 않습니다');

  assert.equal(await f.syncVesselDepartureOnNotifications(firestore, 'HJNC_V1_테스트선', '2026-12-03 14:00', 12345), 2);
  assert.deepEqual(updated.map((item) => item.ref), ['ref-a', 'ref-b'], '이미 최신인 알림과 다른 유형은 건드리지 않습니다');
  assert.deepEqual(JSON.parse(JSON.stringify(updated[0].data)), { departureAt: '2026-12-03 14:00', departureAtMs: 12345 });
});

test('출항 경과 알림 정리: 매시간 스케줄 감시와 일일 DB 정리에 연결되어 있다', () => {
  const watcherSource = serverCode.match(/export async function runScheduleChangeDetection[\s\S]*?^\/\/ --- 2순위/m)?.[0] || '';
  assert.match(watcherSource, /vslId,\s*departureAt,\s*departureAtMs/, '새 일정 변경 알림에 선박 식별자와 출항 예정 시각을 저장해야 합니다');
  assert.match(watcherSource, /syncVesselDepartureOnNotifications\(firestore, vslId, departureAt, departureAtMs\)/);
  assert.match(watcherSource, /deletePassedDepartureNotifications\(firestore\)/);
  assert.match(watcherSource, /deletedDepartedNotifications/);

  const cleanupSource = serverCode.match(/export async function runDatabaseAutoCleanup[\s\S]*?export function buildFirestoreBackupObjectPath/m)?.[0] || '';
  assert.match(cleanupSource, /buildVesselDepartureIndex\(/);
  assert.match(cleanupSource, /resolveNotificationDepartureMs\(data, departureIndex\)/);
  assert.match(cleanupSource, /departureMs <= nowMs/, '출항시간이 지난 알림만 삭제해야 합니다');
});

test('출항시간이 지난 선박 일정 변경 알림은 서버 삭제 전이라도 알림 센터에서 바로 사라진다', async () => {
  const makeClassList = () => {
    const values = new Set();
    return {
      add: (...n) => n.forEach((x) => values.add(x)),
      remove: (...n) => n.forEach((x) => values.delete(x)),
      contains: (x) => values.has(x),
      toggle: (x, force) => { const on = force === undefined ? !values.has(x) : Boolean(force); if (on) values.add(x); else values.delete(x); return on; }
    };
  };
  const elements = {
    notiToggle: { setAttribute() {} },
    notiList: { innerHTML: '' },
    notiPanelUnread: { textContent: '' },
    notiBadge: { classList: makeClassList(), hidden: true, textContent: '0' }
  };
  let snapshotListener = null;
  let tick = null;
  const query = {
    where: () => query, orderBy: () => query, limit: () => query,
    onSnapshot: (listener) => { snapshotListener = listener; return () => {}; }
  };
  const toasts = [];
  const sandbox = {
    console, Date, String, Number, Math, Set, Promise,
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
    currentWorkerId: '작업자D',
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: () => {
        const el = { classList: makeClassList(), setAttribute() {}, _html: '' };
        Object.defineProperty(el, 'innerHTML', {
          get() { return el._html; },
          set(value) {
            el._html = value;
            if (/id="notiList"/.test(value)) {
              elements.notiList = { innerHTML: '' };
              elements.notiPanelUnread = { textContent: '' };
            }
          }
        });
        return el;
      },
      body: { appendChild: (el) => { elements.notiPanel = el; } }
    },
    showToast: (message) => toasts.push(message),
    db: { collection: () => query }
  };
  vm.createContext(sandbox);
  vm.runInContext(notificationsCode, sandbox, { filename: 'public/js/notifications.js' });

  assert.equal(sandbox.scheduleDateTimeToMs('2026-12-03 14:00'), Date.UTC(2026, 11, 3, 5, 0), 'KST 14:00 은 05:00Z');
  assert.equal(sandbox.scheduleDateTimeToMs('2026-12-03'), Date.UTC(2026, 11, 3, 14, 59), '시각이 없으면 그 날 23:59 KST');
  assert.equal(sandbox.scheduleDateTimeToMs(''), null);

  await sandbox.initNotifications('작업자D');
  assert.equal(typeof tick, 'function', '출항 경과를 다시 판정하는 주기 타이머가 등록되어야 합니다');

  const now = Date.now();
  const kst = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const doc = (id, data) => ({ id, data: () => data });
  const docs = [
    doc('departed-stored', { title: '출항한 선박', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: now - 7_000, departureAt: kst(now - 60_000), departureAtMs: now - 60_000 }),
    doc('departed-change', { title: '출항 변경 후 경과', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: now - 6_000, changes: [{ field: 'ATD', oldValue: kst(now - 120_000), newValue: kst(now - 60_000), diffMinutes: 60 }] }),
    doc('departed-body', { title: '본문만 있는 구버전', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: now - 5_000, body: `[HJNC] 테스트선호: 출항 시각 변경 (${kst(now - 120_000)} → ${kst(now - 60_000)}, 1시간 지연)` }),
    doc('soon', { title: '곧 출항', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: now - 4_000, departureAt: kst(now + 30), departureAtMs: now + 30 }),
    doc('future', { title: '출항 예정', type: 'SCHEDULE_CHANGE', read: true, createdAtMs: now - 3_000, departureAt: kst(now + 3_600_000), departureAtMs: now + 3_600_000 }),
    doc('unknown', { title: '출항 시각 미상', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: now - 2_000, changes: [{ field: 'ETB', oldValue: kst(now - 7_200_000), newValue: kst(now - 3_600_000), diffMinutes: 60 }] }),
    doc('notice', { title: '안전 공지', type: 'OPERATIONAL_NOTICE', read: true, createdAtMs: now - 1_000, body: '공지 본문' })
  ];
  snapshotListener({ forEach: (fn) => docs.forEach(fn), docChanges: () => [] });

  assert.equal(elements.notiBadge.hidden, false);
  assert.equal(elements.notiBadge.textContent, '4', '출항이 지난 알림 3건은 배지에서도 제외됩니다');
  assert.equal(elements.notiPanelUnread.textContent, '알림 4개 · 새 알림 2개');
  for (const hidden of ['출항한 선박', '출항 변경 후 경과', '본문만 있는 구버전']) {
    assert.doesNotMatch(elements.notiList.innerHTML, new RegExp(hidden), `${hidden} 알림은 출항시간이 지났으므로 숨겨야 합니다`);
  }
  for (const shown of ['곧 출항', '출항 예정', '안전 공지']) {
    assert.match(elements.notiList.innerHTML, new RegExp(shown), `${shown} 알림은 그대로 보여야 합니다`);
  }
  // 출항 시각을 모르는 일정 변경 알림(접안 변경만 있는 문서)은 삭제하지 않고 그대로 둡니다.
  assert.match(elements.notiList.innerHTML, /<span class="noti-group-count">3건<\/span>/, '출항 시각 미상 알림도 목록에 남아야 합니다');
  assert.match(elements.notiList.innerHTML, /접안/);

  // 스냅샷이 바뀌지 않아도 출항시간이 지나면 주기 판정으로 사라져야 합니다.
  await new Promise((resolve) => setTimeout(resolve, 60));
  tick();
  assert.equal(elements.notiBadge.textContent, '3', '출항시간이 막 지난 알림도 바로 제외됩니다');
  assert.doesNotMatch(elements.notiList.innerHTML, /곧 출항/);
  assert.match(elements.notiList.innerHTML, /출항 예정/);

  // 이미 출항한 선박의 새 알림은 창을 띄우지 않고, 출항 전 선박의 새 알림만 띄웁니다.
  const departedNew = doc('departed-new', { title: '이미 출항한 선박 새 알림', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: Date.now(), departureAtMs: Date.now() - 1_000 });
  snapshotListener({ forEach: (fn) => [...docs, departedNew].forEach(fn), docChanges: () => [{ type: 'added', doc: departedNew }] });
  assert.equal(elements.notiPanel, undefined, '이미 출항한 선박의 알림으로 알림 창이 열리면 안 됩니다');
  assert.equal(toasts.length, 0);

  const liveNew = doc('live-new', { title: '출항 전 선박 새 알림', type: 'SCHEDULE_CHANGE', read: false, createdAtMs: Date.now(), departureAtMs: Date.now() + 3_600_000 });
  snapshotListener({ forEach: (fn) => [...docs, departedNew, liveNew].forEach(fn), docChanges: () => [{ type: 'added', doc: liveNew }] });
  assert.equal(elements.notiPanel.classList.contains('is-open'), true);
  assert.equal(toasts.length, 1);
  assert.match(elements.notiList.innerHTML, /출항 전 선박 새 알림/);
  assert.doesNotMatch(elements.notiList.innerHTML, /이미 출항한 선박 새 알림/);

  sandbox.stopNotifications();
  assert.equal(tick, null, '로그아웃하면 주기 타이머를 해제해야 합니다');
});

test('일정 변경 알림은 사용자별 트랜잭션 대신 일괄 저장으로 보내 서브요청 한도 안에서 끝난다', async () => {
  const watcherSource = serverCode.match(/export async function runScheduleChangeDetection[\s\S]*?^\/\/ --- 2순위/m)?.[0] || '';
  assert.doesNotMatch(
    watcherSource,
    /runTransaction/,
    '알림 생성은 사용자별 트랜잭션(읽기+쓰기 = 서브요청 3회)을 쓰지 않아야 합니다'
  );
  assert.match(watcherSource, /createScheduleNotificationDocs\(firestore, notificationEntries\)/);
  assert.match(
    watcherSource,
    /await flushCacheWrites\(\);[\s\S]*createScheduleNotificationDocs\(firestore, notificationEntries\)/,
    '알림 발송 전에 스케줄 캐시를 먼저 저장해야 다음 회차가 같은 변동을 반복 감지하지 않습니다'
  );
  assert.match(watcherSource, /deliverScheduleNotifications\(createdEntries\)/, '이번 회차에 새로 만든 알림에만 푸시합니다');

  const extractAsync = (name) => {
    const match = serverCode.match(new RegExp(`export async function ${name}[\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} 함수가 존재해야 합니다`);
    return match[0];
  };
  const budgetDecl = /const SCHEDULE_PUSH_BUDGET_PER_RUN = [^;]+;/.exec(serverCode)?.[0] || '';
  assert.ok(budgetDecl, '푸시 상한 상수가 있어야 합니다');

  const transformed = await esbuild.transform(
    [
      budgetDecl,
      'async function sendPushNotification(userId) { sentPushes.push(userId); return true; }',
      extractAsync('createScheduleNotificationDocs'),
      extractAsync('deliverScheduleNotifications')
    ].join('\n'),
    { loader: 'ts', format: 'cjs' }
  );
  const sandbox = {
    exports: {}, module: { exports: {} }, console, Math, Number, Set,
    // 상한을 2건으로 낮춰 초과분이 알림센터에만 저장되는지 확인합니다.
    process: { env: { SCHEDULE_PUSH_BUDGET_PER_RUN: '2' } },
    sentPushes: []
  };
  vm.createContext(sandbox);
  vm.runInContext(transformed.code, sandbox);
  const f = sandbox.module.exports;

  const created = [];
  const alreadySaved = new Set(['sched_dup']);
  const firestore = {
    existingDocIds: async (docs) => new Set(docs.map((doc) => doc.id).filter((id) => alreadySaved.has(id))),
    batch: () => {
      const ops = [];
      return {
        create: (ref, data) => { ops.push({ ref, data }); },
        commit: async () => { created.push(...ops); }
      };
    }
  };
  const makeEntry = (id, userId) => ({
    ref: { id, path: `notifications/${id}`, create: async () => {} },
    userId,
    profile: {},
    title: '제목',
    body: '내용',
    data: { userId, type: 'SCHEDULE_CHANGE' }
  });
  const entries = [makeEntry('sched_dup', 'u0'), makeEntry('sched_new1', 'u1'), makeEntry('sched_new2', 'u2'), makeEntry('sched_new3', 'u3')];

  const fresh = await f.createScheduleNotificationDocs(firestore, entries);
  assert.deepEqual(fresh.map((entry) => entry.ref.id), ['sched_new1', 'sched_new2', 'sched_new3'], '이미 보낸 알림은 다시 만들지 않습니다');
  assert.deepEqual(created.map((item) => item.ref.id), ['sched_new1', 'sched_new2', 'sched_new3'], '새 알림만 일괄 저장합니다');

  const pushed = await f.deliverScheduleNotifications(fresh);
  assert.equal(pushed, 2, '푸시 상한을 넘는 알림은 알림센터에만 저장합니다');
  assert.deepEqual(sandbox.sentPushes, ['u1', 'u2'], '상한까지만 푸시를 보냅니다');
});

test('스케줄 캐시 문서 ID 는 Firestore 경로에 쓸 수 없는 문자를 정리한다', async () => {
  const extract = (name) => {
    const match = serverCode.match(new RegExp(`export function ${name}[\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} 함수가 존재해야 합니다`);
    return match[0];
  };
  const transformed = await esbuild.transform(
    [extract('buildScheduleCacheDocId'), extract('scheduleCacheDocIdOf')].join('\n'),
    { loader: 'ts', format: 'cjs' }
  );
  const sandbox = { exports: {}, module: { exports: {} }, String };
  vm.createContext(sandbox);
  vm.runInContext(transformed.code, sandbox);
  const f = sandbox.module.exports;

  // PNC 는 VOY_NO 가 '645W/649E' 처럼 '/' 를 포함해 옵니다 — 문서 경로가 깨져 batch 전체가 400 이 됩니다.
  assert.equal(
    f.scheduleCacheDocIdOf({ TERMINAL: 'PNC', VOY_NO: '645W/649E', VSL_NM: 'MAERSK ESSEN' }),
    'PNC_645W-649E_MAERSK_ESSEN'
  );
  assert.ok(!f.scheduleCacheDocIdOf({ TERMINAL: 'PNC', VOY_NO: '645W/649E', VSL_NM: 'MAERSK ESSEN' }).includes('/'));
  assert.equal(
    f.scheduleCacheDocIdOf({ TERMINAL: 'HJNC', VOY_NO: '123N', VSL_NM: '테스트 선' }),
    'HJNC_123N_테스트_선',
    '기존 선박의 문서 ID 는 그대로 유지해야 합니다'
  );
  assert.equal(f.scheduleCacheDocIdOf({ TERMINAL: 'DGT', VOY_NO: '', VSL_NM: 'NO VOY' }), 'DGT_NOVOY_NO_VOY');
});
