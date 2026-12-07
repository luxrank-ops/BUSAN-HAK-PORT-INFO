// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================
/* ❤️ 게시판 좋아요 공통 모듈 (2026-12-07 추가)
 *
 *  · 자유게시판(왁자지껄) · 선박 도감 · 공지사항 · 각 게시글의 댓글에
 *    공통으로 쓰는 좋아요(❤️) 로직을 한 곳에 모읍니다.
 *  · 저장 형태: 문서 필드 `likedBy = { [uid]: true }`
 *    (터미널 A/S 요청 게시판과 같은 규약 · firestore.rules 의 isValidLikeToggle 규칙과 1:1)
 *  · 중복 좋아요 방지: 서버 규칙이 "자기 UID 키 하나만" 바꾸도록 막아 줍니다.
 *    → 화면에서 몇 번 눌러도 개수는 1 만 늘어납니다.
 *  · 순수 로직(normalize/count/toggle/render)은 DOM·Firestore 없이 단독 실행 가능(테스트 대상).
 *
 * 이 파일은 app.js 보다 먼저 로드됩니다(app.js 의 렌더링 코드가 window.BoardLikesCore 를 씁니다).
 */
(function initBoardLikes(global) {
    'use strict';

    /* ---- 운영 값 (firestore.rules 의 isValidLikeToggle 규칙과 함께 바꿔야 합니다) ---- */
    const LIKED_BY_FIELD = 'likedBy';
    const MAX_LIKED_BY_SIZE = 500;
    const AUTH_TIMEOUT_MS = 15000;
    const WRITE_TIMEOUT_MS = 20000;

    /* ==================================================================
       1. 순수 로직 — DOM·Firestore 없이 단독 실행/테스트할 수 있습니다
       ================================================================== */

    /** likedBy 맵 정규화 — 값이 true 인 항목만 남기고 UID 길이를 제한합니다. */
    function normalizeLikedBy(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out = {};
        Object.keys(raw).forEach(key => {
            const uid = String(key || '').trim().slice(0, 128);
            if (uid && raw[key] === true) out[uid] = true;
        });
        return out;
    }

    /** 좋아요 개수 */
    function countLikes(likedBy) {
        return Object.keys(normalizeLikedBy(likedBy)).length;
    }

    /** 특정 UID 가 눌렀는지 */
    function isLikedByUid(likedBy, uid) {
        const clean = String(uid || '').trim();
        if (!clean) return false;
        return normalizeLikedBy(likedBy)[clean] === true;
    }

    /** { liked, count } 정규화 */
    function normalizeLikeState(likedBy, uid) {
        const map = normalizeLikedBy(likedBy);
        const clean = String(uid || '').trim();
        return {
            liked: Boolean(clean) && map[clean] === true,
            count: Object.keys(map).length
        };
    }

    /**
     * 좋아요를 한 번 뒤집은 결과(순수).
     * @returns {{ likedBy: Object, liked: boolean, count: number }}
     */
    function toggleLikeState(likedBy, uid) {
        const map = normalizeLikedBy(likedBy);
        const clean = String(uid || '').trim();
        if (!clean) return { likedBy: map, liked: false, count: Object.keys(map).length };
        const liked = map[clean] !== true;
        const next = Object.assign({}, map);
        if (liked) next[clean] = true;
        else delete next[clean];
        return { likedBy: next, liked, count: Object.keys(next).length };
    }

    /**
     * Firestore update() 패치 — likedBy.<uid> 필드 하나만 건드립니다.
     * (규칙 isValidLikeToggle 의 affectedKeys.hasOnly(['likedBy']) 와 1:1)
     */
    function buildLikePatch(uid, nextLiked, deleteValue) {
        const clean = String(uid || '').trim();
        if (!clean) return null;
        if (nextLiked) return { [`${LIKED_BY_FIELD}.${clean}`]: true };
        return { [`${LIKED_BY_FIELD}.${clean}`]: deleteValue === undefined ? null : deleteValue };
    }

    /** 버튼 라벨 — 좋아요 0개면 🤍, 있으면 ❤️ + 개수 */
    function formatLikeLabel(count, liked) {
        const n = Math.max(0, Number(count) || 0);
        const icon = liked ? '❤️' : '🤍';
        return n > 0 ? `${icon} 좋아요 ${n}` : `${icon} 좋아요`;
    }

    /** 목록 한 줄용 짧은 라벨 */
    function formatLikePill(count, liked) {
        const n = Math.max(0, Number(count) || 0);
        return `${liked ? '❤️' : '🤍'} ${n}`;
    }

    /** HTML 속성 이스케이프 */
    function escapeAttr(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /**
     * 좋아요 버튼 마크업(순수).
     * variant: 'button' (펼친 화면용 · "❤️ 좋아요 3") | 'pill' (목록 한 줄용 · "❤️ 3")
     * state: { liked, count } — 없으면 liked=false,count=0 으로 둡니다.
     */
    function renderLikeHtml(options) {
        const opts = options || {};
        const scope = escapeAttr(opts.scope);
        const key = escapeAttr(opts.key);
        const rawState = opts.state && typeof opts.state === 'object' ? opts.state : null;
        const state = {
            liked: Boolean(rawState && rawState.liked),
            count: Math.max(0, Number(rawState && rawState.count) || 0)
        };
        const variant = opts.variant === 'pill' ? 'pill' : 'button';
        const attrs = [
            'data-like-btn="1"',
            `data-like-scope="${scope}"`,
            `data-like-key="${key}"`,
            `data-like-collection="${escapeAttr(opts.collection)}"`,
            `data-like-doc="${escapeAttr(opts.docId)}"`,
            `data-like-comment="${escapeAttr(opts.commentId || '')}"`,
            `data-like-variant="${variant}"`
        ].join(' ');
        const title = `좋아요 ${state.count}개`;
        const cls = variant === 'pill' ? 'like-pill' : 'like-btn';
        const text = variant === 'pill'
            ? formatLikePill(state.count, state.liked)
            : formatLikeLabel(state.count, state.liked);
        const ariaLabel = variant === 'pill' ? `${title} (눌러서 좋아요)` : formatLikeLabel(state.count, state.liked);
        return `<button type="button" class="${cls}${state.liked ? ' is-liked' : ''}" ${attrs} aria-pressed="${state.liked ? 'true' : 'false'}" aria-label="${ariaLabel}" title="${title}">${text}</button>`;
    }

    /* ==================================================================
       2. 대기 상태 — 저장 요청이 서버에 반영되기 전까지 화면을 붙잡습니다
       ================================================================== */

    const pendingLikes = new Map();

    function pendingKey(scope, key) {
        return `${scope}::${key}`;
    }

    function setPendingLike(scope, key, liked, count) {
        if (!scope || !key) return;
        pendingLikes.set(pendingKey(scope, key), {
            liked: !!liked,
            count: Math.max(0, Number(count) || 0)
        });
    }

    function clearPendingLike(scope, key) {
        if (!scope || !key) return;
        pendingLikes.delete(pendingKey(scope, key));
    }

    function getPendingLike(scope, key) {
        if (!scope || !key) return null;
        return pendingLikes.get(pendingKey(scope, key)) || null;
    }

    /**
     * 화면에 보여 줄 최종 좋아요 상태.
     * - 저장 요청이 아직 서버에 반영되지 않았으면 대기 상태를 보여 줍니다(화면이 뒤로 튕기지 않게).
     * - 서버 값이 같은 좋아요 상태가 되면 대기를 해제하고 서버 값을 신뢰합니다.
     */
    function resolveLikeState(scope, key, likedBy, uid) {
        const base = normalizeLikeState(likedBy, uid);
        const pending = getPendingLike(scope, key);
        if (!pending) return base;
        if (base.liked === pending.liked) {
            clearPendingLike(scope, key);
            return base;
        }
        return { liked: pending.liked, count: pending.count };
    }

    /* ==================================================================
       3. 런타임 — 인증 · Firestore 쓰기
       ================================================================== */

    function resolveFirestore() {
        try { if (typeof db !== 'undefined' && db) return db; } catch (_) { /* TDZ */ }
        try { if (global.db) return global.db; } catch (_) { /* 무시 */ }
        try {
            if (global.firebase && typeof global.firebase.firestore === 'function') return global.firebase.firestore();
        } catch (_) { /* 무시 */ }
        return null;
    }

    function resolveAuth() {
        try { if (typeof auth !== 'undefined' && auth) return auth; } catch (_) { /* TDZ */ }
        try { if (global.auth) return global.auth; } catch (_) { /* 무시 */ }
        return null;
    }

    /** 현재 로그인 UID(익명 인증 포함). 모르면 빈 문자열. */
    function currentUid() {
        try {
            const authObj = resolveAuth();
            if (authObj && authObj.currentUser && authObj.currentUser.uid) return String(authObj.currentUser.uid);
        } catch (_) { /* 무시 */ }
        try {
            if (typeof currentAuthUser !== 'undefined' && currentAuthUser && currentAuthUser.uid) {
                return String(currentAuthUser.uid);
            }
        } catch (_) { /* 무시 */ }
        return '';
    }

    /** 무한 대기 방지 — 지정 시간 안에 끝나지 않으면 timeout 오류로 넘깁니다. */
    function withTimeout(promise, ms, label) {
        const setT = typeof setTimeout === 'function' ? setTimeout : global.setTimeout;
        const clearT = typeof clearTimeout === 'function' ? clearTimeout : global.clearTimeout;
        if (typeof setT !== 'function') return Promise.resolve(promise);
        let timer = null;
        return Promise.race([
            Promise.resolve(promise).finally(() => { if (timer && typeof clearT === 'function') clearT(timer); }),
            new Promise((_, reject) => { timer = setT(() => reject(new Error(`timeout:${label || 'op'}`)), ms); })
        ]);
    }

    /** Firestore FieldValue.delete() — 없으면 규칙 통과용 더미 값을 씁니다. */
    function deleteSentinel() {
        try {
            const fv = global.firebase && global.firebase.firestore && global.firebase.firestore.FieldValue;
            if (fv && typeof fv.delete === 'function') return fv.delete();
        } catch (_) { /* 무시 */ }
        return { __deleteField: true };
    }

    /** 규칙이 isSignedIn() 을 요구하므로 쓰기 전에 익명 인증을 확인합니다. */
    async function ensureUid() {
        const cached = currentUid();
        if (cached) return cached;
        try {
            if (typeof ensureAnonymousAuth === 'function') {
                const user = await withTimeout(Promise.resolve(ensureAnonymousAuth()), AUTH_TIMEOUT_MS, 'auth');
                if (user && user.uid) return String(user.uid);
            }
        } catch (_) { /* 인증 실패는 아래에서 한 번 더 확인 */ }
        return currentUid();
    }

    function notify(opts, kind, message) {
        const handler = kind === 'error' ? opts.onError : opts.onStatus;
        if (typeof handler !== 'function') return;
        try { handler(message); } catch (_) { /* 무시 */ }
    }

    /**
     * 좋아요 저장 실패 원인을 사용자에게 친화적인 한국어로 설명합니다.
     * Firebase 오류 코드(error.code)를 우선 사용하고, 없으면 메시지 문자열로 추정합니다.
     * 구체적인 원인이 드러나지 않아도 항상 안내를 주고, 상세 값은 콘솔에만 남깁니다.
     */
    function describeLikeError(error) {
        const code = (error && error.code) || '';
        const msg = String((error && error.message) || '');
        switch (code) {
            case 'permission-denied':
                return '❌ 좋아요 저장이 거부됐어요. (보안 규칙이 아직 안 올라왔을 수 있어요 — 운영자에게 알려 주세요)';
            case 'unauthenticated':
                return '❌ 로그인 세션이 만료됐어요. 화면을 새로고침 한 뒤 다시 눌러 주세요.';
            case 'not-found':
                return '❌ 게시글을 찾을 수 없어요. 목록에서 게시글을 다시 열어 주세요.';
            case 'failed-precondition':
                return '❌ 좋아요 처리에 실패했어요. (색인·설정 문제일 수 있어요 — 잠시 후 다시 시도해 주세요)';
            case 'resource-exhausted':
                return '❌ 요청 한도를 초과했어요. 잠시 뒤에 다시 눌러 주세요.';
            case 'deadline-exceeded':
            case 'aborted':
                return '❌ 네트워크 응답이 늦어요. 잠시 후 다시 눌러 주세요.';
            case 'network-request-failed':
            case 'unavailable':
                return '❌ 네트워크 연결을 확인해 주세요. (오프라인 상태일 수 있어요)';
            case 'cancelled':
            case 'internal':
                return '❌ 일시적인 오류가 있었어요. 잠시 후 다시 눌러 주세요.';
            default:
                break;
        }
        // code 가 없는 환경(구 SDK · 네트워크 스텁 등)은 메시지로 추정합니다.
        if (/permission|권한|denied/i.test(msg)) {
            return '❌ 좋아요 저장이 거부됐어요. (보안 규칙이 아직 안 올라왔을 수 있어요 — 운영자에게 알려 주세요)';
        }
        if (/unauthentic|로그인|session|만료/i.test(msg)) {
            return '❌ 로그인 세션이 만료됐어요. 화면을 새로고침 한 뒤 다시 눌러 주세요.';
        }
        if (/not[\s_-]?found|찾을 수 없|없는 문서/i.test(msg)) {
            return '❌ 게시글을 찾을 수 없어요. 목록에서 게시글을 다시 열어 주세요.';
        }
        if (/network|offline|네트워크|connection/i.test(msg)) {
            return '❌ 네트워크 연결을 확인해 주세요. (오프라인 상태일 수 있어요)';
        }
        return '❌ 좋아요 처리에 실패했어요. 잠시 후 다시 시도해 주세요.';
    }

    /**
     * 좋아요 토글(게시글 · 댓글 공통).
     *
     * @param {Object} options
     *   scope      'post' | 'ship' | 'notice' | 'post-comment' | 'ship-comment' | 'want-reply'
     *   key        화면 식별용 키 (댓글은 "부모Id#댓글Id")
     *   collection Firestore 컬렉션명 ('posts' · 'ships' · 'notices' · 'want_board')
     *   docId      문서 ID
     *   commentId  하위 컬렉션 문서 ID (댓글 · 답글)
     *   subcollection 하위 컬렉션명 (기본 'comments')
     *   likedBy    현재 likedBy 맵
     *   onStatus / onError  상태·오류 안내 콜백
     * @returns {Promise<Object>} { ok, liked, count, likedBy, uid, reason? }
     */
    async function toggleLike(options) {
        const opts = options || {};
        const scope = String(opts.scope || '');
        const key = String(opts.key || '');
        const collection = String(opts.collection || '');
        const docId = String(opts.docId || '');
        const commentId = String(opts.commentId || '');
        if (!scope || !key || !collection || !docId) {
            return { ok: false, reason: 'invalid-target' };
        }

        const store = resolveFirestore();
        if (!store) {
            notify(opts, 'error', '❌ 오프라인 상태에서는 좋아요를 반영할 수 없어요.');
            return { ok: false, reason: 'offline' };
        }

        let uid = String(opts.uid || '').trim() || currentUid();
        if (!uid) {
            notify(opts, 'status', '⏳ 좋아요 반영 중…');
            uid = await ensureUid();
        }
        if (!uid) {
            notify(opts, 'error', '❌ 로그인을 확인하지 못해 좋아요를 반영할 수 없어요. 새로고침 후 다시 눌러 주세요.');
            return { ok: false, reason: 'no-auth' };
        }

        const before = normalizeLikeState(opts.likedBy, uid);
        const next = toggleLikeState(opts.likedBy, uid);
        setPendingLike(scope, key, next.liked, next.count);

        const patch = buildLikePatch(uid, next.liked, deleteSentinel());
        try {
            let ref = store.collection(collection).doc(docId);
            if (commentId) ref = ref.collection(opts.subcollection || 'comments').doc(commentId);
            await withTimeout(Promise.resolve(ref.update(patch)), WRITE_TIMEOUT_MS, 'write');
            notify(opts, 'status', '');
            return { ok: true, liked: next.liked, count: next.count, likedBy: next.likedBy, uid, before };
        } catch (error) {
            const message = String((error && error.message) || '');
            if (message.indexOf('timeout:') === 0) {
                // 쓰기가 실제로는 반영됐을 수 있으므로 화면 상태는 그대로 둡니다(실시간 스냅샷이 곧잡아 줍니다).
                notify(opts, 'status', '');
                return { ok: true, liked: next.liked, count: next.count, likedBy: next.likedBy, uid, before, pending: true };
            }
            clearPendingLike(scope, key);
            notify(opts, 'error', describeLikeError(error));
            try { console.warn('[board-likes] 좋아요 저장 실패:', error); } catch (_) { /* 무시 */ }
            return { ok: false, reason: 'write-failed', error, liked: before.liked, count: before.count, uid };
        }
    }

    global.BoardLikesCore = Object.freeze({
        likedByField: LIKED_BY_FIELD,
        maxLikedBySize: MAX_LIKED_BY_SIZE,
        normalizeLikedBy,
        countLikes,
        isLikedByUid,
        normalizeLikeState,
        toggleLikeState,
        buildLikePatch,
        formatLikeLabel,
        formatLikePill,
        renderLikeHtml,
        resolveLikeState,
        setPendingLike,
        clearPendingLike,
        getPendingLike,
        currentUid,
        ensureUid,
        toggleLike,
        resolveFirestore,
        resolveAuth
    });
})(typeof window !== 'undefined' ? window : globalThis);
