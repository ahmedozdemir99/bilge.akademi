type BackupSession = {
  uid: string;
  emailVerified: boolean;
  isAnonymous: boolean;
  providerData: readonly { providerId: string }[];
};

export function canTransferBackup(user: BackupSession | null | undefined): boolean {
  return user?.emailVerified === true && !user.isAnonymous;
}

export function hasLinkedGoogle(user: BackupSession | null | undefined): boolean {
  return !!user && canTransferBackup(user) && user.providerData.some(provider => provider.providerId === 'google.com');
}

/** Restoring a cloud record to the browser must not make it uploadable to another account. */
export function canUploadLocalBackupRecord(owner: unknown, uid: string, demoOwner: string): boolean {
  return owner === undefined || owner === null || owner === '' || owner === uid || owner === demoOwner;
}

const teacherBackupCollections = ['classes', 'students', 'grades', 'attendance', 'practiceExams'] as const;
const personalBackupCollections = ['poems', 'quizAttempts', 'mathAttempts', 'aiConversations'] as const;
export const backupCollections = [...teacherBackupCollections, ...personalBackupCollections] as const;
export type BackupCollection = typeof backupCollections[number];

export function backupCollectionsForRole(role?: string): readonly BackupCollection[] {
  return role === 'teacher' || role === 'admin' ? backupCollections : personalBackupCollections;
}
