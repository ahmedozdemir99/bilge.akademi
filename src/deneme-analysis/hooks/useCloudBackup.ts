import type { BranchExam } from '../utils/branchHistory';
import { readBranchExams, updateBranchExams } from '../utils/branchArchive';
import { useCallback, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { auth } from '../../lib/firebase';
import type { ExamArchiveState } from '../types/exam';
import { readSharedSnapshot, replaceSharedSnapshot } from '../utils/cloudBackup';


// Keep the baseline per open tab and persist it for reloads. Do not adopt another
// tab's newer revision merely by reading localStorage during a save.
function readBaseline(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeBaseline(key: string, revision: string | null) {
  try { if (revision === null) localStorage.removeItem(key); else localStorage.setItem(key, revision); } catch { /* next reload must restore */ }
}

function actualRecords(archive: ExamArchiveState): ExamArchiveState {
  const exams = archive.exams.filter((exam) => !exam.isSample && !exam.id.startsWith('bilge-ornek-'));
  const ids = new Set(exams.map((exam) => exam.id));
  return {
    exams,
    students: archive.students.flatMap((student) => {
      const records = student.exams.filter((record) => ids.has(record.examId));
      return records.length ? [{ ...student, exams: records }] : [];
    }),
  };
}

function errorText(issue: unknown) {
  const code = issue && typeof issue === 'object' && 'code' in issue && typeof issue.code === 'string'
    ? issue.code
    : undefined;
  switch (code) {
    case 'auth/unauthorized-domain':
      return `Google girişi ${window.location.hostname} için kullanılamıyor. Bilge Akademi’ye e-posta ile giriş yapıp tekrar deneyin.`;
    case 'auth/user-token-expired':
    case 'unauthenticated':
      return 'Oturumunuzun süresi doldu. Bilge Akademi’ye yeniden giriş yapıp tekrar deneyin.';
    case 'permission-denied':
      return 'Firebase bu arşive erişim izni vermedi. Bilge Akademi hesabınız doğrulanmışsa Firestore kurallarının yayımlandığını kontrol edin.';
    case 'resource-exhausted':
      return 'Firebase kullanım sınırına ulaşıldı. Arşivinizi JSON dosyası olarak indirebilirsiniz.';
    case 'auth/network-request-failed':
    case 'deadline-exceeded':
    case 'unavailable':
      return 'Firebase bağlantısı kesildi. Arşiviniz bu tarayıcıda duruyor. Bağlantınızı kontrol edip tekrar deneyin.';
    default:
      return issue instanceof Error && !code ? issue.message : 'Firebase yedekleme işlemi tamamlanamadı. Arşiviniz bu tarayıcıda duruyor.';
  }
}

export function useCloudBackup(user: User | null, archive: ExamArchiveState, onRestore: (archive: ExamArchiveState) => void, owner: string) {
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [phase, setPhase] = useState('');
  const active = useRef<Promise<boolean> | null>(null);
  const dirty = useRef(false);
  const key = 'deneme-shared-revision:v1:' + owner + ':' + (user?.uid ?? '');
  const baseline = useRef({ key, revision: readBaseline(key) });
  if (baseline.current.key !== key) baseline.current = { key, revision: readBaseline(key) };
  const latest = useRef(archive);
  latest.current = archive;

  const save = useCallback((imported?: { archive: ExamArchiveState; branches?: BranchExam[] }): Promise<boolean> => {
    if (active.current) return Promise.resolve(false);
    if (!user?.emailVerified || auth.currentUser?.uid !== user.uid) {
      setError('Firebase yedeği için doğrulanmış hesabınızla giriş yapın.');
      return Promise.resolve(false);
    }
    const source = imported?.archive ?? latest.current;
    const local = actualRecords(source);
    const localBranches = imported ? imported.branches : readBranchExams(owner);
    if (local.exams.length === 0 && localBranches?.length === 0) {
      dirty.current = false;
      setError('');
      setStatus('Boş arşiv buluta yazılmaz; ortak bulut yedeği korunuyor.');
      return Promise.resolve(false);
    }
    setBusy(true);
    setSlow(false);
    setProgress(null);
    setPhase('Buluttaki kayıtlar kontrol ediliyor…');
    const slowTimer = window.setTimeout(() => setSlow(true), 20000);
    setStatus('Firebase’e yedekleniyor…');
    setError('');
    const task = (async () => {
      try {
        const saved = await replaceSharedSnapshot(user.uid, user.displayName || 'Öğretmen', local, localBranches, (completed, total) => {
          setProgress(Math.round((completed / total) * 100));
          setPhase(completed === total ? 'Firebase kaydı tamamlandı.' : `Firebase kayıtları gönderiliyor (${completed}/${total})`);
        }, imported ? undefined : baseline.current.revision);
        if (auth.currentUser?.uid !== user.uid) return false;
        if (!saved) { setStatus('Yedekleme iptal edildi. Bulut değiştirilmedi.'); setPhase(''); return false; }
        if (imported) {
          updateBranchExams(() => saved.branches, owner);
          latest.current = source;
          onRestore(source);
        }
        baseline.current.revision = saved.revision;
        writeBaseline(baseline.current.key, saved.revision);
        dirty.current = source !== latest.current;
        setStatus('Deneme Analiz arşivi Firebase’e yedeklendi.');
        return true;
      } catch (issue) {
        setStatus('');
        setProgress(null);
        setPhase('');
        setError(errorText(issue) + ' Yedekleme tek işlem olarak yapılır; yerel arşivinizi koruyun.');
        return false;
      }
    })().finally(() => {
      window.clearTimeout(slowTimer);
      setSlow(false);
      active.current = null;
      setBusy(false);
    });
    active.current = task;
    return task;
  }, [user, owner, onRestore]);

  const restore = useCallback(async () => {
    if (active.current) return;
    if (!user?.emailVerified || auth.currentUser?.uid !== user.uid) {
      setError('Firebase yedeği için doğrulanmış hesabınızla giriş yapın.');
      return;
    }
    setBusy(true);
    setSlow(false);
    setProgress(null);
    setPhase('Buluttaki kayıtlar okunuyor…');
    const slowTimer = window.setTimeout(() => setSlow(true), 20000);
    setStatus('Firebase yedeği okunuyor…');
    setError('');
    const task = (async () => {
      try {
        const result = await readSharedSnapshot(user.uid);
        if (auth.currentUser?.uid !== user.uid) return false;
        if (!result.exists) {
          setStatus('Firebase’de Deneme Analiz yedeği bulunamadı.');
          return true;
        }
        if ((latest.current.exams.length || latest.current.students.length || readBranchExams(owner).length) &&
            !window.confirm('Cihazdaki LGS ve branş arşivi, son ortak bulut yedeğiyle değiştirilecek. Yerel değişiklikler varsa önce JSON yedeği alın. Devam edilsin mi?')) {
          setStatus('Geri yükleme iptal edildi.'); setPhase(''); return false;
        }
        updateBranchExams(() => result.branches, owner);
        onRestore(result.archive);
        baseline.current.revision = result.revision;
        writeBaseline(baseline.current.key, result.revision);
        dirty.current = false;
        setPhase('Buluttan geri yükleme tamamlandı.');
        setStatus('Son ortak Firebase yedeği geri yüklendi.');
        return true;
      } catch (issue) {
        setStatus('');
        setPhase('');
        setError(errorText(issue));
        return false;
      }
    })().finally(() => {
      window.clearTimeout(slowTimer);
      setSlow(false);
      active.current = null;
      setBusy(false);
    });
    active.current = task;
    await task;
  }, [onRestore, user, owner]);

  const markDirty = useCallback(() => { dirty.current = true; }, []);
  return { status, error, busy, slow, progress, phase, save, restore, markDirty };
}
