// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
// notifications.js - 실시간 알림 및 FCM 푸시 관리
let notiUnsubscribe = null;
let notiActiveUserId = "";
let notiInitialSnapshotLoaded = false;
let notiAnnouncedIds = new Set();
let notiSubscriptionVersion = 0;
// 알림 창은 처음 열 때 만들어지므로, 그 전에 받은 최신 스냅샷을 보관했다가 창 생성 즉시 그려 줍니다.
let notiLastSnapshot = null;
// 출항시간이 지나 화면에서 숨긴 알림 id — 스냅샷이 바뀌지 않아도 주기적으로 다시 판정합니다.
let notiDepartedIds = new Set();
let notiDepartureTimer = null;
let fcmInitPromise = null;
let fcmServiceWorkerRegistrationPromise = null;
let fcmMessagingInstance = null;
let fcmForegroundListenerAttached = false;
let fcmRegisteredUserId = "";
let fcmTokenOptions = null;

function escapeNotificationHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function notificationTypeLabel(type) {
    const labels = {
        SCHEDULE_CHANGE: "선박 일정 변경",
        OPERATIONAL_NOTICE: "안전·운영 공지",
        AUTO_BLIND: "운영 알림"
    };
    return labels[String(type || "")] || "새 알림";
}

function notificationTimeLabel(value) {
    let date = null;
    if (value?.toDate) date = value.toDate();
    else if (value instanceof Date) date = value;
    else if (typeof value === "number") date = new Date(value);
    else if (typeof value === "string" && value) date = new Date(value);
    if (!date || Number.isNaN(date.getTime())) return "방금 도착";

    const elapsed = Math.max(0, Date.now() - date.getTime());
    if (elapsed < 60_000) return "방금 도착";
    if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}분 전`;
    const today = new Date();
    const sameDay = date.getFullYear() === today.getFullYear()
        && date.getMonth() === today.getMonth()
        && date.getDate() === today.getDate();
    const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    return sameDay ? `오늘 ${time}` : `${date.getMonth() + 1}.${date.getDate()} ${time}`;
}

function notificationPanelIsOpen() {
    return Boolean(document.getElementById('notiPanel')?.classList.contains('is-open'));
}

function updateNotificationToggle(open) {
    const toggle = document.getElementById('notiToggle');
    if (!toggle) return;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? '알림 센터 닫기' : '알림 센터 열기');
}

function ensureNotificationPanel() {
    let panel = document.getElementById('notiPanel');
    if (panel) return panel;

    panel = document.createElement('section');
    panel.id = 'notiPanel';
    panel.className = 'noti-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    panel.setAttribute('aria-labelledby', 'notiPanelTitle');
    panel.innerHTML = `
        <div class="noti-panel-head">
            <div class="noti-panel-title-wrap">
                <span class="noti-panel-icon" aria-hidden="true">🔔</span>
                <div>
                    <h2 id="notiPanelTitle">알림 센터</h2>
                    <p>선박 일정 변경과 안전·운영 소식을 알려드립니다.</p>
                </div>
            </div>
            <button type="button" class="noti-panel-close" onclick="closeNotificationPanel()" aria-label="알림 창 닫기">✕</button>
        </div>
        <div class="noti-panel-summary">
            <span id="notiPanelUnread" class="noti-panel-unread">새 알림 없음</span>
            <span class="noti-panel-summary-hint">열면 읽음으로 표시됩니다.</span>
        </div>
        <div id="notiList" class="noti-list" aria-live="polite">
            <div class="noti-empty-state"><span aria-hidden="true">✨</span><strong>도착한 알림이 없습니다.</strong><p>새 소식이 생기면 이 창으로 바로 알려드릴게요.</p></div>
        </div>`;
    document.body.appendChild(panel);
    if (notiLastSnapshot) renderNotificationRows(notiLastSnapshot);
    return panel;
}

/**
 * 🔔 종 배지: 알림 센터에 들어 있는 알림 개수(읽음 포함)를 항상 숫자로 보여 줍니다.
 * - 안 읽은 알림이 하나라도 있으면 빨간색 + 깜빡임(has-unread)
 * - 모두 읽었으면 회색 숫자(is-read)로 남겨 "알림 내용이 있다"는 것만 알려 줍니다.
 * - 알림이 하나도 없을 때만 배지를 숨깁니다.
 * @param {number} totalCount 알림 센터에 보이는 알림 수
 * @param {number} unreadCount 그중 안 읽은 알림 수
 * @param {boolean} [hasMore] 화면 표시 한도(20건)를 넘는 알림이 더 있는지
 */
function updateNotificationBadge(totalCount, unreadCount, hasMore = false) {
    const total = Math.max(0, Number(totalCount) || 0);
    const unread = Math.min(total, Math.max(0, Number(unreadCount) || 0));
    const label = hasMore ? `${total}+` : (total > 99 ? '99+' : String(total));
    const badge = document.getElementById('notiBadge');
    if (badge) {
        badge.hidden = total === 0;
        badge.textContent = label;
        badge.classList.toggle('has-unread', unread > 0);
        badge.classList.toggle('is-read', total > 0 && unread === 0);
    }
    const toggle = document.getElementById('notiToggle');
    if (toggle && typeof toggle.setAttribute === 'function') {
        const title = total === 0
            ? '알림 센터'
            : `알림 센터 · 알림 ${label}개${unread > 0 ? ` (새 알림 ${unread}개)` : ''}`;
        toggle.setAttribute('title', title);
    }
}

function openNotificationPanel(options = {}) {
    const panel = ensureNotificationPanel();
    panel.classList.add('is-open');
    updateNotificationToggle(true);
    if (options.markRead !== false) markAllNotisAsRead();
    if (options.prepareMessaging && typeof initMessagingPush === 'function') initMessagingPush();
    return panel;
}

function closeNotificationPanel() {
    const panel = document.getElementById('notiPanel');
    if (panel) panel.classList.remove('is-open');
    updateNotificationToggle(false);
}

function toggleNotificationPanel() {
    if (notificationPanelIsOpen()) {
        closeNotificationPanel();
        return;
    }
    // ⚡ 지연 로드(A-2): 사용자가 알림 버튼을 열 때만 메신저 SDK를 준비합니다.
    openNotificationPanel({ markRead: true, prepareMessaging: true });
}

function notificationCreatedAtMs(data) {
    const value = data?.createdAt || data?.createdAtMs;
    if (value?.toMillis) return Number(value.toMillis()) || 0;
    if (value?.toDate) return value.toDate().getTime() || 0;
    if (value instanceof Date) return value.getTime() || 0;
    if (typeof value === 'number') return value;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
}

const NOTIFICATION_VISIBLE_LIMIT = 20;

// ─── 알림 항목 표시 메타 ─────────────────────────────────────────────────────
// 아이콘·색조(tone)는 항목 상단 분류 칩에 쓰이며, 라벨은 notificationTypeLabel() 을 그대로 따릅니다.
const NOTIFICATION_TYPE_STYLE = {
    SCHEDULE_CHANGE: { icon: "🚢", tone: "info" },
    OPERATIONAL_NOTICE: { icon: "📢", tone: "info" },
    AUTO_BLIND: { icon: "🛡️", tone: "neutral" }
};

// settings/emergency_notice.level(danger · warn · info) → 공지 강도 칩 (label: 토스트·접근성용, short: 표의 '구분' 칸)
const NOTIFICATION_LEVEL_STYLE = {
    danger: { icon: "🚨", label: "긴급 공지", short: "긴급", tone: "danger" },
    warn: { icon: "⚠️", label: "주의 공지", short: "주의", tone: "warn" },
    info: { icon: "📢", label: "안전·운영 공지", short: "일반", tone: "info" }
};

// notifications.changes[].field → 항목 라벨과 표시 방식 (서버 detectVesselScheduleChanges 와 1:1)
const SCHEDULE_FIELD_META = {
    ATD: { label: "출항", kind: "time" },
    ETB: { label: "접안", kind: "time" },
    BERTH_NO: { label: "선석", kind: "text" },
    CANCELLED: { label: "상태", kind: "status", text: "운항 취소", tone: "danger" },
    SUSPENDED: { label: "상태", kind: "status", text: "운항 중단", tone: "warn" }
};

// 토스트에 실리는 본문 최대 길이 — 알림 창에서 전체를 보므로 토스트는 요약만 보냅니다.
const NOTIFICATION_TOAST_BODY_LIMIT = 80;

function stripLeadingEmoji(value) {
    return String(value || "").replace(/^[\p{Extended_Pictographic}\uFE0F\u200D]+[\s:·-]*/u, "").trim();
}

function truncateText(value, maxLength) {
    const text = String(value || "");
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** 선박명은 현장 관습대로 "OO호" 로 부릅니다. 이미 호 로 끝나면 붙이지 않습니다. */
function vesselDisplayName(name) {
    const value = String(name || "").trim();
    if (!value) return "";
    return /호$/.test(value) ? value : `${value}호`;
}

/** 제목 "OO 운항 정보 변경 안내 🚢" 에서 선박명만 떼어 냅니다. */
function vesselNameFromTitle(title) {
    const match = String(title || "").match(/^\s*(.+?)\s+운항 정보 변경 안내/);
    return match ? match[1].trim() : "";
}

function formatDurationLabel(minutes) {
    const total = Math.max(0, Math.round(Number(minutes) || 0));
    if (total < 60) return `${total}분`;
    const hours = Math.floor(total / 60);
    const rest = total % 60;
    return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

/** 분差 → "1시간 30분 지연" / "30분 조기" / "표기 변경". 없으면 빈 문자열. */
function formatScheduleDiffLabel(diffMinutes) {
    if (diffMinutes === null || diffMinutes === undefined || diffMinutes === "" || !Number.isFinite(Number(diffMinutes))) return "";
    const minutes = Math.round(Number(diffMinutes));
    if (minutes === 0) return "표기 변경";
    return `${formatDurationLabel(Math.abs(minutes))} ${minutes < 0 ? "조기" : "지연"}`;
}

/** "2026-12-02 08:00" → { dateKey, date: "12/02", time: "08:00" } (시각 없으면 time 은 "") */
function parseScheduleDateTime(value) {
    const match = String(value || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2}))?/);
    if (!match) return null;
    return {
        dateKey: `${match[1]}-${match[2]}-${match[3]}`,
        date: `${match[2].padStart(2, "0")}/${match[3].padStart(2, "0")}`,
        time: match[4] !== undefined ? `${match[4].padStart(2, "0")}:${match[5]}` : ""
    };
}

const NOTIFICATION_KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * "2026-12-02 08:00" (한국 표준시) → epoch ms. 서버의 parseDepartureTimeMs 와 같은 규칙입니다.
 * 시각이 없는 날짜-only 값은 그 날의 마지막 순간(23:59 KST)으로 봅니다.
 */
function scheduleDateTimeToMs(value) {
    const parsed = parseScheduleDateTime(value);
    if (!parsed) return null;
    const [year, month, day] = parsed.dateKey.split("-").map(Number);
    if (![year, month, day].every(Number.isFinite)) return null;
    if (!parsed.time) return Date.UTC(year, month - 1, day, 23, 59) - NOTIFICATION_KST_OFFSET_MS;
    const [hour, minute] = parsed.time.split(":").map(Number);
    if (![hour, minute].every(Number.isFinite)) return null;
    return Date.UTC(year, month - 1, day, hour, minute) - NOTIFICATION_KST_OFFSET_MS;
}

/**
 * 알림 문서가 가리키는 선박의 출항 예정 시각(ms). 선박 일정 변경 알림이 아니거나 알 수 없으면 null.
 * 서버가 저장한 departureAt(Ms) → 출항 변경 알림의 변경 후 값 → (구버전) 본문 순으로 해석합니다.
 */
function notificationDepartureAtMs(data) {
    if (String(data?.type || "") !== "SCHEDULE_CHANGE") return null;
    const stored = Number(data?.departureAtMs);
    if (Number.isFinite(stored) && stored > 0) return stored;
    const changes = Array.isArray(data?.changes) ? data.changes : [];
    const atdChange = changes.find((change) => String(change?.field || "").toUpperCase() === "ATD");
    const direct = scheduleDateTimeToMs(data?.departureAt) ?? scheduleDateTimeToMs(atdChange?.newValue);
    if (direct !== null) return direct;
    const parsed = parseScheduleChangeBody(data?.body);
    const bodyAtd = parsed?.changes?.find((change) => change.field === "ATD");
    return bodyAtd ? scheduleDateTimeToMs(bodyAtd.newValue) : null;
}

/** 출항시간이 지난 선박 일정 변경 알림인지 판정합니다. 출항 시각을 모르면 삭제하지 않습니다. */
function notificationHasDeparted(data, nowMs = Date.now()) {
    const departureMs = notificationDepartureAtMs(data);
    return departureMs !== null && departureMs <= nowMs;
}

/**
 * 이전→이후 시각을 화면용으로 줄입니다. 같은 날이면 이후 값은 시각만 보여 "12/02 08:00 → 09:30" 처럼 읽히게 합니다.
 * @returns {[string, string]}
 */
function formatScheduleValuePair(oldValue, newValue) {
    const oldParsed = parseScheduleDateTime(oldValue);
    const newParsed = parseScheduleDateTime(newValue);
    if (!oldParsed || !newParsed) return [String(oldValue || ""), String(newValue || "")];
    const sameDay = oldParsed.dateKey === newParsed.dateKey;
    return [
        oldParsed.time ? `${oldParsed.date} ${oldParsed.time}` : oldParsed.date,
        newParsed.time ? `${sameDay ? "" : `${newParsed.date} `}${newParsed.time}` : newParsed.date
    ];
}

function normalizeScheduleChange(change) {
    if (!change || typeof change !== "object") return null;
    const rawDiff = change.diffMinutes;
    return {
        field: String(change.field || "").toUpperCase(),
        oldValue: String(change.oldValue ?? "").trim(),
        newValue: String(change.newValue ?? "").trim(),
        diffMinutes: rawDiff === null || rawDiff === undefined || rawDiff === "" || !Number.isFinite(Number(rawDiff))
            ? null
            : Number(rawDiff)
    };
}

/** 서버 본문 형식의 지연 표기 "1.5시간 지연" / "30분 조기" → 분(조기는 음수) */
function parseScheduleDiffText(text) {
    const match = String(text || "").trim().match(/^([\d.]+)\s*(시간|분)\s*(지연|조기)$/);
    if (!match) return null;
    const amount = parseFloat(match[1]);
    if (!Number.isFinite(amount)) return null;
    const minutes = match[2] === "시간" ? Math.round(amount * 60) : Math.round(amount);
    return match[3] === "조기" ? -minutes : minutes;
}

/**
 * 구조화 changes 없이 본문만 있는 알림(구버전 문서 등)도 같은 레이아웃으로 보이게 본문을 해석합니다.
 * 서버 형식: "[터미널] 선박호: 출항 시각 변경 (이전 → 이후, 1.5시간 지연) · 선석 변경 (A1 → A2)"
 */
function parseScheduleChangeBody(body) {
    const head = String(body || "").trim().match(/^\[([^\]]+)\]\s*(.+?)호:\s*(.+)$/);
    if (!head) return null;
    const changes = head[3]
        .split(/\s*·\s*/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .map(parseScheduleChangeSegment)
        .filter(Boolean);
    if (!changes.length) return null;
    return { terminal: head[1].trim(), vesselName: head[2].trim(), changes };
}

function parseScheduleChangeSegment(segment) {
    let match = segment.match(/^(출항|접안) 시각 변경 \((.+?) → (.+?)(?:, (.+?))?\)$/);
    if (match) {
        return {
            field: match[1] === "출항" ? "ATD" : "ETB",
            oldValue: match[2].trim(),
            newValue: match[3].trim(),
            diffMinutes: parseScheduleDiffText(match[4])
        };
    }
    match = segment.match(/^선석 변경 \((.+?) → (.+?)\)$/);
    if (match) return { field: "BERTH_NO", oldValue: match[1].trim(), newValue: match[2].trim(), diffMinutes: null };
    if (segment === "운항 취소") return { field: "CANCELLED", oldValue: "", newValue: "CANCELLED", diffMinutes: null };
    if (segment === "운항 중단") return { field: "SUSPENDED", oldValue: "", newValue: "SUSPENDED", diffMinutes: null };
    // 알 수 없는 조각은 그대로 한 줄로 보여 주어 정보를 잃지 않습니다.
    return { field: "TEXT", oldValue: "", newValue: segment, diffMinutes: null };
}

/**
 * 일정 변경 알림 문서를 화면용 설명 { vesselName, terminal, changes } 로 정리합니다.
 * 구조화 필드(changes · vesselName · terminal) 를 우선 쓰고, 없으면 본문을 해석합니다.
 */
function describeScheduleChange(data) {
    const type = String(data?.type || "");
    if (type && type !== "SCHEDULE_CHANGE") return null;
    let changes = Array.isArray(data?.changes) && data.changes.length ? data.changes : null;
    let vesselName = String(data?.vesselName || "").trim();
    let terminal = String(data?.terminal || "").trim();
    if (!changes) {
        const parsed = parseScheduleChangeBody(data?.body);
        if (!parsed) return null;
        changes = parsed.changes;
        terminal = terminal || parsed.terminal;
        vesselName = vesselName || parsed.vesselName;
    }
    if (!vesselName) vesselName = vesselNameFromTitle(data?.title);
    return {
        vesselName: vesselDisplayName(vesselName),
        terminal,
        changes: changes.map(normalizeScheduleChange).filter(Boolean)
    };
}

/** app.js notifyAdminAutoBlind 본문 형식: "[게시판] 작성자(이름)의 게시물이 자동 숨김 처리되었습니다. 사유: 이유 (발췌)" */
function parseAutoBlindBody(body) {
    const match = String(body || "").trim()
        .match(/^\[([^\]]*)\]\s*작성자\(([^)]*)\)의 게시물이 자동 숨김 처리되었습니다\.\s*사유:\s*(.*?)\s*\((.*)\)\s*$/);
    if (!match) return null;
    return { category: match[1].trim(), author: match[2].trim(), reason: match[3].trim(), snippet: match[4].trim() };
}

function renderUnreadDot(isUnread) {
    return isUnread ? '<span class="noti-unread-dot" title="새 알림" aria-label="새 알림"></span>' : "";
}

/** 좁은 화면(compact)에서만 보이는 받은 시각 캡션 — '받은 시각' 열 대신 첫 열 아래에 붙입니다. */
function renderTimeCaption(isUnread, timeLabel) {
    return `<span class="noti-compact-only noti-time-caption">${renderUnreadDot(isUnread)}${timeLabel}</span>`;
}

const NOTIFICATION_EMPTY_CELL = '<span class="noti-cell-empty">—</span>';

function renderScheduleDiffChip(diffMinutes) {
    const label = formatScheduleDiffLabel(diffMinutes);
    if (!label) return "";
    const minutes = Math.round(Number(diffMinutes));
    const tone = minutes === 0 ? "neutral" : (minutes < 0 ? "early" : "delay");
    return `<span class="noti-chip noti-chip--${tone}">${label}</span>`;
}

/** 표의 칸은 각각 따로 읽히므로 이전/이후 모두 "12/02 08:00" 형식으로 일관되게 보여 줍니다. */
function formatScheduleCell(value) {
    const parsed = parseScheduleDateTime(value);
    if (!parsed) return String(value || "").trim();
    return parsed.time ? `${parsed.date} ${parsed.time}` : parsed.date;
}

/**
 * 변경 한 건 → 표의 칸들. 데스크톱은 변경 전/후·지연 칩이 각각 칸(old · next · diff), 좁은 화면은 두 값을 세로로 쌓은 한 칸(pair)과 변경 항목 아래 칩(diffChip).
 */
function scheduleChangeCells(change) {
    const fieldMeta = SCHEDULE_FIELD_META[change.field] || { label: "변경", kind: "raw" };
    const field = escapeNotificationHtml(fieldMeta.label);
    if (fieldMeta.kind === "status") {
        const chip = `<span class="noti-chip noti-chip--${fieldMeta.tone}">${fieldMeta.text}</span>`;
        return { field, old: NOTIFICATION_EMPTY_CELL, next: chip, pair: chip, diff: NOTIFICATION_EMPTY_CELL, diffChip: "" };
    }
    if (fieldMeta.kind === "raw") {
        const text = escapeNotificationHtml(change.newValue || change.oldValue) || NOTIFICATION_EMPTY_CELL;
        return { field, old: NOTIFICATION_EMPTY_CELL, next: text, pair: text, diff: NOTIFICATION_EMPTY_CELL, diffChip: "" };
    }
    const isTime = fieldMeta.kind === "time";
    const format = (value) => (value ? escapeNotificationHtml(isTime ? formatScheduleCell(value) : value) : NOTIFICATION_EMPTY_CELL);
    // 좁은 화면용: 같은 날이면 "12/02 08:00 / → 09:30" 처럼 이후 값에서 날짜를 생략해 폭을 줄입니다.
    const [pairOld, pairNew] = isTime ? formatScheduleValuePair(change.oldValue, change.newValue) : [change.oldValue, change.newValue];
    const pair = [
        pairOld ? `<span class="noti-cell-muted">${escapeNotificationHtml(pairOld)}</span>` : "",
        pairNew ? `<span class="noti-cell-key">→ ${escapeNotificationHtml(pairNew)}</span>` : ""
    ].filter(Boolean).join("") || NOTIFICATION_EMPTY_CELL;
    const diffChip = renderScheduleDiffChip(change.diffMinutes);
    return {
        field,
        old: format(change.oldValue),
        next: change.newValue ? format(change.newValue) : NOTIFICATION_EMPTY_CELL,
        pair,
        diff: diffChip || NOTIFICATION_EMPTY_CELL,
        diffChip
    };
}

/**
 * 선박 일정 변경 표 — 알림 한 건 = tbody 하나(행 묶음), 변경 항목마다 한 행.
 * 첫 행에만 선박명·터미널·받은 시각을 싣고 이어지는 행은 비워 같은 선박의 추가 변경임을 보여 줍니다.
 * 열 구성은 CSS 가 화면 폭에 맞춰 고릅니다 — 넓은 화면: 변경 전/후 각각 한 열, 좁은 화면: 두 값을 세로로 쌓은 한 열(noti-compact-only).
 */
function renderScheduleRowGroup(data, isUnread) {
    const timeLabel = escapeNotificationHtml(notificationTimeLabel(data.createdAt || data.createdAtMs));
    const timeCell = `<td class="noti-cell-time noti-desktop-only">${renderUnreadDot(isUnread)}${timeLabel}</td>`;
    const described = describeScheduleChange(data);
    if (!described || !described.changes.length) {
        // 구조화 필드·본문 어느 쪽으로도 해석하지 못한 알림은 제목+본문을 한 행에 그대로 싣습니다(열 수가 화면 모드마다 달라 두 벌을 둡니다: 넓은 화면 6열, 좁은 화면 3열).
        const title = escapeNotificationHtml(String(data?.title || "").trim() || "알림");
        const body = String(data?.body || "").trim();
        const content = `${body ? renderNotificationBody(body, "noti-item-body--clamp-3") : ""}`;
        return `
            <tbody class="noti-rowgroup${isUnread ? " is-unread" : ""}">
                <tr>
                    <td class="noti-cell-fallback noti-desktop-only" colspan="5"><strong>${title}</strong>${content}</td>
                    ${timeCell}
                    <td class="noti-cell-fallback noti-compact-only" colspan="3"><strong>${title}</strong>${renderTimeCaption(isUnread, timeLabel)}${content}</td>
                </tr>
            </tbody>`;
    }
    const vessel = escapeNotificationHtml(described.vesselName || "선박");
    const terminal = described.terminal
        ? `<span class="noti-chip noti-chip--terminal">${escapeNotificationHtml(described.terminal)}</span>`
        : "";
    const rows = described.changes.map((change, index) => {
        const cells = scheduleChangeCells(change);
        const vesselCell = index ? "" : `<div class="noti-vessel"><span class="noti-vessel-name">${vessel}</span>${terminal}</div>${renderTimeCaption(isUnread, timeLabel)}`;
        // 좁은 화면에서는 지연/조기 칩이 자기 열 대신 변경 항목 아래에 붙습니다.
        const diffUnderField = cells.diffChip ? `<span class="noti-compact-only noti-sub-diff">${cells.diffChip}</span>` : "";
        return `
                <tr${index ? ' class="is-continuation"' : ""}>
                    <td class="noti-cell-strong noti-cell-vessel">${vesselCell}</td>
                    <td class="noti-cell-sub">${cells.field}${diffUnderField}</td>
                    <td class="noti-cell-muted noti-desktop-only">${cells.old}</td>
                    <td class="noti-cell-key noti-desktop-only">${cells.next}</td>
                    <td class="noti-cell-pair noti-compact-only">${cells.pair}</td>
                    <td class="noti-cell-diff noti-desktop-only">${cells.diff}</td>
                    ${index ? '<td class="noti-cell-time noti-desktop-only"></td>' : timeCell}
                </tr>`;
    }).join("");
    return `<tbody class="noti-rowgroup${isUnread ? " is-unread" : ""}">${rows}</tbody>`;
}

/** 길고 넘치는 본문(공지 등)은 접어 두고 "더 보기" 로 펼칩니다. 버튼은 넘칠 때만 CSS 로 보입니다. */
function renderNotificationBody(body, extraClass = "") {
    return `
                <p class="noti-item-body${extraClass ? ` ${extraClass}` : ""}">${escapeNotificationHtml(body)}</p>
                <button type="button" class="noti-item-more" onclick="toggleNotificationItem(this)" aria-expanded="false">더 보기</button>`;
}

function renderNoticeRowGroup(data, isUnread) {
    const level = NOTIFICATION_LEVEL_STYLE[String(data?.level || "")] ? String(data.level) : "danger";
    const levelMeta = NOTIFICATION_LEVEL_STYLE[level];
    const title = escapeNotificationHtml(String(data?.title || "").trim() || "안전·운영 공지");
    const body = String(data?.body || "").trim();
    const timeLabel = escapeNotificationHtml(notificationTimeLabel(data.createdAt || data.createdAtMs));
    return `
            <tbody class="noti-rowgroup${isUnread ? " is-unread" : ""}">
                <tr>
                    <td class="noti-cell-level"><span class="noti-item-type noti-item-type--${levelMeta.tone}"><span aria-hidden="true">${levelMeta.icon}</span>${levelMeta.short}</span></td>
                    <td class="noti-cell-strong">${title}${renderTimeCaption(isUnread, timeLabel)}</td>
                    <td class="noti-cell-body">${body ? renderNotificationBody(body) : NOTIFICATION_EMPTY_CELL}</td>
                    <td class="noti-cell-time noti-desktop-only">${renderUnreadDot(isUnread)}${timeLabel}</td>
                </tr>
            </tbody>`;
}

function renderAutoBlindRowGroup(data, isUnread) {
    const parsed = parseAutoBlindBody(data?.body);
    const timeLabel = escapeNotificationHtml(notificationTimeLabel(data.createdAt || data.createdAtMs));
    const cell = (value, className = "") => `<td${className ? ` class="${className}"` : ""}>${value ? escapeNotificationHtml(value) : NOTIFICATION_EMPTY_CELL}</td>`;
    const category = String(data?.category || parsed?.category || "").trim();
    const author = String(parsed?.author || "").trim();
    const snippet = String(parsed?.snippet || "").trim();
    // 좁은 화면에서는 작성자·받은 시각이 게시판 칸 아래 작은 캡션으로 내려옵니다(작성자 열은 noti-desktop-only).
    const firstCell = `${category ? escapeNotificationHtml(category) : NOTIFICATION_EMPTY_CELL}`
        + (author ? `<span class="noti-compact-only noti-sub-caption">${escapeNotificationHtml(author)}</span>` : "")
        + renderTimeCaption(isUnread, timeLabel);
    // 본문을 해석하지 못한 알림은 제목+본문을 '내용' 칸에 그대로 싣습니다.
    const contentCell = parsed
        ? cell(snippet, "noti-cell-body")
        : `<td class="noti-cell-body"><strong>${escapeNotificationHtml(stripLeadingEmoji(String(data?.title || "").trim()) || "커뮤니티 자동 숨김")}</strong>${String(data?.body || "").trim() ? renderNotificationBody(String(data.body).trim(), "noti-item-body--clamp-3") : ""}</td>`;
    return `
            <tbody class="noti-rowgroup${isUnread ? " is-unread" : ""}">
                <tr>
                    <td class="noti-cell-strong">${firstCell}</td>
                    <td class="noti-desktop-only">${author ? escapeNotificationHtml(author) : NOTIFICATION_EMPTY_CELL}</td>
                    ${cell(String(data?.reason || parsed?.reason || "").trim(), "noti-cell-key")}
                    ${contentCell}
                    <td class="noti-cell-time noti-desktop-only">${renderUnreadDot(isUnread)}${timeLabel}</td>
                </tr>
            </tbody>`;
}

function renderGenericRowGroup(data, isUnread) {
    const title = escapeNotificationHtml(String(data?.title || "").trim() || "알림");
    const body = String(data?.body || "").trim();
    const timeLabel = escapeNotificationHtml(notificationTimeLabel(data.createdAt || data.createdAtMs));
    return `
            <tbody class="noti-rowgroup${isUnread ? " is-unread" : ""}">
                <tr>
                    <td class="noti-cell-strong">${title}${renderTimeCaption(isUnread, timeLabel)}</td>
                    <td class="noti-cell-body">${body ? renderNotificationBody(body, "noti-item-body--clamp-3") : NOTIFICATION_EMPTY_CELL}</td>
                    <td class="noti-cell-time noti-desktop-only">${renderUnreadDot(isUnread)}${timeLabel}</td>
                </tr>
            </tbody>`;
}

/** 유형별 그룹 표시 순서. 목록에 없는 유형은 맨 뒤 '기타 알림' 으로 묶입니다. */
const NOTIFICATION_GROUP_ORDER = ["SCHEDULE_CHANGE", "OPERATIONAL_NOTICE", "AUTO_BLIND"];

function notificationGroupOrderIndex(type) {
    const index = NOTIFICATION_GROUP_ORDER.indexOf(type);
    return index === -1 ? NOTIFICATION_GROUP_ORDER.length : index;
}

function notificationGroupMeta(type) {
    const style = NOTIFICATION_TYPE_STYLE[type];
    return style
        ? { icon: style.icon, label: notificationTypeLabel(type), tone: style.tone }
        : { icon: "🔔", label: "기타 알림", tone: "neutral" };
}

/** 유형 하나 = 섹션 하나. 섹션 머리에 분류 칩·건수·새 알림 수, 아래에 해당 유형에 맞는 열 구성의 표. */
function renderNotificationGroup(type, entries) {
    const meta = notificationGroupMeta(type);
    const unread = entries.filter((entry) => entry.isUnread).length;
    const rowGroups = (renderer) => entries.map((entry) => renderer(entry.data, entry.isUnread)).join("");
    let table = "";
    if (type === "SCHEDULE_CHANGE") {
        table = `<table class="noti-table noti-table--schedule"><thead><tr><th scope="col">선박</th><th scope="col">변경</th><th scope="col" class="noti-desktop-only">변경 전</th><th scope="col" class="noti-desktop-only">변경 후</th><th scope="col" class="noti-compact-only">변경 전 → 후</th><th scope="col" class="noti-desktop-only">지연/조기</th><th scope="col" class="noti-desktop-only">받은 시각</th></tr></thead>${rowGroups(renderScheduleRowGroup)}</table>`;
    } else if (type === "OPERATIONAL_NOTICE") {
        table = `<table class="noti-table noti-table--notice"><thead><tr><th scope="col">구분</th><th scope="col">제목</th><th scope="col">내용</th><th scope="col" class="noti-desktop-only">받은 시각</th></tr></thead>${rowGroups(renderNoticeRowGroup)}</table>`;
    } else if (type === "AUTO_BLIND") {
        table = `<table class="noti-table noti-table--auto-blind"><thead><tr><th scope="col">게시판</th><th scope="col" class="noti-desktop-only">작성자</th><th scope="col">사유</th><th scope="col">내용</th><th scope="col" class="noti-desktop-only">받은 시각</th></tr></thead>${rowGroups(renderAutoBlindRowGroup)}</table>`;
    } else {
        table = `<table class="noti-table noti-table--generic"><thead><tr><th scope="col">제목</th><th scope="col">내용</th><th scope="col" class="noti-desktop-only">받은 시각</th></tr></thead>${rowGroups(renderGenericRowGroup)}</table>`;
    }
    return `
        <section class="noti-group" data-type="${escapeNotificationHtml(type)}">
            <div class="noti-group-head">
                <span class="noti-item-type noti-item-type--${meta.tone}"><span aria-hidden="true">${meta.icon}</span>${escapeNotificationHtml(meta.label)}</span>
                <span class="noti-group-count">${entries.length}건</span>
                ${unread ? `<span class="noti-group-unread">새 알림 ${unread}건</span>` : ""}
            </div>
            <div class="noti-table-wrap">${table}</div>
        </section>`;
}

/** 알림 목록 전체 = 유형별 섹션 모음. 각 섹션 안에서는 최신순(전달받은 순서)을 유지합니다. */
function renderNotificationGroups(entries) {
    const groups = new Map();
    for (const entry of entries) {
        const key = String(entry.data?.type || "");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
    }
    const sections = [...groups.keys()]
        .sort((left, right) => notificationGroupOrderIndex(left) - notificationGroupOrderIndex(right))
        .map((key) => renderNotificationGroup(key, groups.get(key)))
        .join("");
    return `<div class="noti-groups">${sections}</div>`;
}

/** 접힌 본문이 실제로 넘치는 행에만 is-overflowing 을 달아 "더 보기" 버튼을 보이게 합니다. */
function markOverflowingNotificationBodies(list) {
    if (!list || typeof list.querySelectorAll !== "function") return;
    let bodies;
    try {
        bodies = list.querySelectorAll(".noti-item-body");
    } catch (_) {
        return;
    }
    if (!bodies || typeof bodies.forEach !== "function") return;
    bodies.forEach((body) => {
        if (typeof body.closest !== "function") return;
        const row = body.closest("tr, .noti-item");
        if (row && body.scrollHeight > body.clientHeight + 1) row.classList.add("is-overflowing");
    });
}

function toggleNotificationItem(button) {
    const row = button && typeof button.closest === "function" ? button.closest("tr, .noti-item") : null;
    if (!row) return;
    const expanded = row.classList.toggle("is-expanded");
    button.setAttribute("aria-expanded", expanded ? "true" : "false");
    button.textContent = expanded ? "접기" : "더 보기";
}

/** 토스트용 한 줄 요약 — 알림 창에서 전체를 보므로 여기서는 핵심만 전달합니다. */
function scheduleChangeSummary(described) {
    const first = described.changes[0];
    const fieldMeta = SCHEDULE_FIELD_META[first.field] || { label: "변경", kind: "raw" };
    const vessel = described.vesselName || "선박";
    let head;
    if (fieldMeta.kind === "status") {
        head = `${vessel} ${fieldMeta.text}`;
    } else {
        const newDisplay = fieldMeta.kind === "time"
            ? formatScheduleValuePair(first.oldValue, first.newValue)[1]
            : (first.newValue || first.oldValue);
        const diff = formatScheduleDiffLabel(first.diffMinutes);
        head = `${vessel} ${fieldMeta.label}${newDisplay ? ` ${newDisplay}` : ""}${diff ? ` (${diff})` : ""}`;
    }
    return described.changes.length > 1 ? `${head} 외 ${described.changes.length - 1}건 변경` : head;
}

function notificationToastText(data) {
    const type = String(data?.type || "");
    if (type === "SCHEDULE_CHANGE") {
        const described = describeScheduleChange(data);
        if (described && described.changes.length) return `🚢 ${scheduleChangeSummary(described)}`;
    }
    const title = stripLeadingEmoji(String(data?.title || "").trim()) || "새 알림";
    if (type === "OPERATIONAL_NOTICE") {
        // 토스트는 한 줄이므로 본문의 줄바꿈·연속 공백을 하나로 접습니다.
        const body = truncateText(String(data?.body || "").replace(/\s+/g, " ").trim(), NOTIFICATION_TOAST_BODY_LIMIT);
        return `🚨 ${title}${body ? ` · ${body}` : ""}`;
    }
    if (type === "AUTO_BLIND") {
        const parsed = parseAutoBlindBody(data?.body);
        const facts = [String(data?.category || parsed?.category || "").trim(), String(data?.reason || parsed?.reason || "").trim()]
            .filter(Boolean)
            .join(" · ");
        return `🛡️ ${title}${facts ? ` · ${facts}` : ""}`;
    }
    const body = truncateText(String(data?.body || "").replace(/\s+/g, " ").trim(), NOTIFICATION_TOAST_BODY_LIMIT);
    return `🔔 ${title}${body ? ` · ${body}` : ""}`;
}

function allNotificationDocs(snapshot) {
    const docs = [];
    snapshot?.forEach?.((doc) => docs.push(doc));
    return docs;
}

/** 출항시간이 지나 숨겨야 할 알림의 id 집합 */
function departedNotificationIds(snapshot, nowMs) {
    const ids = new Set();
    for (const doc of allNotificationDocs(snapshot)) {
        const id = String(doc?.id || '');
        if (id && notificationHasDeparted(doc?.data?.() || {}, nowMs)) ids.add(id);
    }
    return ids;
}

/** 화면에 보여 줄 알림(출항시간이 지난 선박 일정 변경 알림 제외)을 최신순으로 정렬한 목록 */
function activeNotificationDocs(snapshot) {
    const nowMs = Date.now();
    // 서버가 문서를 지우기 전이라도 출항시간이 지난 순간 바로 숨깁니다.
    return allNotificationDocs(snapshot)
        .filter((doc) => !notificationHasDeparted(doc?.data?.() || {}, nowMs))
        .sort((left, right) => {
            const diff = notificationCreatedAtMs(right?.data?.()) - notificationCreatedAtMs(left?.data?.());
            return diff || String(right?.id || '').localeCompare(String(left?.id || ''));
        });
}

// 출항시간이 지나면 알림이 사라져야 하므로, 스냅샷이 바뀌지 않아도 주기적으로 다시 판정합니다.
const NOTIFICATION_DEPARTURE_CHECK_INTERVAL_MS = 30_000;

function sameNotificationIdSet(left, right) {
    if (left.size !== right.size) return false;
    for (const id of left) if (!right.has(id)) return false;
    return true;
}

function refreshDepartedNotifications() {
    if (!notiLastSnapshot) return;
    const next = departedNotificationIds(notiLastSnapshot, Date.now());
    if (sameNotificationIdSet(next, notiDepartedIds)) return;
    notiDepartedIds = next;
    renderNotificationRows(notiLastSnapshot);
}

function startDepartureTicker() {
    if (notiDepartureTimer !== null || typeof setInterval !== 'function') return;
    notiDepartureTimer = setInterval(refreshDepartedNotifications, NOTIFICATION_DEPARTURE_CHECK_INTERVAL_MS);
}

function stopDepartureTicker() {
    if (notiDepartureTimer === null) return;
    if (typeof clearInterval === 'function') clearInterval(notiDepartureTimer);
    notiDepartureTimer = null;
}

function renderNotificationRows(snapshot) {
    let unreadCount = 0;
    let html = '';
    const activeDocs = activeNotificationDocs(snapshot);
    const docs = activeDocs.slice(0, NOTIFICATION_VISIBLE_LIMIT);
    // 복합 색인 대체 조회(제한 없음)일 때만 20건을 넘는 알림이 더 있는지 알 수 있습니다.
    const hasMore = activeDocs.length > NOTIFICATION_VISIBLE_LIMIT;
    if (!docs.length) {
        html = '<div class="noti-empty-state"><span aria-hidden="true">✨</span><strong>도착한 알림이 없습니다.</strong><p>새 소식이 생기면 이 창으로 바로 알려드릴게요.</p></div>';
    } else {
        const entries = docs.map((doc) => {
            const data = doc.data() || {};
            const isUnread = !data.read;
            if (isUnread) unreadCount += 1;
            return { data, isUnread };
        });
        html = renderNotificationGroups(entries);
    }

    const list = document.getElementById('notiList');
    if (list) {
        list.innerHTML = html;
        markOverflowingNotificationBodies(list);
    }
    updateNotificationBadge(docs.length, unreadCount, hasMore);
    const summary = document.getElementById('notiPanelUnread');
    if (summary) {
        const totalLabel = `알림 ${docs.length}${hasMore ? '+' : ''}개`;
        summary.textContent = !docs.length
            ? '새 알림 없음'
            : (unreadCount > 0 ? `${totalLabel} · 새 알림 ${unreadCount}개` : `${totalLabel} · 모두 확인함`);
    }
    return unreadCount;
}

function showIncomingNotification(data) {
    // 자동으로 패널을 띄우거나 토스트를 보여주는 것만으로는 사용자가 알림을 확인한 것이 아닙니다.
    // 사용자가 직접 열었거나 이미 패널을 보고 있을 때에만 미확인 알림을 읽음 처리합니다.
    const panelWasAlreadyOpen = notificationPanelIsOpen();
    openNotificationPanel({ markRead: panelWasAlreadyOpen });
    if (typeof showToast === 'function') showToast(notificationToastText(data));
}

function reportNotificationFailure(scope, error, message) {
    try { console.warn(`[알림] ${scope}:`, error); } catch (_) {}
    if (typeof reportFailure === 'function') {
        reportFailure(scope, error, message);
    } else if (message && typeof showToast === 'function') {
        showToast(message);
    }
}

/**
 * 앱 셸 서비스 워커와 FCM 워커가 같은 루트 범위를 서로 덮어쓰지 않도록 분리합니다.
 * Firebase Messaging에는 명시적으로 이 등록 정보를 넘겨야 백그라운드 푸시를 안정적으로 받습니다.
 */
async function registerFcmServiceWorker() {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null;
    if (fcmServiceWorkerRegistrationPromise) return fcmServiceWorkerRegistrationPromise;
    const scope = '/firebase-cloud-messaging-push-scope';
    fcmServiceWorkerRegistrationPromise = (async () => {
        const existing = typeof navigator.serviceWorker.getRegistration === 'function'
            ? await navigator.serviceWorker.getRegistration(scope)
            : null;
        return existing || navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope });
    })().catch((error) => {
        fcmServiceWorkerRegistrationPromise = null;
        throw error;
    });
    return fcmServiceWorkerRegistrationPromise;
}

async function saveFcmToken(userId, token) {
    if (!token || typeof db === 'undefined' || !db || !db.collection) return false;
    await db.collection('user_profiles').doc(userId).set({
        fcmToken: token,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
}

function attachForegroundMessageHandler(messaging) {
    if (fcmForegroundListenerAttached || !messaging || typeof messaging.onMessage !== 'function') return;
    fcmForegroundListenerAttached = true;
    messaging.onMessage((payload) => {
        console.log('Message received: ', payload);
        const notification = payload?.notification || payload?.data || {};
        showIncomingNotification(notification);
    });
}

async function initMessagingPush(userId) {
    const targetUser = userId || (typeof currentWorkerId !== 'undefined' ? currentWorkerId : null);
    if (!targetUser) return false;
    if (fcmRegisteredUserId === targetUser && fcmMessagingInstance) return true;
    if (fcmInitPromise) return fcmInitPromise;

    fcmInitPromise = (async () => {
        // ⚡ 지연 로드(A-2): 메신저 SDK가 아직 없으면 이 시점에 내려받습니다.
        if (typeof ensureFirebaseMessagingLoaded === 'function') {
            const sdkReady = await ensureFirebaseMessagingLoaded();
            if (!sdkReady) throw new Error('firebase-messaging SDK를 불러오지 못했습니다.');
        }
        if (typeof window === 'undefined' || !('Notification' in window) || typeof firebase === 'undefined' || !firebase.messaging) {
            throw new Error('이 브라우저는 웹 푸시 알림을 지원하지 않습니다.');
        }

        const permission = Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission();
        if (permission !== 'granted') return false;

        const fetchConfig = async () => {
            try {
                const res = await fetch('/api/config');
                if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
                    return await res.json();
                }
            } catch (_) {}
            if (typeof FALLBACK_PRODUCTION_API_ORIGIN === 'string' && typeof window !== 'undefined' && window.location && window.location.origin !== FALLBACK_PRODUCTION_API_ORIGIN) {
                try {
                    const fallbackRes = await fetch(`${FALLBACK_PRODUCTION_API_ORIGIN}/api/config`);
                    if (fallbackRes.ok && (fallbackRes.headers.get('content-type') || '').includes('application/json')) {
                        return await fallbackRes.json();
                    }
                } catch (_) {}
            }
            return null;
        };

        const [config, registration] = await Promise.all([
            fetchConfig(),
            registerFcmServiceWorker()
        ]);
        if (!config?.vapidKey) throw new Error('서버의 Web Push VAPID 키가 설정되지 않았습니다.');
        if (!registration) throw new Error('FCM 서비스 워커를 등록하지 못했습니다.');

        const messaging = firebase.messaging();
        const getTokenOptions = {
            vapidKey: config.vapidKey,
            serviceWorkerRegistration: registration
        };
        const currentToken = await messaging.getToken(getTokenOptions);
        if (!currentToken) throw new Error('FCM 등록 토큰을 받지 못했습니다.');
        await saveFcmToken(targetUser, currentToken);

        fcmMessagingInstance = messaging;
        fcmRegisteredUserId = targetUser;
        fcmTokenOptions = getTokenOptions;
        attachForegroundMessageHandler(messaging);
        if (typeof messaging.onTokenRefresh === 'function') {
            messaging.onTokenRefresh(async () => {
                try {
                    const refreshedToken = await messaging.getToken(fcmTokenOptions || getTokenOptions);
                    if (refreshedToken && fcmRegisteredUserId) await saveFcmToken(fcmRegisteredUserId, refreshedToken);
                } catch (error) {
                    reportNotificationFailure('FCM 토큰 갱신 실패', error, '⚠️ 알림 등록을 갱신하지 못했습니다. 알림 버튼을 다시 눌러 주세요.');
                }
            });
        }
        return true;
    })().catch((error) => {
        reportNotificationFailure('FCM 푸시 초기화 실패', error, '⚠️ 푸시 알림을 준비하지 못했습니다. 브라우저 알림 권한과 네트워크를 확인해 주세요.');
        return false;
    }).finally(() => {
        fcmInitPromise = null;
    });
    return fcmInitPromise;
}

function notificationNeedsIndexFallback(error) {
    const code = String(error?.code || '').toLowerCase();
    const message = String(error?.message || '').toLowerCase();
    return code === 'failed-precondition' || /index/.test(message);
}

function subscribeToNotifications(userId, version, useFallbackQuery) {
    if (version !== notiSubscriptionVersion || String(userId) !== notiActiveUserId) return;
    try {
        let query = db.collection('notifications').where('userId', '==', userId);
        // userId + createdAt 복합 인덱스가 배포되기 전에도 알림 창이 끊기지 않도록,
        // 실패 시에는 userId 단일 조건으로 실시간 구독 후 브라우저에서 최신 순으로 정렬합니다.
        if (!useFallbackQuery) query = query.orderBy('createdAt', 'desc').limit(20);
        const unsubscribe = query.onSnapshot((snapshot) => {
            if (version !== notiSubscriptionVersion || String(userId) !== notiActiveUserId) return;
            const isInitialSnapshot = !notiInitialSnapshotLoaded;
            const additions = !isInitialSnapshot && typeof snapshot.docChanges === 'function'
                ? snapshot.docChanges().filter((change) => change.type === 'added')
                : [];
            notiLastSnapshot = snapshot;
            notiDepartedIds = departedNotificationIds(snapshot, Date.now());
            renderNotificationRows(snapshot);
            notiInitialSnapshotLoaded = true;

            additions.forEach((change) => {
                const id = String(change.doc?.id || '');
                if (id && notiAnnouncedIds.has(id)) return;
                if (id) notiAnnouncedIds.add(id);
                const data = change.doc?.data?.() || {};
                // 이미 출항한 선박의 알림은 창을 띄우지 않습니다(목록에서도 바로 숨겨집니다).
                if (notificationHasDeparted(data, Date.now())) return;
                showIncomingNotification(data);
            });
        }, (error) => {
            if (version !== notiSubscriptionVersion || String(userId) !== notiActiveUserId) return;
            if (!useFallbackQuery && notificationNeedsIndexFallback(error)) {
                try { console.warn('[알림] 복합 인덱스가 준비될 때까지 대체 실시간 조회를 사용합니다.', error); } catch (_) {}
                try { notiUnsubscribe?.(); } catch (_) {}
                notiUnsubscribe = null;
                notiInitialSnapshotLoaded = false;
                notiAnnouncedIds = new Set();
                subscribeToNotifications(userId, version, true);
                return;
            }
            reportNotificationFailure('알림 센터 연결 실패', error, '⚠️ 알림 센터를 실시간으로 연결하지 못했습니다.');
        });
        if (version === notiSubscriptionVersion) notiUnsubscribe = unsubscribe;
        else {
            try { unsubscribe?.(); } catch (_) {}
        }
    } catch (error) {
        if (!useFallbackQuery && notificationNeedsIndexFallback(error)) {
            subscribeToNotifications(userId, version, true);
            return;
        }
        reportNotificationFailure('알림 구독 설정 실패', error, '⚠️ 알림 센터를 준비하지 못했습니다.');
    }
}

async function initNotifications(userId) {
    if (!userId) return;
    if (typeof db === 'undefined' || !db || !db.collection) return;
    const version = ++notiSubscriptionVersion;
    if (notiUnsubscribe) {
        try { notiUnsubscribe(); } catch (_) {}
        notiUnsubscribe = null;
    }
    notiActiveUserId = String(userId);
    notiInitialSnapshotLoaded = false;
    notiAnnouncedIds = new Set();
    notiLastSnapshot = null;
    notiDepartedIds = new Set();
    startDepartureTicker();

    // 기존 로그인 정보(localStorage)가 먼저 복원되어도 Firestore 구독은 인증 완료 뒤에 시작합니다.
    try {
        if (typeof ensureAnonymousAuth === 'function') await ensureAnonymousAuth();
    } catch (error) {
        try { console.warn('[알림] Firebase 인증 준비 실패:', error); } catch (_) {}
    }
    if (version !== notiSubscriptionVersion || notiActiveUserId !== String(userId)) return;
    subscribeToNotifications(userId, version, false);
}

function stopNotifications() {
    // 인증 대기 중이던 이전 구독이 로그아웃 뒤 다시 붙지 않도록 무효화합니다.
    notiSubscriptionVersion += 1;
    if (notiUnsubscribe) {
        try { notiUnsubscribe(); } catch (_) {}
        notiUnsubscribe = null;
    }
    notiActiveUserId = "";
    notiInitialSnapshotLoaded = false;
    notiAnnouncedIds = new Set();
    notiLastSnapshot = null;
    notiDepartedIds = new Set();
    stopDepartureTicker();
    // 다음 로그인은 토큰을 해당 계정에 다시 연결해야 합니다.
    fcmRegisteredUserId = "";
    if (typeof document === 'undefined') return;
    closeNotificationPanel();
    updateNotificationBadge(0, 0);
    const list = document.getElementById('notiList');
    if (list) list.innerHTML = '<div class="noti-empty-state"><span aria-hidden="true">🔒</span><strong>로그인 후 알림을 확인할 수 있습니다.</strong></div>';
}

function markAllNotisAsRead() {
    if (typeof currentWorkerId === 'undefined' || !currentWorkerId || typeof db === 'undefined' || !db || !db.collection) return;
    const readTimestamp = (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue)
        ? firebase.firestore.FieldValue.serverTimestamp()
        : new Date();
    db.collection('notifications')
        .where('userId', '==', currentWorkerId)
        .where('read', '==', false)
        .get()
        .then((snapshot) => {
            if (snapshot.empty) return;
            const batch = db.batch();
            snapshot.forEach((doc) => {
                batch.update(doc.ref, {
                    read: true,
                    readAt: readTimestamp
                });
            });
            return batch.commit();
        })
        .catch((error) => console.warn('알림 읽기 조회/갱신 실패:', error));
}

if (typeof window !== 'undefined') {
    window.toggleNotificationPanel = toggleNotificationPanel;
    window.openNotificationPanel = openNotificationPanel;
    window.closeNotificationPanel = closeNotificationPanel;
    window.initNotifications = initNotifications;
    window.initMessagingPush = initMessagingPush;
    window.markAllNotisAsRead = markAllNotisAsRead;
    window.stopNotifications = stopNotifications;
    window.toggleNotificationItem = toggleNotificationItem;
    window.addEventListener?.('keydown', (event) => {
        if (event.key === 'Escape' && notificationPanelIsOpen()) closeNotificationPanel();
    });
}
