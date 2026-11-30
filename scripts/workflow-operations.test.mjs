import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const workflowPath = new URL('../.github/workflows/daily-inspection.yml', import.meta.url);
const workflowText = readFileSync(workflowPath, 'utf8');
const workflow = yaml.load(workflowText);
const steps = workflow.jobs.inspect.steps;

test('일일 점검에서 Firestore 규칙 에뮬레이터를 실행하고 실패를 숨기지 않는다', () => {
  const javaSetupIndex = steps.findIndex((step) => step.uses === 'actions/setup-java@v6');
  const rulesIndex = steps.findIndex((step) => step.id === 'rules');
  const artifactIndex = steps.findIndex((step) => step.uses === 'actions/upload-artifact@v4');
  const finalStatusIndex = steps.findIndex((step) => step.name === '점검 결과를 워크플로 상태에 반영');

  assert.ok(javaSetupIndex >= 0, 'Firestore emulator 테스트에 필요한 Java 21 설정이 필요합니다');
  assert.ok(rulesIndex > javaSetupIndex, 'Java를 설치한 뒤 규칙 에뮬레이터 테스트를 실행해야 합니다');
  assert.ok(artifactIndex > rulesIndex, '테스트 실패에도 결과 아티팩트를 보존해야 합니다');
  assert.ok(finalStatusIndex > artifactIndex, '보고서 보존 후 실패 상태를 최종 반영해야 합니다');

  const rulesStep = steps[rulesIndex];
  assert.match(rulesStep.run, /echo "exit_code=\$\{status\}" >> "\$GITHUB_OUTPUT"/);
  assert.match(rulesStep.run, /exit 0/, '진단 자료와 보고서를 남긴 뒤 최종 단계에서 실패 처리해야 합니다');

  const finalStep = steps[finalStatusIndex];
  assert.equal(finalStep.if, 'always()');
  assert.match(finalStep.run, /QUALITY_OUTCOME/);
  assert.match(finalStep.run, /INSPECTION_EXIT_CODE/);
  assert.match(finalStep.run, /RULES_EXIT_CODE/);
  assert.match(finalStep.run, /REPORT_COMMIT_OUTCOME/);
  assert.match(finalStep.run, /exit "\$failed"/);
});

test('일일 품질 검사와 보고서 푸시 실패는 Actions 결과에 반영된다', () => {
  assert.ok(steps.some((step) => step.id === 'quality' && step.run === 'npm run check'));
  const reportCommit = steps.find((step) => step.id === 'report_commit');
  assert.ok(reportCommit);
  assert.match(reportCommit.run, /git push\s*$/m);
  assert.doesNotMatch(reportCommit.run, /git push\s*\|\|/, '보고서 푸시 실패를 성공처럼 숨기면 안 됩니다');
});

test('점검 step 은 FAIL 로 끝나도 exit_code 를 기록하고 후속 단계를 막지 않는다', () => {
  // 2026-11-30: set -euo pipefail 이 살아 있으면 `node ... | tee` 가 exit 1 인 순간
  //   셸이 종료되어 exit_code 가 'not_run' 이 되고, 규칙 테스트·보고서 커밋까지 건너뛰었습니다.
  const inspection = steps.find((step) => step.id === 'inspection');
  assert.ok(inspection, "id: inspection 점검 step 이 필요합니다");
  assert.doesNotMatch(inspection.run, /set -euo pipefail/, '점검 step 에 set -euo pipefail 이 있으면 exit_code 기록 전에 종료됩니다');
  assert.match(inspection.run, /echo "exit_code=1" >> "\$GITHUB_OUTPUT"/, "기본값 exit_code=1 을 먼저 기록해야 'not_run' 오표기를 막을 수 있습니다");
  assert.match(inspection.run, /echo "exit_code=\$\{status\}" >> "\$GITHUB_OUTPUT"/);
  assert.match(inspection.run, /exit 0\s*$/, '후속 단계를 위해 점검 step 은 성공으로 끝나야 합니다');

  // 점검이 비정상 종료해도 규칙 테스트·보고서 커밋은 진행되어야 합니다.
  for (const id of ['rules', 'report_commit']) {
    const step = steps.find((s) => s.id === id);
    assert.ok(step, `${id} step 이 필요합니다`);
    assert.match(String(step.if || ''), /always\(\)|!cancelled\(\)/, `${id} step 은 점검 실패에도 실행되어야 합니다`);
  }
  const javaStep = steps.find((step) => step.uses === 'actions/setup-java@v6');
  assert.match(String(javaStep.if || ''), /always\(\)|!cancelled\(\)/, 'Java 설정도 점검 실패 시 함께 실행되어야 합니다');
});

test('SEO 대표 URL과 사이트맵은 공식 workers.dev 도메인을 사용한다', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const robots = readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8');
  const sitemap = readFileSync(new URL('../public/sitemap.xml', import.meta.url), 'utf8');
  const official = 'https://busan-hak-port-info.luxrank.workers.dev';

  assert.ok(html.includes(`<meta property="og:url" content="${official}/">`));
  assert.ok(html.includes(`<link rel="canonical" href="${official}/">`));
  assert.ok(robots.includes(`Sitemap: ${official}/sitemap.xml`));
  assert.ok(sitemap.includes(`<loc>${official}/</loc>`));
  assert.equal(`${html}${robots}${sitemap}`.includes('https://busan-hak-port.web.app'), false);
});
