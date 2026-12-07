/**
 * ❤️ 게시판 좋아요 공통 모듈 회귀 테스트 (2026-12-07)
 *
 *  · 순수 로직 (public/js/board-likes.js)
 *      likedBy 정규화 · 개수 · 토글 · Firestore 패치 · 라벨 · 버튼 마크업 · 대기 상태
 *  · Firestore 쓰기 흐름 (스텁)
 *      좋아요/취소 저장 · 오프라인 · 인증 실패 · 저장 실패 롤백
 *  · 정적 연결
 *      index.html 로드 순서 · 서비스워커 프리캐시 · 빌드/검증 목록 ·
 *      firestore.rules(게시판·선박·공지·댓글·답글) · app.js 렌더링 배선 · CSS
 *  · 기존 좋아요(터미널 A/S 요청 게시판) 점검
 *      likedBy 규약이 두 모듈에서 같은지(규칙 1곳 · 저장 형태 1가지)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { APP_ASSET_VERSION, APP_JS_FILES, extractFunction, readAppFile, readAppHtml, readAppJs } from './app-source.mjs';

const likeScript = readAppFile('public/js/board-likes.js');
const html = readAppHtml();
const css = readAppFile('public/css/app.css');
const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const serviceWorker = readAppFile('public/service-worker.js');
const appJs = readAppJs();
const appJsOnly = readAppFile('public/js/app.js');
const wantBoardJs = readAppFile('public/js/want-board.js');
const terminalAsJs = readAppFile('public/js/terminal-as.js');

/** board-likes.js 를 DOM 없이 로드해 순수 로직만 꺼냅니다. */
function loadCore(extra = {}) {
    const window = { firebase: extra.firebase };
    const context = vm.createContext({ window, console, ...extra.globals });
    context.window = window;
    context.globalThis = context;
    new vm.Script(likeScript, { filename: 'board-likes.js' }).runInContext(context);
    return window.BoardLikesCore;
}

const core = loadCore();

/* ------------------------------------------------------------------ */
/* 1. 순수 로직                                                        */
/* ------------------------------------------------------------------ */

test('likedBy 맵은 값이 true 인 항목만 남기고 UID 를 정리한다', () => {
    const likes = core.normalizeLikedBy({ 'u-1': true, 'u-2': 'invalid', '': true, ' u-3 ': true });
    assert.deepEqual({ ...likes }, { 'u-1': true, 'u-3': true });
    assert.equal(core.countLikes(likes), 2);
    assert.equal(core.isLikedByUid(likes, 'u-1'), true);
    assert.equal(core.isLikedByUid(likes, 'u-2'), false);
    assert.equal(core.isLikedByUid(likes, ''), false);
    // 배열·문자열·null 등 이상한 값은 빈 맵으로 안전하게 떨어집니다.
    assert.deepEqual({ ...core.normalizeLikedBy(null) }, {});
    assert.deepEqual({ ...core.normalizeLikedBy(['a']) }, {});
    assert.deepEqual({ ...core.normalizeLikedBy('nope') }, {});
    assert.equal(core.countLikes(null), 0);
});

test('토글은 누를 때마다 개수가 정확히 1 만 오르내린다', () => {
    const first = core.toggleLikeState({}, 'u-1');
    assert.equal(first.liked, true);
    assert.equal(first.count, 1);
    assert.deepEqual({ ...first.likedBy }, { 'u-1': true });

    const second = core.toggleLikeState(first.likedBy, 'u-1');
    assert.equal(second.liked, false);
    assert.equal(second.count, 0);
    assert.deepEqual({ ...second.likedBy }, {});

    // 다른 사람의 좋아요는 건드리지 않습니다.
    const mine = core.toggleLikeState({ 'u-2': true }, 'u-1');
    assert.equal(mine.count, 2);
    assert.deepEqual({ ...mine.likedBy }, { 'u-2': true, 'u-1': true });
    const back = core.toggleLikeState(mine.likedBy, 'u-1');
    assert.deepEqual({ ...back.likedBy }, { 'u-2': true });

    // UID 를 모르면 아무것도 바꾸지 않습니다.
    const noUid = core.toggleLikeState({ 'u-2': true }, '');
    assert.equal(noUid.liked, false);
    assert.deepEqual({ ...noUid.likedBy }, { 'u-2': true });
});

test('Firestore 패치는 likedBy.<uid> 필드 하나만 건드린다', () => {
    const sentinel = { __deleteField: true };
    // vm 으로 만들어진 객체는 다른 realm 이므로 spread 로 현재 realm 에 옮겨 비교합니다.
    assert.deepEqual({ ...core.buildLikePatch('u-1', true, sentinel) }, { 'likedBy.u-1': true });
    assert.deepEqual({ ...core.buildLikePatch('u-1', false, sentinel) }, { 'likedBy.u-1': sentinel });
    assert.equal(core.buildLikePatch('', true, sentinel), null);
    assert.equal(core.likedByField, 'likedBy');
});

test('라벨과 버튼 마크업이 좋아요 상태를 그대로 보여준다', () => {
    assert.equal(core.formatLikeLabel(0, false), '🤍 좋아요');
    assert.equal(core.formatLikeLabel(3, true), '❤️ 좋아요 3');
    assert.equal(core.formatLikePill(0, false), '🤍 0');
    assert.equal(core.formatLikePill(2, true), '❤️ 2');

    const html = core.renderLikeHtml({
        scope: 'post',
        key: 'p1',
        collection: 'posts',
        docId: 'p1',
        commentId: '',
        state: { liked: true, count: 3 },
        variant: 'button'
    });
    assert.match(html, /data-like-btn="1"/);
    assert.match(html, /data-like-scope="post"/);
    assert.match(html, /data-like-key="p1"/);
    assert.match(html, /data-like-collection="posts"/);
    assert.match(html, /data-like-doc="p1"/);
    assert.match(html, /class="like-btn is-liked"/);
    assert.match(html, /aria-pressed="true"/);
    assert.match(html, />❤️ 좋아요 3</);

    const pill = core.renderLikeHtml({
        scope: 'ship',
        key: 's1',
        collection: 'ships',
        docId: 's1',
        state: { liked: false, count: 0 },
        variant: 'pill'
    });
    assert.match(pill, /class="like-pill"/);
    assert.match(pill, /data-like-variant="pill"/);
    assert.match(pill, />🤍 0</);
});

test('저장 요청이 서버에 반영되기 전에는 대기 상태를 보여 주고, 따라잡으면 해제한다', () => {
    core.clearPendingLike('post', 'p1');
    const initial = core.resolveLikeState('post', 'p1', { 'u-1': true }, 'u-1');
    assert.equal(initial.liked, true);
    assert.equal(initial.count, 1);

    // 내가 눌렀지만 아직 서버에는 반영되지 않은 상태
    core.setPendingLike('post', 'p1', true, 1);
    const pending = core.resolveLikeState('post', 'p1', {}, 'u-1');
    assert.equal(pending.liked, true);
    assert.equal(pending.count, 1);

    // 서버가 따라잡으면 대기가 풀리고 서버 값을 신뢰합니다.
    const caught = core.resolveLikeState('post', 'p1', { 'u-1': true }, 'u-1');
    assert.equal(caught.liked, true);
    assert.equal(core.getPendingLike('post', 'p1'), null);
});

/* ------------------------------------------------------------------ */
/* 2. Firestore 쓰기 흐름                                             */
/* ------------------------------------------------------------------ */

/** 아주 작은 Firestore 스텁 — dots 경로 패치와 FieldValue.delete() 를 지원합니다. */
function makeFirestoreStub({ failWrites = false } = {}) {
    const docs = new Map();
    const subdocs = new Map();
    const writes = [];
    let counter = 0;

    const applyPatch = (cur, patch) => {
        const next = { ...cur };
        Object.entries(patch || {}).forEach(([key, val]) => {
            if (key.includes('.')) {
                const [head, ...rest] = key.split('.');
                const tail = rest.join('.');
                const map = { ...(next[head] && typeof next[head] === 'object' ? next[head] : {}) };
                if (val && val.__deleteField) delete map[tail];
                else map[tail] = val;
                next[head] = map;
            } else if (val && val.__deleteField) {
                delete next[key];
            } else {
                next[key] = val;
            }
        });
        return next;
    };

    const makeSub = (parentId, subName) => ({
        doc: (cid) => ({
            id: cid,
            async update(patch) {
                if (failWrites) throw new Error('offline');
                writes.push({ path: `${parentId}/${subName}/${cid}`, patch });
                const key = `${parentId}/${subName}`;
                if (!subdocs.has(key)) subdocs.set(key, new Map());
                const cur = subdocs.get(key).get(cid) || {};
                subdocs.get(key).set(cid, applyPatch(cur, patch));
            }
        })
    });

    const collection = {
        doc: (id) => ({
            id,
            collection: (subName) => makeSub(id, subName),
            async update(patch) {
                if (failWrites) throw new Error('offline');
                writes.push({ path: id, patch });
                docs.set(id, applyPatch(docs.get(id) || {}, patch));
            }
        })
    };

    return {
        docs,
        subdocs,
        writes,
        collection: () => collection
    };
}

function loadRuntime({ db = null, uid = 'u-1', failWrites = false } = {}) {
    const store = db || makeFirestoreStub({ failWrites });
    const window = {
        firebase: {
            firestore: {
                FieldValue: {
                    delete: () => ({ __deleteField: true }),
                    serverTimestamp: () => ({ __serverTimestamp: true })
                }
            }
        }
    };
    const context = vm.createContext({
        window,
        console,
        db: store,
        auth: { currentUser: { uid } }
    });
    context.window = window;
    context.globalThis = context;
    new vm.Script(likeScript, { filename: 'board-likes.js' }).runInContext(context);
    return { core: window.BoardLikesCore, store };
}

test('게시글 좋아요는 likedBy 에 자기 UID 만 기록되고, 취소하면 지워진다', async () => {
    const { core: rt, store } = loadRuntime();
    store.docs.set('p1', { title: '안녕' });

    const liked = await rt.toggleLike({ scope: 'post', key: 'p1', collection: 'posts', docId: 'p1', likedBy: {} });
    assert.equal(liked.ok, true);
    assert.equal(liked.liked, true);
    assert.equal(liked.count, 1);
    assert.deepEqual({ ...store.docs.get('p1').likedBy }, { 'u-1': true });
    assert.deepEqual({ ...store.writes[0].patch }, { 'likedBy.u-1': true });

    const unliked = await rt.toggleLike({
        scope: 'post', key: 'p1', collection: 'posts', docId: 'p1',
        likedBy: { 'u-1': true }
    });
    assert.equal(unliked.ok, true);
    assert.equal(unliked.liked, false);
    assert.equal(unliked.count, 0);
    assert.deepEqual({ ...store.docs.get('p1').likedBy }, {});
});

test('댓글 좋아요는 하위 컬렉션 문서에 저장된다', async () => {
    const { core: rt, store } = loadRuntime();
    store.docs.set('p1', {});
    const result = await rt.toggleLike({
        scope: 'post-comment', key: 'p1#c1', collection: 'posts', docId: 'p1',
        commentId: 'c1', likedBy: {}
    });
    assert.equal(result.ok, true);
    assert.equal(store.writes[0].path, 'p1/comments/c1');
    assert.deepEqual({ ...store.writes[0].patch }, { 'likedBy.u-1': true });
});

test('오프라인·인증 실패·저장 실패를 구분해서 안내하고 화면 상태를 되돌린다', async () => {
    // Firestore 를 쓸 수 없는 환경(오프라인)
    const ctx = vm.createContext({ window: {}, console });
    ctx.window = ctx;
    new vm.Script(likeScript, { filename: 'board-likes.js' }).runInContext(ctx);
    const offlineResult = await ctx.window.BoardLikesCore.toggleLike({
        scope: 'post', key: 'p1', collection: 'posts', docId: 'p1', likedBy: {}
    });
    assert.equal(offlineResult.ok, false);
    assert.equal(offlineResult.reason, 'offline');

    // 저장이 실패하면 대기 상태를 해제하고 오류를 알립니다.
    const failing = loadRuntime({ failWrites: true });
    const errors = [];
    const failed = await failing.core.toggleLike({
        scope: 'post', key: 'p2', collection: 'posts', docId: 'p2', likedBy: {},
        onError: (message) => errors.push(message)
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'write-failed');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /네트워크 연결을 확인해 주세요/);
    assert.equal(failing.core.getPendingLike('post', 'p2'), null);
});

test('좋아요 저장 실패 시 Firestore 오류 코드별로 구체적인 안내를 보여준다', async () => {
    // code 가 있는 실제 Firebase 오류를 흉내내는 stub (network/offline 스텁과 달리 .code 를 가집니다)
    function makeCodedDb(code) {
        const err = Object.assign(new Error(`Firestore error: ${code}`), { code });
        const leaf = {
            id: 'p1',
            collection: () => leaf,
            doc: () => leaf,
            update: () => Promise.reject(err)
        };
        return { collection: () => leaf, doc: () => leaf };
    }
    const cases = [
        ['permission-denied', /좋아요 저장이 거부됐어요|보안 규칙/],
        ['unauthenticated', /로그인 세션이 만료/],
        ['not-found', /게시글을 찾을 수 없/],
        ['failed-precondition', /색인|설정 문제|처리에 실패/],
        ['network-request-failed', /네트워크 연결을 확인/],
        ['deadline-exceeded', /네트워크 응답이 늦/]
    ];
    for (const [code, pattern] of cases) {
        const { core } = loadRuntime({ db: makeCodedDb(code) });
        const errors = [];
        const res = await core.toggleLike({
            scope: 'post', key: 'p1', collection: 'posts', docId: 'p1', likedBy: {},
            onError: (m) => errors.push(m)
        });
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'write-failed');
        assert.equal(errors.length, 1);
        assert.match(errors[0], pattern, `code=${code} 일 때 구체적인 안내가 와야 합니다`);
    }
});

/* ------------------------------------------------------------------ */
/* 3. 화면 흐름 — 버튼 클릭 → Firestore 저장 → 화면 반영             */
/* ------------------------------------------------------------------ */

/** app.js 의 좋아요 연결 코드(데이터 모델 · DOM 동기화 · 클릭 처리)를 같은 컨텍스트에 적재합니다. */
function loadAppLikeFlow({ uid = 'u-1', likedBy = {} } = {}) {
    const store = makeFirestoreStub();
    store.docs.set('p1', { title: '안녕', likedBy: { ...likedBy } });

    const buttons = [];
    const makeButton = (variant) => {
        const classes = new Set();
        return {
            variant,
            attrs: { 'data-like-variant': variant },
            textContent: '',
            classList: {
                add: (c) => classes.add(c),
                remove: (c) => classes.delete(c),
                contains: (c) => classes.has(c),
                toggle: (c, force) => {
                    const on = force === undefined ? !classes.has(c) : Boolean(force);
                    if (on) classes.add(c); else classes.delete(c);
                    return on;
                }
            },
            setAttribute(name, value) { this.attrs[name] = value; },
            getAttribute(name) { return this.attrs[name] ?? null; }
        };
    };
    const button = makeButton('button');
    const pill = makeButton('pill');
    buttons.push(button, pill);

    const appJsSource = readAppFile('public/js/app.js');
    const window = {
        firebase: {
            firestore: {
                FieldValue: {
                    delete: () => ({ __deleteField: true }),
                    serverTimestamp: () => ({ __serverTimestamp: true })
                }
            }
        },
        allNoticesCache: []
    };
    const context = vm.createContext({
        window,
        console,
        db: store,
        auth: { currentUser: { uid } },
        allPostsData: [{ id: 'p1', likedBy: { ...likedBy } }],
        allShipsData: [],
        boardCommentsById: {},
        shipCommentsById: {},
        showToast: () => {},
        document: {
            querySelectorAll: () => buttons
        }
    });
    context.window = window;
    context.globalThis = context;
    new vm.Script(likeScript, { filename: 'board-likes.js' }).runInContext(context);
    const code = [
        extractFunction(appJsSource, 'boardLikesCore'),
        extractFunction(appJsSource, 'boardLikeUid'),
        extractFunction(appJsSource, 'findBoardLikedBy'),
        extractFunction(appJsSource, 'applyBoardLikedBy'),
        extractFunction(appJsSource, 'syncBoardLikeButtons'),
        extractFunction(appJsSource, 'renderBoardLikeHtml'),
        extractFunction(appJsSource, 'handleBoardLikeClick')
    ].join('\n');
    vm.runInContext(code, context);
    return { context, store, buttons };
}

test('❤️ 좋아요 버튼을 누르면 likedBy 에 저장되고 목록·본문 버튼이 함께 갱신된다', async () => {
    const { context, store, buttons } = loadAppLikeFlow();
    await vm.runInContext(`handleBoardLikeClick('post', 'posts', 'p1', '', 'p1')`, context);
    await new Promise(resolve => setTimeout(resolve, 0));

    // Firestore 에 자기 UID 만 기록됩니다.
    assert.deepEqual({ ...store.docs.get('p1').likedBy }, { 'u-1': true });
    assert.deepEqual({ ...store.writes[0].patch }, { 'likedBy.u-1': true });

    // 데이터 모델(목록 배열)에도 반영됩니다.
    const liked = vm.runInContext(`allPostsData[0].likedBy`, context);
    assert.deepEqual({ ...liked }, { 'u-1': true });

    // 본문 버튼과 목록 배지가 같은 상태로 갱신됩니다.
    assert.equal(buttons[0].textContent, '❤️ 좋아요 1');
    assert.equal(buttons[1].textContent, '❤️ 1');
    assert.equal(buttons[0].attrs['aria-pressed'], 'true');
    assert.equal(buttons[1].attrs['aria-pressed'], 'true');
    assert.equal(buttons[0].classList.contains('is-liked'), true);
    assert.equal(buttons[1].classList.contains('is-liked'), true);
});

test('❤️ 좋아요를 다시 누르면 취소되어 likedBy 에서 빠진다', async () => {
    const { context, store } = loadAppLikeFlow({ likedBy: { 'u-1': true } });
    await vm.runInContext(`handleBoardLikeClick('post', 'posts', 'p1', '', 'p1')`, context);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual({ ...store.docs.get('p1').likedBy }, {});
});

/* ------------------------------------------------------------------ */
/* 4. 정적 연결                                                       */
/* ------------------------------------------------------------------ */

test('좋아요 모듈이 앱보다 먼저 로드되고 프리캐시·빌드 목록에 등록되어 있다', () => {
    const likesTag = html.indexOf('<script src="./js/board-likes.js?v=');
    const appTag = html.indexOf('<script src="./js/app.js?v=');
    assert.ok(likesTag >= 0, 'index.html 이 board-likes.js 를 로드하지 않습니다');
    assert.ok(appTag >= 0);
    assert.ok(likesTag < appTag, 'board-likes.js 는 app.js 보다 먼저 로드되어야 합니다');
    assert.ok(html.includes(`<script src="./js/board-likes.js?v=${APP_ASSET_VERSION}"></script>`));
    assert.ok(serviceWorker.includes(`"/js/board-likes.js?v=${APP_ASSET_VERSION}"`));
    assert.ok(serviceWorker.includes(`busan-hak-port-v${APP_ASSET_VERSION}`));

    const likeIndex = APP_JS_FILES.indexOf('public/js/board-likes.js');
    const appIndex = APP_JS_FILES.indexOf('public/js/app.js');
    assert.ok(likeIndex >= 0 && appIndex >= 0);
    assert.ok(likeIndex < appIndex, 'APP_JS_FILES 순서도 app.js 보다 먼저여야 합니다');

    assert.ok(existsSync(new URL('../public/js/board-likes.js', import.meta.url)));
    const validate = readFileSync(new URL('./validate.mjs', import.meta.url), 'utf8');
    assert.match(validate, /'public\/js\/board-likes\.js'/);
    const build = readFileSync(new URL('./build-obfuscate.mjs', import.meta.url), 'utf8');
    assert.match(build, /'js\/board-likes\.js'/);
});

test('Firestore 규칙: 게시판·선박·공지·댓글·답글 모두 자기 UID 키만 좋아요를 바꿀 수 있다', () => {
    assert.match(rules, /function isValidLikeToggle\(\) \{/);
    assert.match(rules, /function likedByMap\(data\) \{/);
    assert.match(rules, /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\['likedBy'\]\)/);
    assert.match(rules, /incoming\(\)\.likedBy\.diff\(likedByMap\(existing\(\)\)\)\.affectedKeys\(\)\.hasOnly\(\[request\.auth\.uid\]\)/);
    assert.match(rules, /incoming\(\)\.likedBy\.size\(\) <= 500/);

    // 게시글 · 댓글(자유게시판) · 선박 · 댓글(선박) · 공지 · 운영자에게 답글
    const postBlock = rules.slice(rules.indexOf('match /posts/{postId}'), rules.indexOf('match /ships/{shipId}'));
    assert.match(postBlock, /isValidLikeToggle\(\)/);
    const shipBlock = rules.slice(rules.indexOf('match /ships/{shipId}'), rules.indexOf('match /archives/{archiveId}'));
    assert.match(shipBlock, /isValidLikeToggle\(\)/);
    const noticeBlock = rules.slice(rules.indexOf('match /notices/{noticeId}'), rules.indexOf('match /posts/{postId}'));
    assert.match(noticeBlock, /isValidLikeToggle\(\)/);
    const wantReplyBlock = rules.slice(rules.indexOf('match /replies/{replyId}'), rules.indexOf('match /want_board_mine/{uid}'));
    assert.match(wantReplyBlock, /isWantItemAuthor\(itemId\) && isValidLikeToggle\(\)/);

    // 터미널 A/S 요청 게시판의 기존 좋아요 규칙이 공통 규칙을 쓰도록 정리되어 있습니다.
    assert.match(rules, /function isValidAsLikeToggle\(\) \{\s*return isValidLikeToggle\(\);\s*\}/);
});

test('모든 게시판 렌더링에 좋아요 버튼과 배지가 들어 있다', () => {
    // 자유게시판 · 선박 도감 · 공지사항
    assert.match(appJsOnly, /renderBoardLikeHtml\("post", x\.id, "posts", x\.id, "", x\.likedBy, "pill"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("post", x\.id, "posts", x\.id, "", x\.likedBy, "button"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("ship", ship\.id, "ships", ship\.id, "", ship\.likedBy, "pill"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("ship", ship\.id, "ships", ship\.id, "", ship\.likedBy, "button"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("notice", x\.id, "notices", x\.id, "", x\.likedBy, "pill"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("notice", x\.id, "notices", x\.id, "", x\.likedBy, "button"\)/);
    // 댓글
    assert.match(appJsOnly, /renderBoardLikeHtml\("post-comment", `\$\{pid\}#\$\{d\.id\}`, "posts", pid, d\.id, c\.likedBy, "button"\)/);
    assert.match(appJsOnly, /renderBoardLikeHtml\("ship-comment", `\$\{shipId\}#\$\{doc\.id\}`, "ships", shipId, doc\.id, comment\.likedBy, "button"\)/);
    // 목록 행 클릭과 좋아요 클릭이 동시에 실행되지 않도록 캡처 단계에서 처리합니다.
    assert.match(appJsOnly, /document\.addEventListener\("click", \(event\) => \{[\s\S]{0,1200}data-like-btn[\s\S]{0,1200}\}, true\);/);
    // 데이터 모델(목록 · 댓글 배열) 반영
    assert.match(appJsOnly, /function applyBoardLikedBy\(scope, docId, commentId, likedBy\)/);
    assert.match(appJsOnly, /function findBoardLikedBy\(scope, docId, commentId\)/);
    assert.match(appJsOnly, /function syncBoardLikeButtons\(scope, key, liked, count\)/);
});

test('운영자에게armi要的 피드백의 관리자 답글에도 좋아요가 붙는다', () => {
    assert.match(wantBoardJs, /function wantReplyLikeHtml\(itemId, reply\)/);
    assert.match(wantBoardJs, /function toggleWantReplyLike\(itemId, replyId\)/);
    assert.match(wantBoardJs, /data-want-like-btn="1"/);
    assert.match(wantBoardJs, /scope: 'want-reply'/);
    assert.match(wantBoardJs, /subcollection: REPLIES_SUBCOLLECTION/);
});

test('좋아요 버튼 CSS(일반 · 다크 모드)가 정의되어 있다', () => {
    assert.match(css, /\.like-btn\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/);
    assert.match(css, /\.like-btn\.is-liked\s*\{[^}]*--red-600/);
    assert.match(css, /\.like-pill\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/);
    assert.match(css, /body\.dark-mode \.like-btn/);
    assert.match(css, /body\.dark-mode \.like-pill/);
});

/* ------------------------------------------------------------------ */
/* 4. 기존 좋아요(터미널 A/S 요청 게시판) 점검                          */
/* ------------------------------------------------------------------ */

test('기존 좋아요(터미널 A/S)와 새 모듈의 저장 규약이 같다 (likedBy = { uid: true })', () => {
    // 터미널 A/S 모듈도 likedBy 맵을 쓰고, 값이 true 인 항목만 셉니다.
    assert.match(terminalAsJs, /function normalizeLikedBy\(raw\)/);
    assert.match(terminalAsJs, /if \(uid && raw\[key\] === true\) out\[uid\] = true;/);
    assert.match(terminalAsJs, /const likedBy = normalizeLikedBy\(d\.likedBy\);/);
    assert.match(terminalAsJs, /\{ \[\`likedBy\.\$\{uid\}\`\]: true \}/);
    assert.match(terminalAsJs, /\{ \[\`likedBy\.\$\{uid\}\`\]: fieldDelete\(\) \}/);
    // 새 모듈과 같은 필드 이름 · 같은 크기 제한을 씁니다.
    assert.equal(core.likedByField, 'likedBy');
    assert.match(rules, /incoming\(\)\.likedBy\.size\(\) <= 500/);
    assert.match(rules, /data\.likedBy is map && data\.likedBy\.size\(\) <= 500/);
});

test('기존 좋아요는 인증 대기(15초) 후에도 먹통이 되지 않고, 실패하면 되돌린다', () => {
    assert.match(terminalAsJs, /const AS_AUTH_TIMEOUT_MS = 15000;/);
    assert.match(terminalAsJs, /const AS_DOC_WRITE_TIMEOUT_MS = 20000;/);
    assert.match(terminalAsJs, /setStatus\('⏳ 좋아요 반영 중…', 'neutral'\);/);
    assert.match(terminalAsJs, /function showLikeWriteFailure\(error, subject\)/);
    assert.match(terminalAsJs, /permission-denied/);
    assert.match(terminalAsJs, /global\.showToast\(`❌ \$\{message\}`\)/);
    assert.match(terminalAsJs, /showLikeWriteFailure\(error, '게시글'\)/);
    // 저장 실패 시 이전 상태로 되돌립니다.
    assert.match(terminalAsJs, /\? \{ \.\.\.item, likedBy: prevLikes, likeCount: Object\.keys\(prevLikes\)\.length \}/);
});
