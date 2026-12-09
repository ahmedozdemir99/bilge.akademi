import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_STORAGE_KEY, storeRestoredDemoBackup, watchDemoBackup } from './demoBackupSync';

test('restored local rows survive the next edit from a pre-existing demo tab', () => {
  const settingsTab = new EventTarget();
  const demoTab = new EventTarget();
  const data = new Map([[DEMO_STORAGE_KEY, JSON.stringify({ rows: ['existing'] })]]);
  const storage = {
    setItem(key: string, value: string) {
      data.set(key, value);
      demoTab.dispatchEvent(Object.assign(new Event('storage'), { key }));
    }
  };
  const read = (): { rows: string[] } => JSON.parse(data.get(DEMO_STORAGE_KEY)!);
  let sameTabState = read();
  let demoTabState = read();
  const stopHere = watchDemoBackup(settingsTab, () => { sameTabState = read(); });
  const stopThere = watchDemoBackup(demoTab, () => { demoTabState = read(); });

  storeRestoredDemoBackup(storage, settingsTab, { rows: ['existing', 'restored'] });
  assert.deepEqual(sameTabState.rows, ['existing', 'restored']);
  storage.setItem(DEMO_STORAGE_KEY, JSON.stringify({ rows: [...demoTabState.rows, 'new edit'] }));
  assert.deepEqual(read().rows, ['existing', 'restored', 'new edit']);

  stopHere();
  stopThere();
});

test('failed persistence and another storage key do not publish a restore', () => {
  const tab = new EventTarget();
  let calls = 0;
  const stop = watchDemoBackup(tab, () => calls++);
  tab.dispatchEvent(Object.assign(new Event('storage'), { key: 'unrelated' }));
  assert.throws(() => storeRestoredDemoBackup({
    setItem: () => { throw new Error('quota'); }
  }, tab, {}), /quota/);
  assert.equal(calls, 0);
  stop();
  tab.dispatchEvent(Object.assign(new Event('storage'), { key: DEMO_STORAGE_KEY }));
  assert.equal(calls, 0);
});
