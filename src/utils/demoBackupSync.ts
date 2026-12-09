export const DEMO_STORAGE_KEY = 'bilge_akademi_demo_v2';
const RESTORED_EVENT = 'bilge-demo-backup-restored';

export function storeRestoredDemoBackup(storage: Pick<Storage, 'setItem'>, target: EventTarget, archive: unknown) {
  storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(archive));
  // Browser storage events only notify other documents, not the one that wrote.
  target.dispatchEvent(new Event(RESTORED_EVENT));
}

export function watchDemoBackup(target: EventTarget, refresh: () => void) {
  const crossTab = (event: Event) => {
    if ((event as StorageEvent).key === DEMO_STORAGE_KEY) refresh();
  };
  target.addEventListener(RESTORED_EVENT, refresh);
  target.addEventListener('storage', crossTab);
  return () => {
    target.removeEventListener(RESTORED_EVENT, refresh);
    target.removeEventListener('storage', crossTab);
  };
}
