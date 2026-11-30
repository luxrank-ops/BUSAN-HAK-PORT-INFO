import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('식단 비밀번호는 설정된 관리자 비밀번호를 유지하고 식단 전용 토큰만 발급한다', () => {
    const snippet = `
      (async () => {
        const { app, setFirebaseBackendOverrideForTests } = await import('./server.ts');
        const http = await import('node:http');
        const calls = [];
        setFirebaseBackendOverrideForTests({
          db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ password: 'stored-admin' }) }) }) }) },
          auth: { createCustomToken: async (uid, claims) => { calls.push({ uid, claims }); return 'custom-token'; } }
        });
        const server = http.createServer(app);
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const request = async (mode, password) => {
          const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/auth-session', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, password })
          });
          return { status: res.status, body: await res.json() };
        };
        const mealPin = ['93', '63'].join('');
        const results = [await request('meal-upload', mealPin), await request('meal-upload', 'configured-admin'),
          await request('meal-upload', 'stored-admin'), await request('meal-upload', ['03', '46'].join('')),
          await request('meal-upload', 'wrong'), await request('admin', mealPin)];
        await new Promise(r => server.close(r));
        console.log(JSON.stringify({ results, calls }));
      })();`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', snippet], {
        cwd: new URL('..', import.meta.url), env: { ...process.env, NODE_ENV: 'test', ADMIN_PASSWORD: 'configured-admin' }, encoding: 'utf8', timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    const { results, calls } = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.deepEqual(results.map(r => r.status), [200, 200, 200, 200, 401, 401]);
    for (const result of results.slice(0, 4)) {
        assert.equal(result.body.customToken, 'custom-token');
        assert.equal(result.body.token, undefined);
    }
    assert.deepEqual(calls, Array.from({ length: 4 }, () => ({ uid: 'meal_uploader', claims: { mealUpload: true } })));
});
