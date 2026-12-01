import { mergeBranchBackup, readBranchBackup } from './branchArchive';
import type { BranchExam } from './branchHistory';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  query,
  serverTimestamp,
  Timestamp,
  where,
} from 'firebase/firestore/lite';
import { db, legacyDb } from '../firebase';
import { auth } from '../../lib/firebase';
import {
  ExamArchiveState,
  ExamMeta,
  SUBJECT_LIST,
  SubjectKey,
  StudentExamRecord,
  StudentProfile,
} from '../types/exam';

// Blueprint maxLength & volumetric constants (synchronized with firebase-blueprint.json & firestore.rules)
const MAX_ID_LEN = 128;
const MAX_DISPLAY_NAME_LEN = 120;
const MAX_EXAM_NAME_LEN = 200;
const MAX_FILE_NAME_LEN = 260;
const MAX_SCHOOL_NAME_LEN = 200;
const MAX_LOCATION_LEN = 200;
const MAX_EXAM_DATE_LEN = 40;
const MAX_UPLOADED_AT_LEN = 64;
const MAX_NUMARA_LEN = 40;
const MAX_STUDENT_NAME_LEN = 160;
const MAX_SINIF_LEN = 40;
const MAX_EXAMS_PER_STUDENT = 100;
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const MAX_BATCH_OPS = 8;

const SHARED_ARCHIVE = 'bilge_ortak_arsiv';

function requireOwner(uid: string) {
  if (auth.currentUser?.uid !== uid || !auth.currentUser.emailVerified) {
    throw new Error('Firebase yedeği için doğrulanmış hesabınızla giriş yapın.');
  }
}

export interface CloudSyncManifest {
  uid: string;
  examHashes: Map<string, string>;
  studentHashes: Map<string, string>;
}

export function createEmptyManifest(uid: string): CloudSyncManifest {
  return {
    uid,
    examHashes: new Map(),
    studentHashes: new Map(),
  };
}

function clampString(val: unknown, maxLen: number, fallback = ''): string {
  const s = typeof val === 'string' ? val.trim() : fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function finiteNumber(val: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  return Math.max(min, Math.min(max, n));
}

function recordFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : Number(left !== right)));
  });
}

function simpleHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Guarantees every Firestore document ID strictly matches ^[a-zA-Z0-9_\-]+$ and <= 128 chars.
 */
export function sanitizeFirestoreId(rawId: string, prefix = 'rec'): string {
  const cleaned = (rawId || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (cleaned.length >= 1 && cleaned.length <= MAX_ID_LEN && VALID_ID_REGEX.test(cleaned)) {
    return cleaned;
  }

  const suffix = simpleHash(rawId || `${prefix}_${Date.now()}`);
  const base = cleaned.slice(0, MAX_ID_LEN - prefix.length - suffix.length - 2);
  const candidate = base ? `${prefix}_${base}_${suffix}` : `${prefix}_${suffix}`;
  return candidate.slice(0, MAX_ID_LEN);
}

/**
 * Recursively removes `undefined` properties and non-finite numbers so Firestore never rejects writes.
 */
function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : 0) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function sanitizeSubjectNetMap(
  raw?: Partial<Record<SubjectKey, number>>
): Partial<Record<SubjectKey, number>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Partial<Record<SubjectKey, number>> = {};
  let hasAny = false;
  for (const s of SUBJECT_LIST) {
    const val = raw[s.key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[s.key] = Math.round(val * 100) / 100;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function buildSanitizedExamFields(exam: ExamMeta, safeId: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    name: clampString(exam.name, MAX_EXAM_NAME_LEN, 'Deneme Sınavı') || 'Deneme Sınavı',
    fileName: clampString(exam.fileName, MAX_FILE_NAME_LEN, 'deneme.pdf') || 'deneme.pdf',
    schoolName: clampString(exam.schoolName, MAX_SCHOOL_NAME_LEN, ''),
    location: clampString(exam.location, MAX_LOCATION_LEN, ''),
    examDate: clampString(exam.examDate, MAX_EXAM_DATE_LEN, ''),
    uploadedAt: clampString(exam.uploadedAt, MAX_UPLOADED_AT_LEN, new Date().toISOString()),
    examOrder: finiteNumber(exam.examOrder, 0, 10000, 1),
    studentCount: Math.round(finiteNumber(exam.studentCount, 0, 5000, 0)),
  };

  if (typeof exam.isSample === 'boolean') {
    fields.isSample = exam.isSample;
  }
  if (typeof exam.schoolAvgLgs === 'number' && Number.isFinite(exam.schoolAvgLgs)) {
    fields.schoolAvgLgs = finiteNumber(exam.schoolAvgLgs, 0, 600);
  }
  if (typeof exam.generalAvgLgs === 'number' && Number.isFinite(exam.generalAvgLgs)) {
    fields.generalAvgLgs = finiteNumber(exam.generalAvgLgs, 0, 600);
  }
  if (typeof exam.schoolAvgToplamNet === 'number' && Number.isFinite(exam.schoolAvgToplamNet)) {
    fields.schoolAvgToplamNet = finiteNumber(exam.schoolAvgToplamNet, -30, 90);
  }
  if (typeof exam.generalAvgToplamNet === 'number' && Number.isFinite(exam.generalAvgToplamNet)) {
    fields.generalAvgToplamNet = finiteNumber(exam.generalAvgToplamNet, -30, 90);
  }

  const schoolNets = sanitizeSubjectNetMap(exam.schoolSubjectNets);
  if (schoolNets) fields.schoolSubjectNets = schoolNets;

  const generalNets = sanitizeSubjectNetMap(exam.generalSubjectNets);
  if (generalNets) fields.generalSubjectNets = generalNets;

  // Keep reference to safeId only when needed by caller
  void safeId;
  return fields;
}

function sanitizeStudentExamRecord(
  rec: StudentExamRecord,
  examIdMap: Map<string, string>
): StudentExamRecord {
  const mappedExamId = examIdMap.get(rec.examId) ?? sanitizeFirestoreId(rec.examId, 'exam');
  return stripUndefinedDeep({
    ...rec,
    examId: mappedExamId,
    examName: clampString(rec.examName, MAX_EXAM_NAME_LEN, 'Deneme Sınavı') || 'Deneme Sınavı',
    examDate: clampString(rec.examDate, MAX_EXAM_DATE_LEN, ''),
    uploadedAt: clampString(rec.uploadedAt, MAX_UPLOADED_AT_LEN, ''),
    examOrder: finiteNumber(rec.examOrder, 0, 10000, 1),
    lgsPuan: finiteNumber(rec.lgsPuan, 0, 600, 0),
    kazanimlar: Array.isArray(rec.kazanimlar) ? rec.kazanimlar : [],
  });
}

function buildSanitizedStudentFields(
  student: StudentProfile,
  examIdMap: Map<string, string>
): Record<string, unknown> {
  const safeExams = (student.exams || [])
    .slice(0, MAX_EXAMS_PER_STUDENT)
    .map((ex) => sanitizeStudentExamRecord(ex, examIdMap));

  return {
    numara: clampString(student.numara, MAX_NUMARA_LEN, '0'),
    name: clampString(student.name, MAX_STUDENT_NAME_LEN, 'Öğrenci') || 'Öğrenci',
    sinif: clampString(student.sinif, MAX_SINIF_LEN, '8-A') || '8-A',
    exams: safeExams,
  };
}

export interface CloudLoadResult {
  exists: boolean;
  archive: ExamArchiveState;
  lastBackupAt: Date | null;
  manifest: CloudSyncManifest;
}

export async function loadArchiveFromCloud(uid: string): Promise<CloudLoadResult> {
  requireOwner(uid);
  const main = await readArchive(SHARED_ARCHIVE, db, 'denemeArchives');
  // Common archive is authoritative once initialized. Do not re-import historical
  // personal snapshots (old spellings and superseded exam IDs may conflict).
  // Legacy data is retained unchanged and remains a fallback before initialization.
  requireOwner(uid);
  if (main.exists) return main;
  const personal = await readArchive(uid, db, 'denemeArchives');
  const legacy = await Promise.all([
    readArchive(uid, legacyDb, 'denemeArchives'),
    readArchive(uid, legacyDb, 'users'),
  ].map(async (request) => {
    try {
      return (await request).archive;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'permission-denied' || code === 'not-found') return { exams: [], students: [] };
      throw error;
    }
  }));
  requireOwner(uid);
  const archive = mergeArchives(main.archive, mergeArchives(personal.archive, mergeArchives(legacy[0], legacy[1])));
  return { ...main, exists: main.exists || archive.exams.length > 0, archive };
}

async function readArchive(safeUid: string, database: typeof db, root: 'denemeArchives' | 'users'): Promise<CloudLoadResult> {
  const manifest = createEmptyManifest(safeUid);
  let lastBackupAt: Date | null = null;
  const [rootSnap, examsSnap, studentsSnap] = await Promise.all([
    root === 'denemeArchives' ? getDoc(doc(database, root, safeUid)) : Promise.resolve(null),
    getDocs(query(collection(database, root, safeUid, 'exams'), where('ownerId', '==', safeUid))),
    getDocs(query(collection(database, root, safeUid, 'students'), where('ownerId', '==', safeUid))),
  ]);
  const rootData = rootSnap?.data();
  if (rootData?.lastBackupAt instanceof Timestamp) {
    lastBackupAt = rootData.lastBackupAt.toDate();
  }
  const exams: ExamMeta[] = [];
  const students: StudentProfile[] = [];
  for (const d of examsSnap.docs) {
    const data = d.data();
    const exam: ExamMeta = {
      id: String(data.id || d.id),
      name: String(data.name || 'Deneme Sınavı'),
      fileName: String(data.fileName || 'deneme.pdf'),
      schoolName: String(data.schoolName || ''),
      location: String(data.location || ''),
      examDate: String(data.examDate || ''),
      uploadedAt: String(data.uploadedAt || ''),
      examOrder: Number(data.examOrder || 1),
      studentCount: Number(data.studentCount || 0),
      ...(typeof data.isSample === 'boolean' ? { isSample: data.isSample } : {}),
      ...(typeof data.schoolAvgLgs === 'number' ? { schoolAvgLgs: data.schoolAvgLgs } : {}),
      ...(typeof data.generalAvgLgs === 'number' ? { generalAvgLgs: data.generalAvgLgs } : {}),
      ...(typeof data.schoolAvgToplamNet === 'number'
        ? { schoolAvgToplamNet: data.schoolAvgToplamNet }
        : {}),
      ...(typeof data.generalAvgToplamNet === 'number'
        ? { generalAvgToplamNet: data.generalAvgToplamNet }
        : {}),
      ...(data.schoolSubjectNets ? { schoolSubjectNets: data.schoolSubjectNets } : {}),
      ...(data.generalSubjectNets ? { generalSubjectNets: data.generalSubjectNets } : {}),
    };
    exams.push(exam);
    const fields = buildSanitizedExamFields(exam, exam.id);
    manifest.examHashes.set(exam.id, recordFingerprint(fields));
  }

  const examIdMap = new Map<string, string>(exams.map((e) => [e.id, e.id]));

  for (const d of studentsSnap.docs) {
    const data = d.data();
    const student: StudentProfile = {
      id: String(data.id || d.id),
      numara: String(data.numara || '0'),
      name: String(data.name || 'Öğrenci'),
      sinif: String(data.sinif || '8-A'),
      exams: Array.isArray(data.exams) ? (data.exams as StudentExamRecord[]) : [],
    };
    students.push(student);
    const fields = buildSanitizedStudentFields(student, examIdMap);
    manifest.studentHashes.set(student.id, recordFingerprint(fields));
  }

  exams.sort((a, b) => a.examOrder - b.examOrder);

  return {
    exists: Boolean(rootSnap?.exists()) || exams.length > 0 || students.length > 0,
    archive: { exams, students },
    lastBackupAt,
    manifest,
  };
}

export interface CloudSyncResult {
  writtenDocs: number;
  syncedAt: Date;
}

/**
 * Syncs the full ExamArchiveState to Firestore using bounded transactions.
 * Strictly obeys firestore.rules:
 *  - Uses dedicated /denemeArchives/{uid} documents, separate from user profiles.
 *  - Uses `set` (with createdAt + updatedAt) for new documents and `update` (preserving createdAt) for existing documents.
 *  - Retains remote records missing from the local snapshot.
 */
export async function syncArchiveToCloud(
  uid: string,
  displayName: string,
  archive: ExamArchiveState,
  currentManifest: CloudSyncManifest | null,
  options?: { forceFull?: boolean; onProgress?: (completed: number, total: number) => void }
): Promise<CloudSyncResult> {
  if (archive.exams.length > 500 || archive.students.length > 5000 ||
    archive.students.some((student) => student.exams.length > MAX_EXAMS_PER_STUDENT)) {
    throw new Error('Arşiv Firebase yedek sınırını aşıyor. Tam arşivi JSON olarak indirebilirsiniz.');
  }
  requireOwner(uid);
  const safeUid = SHARED_ARCHIVE;
  const safeDisplayName = clampString(displayName, MAX_DISPLAY_NAME_LEN, 'Kullanıcı');
  const rootRef = doc(db, 'denemeArchives', safeUid);

  const manifest = currentManifest?.uid === safeUid
    ? currentManifest
    : (await loadArchiveFromCloud(uid)).manifest;

  // Build deterministic sanitized IDs for exams
  const examIdMap = new Map<string, string>();
  const usedExamIds = new Set<string>();
  const sanitizedExams: Array<{ id: string; fields: Record<string, unknown>; hash: string }> = [];

  for (const ex of archive.exams.slice(0, 500)) {
    let safeId = sanitizeFirestoreId(ex.id, 'exam');
    while (usedExamIds.has(safeId)) {
      safeId = sanitizeFirestoreId(`${safeId}_${usedExamIds.size}`, 'exam');
    }
    usedExamIds.add(safeId);
    examIdMap.set(ex.id, safeId);

    const fields = buildSanitizedExamFields(ex, safeId);
    const hash = recordFingerprint(fields);
    sanitizedExams.push({ id: safeId, fields, hash });
  }

  // Build deterministic sanitized IDs for students
  const usedStudentIds = new Set<string>();
  const sanitizedStudents: Array<{ id: string; fields: Record<string, unknown>; hash: string }> = [];

  for (const st of archive.students.slice(0, 5000)) {
    let safeId = sanitizeFirestoreId(st.id, 'stu');
    while (usedStudentIds.has(safeId)) {
      safeId = sanitizeFirestoreId(`${safeId}_${usedStudentIds.size}`, 'stu');
    }
    usedStudentIds.add(safeId);

    const fields = buildSanitizedStudentFields(st, examIdMap);
    const hash = recordFingerprint(fields);
    sanitizedStudents.push({ id: safeId, fields, hash });
  }

  const examChanges = sanitizedExams.filter(({ id, hash }) => options?.forceFull || manifest.examHashes.get(id) !== hash);
  const studentChanges = sanitizedStudents.filter(({ id, hash }) => options?.forceFull || manifest.studentHashes.get(id) !== hash);
  const ops = [
    ...examChanges.map(({ id, fields }) => ({ group: 'exams', id, fields })),
    ...studentChanges.map(({ id, fields }) => ({ group: 'students', id, fields })),
  ];

  options?.onProgress?.(0, ops.length + 1);
  for (let offset = 0; offset < ops.length; offset += MAX_BATCH_OPS) {
    const chunk = ops.slice(offset, offset + MAX_BATCH_OPS);
    await runTransaction(db, async (transaction) => {
      requireOwner(uid);
      const refs = chunk.map(({ group, id }) => doc(db, 'denemeArchives', safeUid, group, id));
      const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)));
      requireOwner(uid);
      chunk.forEach(({ group, id, fields }, index) => {
        const snapshot = snapshots[index];
        const data = { ...fields };
        if (group === 'students' && snapshot.exists()) {
          if (!sameStudent(snapshot.data(), fields)) throw new Error('Öğrenci kimliği çakışıyor (' + id + '); kayıt korunmuştur.');
          const previous = snapshot.data().exams as StudentExamRecord[] | undefined;
          const records = new Map(previous?.map((record) => [record.examId, record]));
          for (const record of fields.exams as StudentExamRecord[]) if (!records.has(record.examId)) records.set(record.examId, record);
          if (records.size > MAX_EXAMS_PER_STUDENT) {
            throw new Error('Bir öğrencinin deneme sayısı Firebase yedek sınırını aşıyor. Arşivi JSON olarak indirebilirsiniz.');
          }
          data.exams = [...records.values()];
          data.name = snapshot.data().name;
          data.numara = snapshot.data().numara;
        }
        if (snapshot.exists()) {
          transaction.update(refs[index], { ...data, updatedAt: serverTimestamp() });
        } else {
          transaction.set(refs[index], { ...data, id, ownerId: safeUid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
        }
      });
    });
    options?.onProgress?.(offset + chunk.length, ops.length + 1);
  }

  await runTransaction(db, async (transaction) => {
    requireOwner(uid);
    const root = await transaction.get(rootRef);
    requireOwner(uid);
    const data = {
      displayName: safeDisplayName,
      examCount: sanitizedExams.length,
      studentCount: sanitizedStudents.length,
      lastBackupAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (root.exists()) transaction.update(rootRef, data);
    else transaction.set(rootRef, { ...data, ownerId: safeUid, createdAt: serverTimestamp() });
  });
  options?.onProgress?.(ops.length + 1, ops.length + 1);

  return {
    writtenDocs: ops.length,
    syncedAt: new Date(),
  };
}

function legacyIds<T extends { id: string }>(preferred: T[], fallback: T[], prefix: string) {
  const exact = new Set(preferred.map(({ id }) => id));
  const saved = new Set(fallback.map(({ id }) => id));
  const aliases = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { id } of preferred) {
    const alias = sanitizeFirestoreId(id, prefix);
    aliases.set(id, alias);
    counts.set(alias, (counts.get(alias) ?? 0) + 1);
  }
  return new Map([...aliases].map(([id, alias]) => [
    id,
    !exact.has(alias) && saved.has(alias) && counts.get(alias) === 1 ? alias : id,
  ]));
}

/** Keep every backed-up record and prefer the chosen source when a record exists in both. */
// Compare identity spelling, not presentation (case, Turkish accents, spacing, leading zeroes).
function identityName(value: unknown): string {
  return String(value ?? '').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ');
}
function identityNumber(value: unknown): string {
  const number = String(value ?? '').trim();
  return /^\d+$/.test(number) ? number.replace(/^0+(?=\d)/, '') : number;
}
function sameStudent(a: { numara?: unknown; name?: unknown }, b: { numara?: unknown; name?: unknown }): boolean {
  const name = identityName(a.name);
  const number = identityNumber(a.numara);
  return !!name && name === identityName(b.name) && number === identityNumber(b.numara);
}

function mergePreservingRecords(preferred: ExamArchiveState, fallback: ExamArchiveState): ExamArchiveState {
  const norm = (value: string) => value.toLocaleLowerCase('tr-TR').normalize('NFC').trim().replace(/\s+/g, ' ');
  const exams = new Map(fallback.exams.map(e => [e.id, e]));
  const students = new Map(fallback.students.map(st => [st.id, st]));
  for (const exam of preferred.exams) {
    const old = exams.get(exam.id);
    if (old && (norm(old.name) !== norm(exam.name) || old.examDate !== exam.examDate)) throw new Error('Deneme kimliği çakışıyor. Arşiv korunmuştur.');
    if (!old) exams.set(exam.id, exam);
  }
  for (const student of preferred.students) {
    const old = students.get(student.id);
    if (old && (!sameStudent(old, student))) throw new Error('Öğrenci kimliği çakışıyor (' + student.id + '). Arşiv korunmuştur.');
    const records = new Map((old?.exams ?? []).map(r => [r.examId, r]));
    for (const record of student.exams) if (!records.has(record.examId)) records.set(record.examId, record);
    students.set(student.id, { ...(old ?? student), exams: [...records.values()] });
  }
  return { exams: [...exams.values()].sort((a,b) => a.examOrder-b.examOrder), students: [...students.values()] };
}
export function mergeArchives(preferred: ExamArchiveState, fallback: ExamArchiveState): ExamArchiveState {
  return mergePreservingRecords(preferred, fallback);
}

export async function syncSharedBranches(uid: string, local: BranchExam[], write: boolean): Promise<BranchExam[]> {
  requireOwner(uid);
  const root = collection(db, 'denemeArchives', SHARED_ARCHIVE, 'branches');
  if (write) for (const exam of local) {
    const ref = doc(root, sanitizeFirestoreId(exam.id, 'branch'));
    await runTransaction(db, async (tx) => {
      requireOwner(uid);
      const snap = await tx.get(ref);
      const previous = snap.exists() ? readBranchBackup([snap.data().exam]) : [];
      const merged = mergeBranchBackup(previous, [exam]).exams[0];
      const data = { id: ref.id, ownerId: SHARED_ARCHIVE, exam: stripUndefinedDeep(merged), updatedAt: serverTimestamp() };
      if (snap.exists()) tx.update(ref, data);
      else tx.set(ref, { ...data, createdAt: serverTimestamp() });
    });
  }
  const snapshot = await getDocs(root);
  requireOwner(uid);
  return mergeBranchBackup(local, readBranchBackup(snapshot.docs.map(d => d.data().exam))).exams;
}

/** Manual exact shared snapshot. The root and all changed records commit atomically. */
type SnapshotGroup = 'exams' | 'students' | 'branches';
const SNAPSHOT_GROUPS: SnapshotGroup[] = ['exams', 'students', 'branches'];

function snapshotFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : Number(a !== b)));
  }) ?? '';
}
function snapshotRevisionEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Timestamp && b instanceof Timestamp) return a.isEqual(b);
  return a === b;
}
function snapshotPayload(data: Record<string, unknown>) {
  const { createdAt, updatedAt, ownerId, ...payload } = data;
  return payload;
}

export interface SharedBackupVersion {
  slot: string;
  revision: string;
  savedAt: number;
  teacher: string;
  examCount: number;
  studentCount: number;
  branchCount: number;
  chunkCount: number;
}
const HISTORY_SLOTS = ['0', '1', '2', '3', '4'];
const HISTORY_CHUNK = 100000;
const HISTORY_MAX_CHUNKS = 40;
function cloudRevision(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  if (typeof data.revisionId === 'string' && data.revisionId) return data.revisionId;
  const stamp = data.updatedAt;
  return stamp instanceof Timestamp ? 'legacy-' + stamp.seconds + '-' + stamp.nanoseconds : null;
}
function historyEntry(slot: string, raw: Record<string, unknown>): SharedBackupVersion {
  const { revision, savedAt, teacher, examCount, studentCount, branchCount, chunkCount } = raw;
  if (!HISTORY_SLOTS.includes(slot) || typeof revision !== 'string' || typeof teacher !== 'string' ||
      typeof savedAt !== 'number' || !Number.isFinite(savedAt) ||
      typeof examCount !== 'number' || typeof studentCount !== 'number' || typeof branchCount !== 'number' ||
      typeof chunkCount !== 'number' || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > HISTORY_MAX_CHUNKS)
    throw new Error('Bulut sürüm geçmişi doğrulanamadı.');
  return { slot, revision, savedAt, teacher, examCount, studentCount, branchCount, chunkCount };
}
export async function listSharedBackupVersions(uid: string): Promise<SharedBackupVersion[]> {
  requireOwner(uid);
  const snap = await getDocs(collection(db, 'denemeArchives', SHARED_ARCHIVE, 'versions'));
  requireOwner(uid);
  return snap.docs.map(item => historyEntry(item.id, item.data())).sort((a,b) => b.savedAt-a.savedAt);
}
export async function readSharedBackupVersion(uid: string, version: SharedBackupVersion): Promise<{ archive: ExamArchiveState; branches: BranchExam[] }> {
  requireOwner(uid);
  if (!HISTORY_SLOTS.includes(version.slot)) throw new Error('Geçersiz yedek sürümü.');
  const ref = doc(db, 'denemeArchives', SHARED_ARCHIVE, 'versions', version.slot);
  const before = await getDoc(ref);
  if (!before.exists()) throw new Error('Bu yedek artık saklanmıyor.');
  const meta = historyEntry(version.slot, before.data()!);
  if (meta.revision !== version.revision) throw new Error('Yedek geçmişi değişti. Listeyi yenileyin.');
  const chunks = await Promise.all(Array.from({ length: meta.chunkCount }, (_,i) => getDoc(doc(ref, 'chunks', String(i)))));
  const after = await getDoc(ref);
  requireOwner(uid);
  if (after.data()?.revision !== meta.revision || chunks.some(chunk => !chunk.exists() || chunk.data()?.revision !== meta.revision || typeof chunk.data()?.content !== 'string')) {
    throw new Error('Yedek sürümü değişti veya eksik. Listeyi yenileyin.');
  }
  const parsed = JSON.parse(chunks.map(chunk => chunk.data()!.content).join('')) as { archive: ExamArchiveState; branches: BranchExam[] };
  if (!Array.isArray(parsed.archive?.exams) || !Array.isArray(parsed.archive?.students) ||
      parsed.archive.exams.length !== meta.examCount || parsed.archive.students.length !== meta.studentCount ||
      !Array.isArray(parsed.branches) || parsed.branches.length !== meta.branchCount) throw new Error('Yedek sürümü doğrulanamadı.');
  return { archive: parsed.archive, branches: readBranchBackup(parsed.branches) };
}

async function readSharedDocuments(uid: string) {
  requireOwner(uid);
  const root = doc(db, 'denemeArchives', SHARED_ARCHIVE);
  const before = await getDoc(root);
  const groups = await Promise.all(SNAPSHOT_GROUPS.map(async group => ({
    group,
    snapshot: await getDocs(collection(db, 'denemeArchives', SHARED_ARCHIVE, group)),
  })));
  const after = await getDoc(root);
  requireOwner(uid);
  if (before.exists() !== after.exists() ||
      !snapshotRevisionEqual(before.data()?.updatedAt, after.data()?.updatedAt)) {
    throw new Error('Ortak arşiv başka bir cihazda güncellendi. İşlemi yeniden deneyin.');
  }
  return { root, before, groups };
}

export async function readSharedSnapshot(uid: string): Promise<{
  exists: boolean; archive: ExamArchiveState; branches: BranchExam[]; lastBackupAt: Date | null; revision: string | null;
}> {
  const { before, groups } = await readSharedDocuments(uid);
  const exams: ExamMeta[] = [];
  const students: StudentProfile[] = [];
  let branches: BranchExam[] = [];
  for (const { group, snapshot } of groups) {
    for (const item of snapshot.docs) {
      const data = item.data();
      if (data.ownerId !== SHARED_ARCHIVE || data.id !== item.id) {
        throw new Error('Ortak arşivde kimliği doğrulanamayan kayıt var. Yerel arşiv değiştirilmedi.');
      }
      if (group === 'exams') exams.push(snapshotPayload(data) as unknown as ExamMeta);
      if (group === 'students') students.push(snapshotPayload(data) as unknown as StudentProfile);
    }
    if (group === 'branches') branches = readBranchBackup(snapshot.docs.map(item => item.data().exam));
  }
  const ids = new Set(exams.map(exam => exam.id));
  if (students.some(student => !Array.isArray(student.exams) || student.exams.some(record => !ids.has(record.examId)))) {
    throw new Error('Bulut arşivinde bağlı denemesi bulunmayan öğrenci sonucu var. Yerel arşiv değiştirilmedi.');
  }
  const stamp = before.data()?.lastBackupAt;
  return { exists: before.exists() || exams.length > 0 || students.length > 0 || branches.length > 0,
    archive: { exams: exams.sort((a,b) => a.examOrder-b.examOrder), students }, branches,
    lastBackupAt: stamp instanceof Timestamp ? stamp.toDate() : null, revision: cloudRevision(before.data()) };
}

export async function replaceSharedSnapshot(
  uid: string, displayName: string, archive: ExamArchiveState, branchExams: BranchExam[] | undefined,
  onProgress?: (completed: number, total: number) => void,
  expectedRevision?: string | null,
): Promise<{ timestamp: Date; branches: BranchExam[]; revision: string } | null> {
  requireOwner(uid);
  const exams = archive.exams.filter(exam => !exam.isSample && !exam.id.startsWith('bilge-ornek-'));
  const allIds = new Set(archive.exams.map(exam => exam.id));
  const examIds = new Map(exams.map(exam => [exam.id, sanitizeFirestoreId(exam.id, 'exam')]));
  if (allIds.size !== archive.exams.length || new Set(examIds.values()).size !== exams.length) {
    throw new Error('Yerel arşivde yinelenen deneme kimliği var. Bulut değiştirilmedi.');
  }
  const { root, before, groups } = await readSharedDocuments(uid);
  const oldRevision = cloudRevision(before.data());
  // undefined is reserved for deliberate JSON/history replacement; normal backup must know its baseline.
  if (expectedRevision !== undefined && expectedRevision !== oldRevision) {
    throw new Error('Ortak arşiv değişmiş veya bu cihaz güncel sürümü açmamış. Yerel değişiklikleri kaybetmemek için önce JSON Yedek indir, sonra güncel bulutu aç ve değişikliklerini yeniden uygula. Bulut değiştirilmedi.');
  }
  const revision = crypto.randomUUID();
  // Older LGS-only JSON files do not declare a branch archive. Keep the current shared branches.
  const branches = branchExams === undefined
    ? readBranchBackup(groups.find(group => group.group === 'branches')!.snapshot.docs.map(item => item.data().exam))
    : readBranchBackup(branchExams);
  if (!exams.length && !branches.length) throw new Error('Boş arşiv buluta yazılmaz. Yanlışlıkla tüm okul arşivinin silinmesi engellendi.');
  const students = archive.students.flatMap(student => {
    if (student.exams.some(record => !allIds.has(record.examId))) {
      throw new Error('Yerel arşivde bağlı denemesi bulunmayan sonuç var. Bulut değiştirilmedi.');
    }
    const records = student.exams.filter(record => examIds.has(record.examId));
    if (!records.length) return [];
    if (records.length > MAX_EXAMS_PER_STUDENT || new Set(records.map(record => record.examId)).size !== records.length) {
      throw new Error('Bir öğrencide mükerrer sonuç veya deneme sayısı sınırı var. Bulut değiştirilmedi.');
    }
    return [{ ...student, id: sanitizeFirestoreId(student.id, 'stu'), exams: records.map(record => ({ ...record, examId: examIds.get(record.examId)! })) }];
  });
  if (exams.length > 500 || students.length > 5000) throw new Error('Arşiv Firebase yedek sınırını aşıyor.');
  const desired = new Map<string, { group: SnapshotGroup; id: string; fields: Record<string, unknown> }>();
  const add = (group: SnapshotGroup, id: string, fields: Record<string, unknown>) => {
    const key = group + '/' + id;
    if (desired.has(key)) throw new Error('Yerel arşivde yinelenen kayıt kimliği var. Bulut değiştirilmedi.');
    desired.set(key, { group, id, fields: stripUndefinedDeep({ ...fields, id, ownerId: SHARED_ARCHIVE }) });
  };
  for (const exam of exams) add('exams', examIds.get(exam.id)!, { ...exam });
  for (const student of students) add('students', student.id, { ...student });
  for (const exam of branches) add('branches', sanitizeFirestoreId(exam.id, 'branch'), { exam });
  type CurrentDoc = (typeof groups)[number]['snapshot']['docs'][number];
  const existing = new Map<string, CurrentDoc>();
  const counts = { exams: 0, students: 0, branches: 0 };
  const removed = { exams: 0, students: 0, branches: 0 };
  for (const { group, snapshot } of groups) for (const item of snapshot.docs) {
    if (item.data().ownerId !== SHARED_ARCHIVE || item.data().id !== item.id) {
      throw new Error('Ortak arşivde kimliği doğrulanamayan kayıt var. Bulut değiştirilmedi.');
    }
    const key = group + '/' + item.id;
    existing.set(key, item);
    counts[group]++;
    if (!desired.has(key)) removed[group]++;
  }
  const changes = [...desired.entries()].filter(([key, value]) => {
    const old = existing.get(key);
    if (!old) return true;
    return snapshotFingerprint(snapshotPayload(old.data())) !== snapshotFingerprint(snapshotPayload(value.fields));
  });
  const deletions = [...existing.entries()].filter(([key]) => !desired.has(key));
  // Preserve the previous complete shared snapshot in one of five bounded history slots.
  const previousArchive: ExamArchiveState = {
    exams: groups.find(g => g.group === 'exams')!.snapshot.docs.map(d => snapshotPayload(d.data()) as unknown as ExamMeta),
    students: groups.find(g => g.group === 'students')!.snapshot.docs.map(d => snapshotPayload(d.data()) as unknown as StudentProfile),
  };
  const previousBranches = readBranchBackup(groups.find(g => g.group === 'branches')!.snapshot.docs.map(d => d.data().exam));
  let history: { slot: string; meta: SharedBackupVersion; chunks: string[]; oldCount: number; oldRevision: string | null } | null = null;
  if (oldRevision && (counts.exams || counts.students || counts.branches) && (changes.length || deletions.length)) {
    const versions = await listSharedBackupVersions(uid);
    const slot = HISTORY_SLOTS.find(key => !versions.some(v => v.slot === key)) ?? versions[versions.length - 1].slot;
    const previous = versions.find(v => v.slot === slot);
    const json = JSON.stringify({ archive: previousArchive, branches: previousBranches });
    const chunks: string[] = [];
    for (let i = 0; i < json.length;) {
      let end = Math.min(i + HISTORY_CHUNK, json.length);
      // Never split a UTF-16 surrogate pair across documents.
      if (end < json.length && /[\\uD800-\\uDBFF]/.test(json[end - 1])) end--;
      chunks.push(json.slice(i, end));
      i = end;
    }
    if (chunks.length > HISTORY_MAX_CHUNKS) throw new Error('Önceki arşiv sürüm geçmişi boyut sınırını aşıyor. Bulut değiştirilmedi; JSON yedeğinizi saklayın.');
    const stamp = before.data()?.lastBackupAt;
    const meta: SharedBackupVersion = { slot, revision: oldRevision,
      savedAt: stamp instanceof Timestamp ? stamp.toMillis() : 0,
      teacher: String(before.data()?.displayName ?? 'Öğretmen'),
      examCount: counts.exams, studentCount: counts.students, branchCount: counts.branches, chunkCount: chunks.length };
    history = { slot, meta, chunks, oldCount: previous?.chunkCount ?? 0, oldRevision: previous?.revision ?? null };
  }
  const historyWrites = history ? 1 + Math.max(history.oldCount, history.chunks.length) : 0;
  if (changes.length + deletions.length + historyWrites > 499) {
    throw new Error('Tek seferde güvenli kaydedilebilecek değişiklik sınırı aşıldı. Bulut değiştirilmedi; JSON yedeğinizi saklayın.');
  }
  const last = before.data()?.lastBackupAt;
  const lastText = last instanceof Timestamp ? last.toDate().toLocaleString('tr-TR') : 'bilinmiyor';
  const message = [
    'ORTAK BULUT ARŞİVİNİ GÜNCELLE',
    'Bulut: ' + counts.exams + ' LGS, ' + counts.students + ' öğrenci, ' + counts.branches + ' branş denemesi.',
    'Cihaz: ' + exams.length + ' LGS, ' + students.length + ' öğrenci, ' + branches.length + ' branş denemesi.',
    'Buluttan kaldırılacak belgeler: ' + removed.exams + ' LGS, ' + removed.students + ' öğrenci, ' + removed.branches + ' branş.',
    'Son bulut kaydı: ' + lastText + ' — ' + String(before.data()?.displayName ?? 'Öğretmen'),
    ...(deletions.length ? ['Kaldırılacak denemeler: ' + deletions.filter(([key]) => !key.startsWith('students/')).map(([key, item]) => String(item.data().name ?? item.data().exam?.name ?? key)).join(', ')] : []),
    ...(history ? ['Önceki ortak sürüm geçmişte saklanacak.'] : []),
    ...(branchExams === undefined ? ['JSON dosyasında branş bölümü yok. Mevcut ortak branş kayıtları korunacak.'] : []),
    'Cihazdaki güncel sonuçlar ve düzenlemeler bulutun yerini alacak. Diğer öğretmenler de bu sürümü görecek. Yerelde bulunmayan sonuçlar kaldırılacak. Devam edilsin mi?'
  ].join('\n\n');
  if (!window.confirm(message)) return null;
  onProgress?.(0, changes.length + deletions.length + 1);
  requireOwner(uid);
  await runTransaction(db, async tx => {
    requireOwner(uid);
    const latest = await tx.get(root);
    if (before.exists() !== latest.exists() ||
        !snapshotRevisionEqual(before.data()?.updatedAt, latest.data()?.updatedAt)) {
      throw new Error('Ortak arşiv başka bir cihazda güncellendi. Önce güncel arşivi geri yükleyip kontrol edin.');
    }
    const historyRef = history ? doc(db, 'denemeArchives', SHARED_ARCHIVE, 'versions', history.slot) : null;
    const historyBefore = historyRef ? await tx.get(historyRef) : null;
    if (history && (historyBefore?.data()?.revision ?? null) !== history.oldRevision) throw new Error('Yedek geçmişi başka bir cihazda değişti. Bulut değiştirilmedi.');
    const updates = await Promise.all(changes.map(async ([key, value]) => {
      const ref = doc(db, 'denemeArchives', SHARED_ARCHIVE, value.group, value.id);
      return { key, value, ref, current: await tx.get(ref) };
    }));
    const deletes = await Promise.all(deletions.map(async ([key, old]) => ({ key, ref: old.ref, current: await tx.get(old.ref) })));
    for (const { key, current } of [...updates, ...deletes]) {
      const old = existing.get(key);
      if (!!old !== current.exists() || !snapshotRevisionEqual(old?.data()?.updatedAt, current.data()?.updatedAt)) {
        throw new Error('Ortak kayıt başka bir cihazda değişti. Bulut değiştirilmedi.');
      }
    }
    requireOwner(uid);
    for (const { value, ref, current } of updates) {
      tx.set(ref, { ...value.fields, createdAt: current.exists() ? current.data()!.createdAt : serverTimestamp(), updatedAt: serverTimestamp() });
    }
    for (const { ref } of deletes) tx.delete(ref);
    if (history && historyRef) {
      tx.set(historyRef, { ...history.meta });
      for (let i = 0; i < history.chunks.length; i++) {
        tx.set(doc(historyRef, 'chunks', String(i)), { revision: history.meta.revision, content: history.chunks[i] });
      }
      for (let i = history.chunks.length; i < history.oldCount; i++) tx.delete(doc(historyRef, 'chunks', String(i)));
    }
    tx.set(root, { revisionId: revision, ownerId: SHARED_ARCHIVE, displayName: clampString(displayName, MAX_DISPLAY_NAME_LEN, 'Öğretmen'),
      examCount: exams.length, studentCount: students.length,
      createdAt: latest.exists() ? latest.data()!.createdAt : serverTimestamp(),
      lastBackupAt: serverTimestamp(), updatedAt: serverTimestamp() });
  });
  onProgress?.(changes.length + deletions.length + 1, changes.length + deletions.length + 1);
  return { timestamp: new Date(), branches, revision };
}
