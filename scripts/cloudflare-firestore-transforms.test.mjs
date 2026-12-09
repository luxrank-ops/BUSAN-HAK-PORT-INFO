import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';

const { Firestore, FieldValue } = await tsImport('../worker/cf/firestore.ts', import.meta.url);

test('Firestore REST 어댑터는 방문 통계 중첩 increment를 실제 field transform으로 기록한다', () => {
  const db = new Firestore();
  const ref = db.collection('visitor_stats').doc('total');
  const write = db.buildSetWrite(ref, {
    count: 42,
    devices: { android: FieldValue.increment(1) },
    hours: { h18_24: FieldValue.increment(1) },
    blocks: {
      'wage-card': FieldValue.increment(2),
      'log-card': FieldValue.increment(1),
      unchanged: 7
    },
    actions: { wage_calc: FieldValue.increment(3) },
    updatedAt: FieldValue.serverTimestamp()
  }, true);

  assert.deepEqual(write.updateMask.fieldPaths, ['count', 'blocks.unchanged']);
  assert.equal(write.update.fields.count.integerValue, '42');
  assert.deepEqual(write.update.fields.blocks.mapValue.fields.unchanged.integerValue, '7');
  assert.equal(Object.hasOwn(write.update.fields, 'devices'), false);
  assert.equal(Object.hasOwn(write.update.fields, 'hours'), false);
  assert.deepEqual(write.updateTransforms, [
    { fieldPath: 'devices.android', increment: { integerValue: '1' } },
    { fieldPath: 'hours.h18_24', increment: { integerValue: '1' } },
    { fieldPath: 'blocks.`wage-card`', increment: { integerValue: '2' } },
    { fieldPath: 'blocks.`log-card`', increment: { integerValue: '1' } },
    { fieldPath: 'actions.wage_calc', increment: { integerValue: '3' } },
    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
  ]);
});

test('transform만 있는 중첩 통계는 map 객체가 아니라 transform write로 병합한다', () => {
  const db = new Firestore();
  const ref = db.collection('visitor_stats').doc('daily-2026-12-09');
  const write = db.buildSetWrite(ref, {
    actions: { wage_calc: FieldValue.increment(1), 'workhour-stats': FieldValue.increment(2) },
    updatedAt: FieldValue.serverTimestamp()
  }, true);

  assert.equal(write.transform.document, 'projects/busan-hak-port/databases/(default)/documents/visitor_stats/daily-2026-12-09');
  assert.deepEqual(write.transform.fieldTransforms, [
    { fieldPath: 'actions.wage_calc', increment: { integerValue: '1' } },
    { fieldPath: 'actions.`workhour-stats`', increment: { integerValue: '2' } },
    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
  ]);
  assert.equal(Object.hasOwn(write, 'update'), false);
});

test('중첩 delete·array transforms 경로도 올바르게 직렬화한다', () => {
  const db = new Firestore();
  const ref = db.collection('visitor_stats').doc('total');
  const write = db.buildSetWrite(ref, {
    blocks: {
      stale: FieldValue.delete(),
      keep: 4
    },
    tags: { current: FieldValue.arrayUnion('visitor') }
  }, true);

  assert.deepEqual(write.updateMask.fieldPaths, ['blocks.keep', 'blocks.stale']);
  assert.deepEqual(write.update.fields.blocks.mapValue.fields.keep.integerValue, '4');
  assert.equal(write.updateMask.fieldPaths.includes('blocks'), false);
  assert.equal(write.updateMask.fieldPaths.includes('tags'), false);
  assert.deepEqual(write.updateTransforms, [
    { fieldPath: 'tags.current', appendMissingElements: { values: [{ stringValue: 'visitor' }] } }
  ]);
});
