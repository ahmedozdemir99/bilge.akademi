import assert from 'node:assert/strict';
import test from 'node:test';
import { backupCollectionsForRole, canTransferBackup, canUploadLocalBackupRecord, hasLinkedGoogle } from './backupAccess.ts';

const email = { uid: 'teacher-a', emailVerified: true, isAnonymous: false, providerData: [{ providerId: 'password' }] };
test('Firebase backup accepts verified email, but Drive and shared archive require a linked Google account', () => {
  assert.equal(canTransferBackup(email), true);
  assert.equal(hasLinkedGoogle(email), false);
  assert.equal(hasLinkedGoogle({ ...email, providerData: [...email.providerData, { providerId: 'google.com' }] }), true);
  for (const user of [null, { ...email, emailVerified: false }, { ...email, isAnonymous: true }]) {
    assert.equal(canTransferBackup(user), false);
    assert.equal(hasLinkedGoogle(user), false);
  }
});

test('local demo and same-account cloud records can transfer; another owner cannot be rebound', () => {
  for (const owner of [undefined, null, '', 'demo-local', 'teacher-a']) {
    assert.equal(canUploadLocalBackupRecord(owner, 'teacher-a', 'demo-local'), true);
  }
  for (const owner of ['different-user', {}, 0]) {
    assert.equal(canUploadLocalBackupRecord(owner, 'teacher-a', 'demo-local'), false);
  }
});

test('student and unresolved accounts transfer only their own personal collection types', () => {
  const personal = ['poems', 'quizAttempts', 'mathAttempts', 'aiConversations'];
  assert.deepEqual(backupCollectionsForRole('student'), personal);
  assert.deepEqual(backupCollectionsForRole(), personal);
  assert.deepEqual(backupCollectionsForRole('teacher'), ['classes', 'students', 'grades', 'attendance', 'practiceExams', ...personal]);
  assert.deepEqual(backupCollectionsForRole('admin'), backupCollectionsForRole('teacher'));
});
