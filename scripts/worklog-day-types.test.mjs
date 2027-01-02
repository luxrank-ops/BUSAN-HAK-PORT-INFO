/**
 * 근무일지 구분(근무 · 연차 · 반차(오전/오후) · 휴무) 회귀 테스트 — 2027-01-02
 *
 * - 기존 기록(dayType 없음)은 전부 '근무'로 읽어 100% 하위 호환.
 * - 연차·반차·휴무는 출근 일수·급여·근무시간 집계에서 제외하고 별도 일수로 센다.
 * - 선택 UI · 저장 payload · 달력 배지 · 월간 요약 · CSV 구분 열이 서로 연결돼 있는지 고정한다.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
    readAppJs, readAppHtml, readAppCssBody, readAppFile, APP_ASSET_VERSION,
    extractFunction as extractFunctionShared, extractDeclaration as extractDeclarationShared
} from './app-source.mjs';
import { WORK_LOG_WRITE_FIELDS } from './work-log-schema.mjs';

const appJs = readAppJs();
const html = readAppHtml();
const css = readAppCssBody();

function extractFunction(name) {
    const body = extractFunctionShared(appJs, name);
    if (body === null) throw new Error(`function not found: ${name}`);
    return body;
}
function extractDeclaration(name) {
    const body = extractDeclarationShared(appJs, name);
    if (body === null) throw new Error(`declaration not found: ${name}`);
    return body;
}

const LEAVE_PREDICATE = (d) => d && (d.dayType === 'annual' || d.dayType === 'half_am' || d.dayType === 'half_pm' || d.dayType === 'off');

// ---- 1. 화면 구조 ----------------------------------------------------------
test('근무일지 입력 폼에 5가지 구분 버튼과 근무 전용 칸 묶음이 있다', () => {
    for (const type of ['work', 'annual', 'half_am', 'half_pm', 'off']) {
        assert.ok(html.includes(`data-daytype="${type}"`), `missing daytype button ${type}`);
        assert.ok(html.includes(`onclick="selectWorkLogDayType('${type}')"`), `missing handler ${type}`);
    }
    assert.ok(html.includes('id="worklogDayTypeRow"'));
    assert.ok(html.includes('id="worklogWorkFields"'));
    // 근무 전용 칸(배 이름·근무자)은 묶음 안, 메모는 묶음 밖(연차·휴무에서도 사유 입력)
    const wrapStart = html.indexOf('id="worklogWorkFields"');
    const wrapEnd = html.indexOf('id="logMemo"');
    assert.ok(wrapStart > 0 && wrapEnd > wrapStart);
    for (const id of ['id="logShipName"', 'id="logWage1"', 'id="logCoworkers"', 'id="hjncScheduledShipBox"']) {
        const at = html.indexOf(id);
        assert.ok(at > wrapStart && at < wrapEnd, `${id} must sit inside #worklogWorkFields`);
    }
    // 메모 placeholder 는 '작업 내용...' 그대로 두고 JS 가 구분에 따라 바꿔 준다.
    assert.match(html, /id="logMemo"[^>]*placeholder="작업 내용\.\.\."/);
});

test('월간 요약에 연차·휴무 카운트가 추가되고 기존 3칸(출근 일수·일평균·임금 분할)은 그대로다', () => {
    const box = html.indexOf('id="monthlyStatsSummary"');
    assert.ok(box > 0);
    for (const id of ['monthlyWorkDays', 'monthlyAvgPay', 'monthlySplitPay', 'monthlyLeaveSummary', 'monthlyAnnualDays', 'monthlyOffDays']) {
        const at = html.indexOf(`id="${id}"`);
        assert.ok(at > box && at < box + 3000, `#${id} must sit inside #monthlyStatsSummary`);
    }
    assert.ok(html.includes('🌴 연차'));
    assert.ok(html.includes('🏖️ 휴무'));
});

test('달력·구분 버튼 스타일과 자산 버전 2027.141 이 동기화돼 있다', () => {
    for (const cls of ['.worklog-daytype-row', '.worklog-daytype-btn', '.cal-leave-tag', '.leave-stat-chip']) {
        assert.ok(css.includes(cls), `missing css ${cls}`);
    }
    assert.equal(APP_ASSET_VERSION, '2027.141');
    assert.ok(html.includes('app.js?v=2027.141'));
    assert.ok(html.includes('app.css?v=2027.141'));
    const sw = readAppFile('public/service-worker.js');
    assert.ok(sw.includes('busan-hak-port-v2027.141'));
    assert.equal(html.includes('2027.140'), false, '이전 자산 버전이 남으면 캐시가 어긋납니다');
});

test('work_logs 스키마 목록에 dayType 이 추가되고, Firestore 규칙은 새 필드를 막지 않는다', () => {
    assert.ok(WORK_LOG_WRITE_FIELDS.includes('dayType'));
    const rules = readAppFile('firestore.rules');
    const block = rules.slice(rules.indexOf('match /work_logs/{logId}'), rules.indexOf('match /hjnc_schedules/{schedId}'));
    assert.ok(block.length > 0);
    assert.doesNotMatch(block, /affectedKeys\(\)\.hasOnly/, 'work_logs 규칙이 필드 화이트리스트로 dayType 저장을 막으면 안 됩니다');
});

// ---- 2. 집계: 연차·휴무가 근무일수·급여·시간을 왜곡하지 않는다 -------------
function setupHourStats() {
    const context = vm.createContext({ console, Number, String, Array, Object, Date, RegExp, Math, Set, Map });
    for (const fn of ['extractWorkLogTimeAndWageMetrics', 'roundWorkHours1', 'buildWorkHourStats']) {
        vm.runInContext(extractFunction(fn), context);
    }
    return context;
}

test('buildWorkHourStats: 기존 기록(dayType 없음)은 근무로 세고, 연차·반차·휴무는 제외한다', () => {
    const ctx = setupHourStats();
    const work = {
        date: '2027-01-05', shipName: 'CMA CGM AUSTRAL', totalPay: 120000,
        memo: '[본선] 2027-01-05 08시~2027-01-05 20시 · 총 12H (주간 12H / 야간 0H / 주말·공휴일 0H)'
    };
    const annual = { date: '2027-01-06', dayType: 'annual', memo: '개인 연차', totalPay: 0, shipName: '', coworkers: '' };
    const half = { date: '2027-01-07', dayType: 'half_am', memo: '병원', totalPay: 0, shipName: '', coworkers: '' };
    const off = { date: '2027-01-08', dayType: 'off', memo: '휴무', totalPay: 0, shipName: '', coworkers: '' };

    const onlyWork = vm.runInContext(`buildWorkHourStats(${JSON.stringify([work])})`, ctx);
    const mixed = vm.runInContext(`buildWorkHourStats(${JSON.stringify([work, annual, half, off])})`, ctx);
    assert.equal(onlyWork.days, 1);
    assert.equal(mixed.days, 1, '연차·반차·휴무는 근무일수에 더해지지 않습니다');
    assert.equal(mixed.totalHours, onlyWork.totalHours);
    assert.equal(mixed.totalPay, onlyWork.totalPay);

    const onlyLeave = vm.runInContext(`buildWorkHourStats(${JSON.stringify([annual, half, off])})`, ctx);
    assert.equal(onlyLeave.days, 0);
    assert.equal(onlyLeave.totalHours, 0);
    assert.equal(onlyLeave.totalPay, 0);
});

function setupWorkTime() {
    const context = vm.createContext({ console, Number, String, Array, Object, Date, RegExp, Math, Set, Map });
    for (const fn of ['extractWorkLogTimeAndWageMetrics', 'aggregateWorkTimeMetrics']) {
        vm.runInContext(extractFunction(fn), context);
    }
    return {
        agg: (logs) => vm.runInContext(`aggregateWorkTimeMetrics(${JSON.stringify(logs)})`, context),
        extract: (log) => vm.runInContext(`extractWorkLogTimeAndWageMetrics(${JSON.stringify(log)})`, context)
    };
}

test('aggregateWorkTimeMetrics/extract: 연차·반차·휴무는 0시간·0원·일수 제외', () => {
    const { agg, extract } = setupWorkTime();
    const work = { date: '2027-01-05', shipName: 'MAGNA', totalPay: 103200, memo: '총 8H (주간 8H / 야간 0H / 주말·공휴일 0H)' };
    const annual = { date: '2027-01-06', dayType: 'annual', memo: '개인 연차 · 총 8H (주간 8H / 야간 0H)' };
    const off = { date: '2027-01-08', dayType: 'off', memo: '휴무', totalPay: 0 };

    const leaveMetrics = extract(annual);
    assert.equal(leaveMetrics.totalHours, 0, '연차 메모에 시간 표기가 있어도 작업시간 0');
    assert.equal(leaveMetrics.totalPay, 0);
    assert.equal(leaveMetrics.source, 'leave');

    const workOnly = agg([work]);
    const mixed = agg([work, annual, off]);
    assert.equal(workOnly.days, 1);
    assert.equal(mixed.days, 1);
    assert.equal(mixed.totalHours, workOnly.totalHours);
    assert.equal(mixed.totalPay, workOnly.totalPay);
    assert.equal(mixed.estimatedDays, workOnly.estimatedDays);
});

// ---- 3. 월간 요약 UI -------------------------------------------------------
function setupMonthlyStats() {
    const nodes = {};
    const make = (id) => (nodes[id] = {
        id, innerText: '', value: '', style: {}, placeholder: '',
        classList: { values: new Set(), add(n) { this.values.add(n); }, remove(n) { this.values.delete(n); }, contains(n) { return this.values.has(n); }, toggle(n, on) { on ? this.values.add(n) : this.values.delete(n); } }
    });
    ['monthlyTotalDisplay', 'monthlyWorkDays', 'monthlyAvgPay', 'monthlySplitPay', 'logCardSubMeta', 'monthlyAnnualDays', 'monthlyOffDays'].forEach(make);
    const context = vm.createContext({
        console, Number, String, Array, Object, Date, RegExp, Math,
        document: { getElementById: (id) => nodes[id] ?? null },
        updateMonthlyGoalGaugeUI() {},
        renderWorkLogQuickChips() {}
    });
    vm.runInContext(extractDeclaration('latestMonthlyStatsCache'), context);
    vm.runInContext(extractFunction('updateMonthlyStatsUI'), context);
    return { context, nodes };
}

test('updateMonthlyStatsUI: 출근 일수·총액은 근무만 세고 연차·반차·휴무는 별도로 표시한다', () => {
    const { context, nodes } = setupMonthlyStats();
    const logs = {
        '2027-01-05': { date: '2027-01-05', shipName: 'MAGNA', wage1: 103200, totalPay: 103200, coworkers: '', memo: '' },
        '2027-01-06': { date: '2027-01-06', dayType: 'annual', memo: '개인 연차', wage1: 0, wage2: 0, wage3: 0, wage4: 0, totalPay: 0 },
        '2027-01-07': { date: '2027-01-07', dayType: 'half_am', memo: '병원', totalPay: 0 },
        '2027-01-08': { date: '2027-01-08', dayType: 'half_pm', memo: '병원', totalPay: 0 },
        '2027-01-09': { date: '2027-01-09', dayType: 'off', memo: '휴무', totalPay: 0 },
        '2027-01-10': { date: '2027-01-10', dayType: 'off', memo: '휴무', totalPay: 0 }
    };
    vm.runInContext(`updateMonthlyStatsUI(${JSON.stringify(logs)})`, context);
    const cache = vm.runInContext('latestMonthlyStatsCache', context);
    assert.equal(cache.days, 1);
    assert.equal(cache.total, 103200);
    assert.equal(cache.annualDays, 1);
    assert.equal(cache.halfDays, 2);
    assert.equal(cache.offDays, 2);
    assert.equal(cache.leaveDays, 2, '연차 1일 + 반차 2회(0.5일씩) = 2일');
    assert.equal(nodes.monthlyWorkDays.innerText, '1일');
    assert.equal(nodes.monthlyTotalDisplay.innerText, '이번 달 총액: 103,200원');
    assert.match(nodes.monthlyAnnualDays.innerText, /^2일 \(반차 2회 포함\)$/);
    assert.equal(nodes.monthlyOffDays.innerText, '2일');
    assert.match(nodes.logCardSubMeta.innerText, /출근 1일/);
});

test('updateMonthlyStatsUI: 연차·휴무만 있는 달도 카드 요약에 표시된다', () => {
    const { context, nodes } = setupMonthlyStats();
    vm.runInContext(`updateMonthlyStatsUI(${JSON.stringify({
        '2027-02-02': { date: '2027-02-02', dayType: 'annual', memo: '연차' },
        '2027-02-03': { date: '2027-02-03', dayType: 'off', memo: '휴무' }
    })})`, context);
    assert.equal(nodes.monthlyWorkDays.innerText, '0일');
    assert.equal(nodes.monthlyAnnualDays.innerText, '1일');
    assert.equal(nodes.monthlyOffDays.innerText, '1일');
    assert.match(nodes.logCardSubMeta.innerText, /이번 달 연차 1일 · 휴무 1일/);
});

// ---- 4. 구분 선택 UI: 근무 전용 칸 숨김·복원 -------------------------------
function setupDayTypeUi() {
    const nodes = {};
    const make = (id, value = '') => (nodes[id] = {
        id, value, placeholder: id === 'logMemo' ? '작업 내용...' : '', innerText: '', textContent: '',
        style: { setProperty() {} },
        attrs: {},
        dataset: {},
        classList: { values: new Set(), add(n) { this.values.add(n); }, remove(n) { this.values.delete(n); }, contains(n) { return this.values.has(n); }, toggle(n, on) { const v = on === undefined ? !this.values.has(n) : !!on; v ? this.values.add(n) : this.values.delete(n); return v; } },
        getAttribute(k) { return this.attrs[k] ?? null; },
        setAttribute(k, v) { this.attrs[k] = String(v); }
    });
    ['logShipName', 'logWage1', 'logWage2', 'logWage3', 'logWage4', 'logCoworkers', 'logMemo', 'worklogWorkFields', 'worklogDoubleOrderStatus'].forEach(id => make(id));
    const buttons = ['work', 'annual', 'off', 'half_am', 'half_pm'].map(type => {
        const btn = make(`btn_${type}`);
        btn.attrs['data-daytype'] = type;
        btn.dataset.daytype = type;
        return btn;
    });
    const context = vm.createContext({
        console, String, Array, Object, Number,
        document: { getElementById: (id) => nodes[id] ?? null, querySelectorAll: (sel) => sel === '.worklog-daytype-btn' ? buttons : [] },
        updateWorklogDoubleOrderStatus() { nodes.worklogDoubleOrderStatus.updated = true; },
        autoGrowWorkLogMemo() {}
    });
    for (const name of ['WORK_LOG_DAY_TYPES', 'WORK_LOG_LEAVE_TYPES', 'WORK_LOG_DAY_TYPE_META', 'workLogFormDayType', 'workLogWorkFieldDraft', 'workLogMemoDefaultPlaceholder']) {
        vm.runInContext(extractDeclaration(name), context);
    }
    for (const fn of ['normalizeWorkLogDayType', 'isWorkLogLeaveDayType', 'getWorkLogDayTypeMeta', 'getWorkLogFormDayType',
        'readWorkLogWorkFieldValues', 'writeWorkLogWorkFieldValues', 'applyWorkLogDayTypeUI', 'selectWorkLogDayType',
        'prepareWorkLogDayTypeForDate', 'resetWorkLogDayTypeUI']) {
        vm.runInContext(extractFunction(fn), context);
    }
    return { context, nodes, buttons };
}

test('연차 선택 시 근무 전용 칸을 숨기고 초안을 보관한 뒤, 근무로 돌아오면 복원한다', () => {
    const { context, nodes, buttons } = setupDayTypeUi();
    nodes.logShipName.value = 'MAGNA';
    nodes.logWage1.value = '120000';
    nodes.logCoworkers.value = '재경';
    nodes.logMemo.value = '작업 메모';
    context.prepareWorkLogDayTypeForDate('work');

    context.selectWorkLogDayType('annual');
    assert.equal(nodes.worklogWorkFields.classList.contains('hidden'), true, '연차는 근무 전용 칸 숨김');
    assert.equal(nodes.logShipName.value, '', '근무 전용 값은 비워 저장에 섞이지 않음');
    assert.equal(nodes.logWage1.value, '');
    assert.equal(nodes.logCoworkers.value, '');
    assert.equal(nodes.logMemo.value, '작업 메모', '메모(사유)는 그대로');
    assert.match(nodes.logMemo.placeholder, /사유/);
    assert.equal(buttons.find(b => b.dataset.daytype === 'annual').classList.contains('is-active'), true);
    assert.equal(buttons.find(b => b.dataset.daytype === 'work').classList.contains('is-active'), false);
    assert.equal(buttons.find(b => b.dataset.daytype === 'annual').getAttribute('aria-pressed'), 'true');

    context.selectWorkLogDayType('work');
    assert.equal(nodes.worklogWorkFields.classList.contains('hidden'), false);
    assert.equal(nodes.logShipName.value, 'MAGNA', '초안 복원');
    assert.equal(nodes.logWage1.value, '120000');
    assert.equal(nodes.logCoworkers.value, '재경');
    assert.equal(nodes.logMemo.placeholder, '작업 내용...');
});

test('저장된 연차 날짜를 열면 구분 버튼과 사유 메모가 그대로 복원된다', () => {
    const { context, nodes, buttons } = setupDayTypeUi();
    nodes.logMemo.value = '개인 연차';
    context.prepareWorkLogDayTypeForDate('off');
    assert.equal(buttons.find(b => b.dataset.daytype === 'off').classList.contains('is-active'), true);
    assert.equal(nodes.worklogWorkFields.classList.contains('hidden'), true);
    assert.match(nodes.logMemo.placeholder, /사유/);
    context.prepareWorkLogDayTypeForDate('work');
    assert.equal(nodes.worklogWorkFields.classList.contains('hidden'), false);
});

// ---- 5. 저장·달력·CSV 배선 ------------------------------------------------
test('저장 payload 에 dayType 이 들어가고, 연차·휴무는 선박·근무자·임금 정리를 건너뛴다', () => {
    const saveFn = extractFunction('saveWorkLog');
    assert.ok(saveFn.includes('getWorkLogFormDayType'));
    assert.ok(saveFn.includes('dayType: dayType'));
    assert.ok(saveFn.includes('isLeaveDay ? { unique: [], duplicates: [] } : normalizeWorklogShipInput()'));
    assert.ok(saveFn.includes('isLeaveDay ? "" : document.getElementById(\'logCoworkers\').value.trim()'));
    assert.ok(saveFn.includes('if (isLeaveDay) {'));
    // 기존 계약(멀티오더 임금 3·4, 저장 토스트)은 그대로 유지
    assert.match(saveFn, /const w3 = parseFloat\(document\.getElementById\('logWage3'\)\?\.value\)/);
    assert.match(saveFn, /const w4 = parseFloat\(document\.getElementById\('logWage4'\)\?\.value\)/);
    assert.match(saveFn, /const pay = w1 \+ w2 \+ w3 \+ w4;/);
});

test('달력·클릭일·초기화·삭제·CSV 가 구분 기능과 연결돼 있다', () => {
    const clickFn = extractFunction('clickDate');
    assert.ok(clickFn.includes('prepareWorkLogDayTypeForDate'));
    const calFn = extractFunction('renderCalendar');
    assert.ok(calFn.includes('getWorkLogDayTypeMeta'));
    assert.ok(calFn.includes('cal-leave-tag'));
    assert.ok(calFn.includes('is-leave-day'));
    const resetFn = extractFunction('resetWorkLogForm');
    assert.ok(resetFn.includes('resetWorkLogDayTypeUI'));
    const delFn = extractFunction('deleteWorkLog');
    assert.ok(delFn.includes('resetWorkLogDayTypeUI'));
    const csvFn = extractFunction('downloadWorkLogsExcel');
    assert.ok(csvFn.includes('날짜,구분,배 이름'));
    assert.ok(csvFn.includes('getWorkLogDayTypeMeta'));
});

test('연간 그래프 집계에서도 연차·반차·휴무를 제외한다', () => {
    const fn = extractFunction('loadAndRenderYearlyD3Chart');
    assert.ok(fn.includes('d.dayType === "annual"'));
    assert.ok(fn.includes('return;'));
});
