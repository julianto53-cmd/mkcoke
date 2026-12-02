import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { signInWithPopup, signOut, User } from 'firebase/auth';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  AuthUser,
  ExamItem,
  ExamLookupResponse,
  PublicPortalInfo,
  QuestionItem,
  QuestionOption,
  QuestionType,
  ResultSessionRow,
  SchoolSettings,
  StudentAccount,
  StudentAnswerDraft,
  StudentExamQuestion,
  TeacherAccount,
  UserRole,
  ViolationLogRow,
} from '../types/cbt';

export const BOOTSTRAP_ADMIN_EMAIL = 'srinopismk@gmail.com';
const MAX_QUESTION_DOC_BYTES = 850_000;

export interface SessionAnswerEntry {
  answerText: string;
  isFlagged: boolean;
  manualPoints?: number;
}

interface AnswerKeyItem {
  type: QuestionType;
  correctAnswer: string;
  points: number;
}

// ============================================================================
// UTILITY HELPERS
// ============================================================================

export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function formatCbtError(err: unknown, fallback: string): string {
  const code =
    typeof (err as any)?.code === 'string' ? String((err as any).code) : '';
  const raw = err instanceof Error ? err.message : String(err || '');

  if (
    code === 'auth/popup-closed-by-user' ||
    raw.includes('auth/popup-closed-by-user')
  ) {
    return 'Jendela login Google ditutup sebelum proses masuk selesai. Klik tombol login lagi dan selesaikan verifikasi akun Google Anda (jangan tutup jendela popup).';
  }
  if (code === 'auth/popup-blocked' || raw.includes('auth/popup-blocked')) {
    return 'Popup login Google diblokir oleh browser. Izinkan jendela popup pada situs ini lalu coba masuk kembali.';
  }
  if (
    code === 'auth/cancelled-popup-request' ||
    raw.includes('auth/cancelled-popup-request')
  ) {
    return 'Permintaan login dibatalkan karena popup baru dibuka. Silakan klik tombol login satu kali saja.';
  }
  if (
    code === 'auth/unauthorized-domain' ||
    raw.includes('auth/unauthorized-domain')
  ) {
    return 'Domain aplikasi belum diizinkan pada pengaturan Firebase Authentication.';
  }
  if (
    code === 'auth/network-request-failed' ||
    raw.includes('auth/network-request-failed')
  ) {
    return 'Koneksi ke layanan autentikasi Google gagal. Periksa jaringan internet Anda dan coba lagi.';
  }

  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.error === 'string') {
      if (parsed.error.toLowerCase().includes('permission')) {
        return `Akses Firebase ditolak (${parsed.path || 'Firestore'}). Pastikan akun sudah login dengan benar.`;
      }
      return parsed.error;
    }
  } catch {
    // Plain error message
  }
  return raw;
}

export function tsToIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof (val as any)?.toDate === 'function') {
    return (val as any).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return new Date().toISOString();
}

export function tsToOptionalIso(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof (val as any)?.toDate === 'function') {
    return (val as any).toDate().toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return null;
}

function makeDocId(prefix: string): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

export async function computeTeacherDocId(email: string): Promise<string> {
  const hash = await sha256Hex(email.trim().toLowerCase());
  return `t_${hash.slice(0, 24)}`;
}

export async function computeStudentClaimId(username: string): Promise<string> {
  const hash = await sha256Hex(username.trim().toLowerCase());
  return `c_${hash.slice(0, 24)}`;
}

export async function computeStudentPinHash(
  username: string,
  pin: string
): Promise<string> {
  return sha256Hex(`${username.trim().toLowerCase()}:${pin.trim()}`);
}

function shuffleArray<T>(list: T[]): T[] {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function assertQuestionSizeWithinLimit(payload: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (bytes > MAX_QUESTION_DOC_BYTES) {
    throw new Error(
      'Ukuran teks dan gambar soal terlalu besar untuk satu dokumen (maksimal ~850 KB). Kecilkan ukuran gambar soal atau gambar opsi.'
    );
  }
}

function isStudentClassEligible(
  studentClass: string | undefined,
  targetClasses: string[]
): boolean {
  if (!targetClasses || targetClasses.length === 0) return true;
  const cleanStu = (studentClass || '').trim().toLowerCase();
  if (!cleanStu) return false;
  return targetClasses.some((c) => c.trim().toLowerCase() === cleanStu);
}

function evaluateObjectiveAnswer(
  type: QuestionType,
  correctAnswer: string,
  studentAnswer: string,
  maxPoints: number
): { isCorrect: boolean; autoPoints: number } {
  const stu = (studentAnswer || '').trim();
  const key = (correctAnswer || '').trim();
  if (!stu || type === 'uraian') {
    return { isCorrect: false, autoPoints: 0 };
  }
  if (type === 'pg' || type === 'benar_salah') {
    const ok = stu.toUpperCase() === key.toUpperCase();
    return { isCorrect: ok, autoPoints: ok ? round2(maxPoints) : 0 };
  }
  if (type === 'isian') {
    const accepted = key
      .split(/[,;|]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const ok = accepted.includes(stu.toLowerCase());
    return { isCorrect: ok, autoPoints: ok ? round2(maxPoints) : 0 };
  }
  return { isCorrect: false, autoPoints: 0 };
}

function mapQuestionDoc(data: any): QuestionItem {
  return {
    id: String(data.id),
    teacherUid: data.teacherUid ? String(data.teacherUid) : undefined,
    teacherName: data.teacherName ? String(data.teacherName) : undefined,
    teacherUsername: data.teacherUsername
      ? String(data.teacherUsername)
      : undefined,
    subject: String(data.subject || ''),
    type: (data.type as QuestionType) || 'pg',
    prompt: String(data.prompt || ''),
    imageData: data.imageData ? String(data.imageData) : null,
    options: Array.isArray(data.options)
      ? data.options.map((o: any) => ({
          key: String(o.key || ''),
          text: String(o.text || ''),
          ...(o.imageData ? { imageData: String(o.imageData) } : {}),
        }))
      : [],
    correctAnswer: String(data.correctAnswer || ''),
    points: round2(Number(data.points) || 10),
    difficulty: (data.difficulty as 'mudah' | 'sedang' | 'sulit') || 'sedang',
    createdAt: tsToIso(data.createdAt),
  };
}

function mapExamDoc(data: any): ExamItem {
  return {
    id: String(data.id),
    teacherUid: data.teacherUid ? String(data.teacherUid) : undefined,
    teacherName: data.teacherName ? String(data.teacherName) : undefined,
    teacherUsername: data.teacherUsername
      ? String(data.teacherUsername)
      : undefined,
    title: String(data.title || ''),
    subject: String(data.subject || ''),
    examCode: String(data.examCode || ''),
    description: String(data.description || ''),
    durationMinutes: Number(data.durationMinutes) || 45,
    startTime: String(data.startTime || ''),
    endTime: String(data.endTime || ''),
    questionCount: Number(data.questionCount) || 1,
    kkm: Number(data.kkm ?? 75),
    shuffleQuestions: Boolean(data.shuffleQuestions),
    shuffleOptions: Boolean(data.shuffleOptions),
    allowStudentViewResult: Boolean(data.allowStudentViewResult),
    isPublished: Boolean(data.isPublished),
    requireFullscreen: Boolean(data.requireFullscreen),
    detectTabSwitch: Boolean(data.detectTabSwitch),
    detectWindowBlur: Boolean(data.detectWindowBlur),
    blockCopyPaste: Boolean(data.blockCopyPaste),
    maxViolations: Number(data.maxViolations) || 3,
    violationAction:
      data.violationAction === 'auto_submit' ? 'auto_submit' : 'suspend',
    proctorPin: String(data.proctorPin || ''),
    targetClasses: Array.isArray(data.targetClasses)
      ? data.targetClasses.map(String)
      : [],
    questionIds: Array.isArray(data.questionIds)
      ? data.questionIds.map(String)
      : [],
  };
}

// ============================================================================
// PORTAL META & SCHOOL SETTINGS
// ============================================================================

const DEFAULT_META = {
  schoolName: 'SDN 09 SADANIANG',
  examTheme: 'Tes Akhir Semester',
  academicYear: 'Tahun Pelajaran 2026/2027',
  footerText: '© Fikrul MKC · MKC CBT',
  studentCount: 0,
  classCount: 0,
  examCount: 0,
  completedSessionCount: 0,
};

export interface LegacyStats {
  hasLegacyData: boolean;
  schoolName: string;
  examTheme: string;
  academicYear: string;
  footerText: string;
  studentCount: number;
  classCount: number;
  questionCount: number;
  examCount: number;
  completedSessionCount: number;
}

export interface LegacyImportResult {
  studentsImported: number;
  questionsImported: number;
  examsImported: number;
  settingsUpdated: boolean;
  totalStudentsInDb: number;
  totalClassesInDb: number;
  totalQuestionsInDb: number;
}

export async function getLegacyStats(): Promise<LegacyStats | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch('api/legacy/stats', { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object') return null;
    return {
      hasLegacyData: Boolean(data.hasLegacyData),
      schoolName: String(data.schoolName || DEFAULT_META.schoolName),
      examTheme: String(data.examTheme || DEFAULT_META.examTheme),
      academicYear: String(data.academicYear || DEFAULT_META.academicYear),
      footerText: String(data.footerText || DEFAULT_META.footerText),
      studentCount: Number(data.studentCount) || 0,
      classCount: Number(data.classCount) || 0,
      questionCount: Number(data.questionCount) || 0,
      examCount: Number(data.examCount) || 0,
      completedSessionCount: Number(data.completedSessionCount) || 0,
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function getPublicPortalInfo(): Promise<PublicPortalInfo> {
  try {
    const [snap, legacy] = await Promise.all([
      getDoc(doc(db, 'portal_meta', 'public')),
      getLegacyStats(),
    ]);
    if (!snap.exists()) {
      return {
        schoolName: legacy?.hasLegacyData
          ? legacy.schoolName
          : DEFAULT_META.schoolName,
        examTheme: legacy?.hasLegacyData
          ? legacy.examTheme
          : DEFAULT_META.examTheme,
        academicYear: legacy?.hasLegacyData
          ? legacy.academicYear
          : DEFAULT_META.academicYear,
        footerText: legacy?.hasLegacyData
          ? legacy.footerText
          : DEFAULT_META.footerText,
        serverTime: new Date().toISOString(),
        needsAdminSetup: true,
        stats: {
          studentCount: legacy?.studentCount || 0,
          classCount: legacy?.classCount || 0,
          examCount: legacy?.examCount || 0,
          completedSessionCount: legacy?.completedSessionCount || 0,
        },
      };
    }
    const d = snap.data();
    const fsStudentCount = Number(d.studentCount) || 0;
    const fsClassCount = Number(d.classCount) || 0;
    const fsSchoolName = String(d.schoolName || DEFAULT_META.schoolName);
    const useLegacyFallbackCounts =
      fsStudentCount === 0 &&
      fsClassCount === 0 &&
      Boolean(legacy?.hasLegacyData);

    return {
      schoolName:
        useLegacyFallbackCounts &&
        legacy?.schoolName &&
        fsSchoolName === DEFAULT_META.schoolName
          ? legacy.schoolName
          : fsSchoolName,
      examTheme: String(d.examTheme || DEFAULT_META.examTheme),
      academicYear: String(d.academicYear || DEFAULT_META.academicYear),
      footerText: String(d.footerText || DEFAULT_META.footerText),
      serverTime: new Date().toISOString(),
      needsAdminSetup: false,
      stats: {
        studentCount: useLegacyFallbackCounts
          ? legacy!.studentCount
          : fsStudentCount,
        classCount: useLegacyFallbackCounts
          ? legacy!.classCount
          : fsClassCount,
        examCount: Number(d.examCount) || 0,
        completedSessionCount: Number(d.completedSessionCount) || 0,
      },
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'portal_meta/public');
  }
}

export async function getSchoolSettings(): Promise<SchoolSettings> {
  try {
    const snap = await getDoc(doc(db, 'portal_meta', 'public'));
    if (!snap.exists()) {
      return {
        id: 'public',
        schoolName: DEFAULT_META.schoolName,
        examTheme: DEFAULT_META.examTheme,
        academicYear: DEFAULT_META.academicYear,
        footerText: DEFAULT_META.footerText,
        updatedAt: new Date().toISOString(),
      };
    }
    const d = snap.data();
    return {
      id: 'public',
      schoolName: String(d.schoolName || DEFAULT_META.schoolName),
      examTheme: String(d.examTheme || DEFAULT_META.examTheme),
      academicYear: String(d.academicYear || DEFAULT_META.academicYear),
      footerText: String(d.footerText || DEFAULT_META.footerText),
      updatedAt: tsToIso(d.updatedAt),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'portal_meta/public');
  }
}

export async function updateSchoolSettings(input: {
  schoolName: string;
  examTheme: string;
  academicYear: string;
}): Promise<SchoolSettings> {
  const schoolName = input.schoolName.trim().slice(0, 120);
  const examTheme = input.examTheme.trim().slice(0, 120);
  const academicYear = input.academicYear.trim().slice(0, 80);

  if (schoolName.length < 2) {
    throw new Error('Nama sekolah minimal 2 karakter.');
  }
  if (examTheme.length < 2) {
    throw new Error('Tema ujian minimal 2 karakter.');
  }

  try {
    const metaRef = doc(db, 'portal_meta', 'public');
    const existing = await getDoc(metaRef);
    if (existing.exists()) {
      await updateDoc(metaRef, {
        schoolName,
        examTheme,
        academicYear,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(metaRef, {
        ...DEFAULT_META,
        schoolName,
        examTheme,
        academicYear,
        updatedAt: serverTimestamp(),
      });
    }
    return getSchoolSettings();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'portal_meta/public');
  }
}

async function syncPortalCounts(user: AuthUser) {
  try {
    const metaRef = doc(db, 'portal_meta', 'public');
    const metaSnap = await getDoc(metaRef);
    if (!metaSnap.exists()) return;

    const students = await listStudents(user);
    const classSet = new Set(
      students.map((s) => s.className.trim().toLowerCase()).filter(Boolean)
    );

    const examSnap =
      user.role === 'super_admin'
        ? await getDocs(collection(db, 'exams'))
        : await getDocs(
            query(collection(db, 'exams'), where('teacherUid', '==', user.uid))
          );

    const updates: Record<string, unknown> = {
      studentCount: students.length,
      classCount: classSet.size,
      updatedAt: serverTimestamp(),
    };
    if (user.role === 'super_admin') {
      updates.examCount = examSnap.size;
    }
    await updateDoc(metaRef, updates);
  } catch {
    // Non-critical aggregate counter update
  }
}

// ============================================================================
// LEGACY SQLITE MIGRATION & INITIAL SEED
// ============================================================================

const LEGACY_SYNC_STORAGE_KEY = 'mkc_legacy_synced_v1';
let activeLegacySyncPromise: Promise<LegacyImportResult> | null = null;

async function compressDataUrlForFirestore(
  dataUrl: string | null | undefined,
  maxLength = 700_000
): Promise<string | null> {
  if (!dataUrl) return null;
  const trimmed = String(dataUrl).trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxLength) return trimmed;
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Gagal memuat gambar'));
      el.src = trimmed;
    });

    const attempts = [
      { maxDim: 1100, quality: 0.82 },
      { maxDim: 1000, quality: 0.68 },
      { maxDim: 850, quality: 0.56 },
      { maxDim: 680, quality: 0.48 },
    ];

    for (const { maxDim, quality } of attempts) {
      const ratio = Math.min(
        maxDim / Math.max(1, img.naturalWidth),
        maxDim / Math.max(1, img.naturalHeight),
        1
      );
      const w = Math.max(1, Math.round(img.naturalWidth * ratio));
      const h = Math.max(1, Math.round(img.naturalHeight * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const out = canvas.toDataURL('image/jpeg', quality);
      if (out.length <= maxLength) {
        return out;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function importLegacyDatabaseToFirestore(
  user: AuthUser,
  onProgress?: (message: string) => void
): Promise<LegacyImportResult> {
  if (activeLegacySyncPromise) {
    return activeLegacySyncPromise;
  }

  const run = async (): Promise<LegacyImportResult> => {
    if (user.role !== 'super_admin') {
      throw new Error('Hanya Super Admin yang dapat mengimpor data lama.');
    }
    const fbUser = auth.currentUser;
    if (!fbUser) {
      throw new Error('Sesi Google belum aktif.');
    }

    onProgress?.('Mengambil data lama (peserta, kelas, dan soal)...');
    const idToken = await fbUser.getIdToken();
    const controller = new AbortController();
    const fetchTimer = window.setTimeout(() => controller.abort(), 25_000);
    let res: Response;
    try {
      res = await fetch('api/legacy/export', {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(fetchTimer);
    }
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(
        errBody?.error || `Gagal mengambil data lama (HTTP ${res.status}).`
      );
    }

    const legacy = await res.json();
    const legacyStudents: Array<{
      legacyId: number;
      username: string;
      name: string;
      className: string;
      accessPin: string;
    }> = Array.isArray(legacy.students) ? legacy.students : [];
    const legacyQuestions: Array<{
      legacyId: number;
      subject: string;
      type: QuestionType;
      prompt: string;
      imageData: string | null;
      options: QuestionOption[];
      correctAnswer: string;
      points: number;
      difficulty: 'mudah' | 'sedang' | 'sulit';
    }> = Array.isArray(legacy.questions) ? legacy.questions : [];
    const legacyExams: Array<{
      legacyId: number;
      title: string;
      subject: string;
      examCode: string;
      description: string;
      durationMinutes: number;
      startTime: string;
      endTime: string;
      questionCount: number;
      kkm: number;
      shuffleQuestions: boolean;
      shuffleOptions: boolean;
      allowStudentViewResult: boolean;
      isPublished: boolean;
      requireFullscreen: boolean;
      detectTabSwitch: boolean;
      detectWindowBlur: boolean;
      blockCopyPaste: boolean;
      maxViolations: number;
      violationAction: 'suspend' | 'auto_submit';
      proctorPin: string;
      targetClasses: string[];
      legacyQuestionIds: number[];
    }> = Array.isArray(legacy.exams) ? legacy.exams : [];

    const [existingStuSnap, existingQSnap, existingExSnap, metaSnap] =
      await Promise.all([
        getDocs(collection(db, 'students')),
        getDocs(collection(db, 'questions')),
        getDocs(collection(db, 'exams')),
        getDoc(doc(db, 'portal_meta', 'public')),
      ]);

    const existingStuIds = new Set(existingStuSnap.docs.map((d) => d.id));
    const existingStuUsernames = new Set(
      existingStuSnap.docs
        .map((d) => String(d.data().username || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const existingClassSet = new Set(
      existingStuSnap.docs
        .map((d) => String(d.data().className || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const existingQIds = new Set(existingQSnap.docs.map((d) => d.id));
    const questionDataById = new Map<string, any>();
    existingQSnap.docs.forEach((d) => questionDataById.set(d.id, d.data()));

    const existingExIds = new Set(existingExSnap.docs.map((d) => d.id));
    const existingExamCodes = new Set(
      existingExSnap.docs
        .map((d) => String(d.data().examCode || '').trim().toUpperCase())
        .filter(Boolean)
    );

    const staffEmails = await resolveStaffEmailsForWrite(user);

    // 1. Import legacy students + student_claims
    const studentsToInsert: Array<{
      studentId: string;
      claimId: string;
      username: string;
      name: string;
      className: string;
      accessPin: string;
      pinHash: string;
    }> = [];

    for (const s of legacyStudents) {
      const cleanUsername = String(s.username || '').trim().toLowerCase();
      const stuId = `stu_legacy_${s.legacyId}`;
      if (
        !/^[a-z0-9._-]{3,64}$/.test(cleanUsername) ||
        existingStuIds.has(stuId) ||
        existingStuUsernames.has(cleanUsername)
      ) {
        continue;
      }
      const cleanName = (String(s.name || '').trim() || cleanUsername).slice(
        0,
        100
      );
      const cleanClass = (String(s.className || '').trim() || 'Umum').slice(
        0,
        60
      );
      let cleanPin = (String(s.accessPin || '').trim() || '123456').slice(
        0,
        32
      );
      if (cleanPin.length < 4) cleanPin = cleanPin.padEnd(4, '0');

      const claimId = await computeStudentClaimId(cleanUsername);
      const pinHash = await computeStudentPinHash(cleanUsername, cleanPin);
      existingStuIds.add(stuId);
      existingStuUsernames.add(cleanUsername);
      existingClassSet.add(cleanClass.toLowerCase());
      studentsToInsert.push({
        studentId: stuId,
        claimId,
        username: cleanUsername,
        name: cleanName,
        className: cleanClass,
        accessPin: cleanPin,
        pinHash,
      });
    }

    let studentsImported = 0;
    for (let i = 0; i < studentsToInsert.length; i += 100) {
      const chunk = studentsToInsert.slice(i, i + 100);
      onProgress?.(
        `Menyimpan data peserta ke Firebase (${Math.min(
          i + chunk.length,
          studentsToInsert.length
        )}/${studentsToInsert.length})...`
      );
      const batch = writeBatch(db);
      for (const item of chunk) {
        batch.set(doc(db, 'students', item.studentId), {
          id: item.studentId,
          claimId: item.claimId,
          username: item.username,
          name: item.name,
          className: item.className,
          accessPin: item.accessPin,
          createdByUid: user.uid,
          staffEmails,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'student_claims', item.claimId), {
          studentDocId: item.studentId,
          username: item.username,
          name: item.name,
          className: item.className,
          pinHash: item.pinHash,
          createdByUid: user.uid,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      studentsImported += chunk.length;
    }

    // 2. Import legacy questions in size-aware batches
    const questionsToInsert: Array<{
      qId: string;
      payload: Record<string, unknown>;
      approxBytes: number;
    }> = [];

    for (let idx = 0; idx < legacyQuestions.length; idx += 1) {
      const q = legacyQuestions[idx];
      const qId = `q_legacy_${q.legacyId}`;
      if (existingQIds.has(qId)) continue;

      if (q.imageData && q.imageData.length > 700_000) {
        onProgress?.(
          `Mengompresi gambar soal #${q.legacyId} agar sesuai batas cloud...`
        );
      }

      let normalizedImage = await compressDataUrlForFirestore(
        q.imageData,
        700_000
      );
      const cleanSubject = (String(q.subject || '').trim() || 'Umum').slice(
        0,
        120
      );
      const cleanType: QuestionType = [
        'pg',
        'isian',
        'benar_salah',
        'uraian',
      ].includes(q.type)
        ? q.type
        : 'pg';
      const cleanPrompt = (String(q.prompt || '').trim() || '-').slice(0, 4000);
      const cleanOptions =
        cleanType === 'pg' && Array.isArray(q.options)
          ? q.options.slice(0, 8).map((o) => ({
              key: String(o.key || '').trim(),
              text: String(o.text || ''),
              ...(o.imageData && String(o.imageData).length <= 150_000
                ? { imageData: String(o.imageData) }
                : {}),
            }))
          : [];
      const cleanCorrect = (
        String(q.correctAnswer || '').trim() ||
        (cleanType === 'pg' ? 'A' : cleanType === 'benar_salah' ? 'BENAR' : '-')
      ).slice(0, 2000);
      const cleanPoints = round2(
        Math.max(0.1, Math.min(100, Number(q.points) || 10))
      );
      const cleanDiff: 'mudah' | 'sedang' | 'sulit' = [
        'mudah',
        'sedang',
        'sulit',
      ].includes(q.difficulty)
        ? q.difficulty
        : 'sedang';

      let docPayload: Record<string, unknown> = {
        id: qId,
        teacherUid: user.uid,
        teacherName: (user.name || 'Super Admin').slice(0, 100),
        teacherUsername: (user.username || 'webadmin').slice(0, 64),
        subject: cleanSubject,
        type: cleanType,
        prompt: cleanPrompt,
        imageData: normalizedImage,
        options: cleanOptions,
        correctAnswer: cleanCorrect,
        points: cleanPoints,
        difficulty: cleanDiff,
      };

      let approxBytes = new TextEncoder().encode(
        JSON.stringify(docPayload)
      ).length;
      if (approxBytes > MAX_QUESTION_DOC_BYTES) {
        normalizedImage = null;
        docPayload = { ...docPayload, imageData: null };
        approxBytes = new TextEncoder().encode(
          JSON.stringify(docPayload)
        ).length;
      }

      existingQIds.add(qId);
      questionDataById.set(qId, docPayload);
      questionsToInsert.push({ qId, payload: docPayload, approxBytes });
    }

    let questionsImported = 0;
    let qIdx = 0;
    while (qIdx < questionsToInsert.length) {
      const batch = writeBatch(db);
      let batchBytes = 0;
      let batchCount = 0;

      while (
        qIdx < questionsToInsert.length &&
        batchCount < 50 &&
        (batchCount === 0 ||
          batchBytes + questionsToInsert[qIdx].approxBytes <= 2_500_000)
      ) {
        const item = questionsToInsert[qIdx];
        batch.set(doc(db, 'questions', item.qId), {
          ...item.payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batchBytes += item.approxBytes;
        batchCount += 1;
        qIdx += 1;
      }

      onProgress?.(
        `Menyimpan bank soal ke Firebase (${qIdx}/${questionsToInsert.length})...`
      );
      await batch.commit();
      questionsImported += batchCount;
    }

    // 3. Import legacy exams (if any)
    let examsImported = 0;
    for (const ex of legacyExams) {
      const exId = `ex_legacy_${ex.legacyId}`;
      const cleanCode = String(ex.examCode || '').trim().toUpperCase();
      if (
        !cleanCode ||
        !/^[A-Z0-9_-]{4,32}$/.test(cleanCode) ||
        existingExIds.has(exId) ||
        existingExamCodes.has(cleanCode)
      ) {
        continue;
      }
      const mappedQIds = ex.legacyQuestionIds
        .map((id) => `q_legacy_${id}`)
        .filter((qId) => questionDataById.has(qId))
        .slice(0, 200);
      if (mappedQIds.length === 0) continue;

      const ownerName = (user.name || 'Super Admin').trim().slice(0, 100) || 'Super Admin';
      const ownerUsername = (user.username || 'webadmin').trim().slice(0, 64) || 'webadmin';

      const examDoc = {
        id: exId,
        teacherUid: user.uid,
        teacherName: ownerName,
        teacherUsername: ownerUsername,
        title: (ex.title || 'Ujian').trim().slice(0, 150) || 'Ujian',
        subject: (ex.subject || 'Umum').trim().slice(0, 120) || 'Umum',
        examCode: cleanCode,
        description: (ex.description || '').slice(0, 1000),
        durationMinutes: Math.max(1, Math.min(480, Number(ex.durationMinutes) || 60)),
        startTime:
          ex.startTime && String(ex.startTime).length >= 10
            ? String(ex.startTime).slice(0, 64)
            : new Date().toISOString(),
        endTime:
          ex.endTime && String(ex.endTime).length >= 10
            ? String(ex.endTime).slice(0, 64)
            : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        questionCount: Math.max(
          1,
          Math.min(200, Math.round(Number(ex.questionCount) || mappedQIds.length))
        ),
        kkm: Math.max(0, Math.min(100, Number(ex.kkm ?? 75))),
        shuffleQuestions: Boolean(ex.shuffleQuestions),
        shuffleOptions: Boolean(ex.shuffleOptions),
        allowStudentViewResult: Boolean(ex.allowStudentViewResult),
        isPublished: Boolean(ex.isPublished),
        requireFullscreen: Boolean(ex.requireFullscreen),
        detectTabSwitch: Boolean(ex.detectTabSwitch),
        detectWindowBlur: Boolean(ex.detectWindowBlur),
        blockCopyPaste: Boolean(ex.blockCopyPaste),
        maxViolations: Math.max(1, Math.min(20, Math.round(Number(ex.maxViolations) || 3))),
        violationAction:
          ex.violationAction === 'auto_submit' ? 'auto_submit' : 'suspend',
        proctorPin:
          ex.proctorPin && ex.proctorPin.length >= 4
            ? ex.proctorPin.slice(0, 32)
            : '998877',
        targetClasses: Array.isArray(ex.targetClasses)
          ? ex.targetClasses.map(String).filter(Boolean).slice(0, 50)
          : [],
        questionIds: mappedQIds,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      // Step 1: Commit parent exam + exam_codes first so exists(/exams/exId) succeeds in rules
      const parentBatch = writeBatch(db);
      parentBatch.set(doc(db, 'exams', exId), examDoc);
      parentBatch.set(doc(db, 'exam_codes', cleanCode), {
        examId: exId,
        teacherUid: user.uid,
        title: examDoc.title,
        subject: examDoc.subject,
        examCode: cleanCode,
        description: examDoc.description,
        durationMinutes: examDoc.durationMinutes,
        startTime: examDoc.startTime,
        endTime: examDoc.endTime,
        questionCount: examDoc.questionCount,
        kkm: examDoc.kkm,
        shuffleQuestions: examDoc.shuffleQuestions,
        shuffleOptions: examDoc.shuffleOptions,
        allowStudentViewResult: examDoc.allowStudentViewResult,
        isPublished: examDoc.isPublished,
        requireFullscreen: examDoc.requireFullscreen,
        detectTabSwitch: examDoc.detectTabSwitch,
        detectWindowBlur: examDoc.detectWindowBlur,
        blockCopyPaste: examDoc.blockCopyPaste,
        maxViolations: examDoc.maxViolations,
        violationAction: examDoc.violationAction,
        targetClasses: examDoc.targetClasses,
        questionIds: mappedQIds,
        updatedAt: serverTimestamp(),
      });
      await parentBatch.commit();

      // Step 2: Commit public_questions + answer_key/summary in size-safe chunks
      const answerKeyItems: Record<string, AnswerKeyItem> = {};
      let childBatch = writeBatch(db);
      let childOps = 0;
      let childBytes = 0;

      for (const qId of mappedQIds) {
        const qData = questionDataById.get(qId);
        if (!qData) continue;
        const pubPayload = {
          id: qId,
          examId: exId,
          teacherUid: user.uid,
          isPublished: examDoc.isPublished,
          subject: qData.subject,
          type: qData.type,
          prompt: qData.prompt,
          imageData: qData.imageData || null,
          options: qData.options || [],
          points: qData.points,
          updatedAt: serverTimestamp(),
        };
        const approxBytes =
          String(qData.prompt || '').length +
          String(qData.imageData || '').length +
          JSON.stringify(qData.options || []).length +
          512;

        if (childOps >= 35 || (childOps > 0 && childBytes + approxBytes > 2_500_000)) {
          await childBatch.commit();
          childBatch = writeBatch(db);
          childOps = 0;
          childBytes = 0;
        }

        childBatch.set(doc(db, 'exams', exId, 'public_questions', qId), pubPayload);
        childOps += 1;
        childBytes += approxBytes;

        answerKeyItems[qId] = {
          type: qData.type,
          correctAnswer: qData.correctAnswer,
          points: qData.points,
        };
      }

      if (childOps >= 35) {
        await childBatch.commit();
        childBatch = writeBatch(db);
      }

      childBatch.set(doc(db, 'exams', exId, 'answer_key', 'summary'), {
        examId: exId,
        teacherUid: user.uid,
        items: answerKeyItems,
        updatedAt: serverTimestamp(),
      });
      await childBatch.commit();

      existingExIds.add(exId);
      existingExamCodes.add(cleanCode);
      examsImported += 1;
    }

    // 4. Update portal_meta/public (legacy school identity + accurate counts)
    let settingsUpdated = false;
    const metaRef = doc(db, 'portal_meta', 'public');
    const totalStudentsInDb = existingStuIds.size;
    const totalClassesInDb = existingClassSet.size;
    const totalQuestionsInDb = existingQIds.size;
    const totalExamsInDb = existingExIds.size;

    const legacySchoolName = String(
      legacy.schoolSettings?.schoolName || ''
    ).trim();
    const legacyExamTheme = String(
      legacy.schoolSettings?.examTheme || ''
    ).trim();
    const legacyAcademicYear = String(
      legacy.schoolSettings?.academicYear || ''
    ).trim();
    const legacyFooterText = String(
      legacy.schoolSettings?.footerText || ''
    ).trim();

    if (!metaSnap.exists()) {
      await setDoc(metaRef, {
        schoolName: (legacySchoolName || DEFAULT_META.schoolName).slice(0, 120),
        examTheme: (legacyExamTheme || DEFAULT_META.examTheme).slice(0, 120),
        academicYear: (legacyAcademicYear || DEFAULT_META.academicYear).slice(
          0,
          80
        ),
        footerText: (legacyFooterText || DEFAULT_META.footerText).slice(0, 120),
        studentCount: totalStudentsInDb,
        classCount: totalClassesInDb,
        examCount: totalExamsInDb,
        completedSessionCount: 0,
        updatedAt: serverTimestamp(),
      });
      settingsUpdated = true;
    } else {
      const m = metaSnap.data();
      const updates: Record<string, unknown> = {
        studentCount: totalStudentsInDb,
        classCount: totalClassesInDb,
        examCount: totalExamsInDb,
        updatedAt: serverTimestamp(),
      };
      if (
        legacySchoolName &&
        String(m.schoolName || DEFAULT_META.schoolName) ===
          DEFAULT_META.schoolName
      ) {
        updates.schoolName = legacySchoolName.slice(0, 120);
        settingsUpdated = true;
      }
      if (legacyExamTheme && !m.examTheme) {
        updates.examTheme = legacyExamTheme.slice(0, 120);
      }
      if (legacyAcademicYear && !m.academicYear) {
        updates.academicYear = legacyAcademicYear.slice(0, 80);
      }
      if (legacyFooterText && !m.footerText) {
        updates.footerText = legacyFooterText.slice(0, 120);
      }
      await updateDoc(metaRef, updates);
    }

    try {
      window.localStorage.setItem(LEGACY_SYNC_STORAGE_KEY, 'done');
    } catch {
      // ignore storage quota errors
    }

    return {
      studentsImported,
      questionsImported,
      examsImported,
      settingsUpdated,
      totalStudentsInDb,
      totalClassesInDb,
      totalQuestionsInDb,
    };
  };

  activeLegacySyncPromise = run().finally(() => {
    activeLegacySyncPromise = null;
  });
  return activeLegacySyncPromise;
}

export async function seedInitialDemoContent(adminUser: AuthUser) {
  try {
    const existingQs = await getDocs(collection(db, 'questions'));
    const existingExams = await getDocs(collection(db, 'exams'));
    if (!existingQs.empty || !existingExams.empty) {
      return;
    }

    const now = new Date();
    const startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const endTime = new Date(
      now.getTime() + 30 * 24 * 60 * 60 * 1000
    ).toISOString();

    const sampleQuestions: Array<{
      subject: string;
      type: QuestionType;
      prompt: string;
      options: QuestionOption[];
      correctAnswer: string;
      points: number;
      difficulty: 'mudah' | 'sedang' | 'sulit';
    }> = [
      {
        subject: 'Informatika & Literasi Digital',
        type: 'pg',
        prompt:
          'Dalam sistem basis data, perintah atau mekanisme yang menjaga agar data tetap tersimpan permanen di server cloud meskipun aplikasi ditutup adalah...',
        options: [
          { key: 'A', text: 'Cloud Database Persistence (Firestore)' },
          { key: 'B', text: 'Cache Memori Sementara Browser' },
          { key: 'C', text: 'SessionStorage Tab Aktif' },
          { key: 'D', text: 'Variabel State Memori RAM' },
        ],
        correctAnswer: 'A',
        points: 15,
        difficulty: 'mudah',
      },
      {
        subject: 'Informatika & Literasi Digital',
        type: 'pg',
        prompt:
          'Mengapa aplikasi ujian berbasis komputer (CBT) menggunakan batas waktu yang terukur terhadap server dibandingkan hanya mengandalkan jam perangkat siswa?',
        options: [
          {
            key: 'A',
            text: 'Agar tampilan jam pada layar siswa memiliki animasi lebih cepat',
          },
          {
            key: 'B',
            text: 'Untuk mencegah manipulasi waktu ujian apabila siswa mengubah jam lokal pada perangkatnya',
          },
          {
            key: 'C',
            text: 'Supaya browser tidak memerlukan koneksi internet selama ujian berlangsung',
          },
          {
            key: 'D',
            text: 'Karena HTML tidak mendukung perhitungan mundur di sisi klien',
          },
        ],
        correctAnswer: 'B',
        points: 15,
        difficulty: 'sedang',
      },
      {
        subject: 'Informatika & Literasi Digital',
        type: 'benar_salah',
        prompt:
          'Pernyataan: Browser web standar dapat mengunci sistem operasi perangkat siswa 100% tanpa bantuan aplikasi kiosk atau perangkat terkelola (managed device).',
        options: [],
        correctAnswer: 'SALAH',
        points: 15,
        difficulty: 'sedang',
      },
      {
        subject: 'Informatika & Literasi Digital',
        type: 'benar_salah',
        prompt:
          'Pernyataan: Security Rules di Firebase Firestore membantu melindungi kunci jawaban agar tidak dapat dibaca oleh siswa selama ujian berlangsung.',
        options: [],
        correctAnswer: 'BENAR',
        points: 15,
        difficulty: 'mudah',
      },
      {
        subject: 'Informatika & Literasi Digital',
        type: 'isian',
        prompt:
          'Singkatan dari mekanisme autentikasi standar web berbasis akun Google atau layanan terpercaya untuk memverifikasi identitas pengguna adalah ____ (5 huruf).',
        options: [],
        correctAnswer: 'OAUTH',
        points: 20,
        difficulty: 'sedang',
      },
      {
        subject: 'Informatika & Literasi Digital',
        type: 'uraian',
        prompt:
          'Jelaskan dua manfaat fitur autosave berkala ke database cloud pada aplikasi asesmen digital bagi siswa yang mengalami gangguan jaringan internet di sekolah.',
        options: [],
        correctAnswer:
          'Rubrik: (1) Jawaban tersimpan bertahap di cloud sehingga progres tidak hilang saat koneksi terputus atau keluar aplikasi; (2) Jawaban dapat dipulihkan otomatis saat masuk kembali tanpa mengulang dari awal.',
        points: 20,
        difficulty: 'sulit',
      },
    ];

    const parentBatch = writeBatch(db);
    const childBatch = writeBatch(db);
    const qIds: string[] = [];
    const answerKeyItems: Record<string, AnswerKeyItem> = {};
    const examId = makeDocId('ex');
    const teacherName = (adminUser.name || 'Super Admin').trim().slice(0, 100) || 'Super Admin';
    const teacherUsername = (adminUser.username || 'webadmin').trim().slice(0, 64) || 'webadmin';

    for (let i = 0; i < sampleQuestions.length; i += 1) {
      const q = sampleQuestions[i];
      const qId = `q_demo_${i + 1}`;
      qIds.push(qId);

      parentBatch.set(doc(db, 'questions', qId), {
        id: qId,
        teacherUid: adminUser.uid,
        teacherName,
        teacherUsername,
        subject: q.subject,
        type: q.type,
        prompt: q.prompt,
        imageData: null,
        options: q.options,
        correctAnswer: q.correctAnswer,
        points: q.points,
        difficulty: q.difficulty,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      childBatch.set(doc(db, 'exams', examId, 'public_questions', qId), {
        id: qId,
        examId,
        teacherUid: adminUser.uid,
        isPublished: true,
        subject: q.subject,
        type: q.type,
        prompt: q.prompt,
        imageData: null,
        options: q.options,
        points: q.points,
        updatedAt: serverTimestamp(),
      });

      answerKeyItems[qId] = {
        type: q.type,
        correctAnswer: q.correctAnswer,
        points: q.points,
      };
    }

    const examPayload = {
      id: examId,
      teacherUid: adminUser.uid,
      teacherName,
      teacherUsername,
      title: 'Penilaian Tengah Semester — Informatika & Keamanan Digital',
      subject: 'Informatika & Literasi Digital',
      examCode: 'UJIAN2026',
      description:
        'Asesmen digital berbasis CBT dengan pemantauan Exam Mode, autosave berkala ke Firebase, dan timer sinkron.',
      durationMinutes: 45,
      startTime,
      endTime,
      questionCount: qIds.length,
      kkm: 75,
      shuffleQuestions: false,
      shuffleOptions: false,
      allowStudentViewResult: true,
      isPublished: true,
      requireFullscreen: true,
      detectTabSwitch: true,
      detectWindowBlur: true,
      blockCopyPaste: true,
      maxViolations: 3,
      violationAction: 'suspend',
      proctorPin: '998877',
      targetClasses: [],
      questionIds: qIds,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    parentBatch.set(doc(db, 'exams', examId), examPayload);
    parentBatch.set(doc(db, 'exam_codes', 'UJIAN2026'), {
      examId,
      teacherUid: adminUser.uid,
      title: examPayload.title,
      subject: examPayload.subject,
      examCode: 'UJIAN2026',
      description: examPayload.description,
      durationMinutes: examPayload.durationMinutes,
      startTime,
      endTime,
      questionCount: qIds.length,
      kkm: examPayload.kkm,
      shuffleQuestions: false,
      shuffleOptions: false,
      allowStudentViewResult: true,
      isPublished: true,
      requireFullscreen: true,
      detectTabSwitch: true,
      detectWindowBlur: true,
      blockCopyPaste: true,
      maxViolations: 3,
      violationAction: 'suspend',
      targetClasses: [],
      questionIds: qIds,
      updatedAt: serverTimestamp(),
    });
    childBatch.set(doc(db, 'exams', examId, 'answer_key', 'summary'), {
      examId,
      teacherUid: adminUser.uid,
      items: answerKeyItems,
      updatedAt: serverTimestamp(),
    });

    await parentBatch.commit();
    await childBatch.commit();
    await updateDoc(doc(db, 'portal_meta', 'public'), {
      examCount: 1,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn('Demo seed skipped:', err);
  }
}

// ============================================================================
// AUTHENTICATION & BOOTSTRAP
// ============================================================================

function mapUserProfileDoc(uid: string, d: any): AuthUser {
  return {
    id: uid,
    uid,
    username: String(d.username || ''),
    name: String(d.name || ''),
    email: d.email ? String(d.email) : null,
    role: (d.role as UserRole) || 'siswa',
    className: String(d.className || ''),
    teacherDocId: d.teacherDocId ? String(d.teacherDocId) : undefined,
    studentDocId: d.studentDocId ? String(d.studentDocId) : undefined,
    claimId: d.claimId ? String(d.claimId) : undefined,
  };
}

async function ensureSuperAdminBootstrap(fbUser: User): Promise<AuthUser> {
  const email = (fbUser.email || '').trim().toLowerCase();
  const displayName = (fbUser.displayName || 'Super Admin MKC CBT').trim().slice(0, 100);

  try {
    const adminRef = doc(db, 'admins', fbUser.uid);
    const adminSnap = await getDoc(adminRef);
    if (!adminSnap.exists()) {
      await setDoc(adminRef, {
        uid: fbUser.uid,
        email,
        name: displayName,
        createdAt: serverTimestamp(),
      });
    }

    const metaRef = doc(db, 'portal_meta', 'public');
    const metaSnap = await getDoc(metaRef);
    if (!metaSnap.exists()) {
      await setDoc(metaRef, {
        ...DEFAULT_META,
        updatedAt: serverTimestamp(),
      });
    }

    const userRef = doc(db, 'users', fbUser.uid);
    const userSnap = await getDoc(userRef);
    let authUser: AuthUser;
    if (!userSnap.exists()) {
      await setDoc(userRef, {
        uid: fbUser.uid,
        role: 'super_admin',
        username: 'webadmin',
        name: displayName,
        email,
        className: 'Administrator Sistem',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      authUser = {
        id: fbUser.uid,
        uid: fbUser.uid,
        username: 'webadmin',
        name: displayName,
        email,
        role: 'super_admin',
        className: 'Administrator Sistem',
      };
    } else {
      authUser = mapUserProfileDoc(fbUser.uid, userSnap.data());
    }

    return authUser;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${fbUser.uid}`);
  }
}

export async function restoreSessionFromFirebaseUser(
  fbUser: User | null
): Promise<AuthUser | null> {
  if (!fbUser || !fbUser.emailVerified || !fbUser.email) {
    return null;
  }
  const email = fbUser.email.trim().toLowerCase();
  try {
    const userSnap = await getDoc(doc(db, 'users', fbUser.uid));
    if (userSnap.exists()) {
      const mapped = mapUserProfileDoc(fbUser.uid, userSnap.data());
      if (email === BOOTSTRAP_ADMIN_EMAIL && mapped.role !== 'super_admin') {
        return { ...mapped, role: 'super_admin' };
      }
      return mapped;
    }
    if (email === BOOTSTRAP_ADMIN_EMAIL) {
      return ensureSuperAdminBootstrap(fbUser);
    }
    return null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${fbUser.uid}`);
  }
}

export async function signInWithGoogleStaff(
  intendedRole: 'super_admin' | 'guru'
): Promise<AuthUser> {
  const result = await signInWithPopup(auth, googleProvider);
  const fbUser = result.user;
  if (!fbUser.emailVerified || !fbUser.email) {
    await signOut(auth);
    throw new Error('Akun Google harus memiliki email yang terverifikasi.');
  }
  const email = fbUser.email.trim().toLowerCase();

  if (intendedRole === 'super_admin') {
    let hasAdminRecord = email === BOOTSTRAP_ADMIN_EMAIL;
    if (!hasAdminRecord) {
      try {
        const adminSnap = await getDoc(doc(db, 'admins', fbUser.uid));
        hasAdminRecord = adminSnap.exists();
      } catch {
        hasAdminRecord = false;
      }
    }
    if (!hasAdminRecord) {
      await signOut(auth);
      throw new Error(
        `Email Google (${email}) tidak terdaftar sebagai Super Admin. Gunakan akun Super Admin (${BOOTSTRAP_ADMIN_EMAIL}) atau pilih tab Akun Guru.`
      );
    }
    return ensureSuperAdminBootstrap(fbUser);
  }

  // intendedRole === 'guru'
  const teacherId = await computeTeacherDocId(email);
  let tSnap;
  try {
    tSnap = await getDoc(doc(db, 'teachers', teacherId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `teachers/${teacherId}`);
  }

  if (!tSnap.exists()) {
    // Allow bootstrap admin to log in if they accidentally clicked Akun Guru
    if (email === BOOTSTRAP_ADMIN_EMAIL) {
      return ensureSuperAdminBootstrap(fbUser);
    }
    await signOut(auth);
    throw new Error(
      `Email Google (${email}) belum didaftarkan oleh Super Admin di menu Akun Guru.`
    );
  }

  const tData = tSnap.data();
  try {
    const userRef = doc(db, 'users', fbUser.uid);
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) {
      await setDoc(userRef, {
        uid: fbUser.uid,
        role: 'guru',
        username: String(tData.username),
        name: String(tData.name),
        email,
        className: String(tData.className || 'Guru Mata Pelajaran'),
        teacherDocId: teacherId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(userRef, {
        name: String(tData.name),
        className: String(tData.className || 'Guru Mata Pelajaran'),
        teacherDocId: teacherId,
        updatedAt: serverTimestamp(),
      });
    }

    if (!tData.ownerUid) {
      await updateDoc(doc(db, 'teachers', teacherId), {
        ownerUid: fbUser.uid,
        updatedAt: serverTimestamp(),
      });
    }

    const freshSnap = await getDoc(userRef);
    return mapUserProfileDoc(fbUser.uid, freshSnap.data());
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${fbUser.uid}`);
  }
}

const STUDENT_SESSION_STORAGE_KEY = 'mkc_student_session_v1';
const STUDENT_EXAM_REFS_KEY_PREFIX = 'mkc_student_exams_v1_';

function saveStudentExamRef(studentUid: string, examId: string) {
  if (!studentUid || !examId || typeof window === 'undefined') return;
  try {
    const key = `${STUDENT_EXAM_REFS_KEY_PREFIX}${studentUid}`;
    const raw = window.localStorage.getItem(key);
    const prev: string[] = raw ? JSON.parse(raw) : [];
    const next = Array.from(new Set([examId, ...prev.map(String)])).slice(0, 50);
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function getStoredStudentExamRefs(studentUid: string): string[] {
  if (!studentUid || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(
      `${STUDENT_EXAM_REFS_KEY_PREFIX}${studentUid}`
    );
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function restoreStudentSessionFromStorage(): Promise<AuthUser | null> {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STUDENT_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { claimId?: string; pinHash?: string };
    const claimId = String(parsed?.claimId || '').trim();
    const pinHash = String(parsed?.pinHash || '').trim();
    if (!claimId || !pinHash) {
      window.localStorage.removeItem(STUDENT_SESSION_STORAGE_KEY);
      return null;
    }

    const claimSnap = await getDoc(doc(db, 'student_claims', claimId));
    if (!claimSnap.exists()) {
      window.localStorage.removeItem(STUDENT_SESSION_STORAGE_KEY);
      return null;
    }
    const claimData = claimSnap.data();
    if (String(claimData.pinHash) !== pinHash) {
      window.localStorage.removeItem(STUDENT_SESSION_STORAGE_KEY);
      return null;
    }

    return {
      id: claimId,
      uid: claimId,
      username: String(claimData.username),
      name: String(claimData.name),
      email: null,
      role: 'siswa',
      className: String(claimData.className || ''),
      studentDocId: String(claimData.studentDocId),
      claimId,
    };
  } catch {
    return null;
  }
}

export async function signInStudentWithPin(input: {
  username: string;
  pin: string;
  examCode?: string;
}): Promise<{ user: AuthUser; initialExamLookup: ExamLookupResponse | null }> {
  const cleanUsername = input.username.trim().toLowerCase();
  const cleanPin = input.pin.trim();

  if (!/^[a-z0-9._-]{3,40}$/.test(cleanUsername)) {
    throw new Error(
      'Username / NIS siswa minimal 3 karakter (huruf kecil, angka, titik, underscore, atau strip).'
    );
  }
  if (cleanPin.length < 4) {
    throw new Error('PIN siswa minimal 4 karakter.');
  }

  // Ensure any lingering Google staff session on a shared device is cleared
  if (auth.currentUser) {
    await signOut(auth).catch(() => undefined);
  }

  const claimId = await computeStudentClaimId(cleanUsername);

  let claimSnap;
  try {
    claimSnap = await getDoc(doc(db, 'student_claims', claimId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `student_claims/${claimId}`);
  }

  if (!claimSnap.exists()) {
    throw new Error(
      `Username / NIS "${cleanUsername}" tidak ditemukan. Periksa kartu ujian dari guru Anda.`
    );
  }

  const claimData = claimSnap.data();
  const pinHash = await computeStudentPinHash(cleanUsername, cleanPin);
  if (pinHash !== claimData.pinHash) {
    throw new Error('PIN siswa salah. Periksa kembali kartu peserta ujian Anda.');
  }

  const studentDocId = String(claimData.studentDocId);
  const authUser: AuthUser = {
    id: claimId,
    uid: claimId,
    username: String(claimData.username),
    name: String(claimData.name),
    email: null,
    role: 'siswa',
    className: String(claimData.className || ''),
    studentDocId,
    claimId,
  };

  let initialExamLookup: ExamLookupResponse | null = null;
  const cleanCode = (input.examCode || '').trim().toUpperCase();
  if (cleanCode) {
    initialExamLookup = await lookupExamByCodeForStudent(cleanCode, authUser);
  }

  try {
    window.localStorage.setItem(
      STUDENT_SESSION_STORAGE_KEY,
      JSON.stringify({ claimId, pinHash })
    );
  } catch {
    // ignore storage errors
  }

  return { user: authUser, initialExamLookup };
}

export async function logoutFirebase(): Promise<void> {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(STUDENT_SESSION_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  if (auth.currentUser) {
    await signOut(auth);
  }
}

export async function updateSuperAdminProfile(
  user: AuthUser,
  input: { name: string; username: string }
): Promise<AuthUser> {
  const cleanUsername = input.username.trim().toLowerCase();
  const cleanName = input.name.trim();
  if (!/^[a-z0-9._-]{3,64}$/.test(cleanUsername)) {
    throw new Error(
      'Username minimal 3 karakter (huruf kecil, angka, titik, underscore, atau strip).'
    );
  }
  if (!cleanName) {
    throw new Error('Nama tampilan tidak boleh kosong.');
  }

  try {
    await updateDoc(doc(db, 'users', user.uid), {
      username: cleanUsername,
      name: cleanName,
      updatedAt: serverTimestamp(),
    });
    return {
      ...user,
      username: cleanUsername,
      name: cleanName,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}`);
  }
}

// ============================================================================
// TEACHER ACCOUNTS (SUPER ADMIN)
// ============================================================================

export async function listTeachers(): Promise<TeacherAccount[]> {
  try {
    const [tSnap, qSnap, eSnap] = await Promise.all([
      getDocs(collection(db, 'teachers')),
      getDocs(collection(db, 'questions')),
      getDocs(collection(db, 'exams')),
    ]);

    const qCountByUid = new Map<string, number>();
    qSnap.docs.forEach((d) => {
      const uid = String(d.data().teacherUid || '');
      if (uid) qCountByUid.set(uid, (qCountByUid.get(uid) || 0) + 1);
    });

    const eCountByUid = new Map<string, number>();
    eSnap.docs.forEach((d) => {
      const uid = String(d.data().teacherUid || '');
      if (uid) eCountByUid.set(uid, (eCountByUid.get(uid) || 0) + 1);
    });

    return tSnap.docs
      .map((docSnap) => {
        const d = docSnap.data();
        const ownerUid = d.ownerUid ? String(d.ownerUid) : '';
        return {
          id: docSnap.id,
          username: String(d.username || ''),
          name: String(d.name || ''),
          email: d.email ? String(d.email) : null,
          className: String(d.className || 'Guru Mata Pelajaran'),
          ownerUid: ownerUid || undefined,
          questionCount: ownerUid ? qCountByUid.get(ownerUid) || 0 : 0,
          examCount: ownerUid ? eCountByUid.get(ownerUid) || 0 : 0,
          createdAt: tsToIso(d.createdAt),
        };
      })
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'teachers');
  }
}

async function syncStaffEmailAcrossStudents(
  emailToAddOrRemove: string,
  mode: 'add' | 'remove'
) {
  const cleanEmail = emailToAddOrRemove.trim().toLowerCase();
  if (!cleanEmail) return;
  try {
    const stuSnap = await getDocs(collection(db, 'students'));
    if (stuSnap.empty) return;

    const batch = writeBatch(db);
    let ops = 0;
    for (const sDoc of stuSnap.docs) {
      const current = Array.isArray(sDoc.data().staffEmails)
        ? (sDoc.data().staffEmails as string[]).map((e) => e.toLowerCase())
        : [BOOTSTRAP_ADMIN_EMAIL];
      const next =
        mode === 'add'
          ? Array.from(new Set([...current, cleanEmail])).slice(0, 40)
          : current.filter((e) => e !== cleanEmail || e === BOOTSTRAP_ADMIN_EMAIL);

      if (JSON.stringify(next) !== JSON.stringify(current)) {
        batch.update(sDoc.ref, {
          staffEmails: next.length > 0 ? next : [BOOTSTRAP_ADMIN_EMAIL],
          updatedAt: serverTimestamp(),
        });
        ops += 1;
      }
      if (ops >= 400) break;
    }
    if (ops > 0) {
      await batch.commit();
    }
  } catch (err) {
    console.warn('Could not sync staffEmails across students:', err);
  }
}

export async function createTeacherAccount(input: {
  username: string;
  name: string;
  email: string;
  className: string;
}): Promise<TeacherAccount> {
  const cleanUsername = input.username.trim().toLowerCase();
  const cleanName = input.name.trim();
  const cleanEmail = input.email.trim().toLowerCase();
  const cleanClass = input.className.trim() || 'Guru Mata Pelajaran';

  if (!/^[a-z0-9._-]{3,40}$/.test(cleanUsername)) {
    throw new Error(
      'Username guru minimal 3 karakter (huruf kecil, angka, titik, underscore, atau strip).'
    );
  }
  if (!cleanName) {
    throw new Error('Nama lengkap guru wajib diisi.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error(
      'Email Google guru wajib valid karena guru masuk menggunakan Google Sign-In.'
    );
  }

  const teacherId = await computeTeacherDocId(cleanEmail);

  try {
    const existingById = await getDoc(doc(db, 'teachers', teacherId));
    if (existingById.exists()) {
      throw new Error(`Email Google (${cleanEmail}) sudah terdaftar sebagai guru.`);
    }

    const allTeachers = await getDocs(collection(db, 'teachers'));
    if (
      allTeachers.docs.some(
        (d) => String(d.data().username || '').toLowerCase() === cleanUsername
      )
    ) {
      throw new Error(`Username guru "${cleanUsername}" sudah digunakan.`);
    }

    await setDoc(doc(db, 'teachers', teacherId), {
      id: teacherId,
      username: cleanUsername,
      name: cleanName,
      email: cleanEmail,
      className: cleanClass,
      ownerUid: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await syncStaffEmailAcrossStudents(cleanEmail, 'add');

    return {
      id: teacherId,
      username: cleanUsername,
      name: cleanName,
      email: cleanEmail,
      className: cleanClass,
      questionCount: 0,
      examCount: 0,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.WRITE, `teachers/${teacherId}`);
  }
}

export async function deleteTeacherAccount(teacher: TeacherAccount): Promise<void> {
  try {
    await deleteDoc(doc(db, 'teachers', teacher.id));
    if (teacher.email) {
      await syncStaffEmailAcrossStudents(teacher.email, 'remove');
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `teachers/${teacher.id}`);
  }
}

// ============================================================================
// STUDENT ACCOUNTS & EXCEL IMPORT
// ============================================================================

async function resolveStaffEmailsForWrite(user: AuthUser): Promise<string[]> {
  const base = new Set<string>([BOOTSTRAP_ADMIN_EMAIL]);
  if (user.email) {
    base.add(user.email.trim().toLowerCase());
  }
  if (user.role === 'super_admin') {
    try {
      const tSnap = await getDocs(collection(db, 'teachers'));
      tSnap.docs.forEach((d) => {
        const em = String(d.data().email || '').trim().toLowerCase();
        if (em) base.add(em);
      });
    } catch {
      // keep base
    }
  }
  return Array.from(base).slice(0, 40);
}

export async function listStudents(user: AuthUser): Promise<StudentAccount[]> {
  try {
    const snap =
      user.role === 'super_admin'
        ? await getDocs(collection(db, 'students'))
        : await getDocs(
            query(
              collection(db, 'students'),
              where(
                'staffEmails',
                'array-contains',
                (user.email || '').trim().toLowerCase()
              )
            )
          );

    return snap.docs
      .map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          claimId: d.claimId ? String(d.claimId) : undefined,
          username: String(d.username || ''),
          name: String(d.name || ''),
          email: null,
          className: String(d.className || ''),
          accessPin: d.accessPin ? String(d.accessPin) : null,
          createdAt: tsToIso(d.createdAt),
        };
      })
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'students');
  }
}

export async function listStudentClasses(user: AuthUser): Promise<string[]> {
  const students = await listStudents(user);
  return Array.from(
    new Set(students.map((s) => s.className.trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b, 'id'));
}

export async function createStudentAccount(
  user: AuthUser,
  input: { username: string; name: string; className: string; pin: string }
): Promise<StudentAccount> {
  const cleanUsername = input.username.trim().toLowerCase();
  const cleanName = input.name.trim();
  const cleanClass = input.className.trim() || 'Umum';
  const cleanPin = input.pin.trim();

  if (!/^[a-z0-9._-]{3,40}$/.test(cleanUsername)) {
    throw new Error(
      'Username/NIS siswa minimal 3 karakter (huruf kecil, angka, titik, underscore, atau strip).'
    );
  }
  if (!cleanName) throw new Error('Nama lengkap siswa wajib diisi.');
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error('PIN siswa harus antara 4 hingga 32 karakter.');
  }

  const claimId = await computeStudentClaimId(cleanUsername);
  const pinHash = await computeStudentPinHash(cleanUsername, cleanPin);
  const studentId = makeDocId('stu');
  const staffEmails = await resolveStaffEmailsForWrite(user);

  try {
    const existingClaim = await getDoc(doc(db, 'student_claims', claimId));
    if (existingClaim.exists()) {
      throw new Error(`Username / NIS "${cleanUsername}" sudah terdaftar.`);
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'students', studentId), {
      id: studentId,
      claimId,
      username: cleanUsername,
      name: cleanName,
      className: cleanClass,
      accessPin: cleanPin,
      createdByUid: user.uid,
      staffEmails,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'student_claims', claimId), {
      studentDocId: studentId,
      username: cleanUsername,
      name: cleanName,
      className: cleanClass,
      pinHash,
      createdByUid: user.uid,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    await syncPortalCounts(user);

    return {
      id: studentId,
      claimId,
      username: cleanUsername,
      name: cleanName,
      email: null,
      className: cleanClass,
      accessPin: cleanPin,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.WRITE, `students/${studentId}`);
  }
}

export async function importStudentAccountsBatch(
  user: AuthUser,
  rows: Array<{ username: string; name: string; className: string; pin: string }>
): Promise<{ importedCount: number; skippedUsernames: string[] }> {
  const staffEmails = await resolveStaffEmailsForWrite(user);
  const skippedUsernames: string[] = [];
  const seenInBatch = new Set<string>();
  const toInsert: Array<{
    studentId: string;
    claimId: string;
    username: string;
    name: string;
    className: string;
    pin: string;
    pinHash: string;
  }> = [];

  try {
    for (const r of rows) {
      const cleanUsername = r.username.trim().toLowerCase();
      const cleanName = r.name.trim();
      const cleanClass = r.className.trim() || 'Umum';
      const cleanPin = r.pin.trim();

      if (
        !/^[a-z0-9._-]{3,40}$/.test(cleanUsername) ||
        !cleanName ||
        cleanPin.length < 4 ||
        cleanPin.length > 32
      ) {
        if (cleanUsername) skippedUsernames.push(cleanUsername);
        continue;
      }
      if (seenInBatch.has(cleanUsername)) {
        skippedUsernames.push(cleanUsername);
        continue;
      }
      seenInBatch.add(cleanUsername);

      const claimId = await computeStudentClaimId(cleanUsername);
      const claimSnap = await getDoc(doc(db, 'student_claims', claimId));
      if (claimSnap.exists()) {
        skippedUsernames.push(cleanUsername);
        continue;
      }

      const pinHash = await computeStudentPinHash(cleanUsername, cleanPin);
      toInsert.push({
        studentId: makeDocId('stu'),
        claimId,
        username: cleanUsername,
        name: cleanName,
        className: cleanClass,
        pin: cleanPin,
        pinHash,
      });
    }

    for (let i = 0; i < toInsert.length; i += 200) {
      const chunk = toInsert.slice(i, i + 200);
      const batch = writeBatch(db);
      for (const item of chunk) {
        batch.set(doc(db, 'students', item.studentId), {
          id: item.studentId,
          claimId: item.claimId,
          username: item.username,
          name: item.name,
          className: item.className,
          accessPin: item.pin,
          createdByUid: user.uid,
          staffEmails,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'student_claims', item.claimId), {
          studentDocId: item.studentId,
          username: item.username,
          name: item.name,
          className: item.className,
          pinHash: item.pinHash,
          createdByUid: user.uid,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }

    if (toInsert.length > 0) {
      await syncPortalCounts(user);
    }

    return { importedCount: toInsert.length, skippedUsernames };
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.WRITE, 'students');
  }
}

export async function deleteStudentAccount(
  user: AuthUser,
  student: StudentAccount
): Promise<void> {
  try {
    const claimId =
      student.claimId || (await computeStudentClaimId(student.username));
    const batch = writeBatch(db);
    batch.delete(doc(db, 'students', student.id));
    batch.delete(doc(db, 'student_claims', claimId));
    await batch.commit();
    await syncPortalCounts(user);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `students/${student.id}`);
  }
}

// ============================================================================
// QUESTION BANK CRUD
// ============================================================================

export async function listTeacherQuestions(
  user: AuthUser
): Promise<QuestionItem[]> {
  try {
    const snap =
      user.role === 'super_admin'
        ? await getDocs(collection(db, 'questions'))
        : await getDocs(
            query(collection(db, 'questions'), where('teacherUid', '==', user.uid))
          );

    return snap.docs
      .map((d) => mapQuestionDoc(d.data()))
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'questions');
  }
}

export interface QuestionPayloadInput {
  subject: string;
  type: QuestionType;
  prompt: string;
  imageData?: string | null;
  options?: QuestionOption[];
  correctAnswer: string;
  points: number;
  difficulty: 'mudah' | 'sedang' | 'sulit';
}

function normalizeQuestionPayload(input: QuestionPayloadInput) {
  const cleanOptions =
    input.type === 'pg' && Array.isArray(input.options)
      ? input.options.map((o) => ({
          key: String(o.key || '').trim(),
          text: String(o.text || ''),
          ...(o.imageData ? { imageData: String(o.imageData) } : {}),
        }))
      : [];

  const payload = {
    subject: input.subject.trim().slice(0, 120),
    type: input.type,
    prompt: input.prompt.trim().slice(0, 4000),
    imageData: input.imageData ? String(input.imageData) : null,
    options: cleanOptions,
    correctAnswer: input.correctAnswer.trim().slice(0, 2000),
    points: round2(Math.max(0.1, Math.min(100, Number(input.points) || 10))),
    difficulty: input.difficulty || 'sedang',
  };

  assertQuestionSizeWithinLimit(payload);
  return payload;
}

export async function createQuestion(
  user: AuthUser,
  input: QuestionPayloadInput
): Promise<QuestionItem> {
  const qId = makeDocId('q');
  const norm = normalizeQuestionPayload(input);

  try {
    await setDoc(doc(db, 'questions', qId), {
      id: qId,
      teacherUid: user.uid,
      teacherName: user.name,
      teacherUsername: user.username,
      ...norm,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return {
      id: qId,
      teacherUid: user.uid,
      teacherName: user.name,
      teacherUsername: user.username,
      ...norm,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `questions/${qId}`);
  }
}

export async function createQuestionsBatch(
  user: AuthUser,
  items: QuestionPayloadInput[]
): Promise<{ importedCount: number }> {
  try {
    let importedCount = 0;
    for (let i = 0; i < items.length; i += 200) {
      const chunk = items.slice(i, i + 200);
      const batch = writeBatch(db);
      for (const item of chunk) {
        const qId = makeDocId('q');
        const norm = normalizeQuestionPayload(item);
        batch.set(doc(db, 'questions', qId), {
          id: qId,
          teacherUid: user.uid,
          teacherName: user.name,
          teacherUsername: user.username,
          ...norm,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        importedCount += 1;
      }
      await batch.commit();
    }
    return { importedCount };
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.WRITE, 'questions');
  }
}

export async function updateQuestion(
  user: AuthUser,
  questionId: string,
  input: QuestionPayloadInput
): Promise<void> {
  const norm = normalizeQuestionPayload(input);
  try {
    const qRef = doc(db, 'questions', questionId);
    const qSnap = await getDoc(qRef);
    if (!qSnap.exists()) {
      throw new Error('Soal tidak ditemukan.');
    }
    const existingData = qSnap.data();
    const ownerUid = String(existingData.teacherUid || user.uid);

    await updateDoc(qRef, {
      ...norm,
      updatedAt: serverTimestamp(),
    });

    // Propagate updates to any exam referencing this question
    const examSnap =
      user.role === 'super_admin'
        ? await getDocs(collection(db, 'exams'))
        : await getDocs(
            query(collection(db, 'exams'), where('teacherUid', '==', ownerUid))
          );

    for (const exDoc of examSnap.docs) {
      const exData = exDoc.data();
      const qIds: string[] = Array.isArray(exData.questionIds)
        ? exData.questionIds.map(String)
        : [];
      if (!qIds.includes(questionId)) continue;

      const batch = writeBatch(db);
      batch.set(doc(db, 'exams', exDoc.id, 'public_questions', questionId), {
        id: questionId,
        examId: exDoc.id,
        teacherUid: String(exData.teacherUid),
        isPublished: Boolean(exData.isPublished),
        subject: norm.subject,
        type: norm.type,
        prompt: norm.prompt,
        imageData: norm.imageData,
        options: norm.options,
        points: norm.points,
        updatedAt: serverTimestamp(),
      });

      const keyRef = doc(db, 'exams', exDoc.id, 'answer_key', 'summary');
      const keySnap = await getDoc(keyRef);
      const prevItems = keySnap.exists()
        ? ((keySnap.data().items || {}) as Record<string, AnswerKeyItem>)
        : {};
      batch.set(keyRef, {
        examId: exDoc.id,
        teacherUid: String(exData.teacherUid),
        items: {
          ...prevItems,
          [questionId]: {
            type: norm.type,
            correctAnswer: norm.correctAnswer,
            points: norm.points,
          },
        },
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    }
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.UPDATE, `questions/${questionId}`);
  }
}

export async function deleteQuestion(questionId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'questions', questionId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `questions/${questionId}`);
  }
}

// ============================================================================
// EXAM MANAGEMENT (DUAL-WRITE TO exam_codes, public_questions, answer_key)
// ============================================================================

export async function listTeacherExams(user: AuthUser): Promise<ExamItem[]> {
  try {
    const [examSnap, sessSnap] = await Promise.all([
      user.role === 'super_admin'
        ? getDocs(collection(db, 'exams'))
        : getDocs(
            query(collection(db, 'exams'), where('teacherUid', '==', user.uid))
          ),
      user.role === 'super_admin'
        ? getDocs(collection(db, 'exam_sessions'))
        : getDocs(
            query(
              collection(db, 'exam_sessions'),
              where('teacherUid', '==', user.uid)
            )
          ),
    ]);

    const statsByExam = new Map<
      string,
      { total: number; inProgress: number; suspended: number; completed: number }
    >();
    sessSnap.docs.forEach((d) => {
      const s = d.data();
      const exId = String(s.examId || '');
      const st = String(s.status || '');
      const cur = statsByExam.get(exId) || {
        total: 0,
        inProgress: 0,
        suspended: 0,
        completed: 0,
      };
      cur.total += 1;
      if (st === 'in_progress') cur.inProgress += 1;
      else if (st === 'suspended') cur.suspended += 1;
      else if (st === 'submitted' || st === 'timed_out') cur.completed += 1;
      statsByExam.set(exId, cur);
    });

    return examSnap.docs
      .map((d) => {
        const mapped = mapExamDoc(d.data());
        mapped.sessionStats = statsByExam.get(mapped.id) || {
          total: 0,
          inProgress: 0,
          suspended: 0,
          completed: 0,
        };
        return mapped;
      })
      .sort(
        (a, b) =>
          new Date(b.startTime).getTime() - new Date(a.startTime).getTime()
      );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'exams');
  }
}

export interface ExamSaveInput {
  title: string;
  subject: string;
  examCode: string;
  description: string;
  durationMinutes: number;
  startTime: string;
  endTime: string;
  questionCount: number;
  kkm: number;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  allowStudentViewResult: boolean;
  isPublished: boolean;
  requireFullscreen: boolean;
  detectTabSwitch: boolean;
  detectWindowBlur: boolean;
  blockCopyPaste: boolean;
  maxViolations: number;
  violationAction: 'suspend' | 'auto_submit';
  proctorPin: string;
  targetClasses: string[];
  questionIds: string[];
}

export async function saveExam(
  user: AuthUser,
  editingExamId: string | null,
  input: ExamSaveInput
): Promise<ExamItem> {
  const cleanCode = input.examCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{4,32}$/.test(cleanCode)) {
    throw new Error(
      'Kode ujian harus 4–32 karakter (huruf kapital, angka, strip, atau garis bawah).'
    );
  }
  const cleanTitle = input.title.trim().slice(0, 150);
  const cleanSubject = input.subject.trim().slice(0, 120);
  const cleanPin = input.proctorPin.trim();
  if (!cleanTitle || !cleanSubject) {
    throw new Error('Judul ujian dan mata pelajaran wajib diisi.');
  }
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error('PIN Verifikasi Pengawas minimal 4 karakter.');
  }

  try {
    let existingExamData: any = null;
    if (editingExamId) {
      const exSnap = await getDoc(doc(db, 'exams', editingExamId));
      if (!exSnap.exists()) {
        throw new Error('Data ujian tidak ditemukan.');
      }
      existingExamData = exSnap.data();
    }

    const examId = editingExamId || makeDocId('ex');
    const ownerUid = existingExamData
      ? String(existingExamData.teacherUid || user.uid)
      : user.uid;
    const ownerName =
      (existingExamData
        ? String(existingExamData.teacherName || user.name || 'Pengajar')
        : user.name || 'Pengajar'
      )
        .trim()
        .slice(0, 100) || 'Pengajar';
    const ownerUsername =
      (existingExamData
        ? String(existingExamData.teacherUsername || user.username || 'guru')
        : user.username || 'guru'
      )
        .trim()
        .slice(0, 64) || 'guru';

    const startIso = String(input.startTime || '').trim();
    const endIso = String(input.endTime || '').trim();
    if (
      startIso.length < 10 ||
      endIso.length < 10 ||
      Number.isNaN(new Date(startIso).getTime()) ||
      Number.isNaN(new Date(endIso).getTime())
    ) {
      throw new Error('Waktu mulai dan waktu selesai ujian tidak valid.');
    }

    // Ensure examCode uniqueness across all exams
    const codeSnap = await getDoc(doc(db, 'exam_codes', cleanCode));
    if (codeSnap.exists() && String(codeSnap.data().examId) !== examId) {
      throw new Error(
        `Kode ujian "${cleanCode}" sudah digunakan oleh ujian lain. Gunakan kode yang berbeda.`
      );
    }

    // Load available questions for owner/admin to build sanitized public_questions + answer_key
    const allQuestions = await listTeacherQuestions(user);
    const qMap = new Map(allQuestions.map((q) => [q.id, q]));

    let resolvedIds = (input.questionIds || []).filter((id) => qMap.has(id));
    if (resolvedIds.length === 0) {
      resolvedIds = allQuestions
        .filter(
          (q) =>
            q.subject.trim().toLowerCase() === cleanSubject.toLowerCase()
        )
        .map((q) => q.id);
    }
    if (resolvedIds.length === 0) {
      resolvedIds = allQuestions.map((q) => q.id);
    }
    if (resolvedIds.length === 0) {
      throw new Error(
        'Bank Soal masih kosong. Tambahkan minimal 1 soal terlebih dahulu sebelum membuat jadwal ujian.'
      );
    }

    const cappedIds = Array.from(new Set(resolvedIds)).slice(0, 200);
    const effectiveQuestionCount = Math.max(
      1,
      Math.min(200, Math.round(Number(input.questionCount) || cappedIds.length))
    );
    const cleanTargetClasses = Array.from(
      new Set((input.targetClasses || []).map((c) => c.trim()).filter(Boolean))
    ).slice(0, 50);

    const examDocData: Record<string, unknown> = {
      id: examId,
      teacherUid: ownerUid,
      teacherName: ownerName,
      teacherUsername: ownerUsername,
      title: cleanTitle,
      subject: cleanSubject,
      examCode: cleanCode,
      description: (input.description || '').trim().slice(0, 1000),
      durationMinutes: Math.max(
        1,
        Math.min(480, Math.round(Number(input.durationMinutes) || 45))
      ),
      startTime: startIso.slice(0, 64),
      endTime: endIso.slice(0, 64),
      questionCount: effectiveQuestionCount,
      kkm: Math.max(0, Math.min(100, Number(input.kkm) || 0)),
      shuffleQuestions: Boolean(input.shuffleQuestions),
      shuffleOptions: Boolean(input.shuffleOptions),
      allowStudentViewResult: Boolean(input.allowStudentViewResult),
      isPublished: Boolean(input.isPublished),
      requireFullscreen: Boolean(input.requireFullscreen),
      detectTabSwitch: Boolean(input.detectTabSwitch),
      detectWindowBlur: Boolean(input.detectWindowBlur),
      blockCopyPaste: Boolean(input.blockCopyPaste),
      maxViolations: Math.max(
        1,
        Math.min(20, Math.round(Number(input.maxViolations) || 3))
      ),
      violationAction:
        input.violationAction === 'auto_submit' ? 'auto_submit' : 'suspend',
      proctorPin: cleanPin,
      targetClasses: cleanTargetClasses,
      questionIds: cappedIds,
      createdAt: existingExamData
        ? existingExamData.createdAt
        : serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const codeLookupData = {
      examId,
      teacherUid: ownerUid,
      title: examDocData.title,
      subject: examDocData.subject,
      examCode: cleanCode,
      description: examDocData.description,
      durationMinutes: examDocData.durationMinutes,
      startTime: examDocData.startTime,
      endTime: examDocData.endTime,
      questionCount: effectiveQuestionCount,
      kkm: examDocData.kkm,
      shuffleQuestions: examDocData.shuffleQuestions,
      shuffleOptions: examDocData.shuffleOptions,
      allowStudentViewResult: examDocData.allowStudentViewResult,
      isPublished: examDocData.isPublished,
      requireFullscreen: examDocData.requireFullscreen,
      detectTabSwitch: examDocData.detectTabSwitch,
      detectWindowBlur: examDocData.detectWindowBlur,
      blockCopyPaste: examDocData.blockCopyPaste,
      maxViolations: examDocData.maxViolations,
      violationAction: examDocData.violationAction,
      targetClasses: cleanTargetClasses,
      questionIds: cappedIds,
      updatedAt: serverTimestamp(),
    };

    const answerKeyItems: Record<string, AnswerKeyItem> = {};
    for (const qId of cappedIds) {
      const q = qMap.get(qId);
      if (!q) continue;
      answerKeyItems[qId] = {
        type: q.type,
        correctAnswer: q.correctAnswer,
        points: Math.max(0.1, Math.min(100, Number(q.points) || 10)),
      };
    }

    // Step 1: Commit parent exam + exam_codes BEFORE writing subcollections
    // so Firestore rules checking exists(/exams/{examId}) evaluate true.
    const parentBatch = writeBatch(db);
    parentBatch.set(doc(db, 'exams', examId), examDocData);
    parentBatch.set(doc(db, 'exam_codes', cleanCode), codeLookupData);

    // Delete old exam_code if renamed
    if (
      existingExamData &&
      existingExamData.examCode &&
      String(existingExamData.examCode) !== cleanCode
    ) {
      parentBatch.delete(doc(db, 'exam_codes', String(existingExamData.examCode)));
    }

    await parentBatch.commit();

    // Step 2: Commit public_questions + deletions + answer_key/summary in size-safe chunks
    try {
      let childBatch = writeBatch(db);
      let childOps = 0;
      let childBytes = 0;

      const flushChildBatchIfNeeded = async (nextBytes = 0) => {
        if (
          childOps >= 35 ||
          (childOps > 0 && childBytes + nextBytes > 2_500_000)
        ) {
          await childBatch.commit();
          childBatch = writeBatch(db);
          childOps = 0;
          childBytes = 0;
        }
      };

      // Delete removed public_questions on update
      if (existingExamData && Array.isArray(existingExamData.questionIds)) {
        const newSet = new Set(cappedIds);
        for (const oldQId of existingExamData.questionIds.map(String)) {
          if (!newSet.has(oldQId)) {
            await flushChildBatchIfNeeded(256);
            childBatch.delete(doc(db, 'exams', examId, 'public_questions', oldQId));
            childOps += 1;
            childBytes += 256;
          }
        }
      }

      for (const qId of cappedIds) {
        const q = qMap.get(qId);
        if (!q) continue;

        let safeImageData: string | null = q.imageData || null;
        if (safeImageData && safeImageData.length > 700_000) {
          safeImageData = await compressDataUrlForFirestore(safeImageData, 700_000);
        }

        const safePrompt = (q.prompt || 'Soal').trim().slice(0, 4000) || 'Soal';
        const safeSubject =
          (q.subject || cleanSubject).trim().slice(0, 120) || cleanSubject;
        const safeType: QuestionType = ['pg', 'isian', 'benar_salah', 'uraian'].includes(
          q.type
        )
          ? q.type
          : 'pg';
        const safeOptions = Array.isArray(q.options)
          ? q.options.slice(0, 8).map((o, idx) => ({
              key: String(o?.key || String.fromCharCode(65 + idx)),
              text: String(o?.text || ''),
            }))
          : [];
        const safePoints = Math.max(0.1, Math.min(100, Number(q.points) || 10));

        const approxBytes =
          safePrompt.length +
          (safeImageData ? safeImageData.length : 0) +
          JSON.stringify(safeOptions).length +
          512;

        await flushChildBatchIfNeeded(approxBytes);

        childBatch.set(doc(db, 'exams', examId, 'public_questions', qId), {
          id: qId,
          examId,
          teacherUid: ownerUid,
          isPublished: Boolean(input.isPublished),
          subject: safeSubject,
          type: safeType,
          prompt: safePrompt,
          imageData: safeImageData,
          options: safeOptions,
          points: safePoints,
          updatedAt: serverTimestamp(),
        });
        childOps += 1;
        childBytes += approxBytes;
      }

      await flushChildBatchIfNeeded(50_000);
      childBatch.set(doc(db, 'exams', examId, 'answer_key', 'summary'), {
        examId,
        teacherUid: ownerUid,
        items: answerKeyItems,
        updatedAt: serverTimestamp(),
      });
      await childBatch.commit();
    } catch (childErr) {
      // Roll back parent doc if creating a brand-new exam failed mid-way
      if (!editingExamId) {
        await Promise.allSettled([
          deleteDoc(doc(db, 'exams', examId)),
          deleteDoc(doc(db, 'exam_codes', cleanCode)),
        ]);
      }
      throw childErr;
    }

    await syncPortalCounts(user);

    return mapExamDoc({
      ...examDocData,
      createdAt: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.WRITE, 'exams');
  }
}

export async function deleteExam(user: AuthUser, exam: ExamItem): Promise<void> {
  try {
    const teacherUid = exam.teacherUid || user.uid;
    const pubQSnap = await getDocs(
      collection(db, 'exams', exam.id, 'public_questions')
    );
    const sessSnap =
      user.role === 'super_admin'
        ? await getDocs(
            query(
              collection(db, 'exam_sessions'),
              where('examId', '==', exam.id)
            )
          )
        : await getDocs(
            query(
              collection(db, 'exam_sessions'),
              where('teacherUid', '==', teacherUid),
              where('examId', '==', exam.id)
            )
          );

    const logSnap =
      user.role === 'super_admin'
        ? await getDocs(
            query(
              collection(db, 'violation_logs'),
              where('examId', '==', exam.id)
            )
          )
        : await getDocs(
            query(
              collection(db, 'violation_logs'),
              where('teacherUid', '==', teacherUid),
              where('examId', '==', exam.id)
            )
          );

    const refsToDelete = [
      ...pubQSnap.docs.map((d) => d.ref),
      doc(db, 'exams', exam.id, 'answer_key', 'summary'),
      ...sessSnap.docs.map((d) => d.ref),
      ...logSnap.docs.map((d) => d.ref),
      doc(db, 'exam_codes', exam.examCode),
      doc(db, 'exams', exam.id),
    ];

    for (let i = 0; i < refsToDelete.length; i += 400) {
      const batch = writeBatch(db);
      for (const ref of refsToDelete.slice(i, i + 400)) {
        batch.delete(ref);
      }
      await batch.commit();
    }

    await syncPortalCounts(user);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `exams/${exam.id}`);
  }
}

// ============================================================================
// STUDENT EXAM PORTAL
// ============================================================================

export async function lookupExamByCodeForStudent(
  examCode: string,
  user: AuthUser
): Promise<ExamLookupResponse> {
  const cleanCode = examCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{4,32}$/.test(cleanCode)) {
    throw new Error('Format kode ujian tidak valid.');
  }

  let codeSnap;
  try {
    codeSnap = await getDoc(doc(db, 'exam_codes', cleanCode));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `exam_codes/${cleanCode}`);
  }

  if (!codeSnap.exists() || !codeSnap.data().isPublished) {
    throw new Error(
      'Kode ujian tidak ditemukan atau belum dipublikasikan oleh guru.'
    );
  }

  const ex = codeSnap.data();
  const targetClasses = Array.isArray(ex.targetClasses)
    ? ex.targetClasses.map(String)
    : [];

  if (
    user.role === 'siswa' &&
    targetClasses.length > 0 &&
    !isStudentClassEligible(user.className, targetClasses)
  ) {
    throw new Error(
      `Ujian ini khusus untuk kelas: ${targetClasses.join(', ')}. Kelas Anda (${
        user.className || 'Belum diatur'
      }) tidak diizinkan mengakses ujian ini.`
    );
  }

  const now = new Date();
  const startMs = new Date(String(ex.startTime)).getTime();
  const endMs = new Date(String(ex.endTime)).getTime();
  let availability: 'before_schedule' | 'after_schedule' | 'open' = 'open';
  if (now.getTime() < startMs) availability = 'before_schedule';
  else if (now.getTime() > endMs) availability = 'after_schedule';

  const examId = String(ex.examId);
  saveStudentExamRef(user.uid, examId);
  const sessionId = `${examId}__${user.uid}`;
  let existingSession: ExamLookupResponse['existingSession'] = null;

  try {
    const sessSnap = await getDoc(doc(db, 'exam_sessions', sessionId));
    if (sessSnap.exists()) {
      const s = sessSnap.data();
      existingSession = {
        id: sessSnap.id,
        status: s.status,
        startedAt: tsToIso(s.startedAt),
        serverEndTime: tsToIso(s.serverEndTime),
        submittedAt: tsToOptionalIso(s.submittedAt),
        violationCount: Number(s.violationCount) || 0,
        finalScore: ex.allowStudentViewResult
          ? s.maxPossibleScore > 0 || auth.currentUser?.emailVerified
            ? round2(Number(s.finalScore) || 0)
            : null
          : null,
        essayGraded: Boolean(s.essayGraded),
      };
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `exam_sessions/${sessionId}`);
  }

  const qIds = Array.isArray(ex.questionIds) ? ex.questionIds : [];
  const effectiveCount = Math.min(
    Number(ex.questionCount) || qIds.length,
    Math.max(1, qIds.length)
  );

  return {
    exam: {
      id: examId,
      title: String(ex.title),
      subject: String(ex.subject),
      examCode: String(ex.examCode),
      description: String(ex.description || ''),
      durationMinutes: Number(ex.durationMinutes) || 45,
      startTime: String(ex.startTime),
      endTime: String(ex.endTime),
      questionCount: effectiveCount,
      kkm: Number(ex.kkm ?? 75),
      allowStudentViewResult: Boolean(ex.allowStudentViewResult),
      requireFullscreen: Boolean(ex.requireFullscreen),
      detectTabSwitch: Boolean(ex.detectTabSwitch),
      detectWindowBlur: Boolean(ex.detectWindowBlur),
      blockCopyPaste: Boolean(ex.blockCopyPaste),
      maxViolations: Number(ex.maxViolations) || 3,
      violationAction:
        ex.violationAction === 'auto_submit' ? 'auto_submit' : 'suspend',
      targetClasses,
    },
    availability,
    serverNow: now.toISOString(),
    existingSession,
  };
}

export async function getStudentHistory(user: AuthUser) {
  try {
    const codeCache = new Map<string, any>();
    let sessionDocs: Array<{ id: string; data: () => any }> = [];

    if (auth.currentUser?.emailVerified) {
      const sessSnap = await getDocs(
        query(
          collection(db, 'exam_sessions'),
          where('studentUid', '==', user.uid)
        )
      );
      sessionDocs = sessSnap.docs;
    } else {
      // PIN-based students fetch published exams and look up deterministic session IDs
      const pubCodesSnap = await getDocs(
        query(collection(db, 'exam_codes'), where('isPublished', '==', true))
      );
      const examIds = new Set<string>(getStoredStudentExamRefs(user.uid));
      pubCodesSnap.docs.forEach((d) => {
        const data = d.data();
        const code = String(data.examCode || d.id);
        codeCache.set(code, data);
        if (data.examId) examIds.add(String(data.examId));
      });

      const snaps = await Promise.all(
        Array.from(examIds).map((exId) =>
          getDoc(doc(db, 'exam_sessions', `${exId}__${user.uid}`)).catch(
            () => null
          )
        )
      );
      sessionDocs = snaps.filter(
        (s): s is NonNullable<typeof s> => Boolean(s && s.exists())
      );
    }

    const rows = await Promise.all(
      sessionDocs.map(async (d) => {
        const s = d.data();
        const code = String(s.examCode || '');
        if (code && !codeCache.has(code)) {
          try {
            const cSnap = await getDoc(doc(db, 'exam_codes', code));
            codeCache.set(code, cSnap.exists() ? cSnap.data() : null);
          } catch {
            codeCache.set(code, null);
          }
        }
        const cData = codeCache.get(code);
        const allowView = Boolean(cData?.allowStudentViewResult);
        let computedFinal: number | null = null;
        if (allowView && (s.status === 'submitted' || s.status === 'timed_out')) {
          if (Number(s.maxPossibleScore) > 0) {
            computedFinal = round2(Number(s.finalScore) || 0);
          } else if (auth.currentUser?.emailVerified) {
            const res = await getStudentSessionResult(d.id, user).catch(
              () => null
            );
            computedFinal = res?.session.finalScore ?? null;
          }
        }
        return {
          id: d.id,
          examId: String(s.examId),
          examTitle: String(s.examTitle || cData?.title || ''),
          subject: String(cData?.subject || ''),
          examCode: code,
          status: String(s.status),
          startedAt: tsToIso(s.startedAt),
          submittedAt: tsToOptionalIso(s.submittedAt),
          violationCount: Number(s.violationCount) || 0,
          allowStudentViewResult: allowView,
          finalScore: computedFinal,
          kkm: Number(cData?.kkm ?? 75),
        };
      })
    );

    return rows.sort(
      (a, b) =>
        new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'exam_sessions');
  }
}

export async function startOrResumeStudentSession(
  examId: string,
  examCode: string,
  user: AuthUser
) {
  const cleanCode = examCode.trim().toUpperCase();
  const codeSnap = await getDoc(doc(db, 'exam_codes', cleanCode)).catch(
    (err) => handleFirestoreError(err, OperationType.GET, `exam_codes/${cleanCode}`)
  );

  if (!codeSnap.exists() || !codeSnap.data().isPublished) {
    throw new Error('Ujian tidak tersedia atau belum dipublikasikan.');
  }
  const ex = codeSnap.data();
  const targetClasses = Array.isArray(ex.targetClasses)
    ? ex.targetClasses.map(String)
    : [];

  if (
    user.role === 'siswa' &&
    targetClasses.length > 0 &&
    !isStudentClassEligible(user.className, targetClasses)
  ) {
    throw new Error(
      `Ujian ini khusus untuk kelas: ${targetClasses.join(', ')}.`
    );
  }

  const now = new Date();
  if (now < new Date(String(ex.startTime))) {
    throw new Error('Ujian belum dapat dibuka sebelum jadwal dimulai.');
  }

  const sessionId = `${examId}__${user.uid}`;
  const sessionRef = doc(db, 'exam_sessions', sessionId);

  let pubQSnap;
  try {
    pubQSnap = await getDocs(
      query(
        collection(db, 'exams', examId, 'public_questions'),
        where('isPublished', '==', true)
      )
    );
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.LIST,
      `exams/${examId}/public_questions`
    );
  }

  const questionMap = new Map<string, StudentExamQuestion>();
  pubQSnap.docs.forEach((d) => {
    const q = d.data();
    questionMap.set(d.id, {
      id: d.id,
      subject: String(q.subject || ''),
      type: (q.type as QuestionType) || 'pg',
      prompt: String(q.prompt || ''),
      imageData: q.imageData ? String(q.imageData) : null,
      points: round2(Number(q.points) || 10),
      options: Array.isArray(q.options)
        ? q.options.map((o: any) => ({
            key: String(o.key || ''),
            text: String(o.text || ''),
            ...(o.imageData ? { imageData: String(o.imageData) } : {}),
          }))
        : [],
    });
  });

  let sessSnap = await getDoc(sessionRef).catch((err) =>
    handleFirestoreError(err, OperationType.GET, `exam_sessions/${sessionId}`)
  );

  if (!sessSnap.exists()) {
    if (now > new Date(String(ex.endTime))) {
      throw new Error('Jadwal ujian telah berakhir.');
    }

    let candidateIds = (Array.isArray(ex.questionIds)
      ? ex.questionIds.map(String)
      : Array.from(questionMap.keys())
    ).filter((id) => questionMap.has(id));

    if (candidateIds.length === 0) {
      throw new Error('Ujian belum memiliki butir soal.');
    }

    if (ex.shuffleQuestions) {
      candidateIds = shuffleArray(candidateIds);
    }
    const selectedIds = candidateIds.slice(
      0,
      Math.max(1, Number(ex.questionCount) || candidateIds.length)
    );

    const durationEnd = new Date(
      now.getTime() + (Number(ex.durationMinutes) || 45) * 60 * 1000
    );
    const examEnd = new Date(String(ex.endTime));
    const serverEnd = durationEnd < examEnd ? durationEnd : examEnd;
    if (serverEnd.getTime() <= now.getTime()) {
      throw new Error('Waktu pelaksanaan ujian telah habis.');
    }

    try {
      await setDoc(sessionRef, {
        id: sessionId,
        examId,
        examCode: cleanCode,
        examTitle: String(ex.title).trim().slice(0, 150) || 'Ujian',
        teacherUid: String(ex.teacherUid),
        studentUid: user.uid,
        studentDocId: String(user.studentDocId || '').slice(0, 128),
        studentName: (user.name || user.username || 'Peserta').trim().slice(0, 100),
        studentUsername: (user.username || 'peserta').trim().slice(0, 64),
        studentClass: String(user.className || '').trim().slice(0, 60),
        status: 'in_progress',
        questionOrder: selectedIds,
        answers: {},
        startedAt: serverTimestamp(),
        serverEndTime: Timestamp.fromDate(serverEnd),
        lastSavedAt: serverTimestamp(),
        violationCount: 0,
        autoScore: 0,
        essayScore: 0,
        maxPossibleScore: 0,
        finalScore: 0,
        essayGraded: false,
        teacherNotes: '',
        updatedAt: serverTimestamp(),
      });
      sessSnap = await getDoc(sessionRef);
    } catch (err) {
      handleFirestoreError(
        err,
        OperationType.CREATE,
        `exam_sessions/${sessionId}`
      );
    }
  } else {
    const existing = sessSnap.data();
    const serverEndIso = tsToIso(existing.serverEndTime);
    if (
      existing.status === 'in_progress' &&
      now.getTime() >= new Date(serverEndIso).getTime()
    ) {
      const existingAnswersMap = (existing.answers || {}) as Record<
        string,
        SessionAnswerEntry
      >;
      await submitStudentExam(
        sessionId,
        user,
        Object.entries(existingAnswersMap).map(([qId, a]) => ({
          questionId: qId,
          answerText: String(a.answerText || ''),
          isFlagged: Boolean(a.isFlagged),
        })),
        true
      );
      sessSnap = await getDoc(sessionRef);
    }
  }

  const sData = sessSnap.data()!;
  const questionOrder: string[] = Array.isArray(sData.questionOrder)
    ? sData.questionOrder.map(String)
    : [];

  const orderedQuestions = questionOrder
    .map((id) => questionMap.get(id))
    .filter((q): q is StudentExamQuestion => Boolean(q))
    .map((q) => ({
      ...q,
      options:
        ex.shuffleOptions && q.options.length > 0
          ? shuffleArray(q.options)
          : q.options,
    }));

  const answersObj = (sData.answers || {}) as Record<string, SessionAnswerEntry>;
  const answersList = Object.entries(answersObj).map(([qId, entry]) => ({
    questionId: qId,
    answerText: String(entry.answerText || ''),
    isFlagged: Boolean(entry.isFlagged),
    updatedAt: tsToIso(sData.lastSavedAt),
  }));

  return {
    session: {
      id: sessSnap.id,
      examId: String(sData.examId),
      examCode: String(sData.examCode),
      examTitle: String(sData.examTitle),
      teacherUid: String(sData.teacherUid),
      status: sData.status as
        | 'in_progress'
        | 'suspended'
        | 'submitted'
        | 'timed_out',
      startedAt: tsToIso(sData.startedAt),
      serverEndTime: tsToIso(sData.serverEndTime),
      submittedAt: tsToOptionalIso(sData.submittedAt),
      lastSavedAt: tsToIso(sData.lastSavedAt),
      violationCount: Number(sData.violationCount) || 0,
      finalScore: ex.allowStudentViewResult
        ? round2(Number(sData.finalScore) || 0)
        : null,
      essayGraded: Boolean(sData.essayGraded),
    },
    examConfig: {
      id: examId,
      title: String(ex.title),
      subject: String(ex.subject),
      examCode: cleanCode,
      kkm: Number(ex.kkm ?? 75),
      allowStudentViewResult: Boolean(ex.allowStudentViewResult),
      requireFullscreen: Boolean(ex.requireFullscreen),
      detectTabSwitch: Boolean(ex.detectTabSwitch),
      detectWindowBlur: Boolean(ex.detectWindowBlur),
      blockCopyPaste: Boolean(ex.blockCopyPaste),
      maxViolations: Number(ex.maxViolations) || 3,
      violationAction: (ex.violationAction === 'auto_submit'
        ? 'auto_submit'
        : 'suspend') as 'suspend' | 'auto_submit',
    },
    questions: orderedQuestions,
    answers: answersList,
    serverNow: new Date().toISOString(),
  };
}

function toFirestoreAnswersRecord(
  currentMap: Record<string, StudentAnswerDraft>
): Record<string, { answerText: string; isFlagged: boolean }> {
  const out: Record<string, { answerText: string; isFlagged: boolean }> = {};
  for (const [qId, item] of Object.entries(currentMap)) {
    out[qId] = {
      answerText: String(item.answerText || '').slice(0, 4000),
      isFlagged: Boolean(item.isFlagged),
    };
  }
  return out;
}

export async function autosaveStudentAnswers(
  sessionId: string,
  currentMap: Record<string, StudentAnswerDraft>
) {
  const sessionRef = doc(db, 'exam_sessions', sessionId);
  try {
    const snap = await getDoc(sessionRef);
    if (!snap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = snap.data();

    if (s.status === 'submitted' || s.status === 'timed_out') {
      return {
        locked: true,
        status: s.status as 'submitted' | 'timed_out',
        savedAt: tsToIso(s.lastSavedAt),
        serverNow: new Date().toISOString(),
      };
    }

    const endMs = new Date(tsToIso(s.serverEndTime)).getTime();
    if (Date.now() >= endMs) {
      await updateDoc(sessionRef, {
        answers: toFirestoreAnswersRecord(currentMap),
        status: 'timed_out',
        submittedAt: serverTimestamp(),
        lastSavedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return {
        locked: true,
        status: 'timed_out' as const,
        savedAt: new Date().toISOString(),
        serverNow: new Date().toISOString(),
      };
    }

    if (s.status === 'suspended') {
      return {
        locked: true,
        status: 'suspended' as const,
        savedAt: tsToIso(s.lastSavedAt),
        serverNow: new Date().toISOString(),
      };
    }

    await updateDoc(sessionRef, {
      answers: toFirestoreAnswersRecord(currentMap),
      lastSavedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return {
      locked: false,
      status: 'in_progress' as const,
      savedAt: new Date().toISOString(),
      serverNow: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `exam_sessions/${sessionId}`);
  }
}

export async function recordStudentViolation(
  sessionId: string,
  user: AuthUser,
  examConfig: {
    id: string;
    examCode: string;
    title: string;
    maxViolations: number;
    violationAction: 'suspend' | 'auto_submit';
  },
  teacherUid: string,
  input: { violationType: string; description: string }
) {
  const sessionRef = doc(db, 'exam_sessions', sessionId);
  try {
    const snap = await getDoc(sessionRef);
    if (!snap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = snap.data();

    if (s.status === 'submitted' || s.status === 'timed_out') {
      return {
        status: s.status as 'submitted' | 'timed_out',
        violationCount: Number(s.violationCount) || 0,
        maxViolations: examConfig.maxViolations,
        actionTaken: 'ignored_finished',
      };
    }

    const nextCount = (Number(s.violationCount) || 0) + 1;
    let nextStatus: 'in_progress' | 'suspended' | 'submitted' =
      s.status === 'suspended' ? 'suspended' : 'in_progress';
    let actionTaken: 'warning' | 'suspended' | 'auto_submitted' = 'warning';

    if (nextCount >= examConfig.maxViolations) {
      if (examConfig.violationAction === 'auto_submit') {
        nextStatus = 'submitted';
        actionTaken = 'auto_submitted';
      } else {
        nextStatus = 'suspended';
        actionTaken = 'suspended';
      }
    }

    const logId = makeDocId('vlog');
    const batch = writeBatch(db);
    const sessionUpdate: Record<string, unknown> = {
      violationCount: nextCount,
      status: nextStatus,
      lastSavedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (nextStatus === 'submitted') {
      sessionUpdate.submittedAt = serverTimestamp();
    }

    batch.update(sessionRef, sessionUpdate);
    batch.set(doc(db, 'violation_logs', logId), {
      id: logId,
      sessionId,
      examId: examConfig.id,
      examCode: examConfig.examCode,
      examTitle: examConfig.title,
      teacherUid,
      studentUid: user.uid,
      studentName: user.name,
      studentUsername: user.username,
      studentClass: user.className || '',
      violationType: input.violationType.slice(0, 40),
      description: input.description.slice(0, 500),
      actionTaken,
      occurredAt: serverTimestamp(),
    });
    await batch.commit();

    if (nextStatus === 'submitted') {
      await updateDoc(doc(db, 'portal_meta', 'public'), {
        completedSessionCount: increment(1),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }

    return {
      status: nextStatus,
      violationCount: nextCount,
      maxViolations: examConfig.maxViolations,
      actionTaken,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `exam_sessions/${sessionId}`);
  }
}

export async function verifyProctorPinAndUnlock(
  sessionId: string,
  user: AuthUser,
  sessionMeta: {
    examId: string;
    examCode: string;
    examTitle: string;
    teacherUid: string;
    serverEndTime: string;
  },
  pin: string
): Promise<{
  unlocked: boolean;
  status: 'in_progress' | 'suspended' | 'submitted' | 'timed_out';
  message: string;
}> {
  const cleanPin = pin.trim();
  if (cleanPin.length < 4) {
    throw new Error('PIN verifikasi pengawas minimal 4 karakter.');
  }

  if (Date.now() >= new Date(sessionMeta.serverEndTime).getTime()) {
    const snap = await getDoc(doc(db, 'exam_sessions', sessionId));
    const currentAnswers = snap.exists() ? snap.data().answers || {} : {};
    await submitStudentExam(
      sessionId,
      user,
      Object.entries(currentAnswers).map(([qId, a]: [string, any]) => ({
        questionId: qId,
        answerText: String(a.answerText || ''),
        isFlagged: Boolean(a.isFlagged),
      })),
      true
    );
    return {
      unlocked: false,
      status: 'timed_out',
      message:
        'Waktu ujian telah habis saat penangguhan. Jawaban tersimpan telah dikirim otomatis.',
    };
  }

  const sessionRef = doc(db, 'exam_sessions', sessionId);
  try {
    await updateDoc(sessionRef, {
      status: 'in_progress',
      proctorPinAttempt: cleanPin,
      lastSavedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err: any) {
    if (
      String(err?.code || '').includes('permission-denied') ||
      String(err?.message || '').toLowerCase().includes('permission')
    ) {
      throw new Error(
        'PIN verifikasi guru salah. Minta guru pengawas memasukkan PIN yang benar.'
      );
    }
    handleFirestoreError(
      err,
      OperationType.UPDATE,
      `exam_sessions/${sessionId}`
    );
  }

  const logId = makeDocId('vlog');
  try {
    await setDoc(doc(db, 'violation_logs', logId), {
      id: logId,
      sessionId,
      examId: sessionMeta.examId,
      examCode: sessionMeta.examCode,
      examTitle: sessionMeta.examTitle,
      teacherUid: sessionMeta.teacherUid,
      studentUid: user.uid,
      studentName: user.name,
      studentUsername: user.username,
      studentClass: user.className || '',
      violationType: 'proctor_unlock',
      description:
        'Penangguhan ujian dibuka oleh verifikasi PIN Guru Pengawas.',
      actionTaken: 'unlocked_by_teacher',
      occurredAt: serverTimestamp(),
    });
  } catch {
    // non-fatal log error
  }

  return {
    unlocked: true,
    status: 'in_progress',
    message: 'Verifikasi guru berhasil. Siswa dapat melanjutkan ujian.',
  };
}

export async function submitStudentExam(
  sessionId: string,
  user: AuthUser,
  finalAnswers?: StudentAnswerDraft[],
  forceTimeout = false
) {
  const sessionRef = doc(db, 'exam_sessions', sessionId);
  try {
    const snap = await getDoc(sessionRef);
    if (!snap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = snap.data();

    if (s.status !== 'submitted' && s.status !== 'timed_out') {
      const endMs = new Date(tsToIso(s.serverEndTime)).getTime();
      const targetStatus =
        forceTimeout || Date.now() >= endMs ? 'timed_out' : 'submitted';

      const nextAnswers: Record<string, { answerText: string; isFlagged: boolean }> =
        {};
      const existingObj = (s.answers || {}) as Record<string, SessionAnswerEntry>;
      for (const [qId, a] of Object.entries(existingObj)) {
        nextAnswers[qId] = {
          answerText: String(a.answerText || ''),
          isFlagged: Boolean(a.isFlagged),
        };
      }
      if (finalAnswers && s.status === 'in_progress') {
        for (const item of finalAnswers) {
          nextAnswers[item.questionId] = {
            answerText: String(item.answerText || '').slice(0, 4000),
            isFlagged: Boolean(item.isFlagged),
          };
        }
      }

      await updateDoc(sessionRef, {
        answers: nextAnswers,
        status: targetStatus,
        submittedAt: serverTimestamp(),
        lastSavedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await updateDoc(doc(db, 'portal_meta', 'public'), {
        completedSessionCount: increment(1),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }

    return getStudentSessionResult(sessionId, user);
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.UPDATE, `exam_sessions/${sessionId}`);
  }
}

export async function getStudentSessionResult(
  sessionId: string,
  user: AuthUser
) {
  try {
    const sessSnap = await getDoc(doc(db, 'exam_sessions', sessionId));
    if (!sessSnap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = sessSnap.data();

    const examId = String(s.examId);
    const examCode = String(s.examCode);
    const codeSnap = await getDoc(doc(db, 'exam_codes', examCode));
    const ex = codeSnap.exists() ? codeSnap.data() : {};
    const allowStudentViewResult = Boolean(ex.allowStudentViewResult);
    const kkm = Number(ex.kkm ?? 75);

    const questionOrder: string[] = Array.isArray(s.questionOrder)
      ? s.questionOrder.map(String)
      : [];
    const answersObj = (s.answers || {}) as Record<string, SessionAnswerEntry>;
    const answeredCount = Object.values(answersObj).filter(
      (a) => String(a?.answerText || '').trim().length > 0
    ).length;

    let finalScore: number | null = null;
    let autoScore: number | null = null;
    let essayScore: number | null = null;
    let maxPossibleScore: number | null = null;
    let essayGraded = Boolean(s.essayGraded);

    if (allowStudentViewResult) {
      if (Number(s.maxPossibleScore) > 0) {
        autoScore = round2(Number(s.autoScore) || 0);
        essayScore = round2(Number(s.essayScore) || 0);
        maxPossibleScore = round2(Number(s.maxPossibleScore) || 100);
        finalScore = round2(Number(s.finalScore) || 0);
      } else if (auth.currentUser?.emailVerified) {
        // Verified auth user computes preview directly from protected answer_key/summary (allowed post-submit)
        try {
          const keySnap = await getDoc(
            doc(db, 'exams', examId, 'answer_key', 'summary')
          );
          if (keySnap.exists()) {
            const keyItems = (keySnap.data().items || {}) as Record<
              string,
              AnswerKeyItem
            >;
            let totalAuto = 0;
            let totalMax = 0;
            let hasEssay = false;
            for (const qId of questionOrder) {
              const item = keyItems[qId];
              if (!item) continue;
              const pts = round2(Number(item.points) || 10);
              totalMax += pts;
              if (item.type === 'uraian') {
                hasEssay = true;
              } else {
                const ansText = String(answersObj[qId]?.answerText || '');
                const ev = evaluateObjectiveAnswer(
                  item.type,
                  item.correctAnswer,
                  ansText,
                  pts
                );
                totalAuto += ev.autoPoints;
              }
            }
            const effectiveMax = totalMax > 0 ? round2(totalMax) : 100;
            autoScore = round2(totalAuto);
            essayScore = 0;
            maxPossibleScore = effectiveMax;
            finalScore = round2(
              Math.min(100, (autoScore / effectiveMax) * 100)
            );
            essayGraded = !hasEssay;
          }
        } catch {
          // If answer_key unreadable, fallback safely
        }
      }
    }

    return {
      session: {
        id: sessSnap.id,
        status: String(s.status),
        startedAt: tsToIso(s.startedAt),
        submittedAt: tsToOptionalIso(s.submittedAt),
        violationCount: Number(s.violationCount) || 0,
        totalQuestions: questionOrder.length,
        answeredCount,
        allowStudentViewResult,
        finalScore,
        autoScore,
        essayScore,
        maxPossibleScore,
        kkm,
        passedKkm:
          allowStudentViewResult && finalScore !== null
            ? finalScore >= kkm
            : null,
        essayGraded,
        teacherNotes: allowStudentViewResult
          ? String(s.teacherNotes || '')
          : '',
      },
      exam: {
        id: examId,
        title: String(ex.title || s.examTitle || ''),
        subject: String(ex.subject || ''),
        examCode,
      },
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `exam_sessions/${sessionId}`);
  }
}

// ============================================================================
// TEACHER RESULTS, GRADING, VIOLATIONS & DASHBOARD
// ============================================================================

function computeSessionScores(
  sData: any,
  qMap: Map<string, QuestionItem>,
  manualEssayOverrides?: Map<string, number>
) {
  const questionOrder: string[] = Array.isArray(sData.questionOrder)
    ? sData.questionOrder.map(String)
    : [];
  const answersObj = (sData.answers || {}) as Record<string, SessionAnswerEntry>;

  let autoScore = 0;
  let essayScore = 0;
  let maxPossible = 0;
  let hasEssay = false;

  for (const qId of questionOrder) {
    const q = qMap.get(qId);
    if (!q) continue;
    const pts = round2(q.points);
    maxPossible += pts;
    const stuEntry = answersObj[qId];
    const stuAns = String(stuEntry?.answerText || '');

    if (q.type === 'uraian') {
      hasEssay = true;
      const manual = manualEssayOverrides?.has(qId)
        ? manualEssayOverrides.get(qId)!
        : Number(stuEntry?.manualPoints || 0);
      essayScore += Math.max(0, Math.min(pts, round2(manual)));
    } else {
      const ev = evaluateObjectiveAnswer(q.type, q.correctAnswer, stuAns, pts);
      autoScore += ev.autoPoints;
    }
  }

  const effectiveMax = maxPossible > 0 ? round2(maxPossible) : 100;
  const finalScore = round2(
    Math.min(100, ((autoScore + essayScore) / effectiveMax) * 100)
  );
  const essayGraded =
    !hasEssay || Boolean(manualEssayOverrides) || Boolean(sData.essayGraded);

  return {
    autoScore: round2(autoScore),
    essayScore: round2(essayScore),
    maxPossibleScore: effectiveMax,
    finalScore,
    essayGraded,
  };
}

export async function getTeacherResults(
  user: AuthUser,
  filterExamId?: string
): Promise<{ exams: ExamItem[]; sessions: ResultSessionRow[] }> {
  try {
    const [exams, questions, sessSnap] = await Promise.all([
      listTeacherExams(user),
      listTeacherQuestions(user),
      user.role === 'super_admin'
        ? getDocs(collection(db, 'exam_sessions'))
        : getDocs(
            query(
              collection(db, 'exam_sessions'),
              where('teacherUid', '==', user.uid)
            )
          ),
    ]);

    const examMap = new Map(exams.map((e) => [e.id, e]));
    const qMap = new Map(questions.map((q) => [q.id, q]));

    const sessions: ResultSessionRow[] = [];
    for (const d of sessSnap.docs) {
      const s = d.data();
      const exId = String(s.examId || '');
      if (filterExamId && filterExamId !== 'all' && exId !== filterExamId) {
        continue;
      }
      const ex = examMap.get(exId);
      const kkm = ex?.kkm ?? 75;

      let autoScore = round2(Number(s.autoScore) || 0);
      let essayScore = round2(Number(s.essayScore) || 0);
      let maxPossibleScore = round2(Number(s.maxPossibleScore) || 0);
      let finalScore = round2(Number(s.finalScore) || 0);
      let essayGraded = Boolean(s.essayGraded);

      if (
        (s.status === 'submitted' || s.status === 'timed_out') &&
        maxPossibleScore === 0
      ) {
        const computed = computeSessionScores(s, qMap);
        autoScore = computed.autoScore;
        essayScore = computed.essayScore;
        maxPossibleScore = computed.maxPossibleScore;
        finalScore = computed.finalScore;
        essayGraded = computed.essayGraded;
        await updateDoc(d.ref, {
          autoScore,
          essayScore,
          maxPossibleScore,
          finalScore,
          essayGraded,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }

      const startedAtIso = tsToIso(s.startedAt);
      const submittedAtIso = tsToOptionalIso(s.submittedAt);
      const endRefMs = submittedAtIso
        ? new Date(submittedAtIso).getTime()
        : Date.now();
      const durationSeconds = Math.max(
        0,
        Math.floor((endRefMs - new Date(startedAtIso).getTime()) / 1000)
      );

      sessions.push({
        id: d.id,
        examId: exId,
        studentId: String(s.studentUid || ''),
        teacherUid: String(s.teacherUid || ''),
        status: s.status,
        startedAt: startedAtIso,
        serverEndTime: tsToIso(s.serverEndTime),
        submittedAt: submittedAtIso,
        violationCount: Number(s.violationCount) || 0,
        autoScore,
        essayScore,
        maxPossibleScore,
        finalScore,
        essayGraded,
        teacherNotes: String(s.teacherNotes || ''),
        durationSeconds,
        studentName: String(s.studentName || ''),
        studentUsername: String(s.studentUsername || ''),
        studentClass: String(s.studentClass || ''),
        examTitle: String(ex?.title || s.examTitle || ''),
        examCode: String(ex?.examCode || s.examCode || ''),
        kkm,
        passedKkm: finalScore >= kkm,
      });
    }

    sessions.sort(
      (a, b) =>
        new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    );
    return { exams, sessions };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'exam_sessions');
  }
}

export async function getTeacherSessionDetail(
  user: AuthUser,
  sessionId: string
) {
  try {
    const sessSnap = await getDoc(doc(db, 'exam_sessions', sessionId));
    if (!sessSnap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = sessSnap.data();

    const [exSnap, questions, vSnap] = await Promise.all([
      getDoc(doc(db, 'exams', String(s.examId))),
      listTeacherQuestions(user),
      user.role === 'super_admin'
        ? getDocs(
            query(
              collection(db, 'violation_logs'),
              where('sessionId', '==', sessionId)
            )
          )
        : getDocs(
            query(
              collection(db, 'violation_logs'),
              where('teacherUid', '==', user.uid),
              where('sessionId', '==', sessionId)
            )
          ),
    ]);

    if (!exSnap.exists()) throw new Error('Data ujian tidak ditemukan.');
    const exam = mapExamDoc(exSnap.data());
    const qMap = new Map(questions.map((q) => [q.id, q]));

    const questionOrder: string[] = Array.isArray(s.questionOrder)
      ? s.questionOrder.map(String)
      : [];
    const answersObj = (s.answers || {}) as Record<string, SessionAnswerEntry>;

    const items = questionOrder
      .map((qId) => qMap.get(qId))
      .filter((q): q is QuestionItem => Boolean(q))
      .map((q) => {
        const entry = answersObj[q.id];
        const studentAnswer = String(entry?.answerText || '');
        const ev = evaluateObjectiveAnswer(
          q.type,
          q.correctAnswer,
          studentAnswer,
          q.points
        );
        return {
          questionId: q.id,
          type: q.type,
          prompt: q.prompt,
          imageData: q.imageData || null,
          options: q.options || [],
          correctAnswer: q.correctAnswer,
          maxPoints: q.points,
          studentAnswer,
          isFlagged: Boolean(entry?.isFlagged),
          autoPoints: ev.autoPoints,
          manualPoints:
            q.type === 'uraian'
              ? round2(Number(entry?.manualPoints || 0))
              : 0,
          isCorrect: q.type === 'uraian' ? null : ev.isCorrect,
        };
      });

    const computed = computeSessionScores(s, qMap);
    const violations: ViolationLogRow[] = vSnap.docs
      .map((d) => {
        const v = d.data();
        return {
          id: d.id,
          sessionId: String(v.sessionId),
          examId: String(v.examId),
          studentId: String(v.studentUid),
          violationType: String(v.violationType),
          description: String(v.description),
          actionTaken: String(v.actionTaken),
          occurredAt: tsToIso(v.occurredAt),
          studentName: String(v.studentName),
          studentUsername: String(v.studentUsername),
          studentClass: String(v.studentClass),
          examTitle: String(v.examTitle),
          examCode: String(v.examCode),
        };
      })
      .sort(
        (a, b) =>
          new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime()
      );

    return {
      session: {
        id: sessSnap.id,
        status: String(s.status),
        finalScore:
          Number(s.maxPossibleScore) > 0
            ? round2(Number(s.finalScore) || 0)
            : computed.finalScore,
        teacherNotes: String(s.teacherNotes || ''),
      },
      exam,
      student: {
        id: String(s.studentUid),
        name: String(s.studentName),
        username: String(s.studentUsername),
        className: String(s.studentClass || ''),
      },
      items,
      violations,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `exam_sessions/${sessionId}`);
  }
}

export async function gradeSessionEssays(
  user: AuthUser,
  sessionId: string,
  grades: Array<{ questionId: string; manualPoints: number }>,
  teacherNotes: string
) {
  try {
    const sessRef = doc(db, 'exam_sessions', sessionId);
    const [sessSnap, questions] = await Promise.all([
      getDoc(sessRef),
      listTeacherQuestions(user),
    ]);
    if (!sessSnap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = sessSnap.data();
    const qMap = new Map(questions.map((q) => [q.id, q]));

    const overrideMap = new Map<string, number>();
    const updatedAnswers: Record<string, SessionAnswerEntry> = {
      ...((s.answers || {}) as Record<string, SessionAnswerEntry>),
    };
    for (const g of grades) {
      const q = qMap.get(g.questionId);
      const maxPts = q ? q.points : 100;
      const clamped = Math.max(0, Math.min(maxPts, round2(g.manualPoints)));
      overrideMap.set(g.questionId, clamped);
      const prevEntry = updatedAnswers[g.questionId] || {
        answerText: '',
        isFlagged: false,
      };
      updatedAnswers[g.questionId] = {
        ...prevEntry,
        manualPoints: clamped,
      };
    }

    const computed = computeSessionScores(s, qMap, overrideMap);
    await updateDoc(sessRef, {
      answers: updatedAnswers,
      autoScore: computed.autoScore,
      essayScore: computed.essayScore,
      maxPossibleScore: computed.maxPossibleScore,
      finalScore: computed.finalScore,
      essayGraded: true,
      teacherNotes: teacherNotes.trim().slice(0, 1000),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `exam_sessions/${sessionId}`);
  }
}

export async function unlockSessionByTeacher(sessionId: string): Promise<void> {
  try {
    const sessRef = doc(db, 'exam_sessions', sessionId);
    const snap = await getDoc(sessRef);
    if (!snap.exists()) throw new Error('Sesi ujian tidak ditemukan.');
    const s = snap.data();

    const serverEndMs = new Date(tsToIso(s.serverEndTime)).getTime();
    if (Date.now() >= serverEndMs) {
      await updateDoc(sessRef, {
        status: 'timed_out',
        updatedAt: serverTimestamp(),
      });
      throw new Error('Waktu ujian siswa sudah berakhir sehingga sesi ditutup.');
    }

    const logId = makeDocId('vlog');
    const batch = writeBatch(db);
    batch.update(sessRef, {
      status: 'in_progress',
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'violation_logs', logId), {
      id: logId,
      sessionId,
      examId: String(s.examId),
      examCode: String(s.examCode),
      examTitle: String(s.examTitle),
      teacherUid: String(s.teacherUid),
      studentUid: String(s.studentUid),
      studentName: String(s.studentName),
      studentUsername: String(s.studentUsername),
      studentClass: String(s.studentClass || ''),
      violationType: 'proctor_unlock',
      description:
        'Penangguhan dibuka langsung melalui Dashboard Guru.',
      actionTaken: 'unlocked_by_teacher',
      occurredAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    if (err instanceof Error && !err.message.startsWith('{')) throw err;
    handleFirestoreError(err, OperationType.UPDATE, `exam_sessions/${sessionId}`);
  }
}

export async function deleteStudentSession(sessionId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'exam_sessions', sessionId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `exam_sessions/${sessionId}`);
  }
}

export async function getTeacherViolationLogs(
  user: AuthUser,
  filterExamId?: string
): Promise<{ exams: ExamItem[]; logs: ViolationLogRow[] }> {
  try {
    const [exams, logSnap] = await Promise.all([
      listTeacherExams(user),
      user.role === 'super_admin'
        ? getDocs(collection(db, 'violation_logs'))
        : getDocs(
            query(
              collection(db, 'violation_logs'),
              where('teacherUid', '==', user.uid)
            )
          ),
    ]);

    const logs: ViolationLogRow[] = logSnap.docs
      .map((d) => {
        const v = d.data();
        return {
          id: d.id,
          sessionId: String(v.sessionId),
          examId: String(v.examId),
          studentId: String(v.studentUid),
          violationType: String(v.violationType),
          description: String(v.description),
          actionTaken: String(v.actionTaken),
          occurredAt: tsToIso(v.occurredAt),
          studentName: String(v.studentName),
          studentUsername: String(v.studentUsername),
          studentClass: String(v.studentClass || ''),
          examTitle: String(v.examTitle),
          examCode: String(v.examCode),
        };
      })
      .filter(
        (l) => !filterExamId || filterExamId === 'all' || l.examId === filterExamId
      )
      .sort(
        (a, b) =>
          new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime()
      );

    return { exams, logs };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'violation_logs');
  }
}

export async function getTeacherDashboardData(user: AuthUser) {
  try {
    const [resultsData, questions, students, logsData] = await Promise.all([
      getTeacherResults(user),
      listTeacherQuestions(user),
      listStudents(user),
      getTeacherViolationLogs(user),
    ]);

    const { exams, sessions } = resultsData;
    const finished = sessions.filter(
      (s) => s.status === 'submitted' || s.status === 'timed_out'
    );
    const activeOrSuspended = sessions.filter(
      (s) => s.status === 'in_progress' || s.status === 'suspended'
    ).length;

    const avgScore =
      finished.length > 0
        ? round2(
            finished.reduce((acc, s) => acc + s.finalScore, 0) / finished.length
          )
        : 0;
    const passCount = finished.filter((s) => s.passedKkm).length;
    const passRate =
      finished.length > 0
        ? Math.round((passCount / finished.length) * 100)
        : 0;

    const classSet = new Set(
      students.map((s) => s.className.trim().toLowerCase()).filter(Boolean)
    );

    return {
      stats: {
        totalExams: exams.length,
        totalQuestions: questions.length,
        totalStudents: students.length,
        totalClasses: classSet.size,
        totalSessions: sessions.length,
        activeOrSuspended,
        completedCount: finished.length,
        averageScore: avgScore,
        passRate,
        totalViolations: logsData.logs.length,
      },
      recentExams: exams.slice(0, 6),
      recentViolations: logsData.logs.slice(0, 8),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'dashboard');
  }
}
