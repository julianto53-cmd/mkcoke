import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { getDb, runInTransaction } from './sqlite.ts';
import { round2, signMediaToken } from '../lib/security.ts';

const PROCESS_CACHE_PEPPER = crypto.randomBytes(32);
const CREDENTIAL_CACHE_MAX = 2500;
const CREDENTIAL_CACHE_TTL_MS = 15 * 60 * 1000;
const credentialVerifyCache = new Map<string, number>();

const PORTAL_INFO_TTL_MS = 5000;
let portalInfoCache: { value: ReturnType<typeof computePublicPortalInfo>; expiresAt: number } | null = null;

const EXAM_QUESTIONS_CACHE_TTL_MS = 30 * 1000;
const examQuestionsCache = new Map<
  number,
  {
    expiresAt: number;
    questions: Array<{
      id: number;
      subject: string;
      type: string;
      prompt: string;
      imageData: string | null;
      points: number;
      options: QuestionOption[];
    }>;
  }
>();

const MEDIA_CACHE_MAX = 250;
const questionMediaCache = new Map<
  string,
  { mimeType: string; buffer: Buffer; etag: string }
>();

export function invalidatePortalInfoCache(): void {
  portalInfoCache = null;
}

export function invalidateExamAndMediaCaches(): void {
  examQuestionsCache.clear();
  questionMediaCache.clear();
}

function toStudentMediaUrl(
  questionId: number,
  imageData: string | null | undefined,
  version: string,
  optKey?: string
): string | null {
  if (!imageData) return null;
  if (!imageData.startsWith('data:image/')) {
    return imageData;
  }
  const tokenScope = `${version}:${optKey || 'main'}`;
  const sig = signMediaToken(questionId, tokenScope);
  const optParam = optKey ? `&opt=${encodeURIComponent(optKey)}` : '';
  return `api/question-media/${questionId}?v=${encodeURIComponent(version)}${optParam}&sig=${encodeURIComponent(sig)}`;
}

export async function verifyUserCredential(
  user: DbUser,
  rawSecret: string
): Promise<boolean> {
  const envAdminPass = process.env.SUPER_ADMIN_PASSWORD?.trim();
  if (user.role === 'super_admin' && envAdminPass) {
    const a = Buffer.from(rawSecret, 'utf8');
    const b = Buffer.from(envAdminPass, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Fast constant-time verification for students with stored access PIN
  if (user.role === 'siswa' && user.accessPin) {
    const a = Buffer.from(rawSecret, 'utf8');
    const b = Buffer.from(user.accessPin, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
    return false;
  }

  if (!user.passwordHash) return false;

  const cacheKey = crypto
    .createHmac('sha256', PROCESS_CACHE_PEPPER)
    .update(`${user.id}:${user.passwordHash}:${rawSecret}`)
    .digest('hex');

  const now = Date.now();
  const cachedUntil = credentialVerifyCache.get(cacheKey);
  if (cachedUntil && cachedUntil > now) {
    return true;
  }

  const ok = await bcrypt.compare(rawSecret, user.passwordHash);
  if (ok) {
    if (credentialVerifyCache.size >= CREDENTIAL_CACHE_MAX) {
      const oldestKey = credentialVerifyCache.keys().next().value;
      if (oldestKey) credentialVerifyCache.delete(oldestKey);
    }
    credentialVerifyCache.set(cacheKey, now + CREDENTIAL_CACHE_TTL_MS);
  }
  return ok;
}

export function getQuestionMediaBinary(
  questionId: number,
  optKey?: string
): { mimeType: string; buffer: Buffer; etag: string } | null {
  const cacheKey = `${questionId}:${optKey || 'main'}`;
  const cached = questionMediaCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    questionMediaCache.delete(cacheKey);
    questionMediaCache.set(cacheKey, cached);
    return cached;
  }

  const db = getDb();
  const row = db
    .prepare('SELECT image_data, options_json, updated_at FROM questions WHERE id = ?')
    .get(questionId) as
    | { image_data: string | null; options_json: string | null; updated_at: string }
    | undefined;
  if (!row) return null;

  let rawDataUrl: string | null = null;
  if (optKey) {
    const opts = parseOptions(row.options_json);
    const found = opts.find(
      (o) => String(o.key).toUpperCase() === optKey.toUpperCase()
    );
    rawDataUrl = found?.imageData || null;
  } else {
    rawDataUrl = row.image_data || null;
  }

  if (!rawDataUrl || !rawDataUrl.startsWith('data:image/')) {
    return null;
  }

  const match = rawDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/i);
  if (!match) return null;

  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], 'base64');
  const etag = `"q-${questionId}-${optKey || 'main'}-${crypto
    .createHash('sha1')
    .update(row.updated_at || '')
    .digest('hex')
    .slice(0, 12)}"`;

  const entry = { mimeType, buffer, etag };
  if (questionMediaCache.size >= MEDIA_CACHE_MAX) {
    const oldestKey = questionMediaCache.keys().next().value;
    if (oldestKey) questionMediaCache.delete(oldestKey);
  }
  questionMediaCache.set(cacheKey, entry);
  return entry;
}

export interface QuestionOption {
  key: string;
  text: string;
  imageData?: string | null;
}

export interface DbUser {
  id: number;
  uid: string;
  username: string;
  name: string;
  email: string | null;
  role: 'super_admin' | 'guru' | 'siswa';
  className: string;
  passwordHash: string | null;
  accessPin: string | null;
  createdAt: string;
}

function mapUser(row: any): DbUser {
  return {
    id: Number(row.id),
    uid: String(row.uid),
    username: String(row.username),
    name: String(row.name),
    email: row.email ? String(row.email) : null,
    role:
      row.role === 'super_admin'
        ? 'super_admin'
        : row.role === 'guru'
        ? 'guru'
        : 'siswa',
    className: String(row.class_name || ''),
    passwordHash: row.password_hash ? String(row.password_hash) : null,
    accessPin: row.access_pin ? String(row.access_pin) : null,
    createdAt: String(row.created_at),
  };
}

function shuffleArray<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function parseOptions(optionsJson: string | null): QuestionOption[] {
  if (!optionsJson) return [];
  try {
    const parsed = JSON.parse(optionsJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseTargetClasses(targetClassesJson: string | null | undefined): string[] {
  if (!targetClassesJson) return [];
  try {
    const parsed = JSON.parse(targetClassesJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((c) => String(c || '').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function isStudentClassEligible(
  studentClass: string | null | undefined,
  targetClasses: string[]
): boolean {
  if (!targetClasses || targetClasses.length === 0) return true;
  const normalizedStudent = (studentClass || '').trim().toLowerCase();
  if (!normalizedStudent) return false;
  return targetClasses.some(
    (cls) => cls.trim().toLowerCase() === normalizedStudent
  );
}

function mapQuestionRow(row: any, creator?: { name: string; username: string }) {
  return {
    id: Number(row.id),
    teacherId: Number(row.teacher_id),
    teacherName: creator?.name || String(row.teacher_name || 'Guru'),
    teacherUsername: creator?.username || String(row.teacher_username || '-'),
    subject: String(row.subject),
    type: String(row.type) as 'pg' | 'isian' | 'benar_salah' | 'uraian',
    prompt: String(row.prompt),
    imageData: row.image_data ? String(row.image_data) : null,
    options: parseOptions(row.options_json),
    correctAnswer: String(row.correct_answer),
    points: round2(Number(row.points) || 10),
    difficulty: (row.difficulty || 'sedang') as 'mudah' | 'sedang' | 'sulit',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapExamRow(row: any) {
  return {
    id: Number(row.id),
    teacherId: Number(row.teacher_id),
    teacherName: row.teacher_name ? String(row.teacher_name) : 'Guru',
    teacherUsername: row.teacher_username ? String(row.teacher_username) : '-',
    title: String(row.title),
    subject: String(row.subject),
    examCode: String(row.exam_code),
    description: String(row.description || ''),
    durationMinutes: Number(row.duration_minutes) || 60,
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    questionCount: Number(row.question_count) || 10,
    kkm: Number(row.kkm) ?? 75,
    shuffleQuestions: Boolean(row.shuffle_questions),
    shuffleOptions: Boolean(row.shuffle_options),
    allowStudentViewResult: Boolean(row.allow_student_view_result),
    isPublished: Boolean(row.is_published),
    requireFullscreen: Boolean(row.require_fullscreen),
    detectTabSwitch: Boolean(row.detect_tab_switch),
    detectWindowBlur: Boolean(row.detect_window_blur),
    blockCopyPaste: Boolean(row.block_copy_paste),
    maxViolations: Number(row.max_violations) || 3,
    violationAction:
      row.violation_action === 'auto_submit'
        ? ('auto_submit' as const)
        : ('suspend' as const),
    proctorPin: String(row.proctor_pin || '998877'),
    targetClasses: parseTargetClasses(row.target_classes_json),
    createdAt: String(row.created_at),
  };
}

export function getUserById(id: number): DbUser | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? mapUser(row) : null;
}

export function getUserByUsername(username: string): DbUser | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username.toLowerCase().trim());
  return row ? mapUser(row) : null;
}

export function hasSuperAdminAccount(): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT id FROM users WHERE role = 'super_admin' LIMIT 1")
    .get();
  return Boolean(row);
}

export async function claimInitialSuperAdmin(input: {
  username: string;
  name: string;
  password: string;
}): Promise<DbUser> {
  const db = getDb();
  if (hasSuperAdminAccount()) {
    throw new Error('Akun Super Admin sudah diaktifkan sebelumnya.');
  }

  const cleanUsername = input.username.toLowerCase().trim();
  const dup = db
    .prepare('SELECT id FROM users WHERE username = ?')
    .get(cleanUsername);
  if (dup) {
    throw new Error('Username tersebut sudah digunakan.');
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const now = new Date().toISOString();
  const uid = `local:super_admin:${cleanUsername}:${crypto.randomBytes(6).toString('hex')}`;

  return runInTransaction(() => {
    if (hasSuperAdminAccount()) {
      throw new Error('Akun Super Admin sudah diaktifkan sebelumnya.');
    }
    const result = db
      .prepare(
        `INSERT INTO users (uid, username, name, email, role, class_name, password_hash, access_pin, created_at)
         VALUES (?, ?, ?, NULL, 'super_admin', 'Administrator Sistem', ?, NULL, ?)`
      )
      .run(
        uid,
        cleanUsername,
        input.name.trim() || 'Super Admin MKC CBT',
        passwordHash,
        now
      );
    const created = getUserById(Number(result.lastInsertRowid));
    if (!created) {
      throw new Error('Gagal membuat akun Super Admin.');
    }
    return created;
  });
}

export async function syncEnvSuperAdminIfConfigured(): Promise<void> {
  const envPass = process.env.SUPER_ADMIN_PASSWORD?.trim();
  if (!envPass) return;

  const envUsername = (process.env.SUPER_ADMIN_USERNAME || 'webadmin')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '') || 'webadmin';

  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM users WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1")
    .get() as any;

  const passwordHash = await bcrypt.hash(envPass, 10);
  const now = new Date().toISOString();

  if (existing) {
    db.prepare(
      'UPDATE users SET username = ?, password_hash = ? WHERE id = ?'
    ).run(envUsername, passwordHash, existing.id);
  } else {
    db.prepare(
      `INSERT INTO users (uid, username, name, email, role, class_name, password_hash, access_pin, created_at)
       VALUES (?, ?, 'Super Admin MKC CBT', NULL, 'super_admin', 'Administrator Sistem', ?, NULL, ?)`
    ).run(`local:super_admin:${envUsername}`, envUsername, passwordHash, now);
  }
}

export async function updateSuperAdminCredentials(
  adminId: number,
  input: {
    name: string;
    username: string;
    currentPassword: string;
    newPassword?: string;
  }
): Promise<{ user: DbUser; passwordChanged: boolean }> {
  const db = getDb();
  const admin = getUserById(adminId);
  if (!admin || admin.role !== 'super_admin') {
    throw new Error('Akun Super Admin tidak ditemukan.');
  }

  const envPass = process.env.SUPER_ADMIN_PASSWORD?.trim();
  let currentMatches = false;
  if (envPass) {
    currentMatches = input.currentPassword === envPass;
  } else if (admin.passwordHash) {
    currentMatches = await bcrypt.compare(input.currentPassword, admin.passwordHash);
  }

  if (!currentMatches) {
    throw new Error('Kata sandi saat ini salah.');
  }

  const cleanUsername = input.username.toLowerCase().trim();
  if (cleanUsername !== admin.username.toLowerCase()) {
    const conflict = db
      .prepare('SELECT id FROM users WHERE username = ? AND id != ?')
      .get(cleanUsername, admin.id);
    if (conflict) {
      throw new Error('Username tersebut sudah digunakan oleh akun guru atau siswa.');
    }
  }

  const cleanName = input.name.trim() || admin.name;
  const trimmedNew = (input.newPassword || '').trim();
  let nextHash = admin.passwordHash;
  let passwordChanged = false;

  if (trimmedNew) {
    if (envPass) {
      throw new Error(
        'Kata sandi Super Admin dikelola oleh environment variable SUPER_ADMIN_PASSWORD pada server.'
      );
    }
    nextHash = await bcrypt.hash(trimmedNew, 10);
    passwordChanged = true;
  }

  db.prepare(
    'UPDATE users SET username = ?, name = ?, password_hash = ? WHERE id = ?'
  ).run(cleanUsername, cleanName, nextHash, admin.id);

  const updated = getUserById(admin.id);
  if (!updated) {
    throw new Error('Gagal memperbarui data Super Admin.');
  }
  return { user: updated, passwordChanged };
}

export function listStudents() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, username, name, email, class_name, access_pin, created_at
       FROM users WHERE role = 'siswa' ORDER BY id DESC`
    )
    .all() as any[];

  return rows.map((r) => ({
    id: Number(r.id),
    username: String(r.username),
    name: String(r.name),
    email: r.email ? String(r.email) : null,
    className: String(r.class_name || 'Umum'),
    accessPin: r.access_pin ? String(r.access_pin) : null,
    createdAt: String(r.created_at),
  }));
}

export function listStudentClasses(): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT DISTINCT class_name FROM users WHERE role = 'siswa'")
    .all() as Array<{ class_name: string }>;
  const unique = new Set<string>();
  for (const r of rows) {
    const clean = (r.class_name || '').trim();
    if (clean) unique.add(clean);
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b, 'id'));
}

export async function createStudentAccount(input: {
  username: string;
  name: string;
  className: string;
  pin: string;
}) {
  const db = getDb();
  const cleanUsername = input.username.toLowerCase().trim();
  const existing = db
    .prepare('SELECT id FROM users WHERE username = ?')
    .get(cleanUsername);
  if (existing) {
    throw new Error('Username/NIS sudah terdaftar.');
  }

  const pinHash = await bcrypt.hash(input.pin, 6);
  const now = new Date().toISOString();
  const uid = `local:siswa:${cleanUsername}:${Date.now()}`;
  const cleanClass = input.className.trim() || 'Umum';

  const result = db
    .prepare(
      `INSERT INTO users (uid, username, name, email, role, class_name, password_hash, access_pin, created_at)
       VALUES (?, ?, ?, NULL, 'siswa', ?, ?, ?, ?)`
    )
    .run(uid, cleanUsername, input.name.trim(), cleanClass, pinHash, input.pin, now);

  invalidatePortalInfoCache();

  return {
    id: Number(result.lastInsertRowid),
    username: cleanUsername,
    name: input.name.trim(),
    email: null,
    className: cleanClass,
    accessPin: input.pin,
    createdAt: now,
  };
}

export async function importStudentAccountsBatch(
  items: Array<{
    username: string;
    name: string;
    className: string;
    pin: string;
  }>
) {
  if (items.length === 0) {
    return { importedCount: 0, skippedUsernames: [] as string[], students: [] };
  }

  const db = getDb();
  const existingRows = db
    .prepare('SELECT username FROM users')
    .all() as Array<{ username: string }>;
  const existingSet = new Set(
    existingRows.map((r) => r.username.toLowerCase().trim())
  );

  const toInsert: Array<{
    username: string;
    name: string;
    className: string;
    pin: string;
  }> = [];
  const skippedUsernames: string[] = [];

  for (const item of items) {
    const cleanU = item.username.toLowerCase().trim();
    if (existingSet.has(cleanU)) {
      skippedUsernames.push(cleanU);
      continue;
    }
    existingSet.add(cleanU);
    toInsert.push({ ...item, username: cleanU });
  }

  if (toInsert.length === 0) {
    return { importedCount: 0, skippedUsernames, students: [] };
  }

  const hashedRecords = await Promise.all(
    toInsert.map(async (item, idx) => ({
      uid: `local:siswa:${item.username}:${Date.now()}-${idx}`,
      username: item.username,
      name: item.name.trim(),
      className: item.className.trim() || 'Umum',
      passwordHash: await bcrypt.hash(item.pin, 6),
      accessPin: item.pin,
    }))
  );

  const now = new Date().toISOString();
  const inserted = runInTransaction(() => {
    const stmt = db.prepare(
      `INSERT INTO users (uid, username, name, email, role, class_name, password_hash, access_pin, created_at)
       VALUES (?, ?, ?, NULL, 'siswa', ?, ?, ?, ?)`
    );
    return hashedRecords.map((rec) => {
      const info = stmt.run(
        rec.uid,
        rec.username,
        rec.name,
        rec.className,
        rec.passwordHash,
        rec.accessPin,
        now
      );
      return {
        id: Number(info.lastInsertRowid),
        username: rec.username,
        name: rec.name,
        email: null,
        className: rec.className,
        accessPin: rec.accessPin,
        createdAt: now,
      };
    });
  });

  invalidatePortalInfoCache();

  return {
    importedCount: inserted.length,
    skippedUsernames,
    students: inserted,
  };
}

export function deleteStudentAccount(studentId: number) {
  const db = getDb();
  db.prepare("DELETE FROM users WHERE id = ? AND role = 'siswa'").run(studentId);
  invalidatePortalInfoCache();
}

export function listTeachers() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT u.id, u.username, u.name, u.email, u.class_name, u.created_at,
              (SELECT COUNT(*) FROM questions q WHERE q.teacher_id = u.id) AS question_count,
              (SELECT COUNT(*) FROM exams e WHERE e.teacher_id = u.id) AS exam_count
       FROM users u
       WHERE u.role = 'guru'
       ORDER BY u.id DESC`
    )
    .all() as any[];

  return rows.map((r) => ({
    id: Number(r.id),
    username: String(r.username),
    name: String(r.name),
    email: r.email ? String(r.email) : null,
    className: String(r.class_name || 'Guru Mata Pelajaran'),
    questionCount: Number(r.question_count) || 0,
    examCount: Number(r.exam_count) || 0,
    createdAt: String(r.created_at),
  }));
}

export async function createTeacherAccount(input: {
  username: string;
  name: string;
  email?: string | null;
  className: string;
  password: string;
}) {
  const db = getDb();
  const cleanUsername = input.username.toLowerCase().trim();
  const existing = db
    .prepare('SELECT id FROM users WHERE username = ?')
    .get(cleanUsername);
  if (existing) {
    throw new Error('Username guru sudah digunakan oleh akun lain.');
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const now = new Date().toISOString();
  const uid = `local:guru:${cleanUsername}:${Date.now()}`;
  const cleanClass = input.className.trim() || 'Guru Mata Pelajaran';
  const cleanEmail = input.email?.trim() || null;

  const info = db
    .prepare(
      `INSERT INTO users (uid, username, name, email, role, class_name, password_hash, access_pin, created_at)
       VALUES (?, ?, ?, ?, 'guru', ?, ?, NULL, ?)`
    )
    .run(uid, cleanUsername, input.name.trim(), cleanEmail, cleanClass, passwordHash, now);

  return {
    id: Number(info.lastInsertRowid),
    username: cleanUsername,
    name: input.name.trim(),
    email: cleanEmail,
    className: cleanClass,
    questionCount: 0,
    examCount: 0,
    createdAt: now,
  };
}

export function deleteTeacherAccount(teacherId: number) {
  const db = getDb();
  const info = db
    .prepare("DELETE FROM users WHERE id = ? AND role = 'guru'")
    .run(teacherId);
  if (info.changes === 0) {
    throw new Error('Akun guru tidak ditemukan.');
  }
}

export function listTeacherQuestions(teacherId: number, isSuperAdmin = false) {
  const db = getDb();
  const sql = isSuperAdmin
    ? `SELECT q.*, u.name AS teacher_name, u.username AS teacher_username
       FROM questions q
       LEFT JOIN users u ON u.id = q.teacher_id
       ORDER BY q.id DESC`
    : `SELECT q.*, u.name AS teacher_name, u.username AS teacher_username
       FROM questions q
       LEFT JOIN users u ON u.id = q.teacher_id
       WHERE q.teacher_id = ?
       ORDER BY q.id DESC`;

  const rows = (isSuperAdmin
    ? db.prepare(sql).all()
    : db.prepare(sql).all(teacherId)) as any[];

  return rows.map((row) => mapQuestionRow(row));
}

export function createQuestion(
  teacherId: number,
  input: {
    subject: string;
    type: 'pg' | 'isian' | 'benar_salah' | 'uraian';
    prompt: string;
    imageData?: string | null;
    options?: QuestionOption[];
    correctAnswer: string;
    points: number;
    difficulty: string;
  }
) {
  const db = getDb();
  const now = new Date().toISOString();
  const optionsJson =
    input.type === 'pg' && input.options ? JSON.stringify(input.options) : null;

  const info = db
    .prepare(
      `INSERT INTO questions (teacher_id, subject, type, prompt, image_data, options_json, correct_answer, points, difficulty, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      teacherId,
      input.subject,
      input.type,
      input.prompt,
      input.imageData || null,
      optionsJson,
      input.correctAnswer,
      round2(input.points),
      input.difficulty,
      now,
      now
    );

  const row = db
    .prepare(
      `SELECT q.*, u.name AS teacher_name, u.username AS teacher_username
       FROM questions q LEFT JOIN users u ON u.id = q.teacher_id WHERE q.id = ?`
    )
    .get(Number(info.lastInsertRowid));

  return mapQuestionRow(row);
}

export function createQuestionsBatch(
  teacherId: number,
  items: Array<{
    subject: string;
    type: 'pg' | 'isian' | 'benar_salah' | 'uraian';
    prompt: string;
    imageData?: string | null;
    options?: QuestionOption[];
    correctAnswer: string;
    points: number;
    difficulty: string;
  }>
) {
  if (items.length === 0) return [];
  const db = getDb();
  const now = new Date().toISOString();
  const teacher = getUserById(teacherId);

  return runInTransaction(() => {
    const stmt = db.prepare(
      `INSERT INTO questions (teacher_id, subject, type, prompt, image_data, options_json, correct_answer, points, difficulty, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    return items.map((input) => {
      const optionsJson =
        input.type === 'pg' && input.options
          ? JSON.stringify(input.options)
          : null;
      const pts = round2(input.points);
      const info = stmt.run(
        teacherId,
        input.subject,
        input.type,
        input.prompt,
        input.imageData || null,
        optionsJson,
        input.correctAnswer,
        pts,
        input.difficulty,
        now,
        now
      );
      return {
        id: Number(info.lastInsertRowid),
        teacherId,
        teacherName: teacher?.name || 'Guru',
        teacherUsername: teacher?.username || '-',
        subject: input.subject,
        type: input.type,
        prompt: input.prompt,
        imageData: input.imageData || null,
        options: input.type === 'pg' && input.options ? input.options : [],
        correctAnswer: input.correctAnswer,
        points: pts,
        difficulty: input.difficulty as 'mudah' | 'sedang' | 'sulit',
        createdAt: now,
        updatedAt: now,
      };
    });
  });
}

export function updateQuestion(
  teacherId: number,
  questionId: number,
  input: {
    subject: string;
    type: 'pg' | 'isian' | 'benar_salah' | 'uraian';
    prompt: string;
    imageData?: string | null;
    options?: QuestionOption[];
    correctAnswer: string;
    points: number;
    difficulty: string;
  },
  isSuperAdmin = false
) {
  const db = getDb();
  const now = new Date().toISOString();
  const optionsJson =
    input.type === 'pg' && input.options ? JSON.stringify(input.options) : null;

  const sql = isSuperAdmin
    ? `UPDATE questions
       SET subject = ?, type = ?, prompt = ?, image_data = ?, options_json = ?,
           correct_answer = ?, points = ?, difficulty = ?, updated_at = ?
       WHERE id = ?`
    : `UPDATE questions
       SET subject = ?, type = ?, prompt = ?, image_data = ?, options_json = ?,
           correct_answer = ?, points = ?, difficulty = ?, updated_at = ?
       WHERE id = ? AND teacher_id = ?`;

  const params = [
    input.subject,
    input.type,
    input.prompt,
    input.imageData || null,
    optionsJson,
    input.correctAnswer,
    round2(input.points),
    input.difficulty,
    now,
    questionId,
  ];
  if (!isSuperAdmin) params.push(teacherId);

  const info = db.prepare(sql).run(...params);
  if (info.changes === 0) {
    throw new Error('Soal tidak ditemukan atau Anda tidak memiliki akses.');
  }

  invalidateExamAndMediaCaches();

  const row = db
    .prepare(
      `SELECT q.*, u.name AS teacher_name, u.username AS teacher_username
       FROM questions q LEFT JOIN users u ON u.id = q.teacher_id WHERE q.id = ?`
    )
    .get(questionId);
  return mapQuestionRow(row);
}

export function deleteQuestion(
  teacherId: number,
  questionId: number,
  isSuperAdmin = false
) {
  const db = getDb();
  if (isSuperAdmin) {
    db.prepare('DELETE FROM questions WHERE id = ?').run(questionId);
  } else {
    db.prepare('DELETE FROM questions WHERE id = ? AND teacher_id = ?').run(
      questionId,
      teacherId
    );
  }
  invalidateExamAndMediaCaches();
}

export function listTeacherExams(teacherId: number, isSuperAdmin = false) {
  const db = getDb();
  const sql = isSuperAdmin
    ? `SELECT e.*, u.name AS teacher_name, u.username AS teacher_username
       FROM exams e LEFT JOIN users u ON u.id = e.teacher_id
       ORDER BY e.id DESC`
    : `SELECT e.*, u.name AS teacher_name, u.username AS teacher_username
       FROM exams e LEFT JOIN users u ON u.id = e.teacher_id
       WHERE e.teacher_id = ?
       ORDER BY e.id DESC`;

  const examRows = (isSuperAdmin
    ? db.prepare(sql).all()
    : db.prepare(sql).all(teacherId)) as any[];

  if (examRows.length === 0) return [];

  const examIds = examRows.map((r) => Number(r.id));
  const placeholders = examIds.map(() => '?').join(',');

  const linkRows = db
    .prepare(
      `SELECT exam_id, question_id FROM exam_questions WHERE exam_id IN (${placeholders}) ORDER BY order_index ASC`
    )
    .all(...examIds) as Array<{ exam_id: number; question_id: number }>;

  const linksByExam = new Map<number, number[]>();
  for (const l of linkRows) {
    const eId = Number(l.exam_id);
    let arr = linksByExam.get(eId);
    if (!arr) {
      arr = [];
      linksByExam.set(eId, arr);
    }
    arr.push(Number(l.question_id));
  }

  const sessCounts = db
    .prepare(
      `SELECT exam_id, status, COUNT(*) AS cnt FROM exam_sessions WHERE exam_id IN (${placeholders}) GROUP BY exam_id, status`
    )
    .all(...examIds) as Array<{ exam_id: number; status: string; cnt: number }>;

  const statsByExam = new Map<
    number,
    { total: number; inProgress: number; suspended: number; completed: number }
  >();
  for (const s of sessCounts) {
    const eId = Number(s.exam_id);
    const cnt = Number(s.cnt) || 0;
    let st = statsByExam.get(eId);
    if (!st) {
      st = { total: 0, inProgress: 0, suspended: 0, completed: 0 };
      statsByExam.set(eId, st);
    }
    st.total += cnt;
    if (s.status === 'in_progress') st.inProgress += cnt;
    else if (s.status === 'suspended') st.suspended += cnt;
    else if (s.status === 'submitted' || s.status === 'timed_out') st.completed += cnt;
  }

  return examRows.map((row) => {
    const mapped = mapExamRow(row);
    return {
      ...mapped,
      questionIds: linksByExam.get(mapped.id) || [],
      sessionStats: statsByExam.get(mapped.id) || {
        total: 0,
        inProgress: 0,
        suspended: 0,
        completed: 0,
      },
    };
  });
}

export function createExam(
  teacherId: number,
  input: {
    title: string;
    subject: string;
    examCode: string;
    description: string;
    durationMinutes: number;
    startTime: Date;
    endTime: Date;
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
    questionIds: number[];
  }
) {
  const db = getDb();
  const existingCode = db
    .prepare('SELECT id FROM exams WHERE exam_code = ?')
    .get(input.examCode);
  if (existingCode) {
    throw new Error('Kode ujian sudah digunakan. Gunakan kode unik lain.');
  }

  const cleanTargetClasses = Array.from(
    new Set(input.targetClasses.map((c) => c.trim()).filter(Boolean))
  );
  const now = new Date().toISOString();

  return runInTransaction(() => {
    const info = db
      .prepare(
        `INSERT INTO exams (
          teacher_id, title, subject, exam_code, description, duration_minutes,
          start_time, end_time, question_count, kkm, shuffle_questions, shuffle_options,
          allow_student_view_result, is_published, require_fullscreen, detect_tab_switch,
          detect_window_blur, block_copy_paste, max_violations, violation_action,
          proctor_pin, target_classes_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        teacherId,
        input.title,
        input.subject,
        input.examCode,
        input.description,
        input.durationMinutes,
        input.startTime.toISOString(),
        input.endTime.toISOString(),
        input.questionCount,
        input.kkm,
        input.shuffleQuestions ? 1 : 0,
        input.shuffleOptions ? 1 : 0,
        input.allowStudentViewResult ? 1 : 0,
        input.isPublished ? 1 : 0,
        input.requireFullscreen ? 1 : 0,
        input.detectTabSwitch ? 1 : 0,
        input.detectWindowBlur ? 1 : 0,
        input.blockCopyPaste ? 1 : 0,
        input.maxViolations,
        input.violationAction,
        input.proctorPin,
        JSON.stringify(cleanTargetClasses),
        now
      );

    const examId = Number(info.lastInsertRowid);
    if (input.questionIds.length > 0) {
      const linkStmt = db.prepare(
        'INSERT INTO exam_questions (exam_id, question_id, order_index) VALUES (?, ?, ?)'
      );
      input.questionIds.forEach((qId, idx) => {
        linkStmt.run(examId, qId, idx);
      });
    }

    const row = db
      .prepare(
        `SELECT e.*, u.name AS teacher_name, u.username AS teacher_username
         FROM exams e LEFT JOIN users u ON u.id = e.teacher_id WHERE e.id = ?`
      )
      .get(examId);

    invalidatePortalInfoCache();
    invalidateExamAndMediaCaches();

    return {
      ...mapExamRow(row),
      questionIds: input.questionIds,
    };
  });
}

export function updateExam(
  teacherId: number,
  examId: number,
  input: {
    title: string;
    subject: string;
    examCode: string;
    description: string;
    durationMinutes: number;
    startTime: Date;
    endTime: Date;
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
    questionIds: number[];
  },
  isSuperAdmin = false
) {
  const db = getDb();
  const existingCode = db
    .prepare('SELECT id FROM exams WHERE exam_code = ?')
    .get(input.examCode) as { id: number } | undefined;
  if (existingCode && Number(existingCode.id) !== examId) {
    throw new Error('Kode ujian sudah digunakan oleh ujian lain.');
  }

  const cleanTargetClasses = Array.from(
    new Set(input.targetClasses.map((c) => c.trim()).filter(Boolean))
  );

  return runInTransaction(() => {
    const sql = isSuperAdmin
      ? `UPDATE exams SET
           title = ?, subject = ?, exam_code = ?, description = ?, duration_minutes = ?,
           start_time = ?, end_time = ?, question_count = ?, kkm = ?,
           shuffle_questions = ?, shuffle_options = ?, allow_student_view_result = ?,
           is_published = ?, require_fullscreen = ?, detect_tab_switch = ?,
           detect_window_blur = ?, block_copy_paste = ?, max_violations = ?,
           violation_action = ?, proctor_pin = ?, target_classes_json = ?
         WHERE id = ?`
      : `UPDATE exams SET
           title = ?, subject = ?, exam_code = ?, description = ?, duration_minutes = ?,
           start_time = ?, end_time = ?, question_count = ?, kkm = ?,
           shuffle_questions = ?, shuffle_options = ?, allow_student_view_result = ?,
           is_published = ?, require_fullscreen = ?, detect_tab_switch = ?,
           detect_window_blur = ?, block_copy_paste = ?, max_violations = ?,
           violation_action = ?, proctor_pin = ?, target_classes_json = ?
         WHERE id = ? AND teacher_id = ?`;

    const params: any[] = [
      input.title,
      input.subject,
      input.examCode,
      input.description,
      input.durationMinutes,
      input.startTime.toISOString(),
      input.endTime.toISOString(),
      input.questionCount,
      input.kkm,
      input.shuffleQuestions ? 1 : 0,
      input.shuffleOptions ? 1 : 0,
      input.allowStudentViewResult ? 1 : 0,
      input.isPublished ? 1 : 0,
      input.requireFullscreen ? 1 : 0,
      input.detectTabSwitch ? 1 : 0,
      input.detectWindowBlur ? 1 : 0,
      input.blockCopyPaste ? 1 : 0,
      input.maxViolations,
      input.violationAction,
      input.proctorPin,
      JSON.stringify(cleanTargetClasses),
      examId,
    ];
    if (!isSuperAdmin) params.push(teacherId);

    const info = db.prepare(sql).run(...params);
    if (info.changes === 0) {
      throw new Error('Ujian tidak ditemukan atau Anda tidak memiliki akses.');
    }

    db.prepare('DELETE FROM exam_questions WHERE exam_id = ?').run(examId);
    if (input.questionIds.length > 0) {
      const linkStmt = db.prepare(
        'INSERT INTO exam_questions (exam_id, question_id, order_index) VALUES (?, ?, ?)'
      );
      input.questionIds.forEach((qId, idx) => {
        linkStmt.run(examId, qId, idx);
      });
    }

    const row = db
      .prepare(
        `SELECT e.*, u.name AS teacher_name, u.username AS teacher_username
         FROM exams e LEFT JOIN users u ON u.id = e.teacher_id WHERE e.id = ?`
      )
      .get(examId);

    invalidatePortalInfoCache();
    invalidateExamAndMediaCaches();

    return {
      ...mapExamRow(row),
      questionIds: input.questionIds,
    };
  });
}

export function deleteExam(
  teacherId: number,
  examId: number,
  isSuperAdmin = false
) {
  const db = getDb();
  if (isSuperAdmin) {
    db.prepare('DELETE FROM exams WHERE id = ?').run(examId);
  } else {
    db.prepare('DELETE FROM exams WHERE id = ? AND teacher_id = ?').run(
      examId,
      teacherId
    );
  }
  invalidatePortalInfoCache();
  invalidateExamAndMediaCaches();
}

export function finalizeAndGradeSession(
  sessionId: number,
  finalStatus: 'submitted' | 'timed_out'
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(sessionId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  const questionOrder: number[] = JSON.parse(session.question_order_json || '[]');
  const qMap = new Map<number, any>();
  if (questionOrder.length > 0) {
    const placeholders = questionOrder.map(() => '?').join(',');
    const qRows = db
      .prepare(`SELECT * FROM questions WHERE id IN (${placeholders})`)
      .all(...questionOrder) as any[];
    qRows.forEach((q) => qMap.set(Number(q.id), q));
  }

  const answers = db
    .prepare('SELECT * FROM student_answers WHERE session_id = ?')
    .all(session.id) as any[];
  const answerMap = new Map(answers.map((a) => [Number(a.question_id), a]));

  let totalAutoPoints = 0;
  let totalEssayPoints = 0;
  let maxPossibleScore = 0;
  let hasEssay = false;
  const now = new Date().toISOString();

  runInTransaction(() => {
    for (const qId of questionOrder) {
      const q = qMap.get(qId);
      if (!q) continue;
      const qPoints = round2(Number(q.points) || 0);
      maxPossibleScore = round2(maxPossibleScore + qPoints);

      const ans = answerMap.get(qId);
      const rawAns = String(ans?.answer_text || '').trim();

      if (q.type === 'uraian') {
        hasEssay = true;
        totalEssayPoints = round2(
          totalEssayPoints + (Number(ans?.manual_points) || 0)
        );
        continue;
      }

      let isCorrect = false;
      if (q.type === 'pg' || q.type === 'benar_salah') {
        isCorrect =
          rawAns.length > 0 &&
          rawAns.toUpperCase() === String(q.correct_answer).trim().toUpperCase();
      } else if (q.type === 'isian') {
        const accepted = String(q.correct_answer)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        isCorrect = rawAns.length > 0 && accepted.includes(rawAns.toLowerCase());
      }

      const pts = isCorrect ? qPoints : 0;
      totalAutoPoints = round2(totalAutoPoints + pts);

      if (ans) {
        db.prepare(
          'UPDATE student_answers SET auto_points = ?, is_correct = ? WHERE id = ?'
        ).run(pts, isCorrect ? 1 : 0, ans.id);
      } else {
        db.prepare(
          `INSERT INTO student_answers (session_id, question_id, answer_text, is_flagged, auto_points, manual_points, is_correct, updated_at)
           VALUES (?, ?, '', 0, 0, 0, 0, ?)`
        ).run(session.id, qId, now);
      }
    }

    const autoScorePct =
      maxPossibleScore > 0
        ? Math.min(100, round2((totalAutoPoints / maxPossibleScore) * 100))
        : 0;
    const essayScorePct =
      maxPossibleScore > 0
        ? Math.min(100, round2((totalEssayPoints / maxPossibleScore) * 100))
        : 0;
    const finalScorePct =
      maxPossibleScore > 0
        ? Math.min(
            100,
            round2(((totalAutoPoints + totalEssayPoints) / maxPossibleScore) * 100)
          )
        : 0;

    const essayGraded = hasEssay ? (session.essay_graded ? 1 : 0) : 1;

    db.prepare(
      `UPDATE exam_sessions
       SET status = ?, submitted_at = COALESCE(submitted_at, ?), last_saved_at = ?,
           auto_score = ?, essay_score = ?, max_possible_score = ?, final_score = ?, essay_graded = ?
       WHERE id = ?`
    ).run(
      finalStatus,
      now,
      now,
      autoScorePct,
      essayScorePct,
      maxPossibleScore,
      finalScorePct,
      essayGraded,
      session.id
    );
  });

  invalidatePortalInfoCache();

  return db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(session.id) as any;
}

export function lookupExamByCodeForStudent(
  examCode: string,
  studentId: number,
  actorRole: 'super_admin' | 'guru' | 'siswa' = 'siswa'
) {
  const db = getDb();
  const examRow = db
    .prepare('SELECT * FROM exams WHERE exam_code = ?')
    .get(examCode) as any;

  if (!examRow || !examRow.is_published) {
    throw new Error(
      'Kode ujian tidak ditemukan atau belum dipublikasikan oleh guru.'
    );
  }

  const exam = mapExamRow(examRow);
  if (exam.targetClasses.length > 0 && actorRole === 'siswa') {
    const stu = db
      .prepare('SELECT class_name FROM users WHERE id = ?')
      .get(studentId) as { class_name?: string } | undefined;
    if (!isStudentClassEligible(stu?.class_name, exam.targetClasses)) {
      throw new Error(
        `Ujian ini khusus untuk kelas: ${exam.targetClasses.join(', ')}. Kelas Anda (${
          stu?.class_name || 'Belum diatur'
        }) tidak terdaftar untuk mengikuti ujian ini.`
      );
    }
  }

  const linkedCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exam_questions WHERE exam_id = ?')
    .get(exam.id) as { cnt: number };
  const linkedCount = Number(linkedCountRow?.cnt) || 0;

  let existingSession = db
    .prepare(
      'SELECT * FROM exam_sessions WHERE exam_id = ? AND student_id = ? ORDER BY id DESC LIMIT 1'
    )
    .get(exam.id, studentId) as any;

  const now = new Date();
  if (
    existingSession &&
    existingSession.status === 'in_progress' &&
    now >= new Date(existingSession.server_end_time)
  ) {
    existingSession = finalizeAndGradeSession(existingSession.id, 'timed_out');
  }

  let availability: 'before_schedule' | 'after_schedule' | 'open' = 'open';
  if (now < new Date(exam.startTime)) availability = 'before_schedule';
  else if (now > new Date(exam.endTime)) availability = 'after_schedule';

  const effectiveCount =
    linkedCount > 0 ? Math.min(exam.questionCount, linkedCount) : exam.questionCount;

  return {
    exam: {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      examCode: exam.examCode,
      description: exam.description,
      durationMinutes: exam.durationMinutes,
      startTime: exam.startTime,
      endTime: exam.endTime,
      questionCount: effectiveCount,
      kkm: exam.kkm,
      allowStudentViewResult: exam.allowStudentViewResult,
      requireFullscreen: exam.requireFullscreen,
      detectTabSwitch: exam.detectTabSwitch,
      detectWindowBlur: exam.detectWindowBlur,
      blockCopyPaste: exam.blockCopyPaste,
      maxViolations: exam.maxViolations,
      violationAction: exam.violationAction,
      targetClasses: exam.targetClasses,
    },
    availability,
    serverNow: now.toISOString(),
    existingSession: existingSession
      ? {
          id: Number(existingSession.id),
          status: existingSession.status,
          startedAt: String(existingSession.started_at),
          serverEndTime: String(existingSession.server_end_time),
          submittedAt: existingSession.submitted_at
            ? String(existingSession.submitted_at)
            : null,
          violationCount: Number(existingSession.violation_count) || 0,
          finalScore: exam.allowStudentViewResult
            ? round2(Number(existingSession.final_score) || 0)
            : null,
          essayGraded: Boolean(existingSession.essay_graded),
        }
      : null,
  };
}

export function startOrResumeStudentSession(
  examId: number,
  studentId: number,
  actorRole: 'super_admin' | 'guru' | 'siswa' = 'siswa'
) {
  const db = getDb();
  const examRow = db.prepare('SELECT * FROM exams WHERE id = ?').get(examId) as any;
  if (!examRow || !examRow.is_published) {
    throw new Error('Ujian tidak tersedia.');
  }
  const exam = mapExamRow(examRow);

  if (exam.targetClasses.length > 0 && actorRole === 'siswa') {
    const stu = db
      .prepare('SELECT class_name FROM users WHERE id = ?')
      .get(studentId) as { class_name?: string } | undefined;
    if (!isStudentClassEligible(stu?.class_name, exam.targetClasses)) {
      throw new Error(
        `Ujian ini khusus untuk kelas: ${exam.targetClasses.join(', ')}. Kelas Anda (${
          stu?.class_name || 'Belum diatur'
        }) tidak diizinkan mengakses ujian ini.`
      );
    }
  }

  const now = new Date();
  if (now < new Date(exam.startTime)) {
    throw new Error('Ujian belum dapat dibuka sebelum jadwal dimulai.');
  }

  let session = db
    .prepare(
      'SELECT * FROM exam_sessions WHERE exam_id = ? AND student_id = ? ORDER BY id DESC LIMIT 1'
    )
    .get(exam.id, studentId) as any;

  if (!session) {
    if (now > new Date(exam.endTime)) {
      throw new Error('Jadwal ujian telah berakhir.');
    }

    const links = db
      .prepare(
        'SELECT question_id FROM exam_questions WHERE exam_id = ? ORDER BY order_index ASC'
      )
      .all(exam.id) as Array<{ question_id: number }>;

    let candidateIds = links.map((l) => Number(l.question_id));
    if (candidateIds.length === 0) {
      const fallbackQs = db
        .prepare('SELECT id FROM questions WHERE teacher_id = ?')
        .all(exam.teacherId) as Array<{ id: number }>;
      candidateIds = fallbackQs.map((q) => Number(q.id));
    }

    if (candidateIds.length === 0) {
      throw new Error('Ujian belum memiliki butir soal. Hubungi guru pengampu.');
    }

    if (exam.shuffleQuestions) {
      candidateIds = shuffleArray(candidateIds);
    }
    const selectedIds = candidateIds.slice(0, Math.max(1, exam.questionCount));

    const placeholders = selectedIds.map(() => '?').join(',');
    const selectedQs = db
      .prepare(`SELECT id, points FROM questions WHERE id IN (${placeholders})`)
      .all(...selectedIds) as Array<{ id: number; points: number }>;

    const maxPossibleScore = round2(
      selectedQs.reduce((sum, q) => sum + (Number(q.points) || 0), 0)
    );
    const durationEnd = new Date(
      now.getTime() + exam.durationMinutes * 60 * 1000
    );
    const examEnd = new Date(exam.endTime);
    const serverEndTime = durationEnd < examEnd ? durationEnd : examEnd;
    const nowIso = now.toISOString();

    const info = db
      .prepare(
        `INSERT INTO exam_sessions (
          exam_id, student_id, status, question_order_json, started_at,
          server_end_time, last_saved_at, max_possible_score
        ) VALUES (?, ?, 'in_progress', ?, ?, ?, ?, ?)`
      )
      .run(
        exam.id,
        studentId,
        JSON.stringify(selectedIds),
        nowIso,
        serverEndTime.toISOString(),
        nowIso,
        maxPossibleScore
      );

    session = db
      .prepare('SELECT * FROM exam_sessions WHERE id = ?')
      .get(Number(info.lastInsertRowid));
  } else if (
    session.status === 'in_progress' &&
    now >= new Date(session.server_end_time)
  ) {
    session = finalizeAndGradeSession(Number(session.id), 'timed_out');
  }

  const questionOrder: number[] = JSON.parse(session.question_order_json || '[]');
  const nowMs = Date.now();
  let cachedExamQuestions = examQuestionsCache.get(exam.id);
  let baseQuestionMap: Map<
    number,
    {
      id: number;
      subject: string;
      type: string;
      prompt: string;
      imageData: string | null;
      points: number;
      options: QuestionOption[];
    }
  >;

  if (cachedExamQuestions && cachedExamQuestions.expiresAt > nowMs) {
    baseQuestionMap = new Map(
      cachedExamQuestions.questions.map((q) => [q.id, q])
    );
  } else {
    const qMap = new Map<number, any>();
    const linkedIds = (
      db
        .prepare('SELECT question_id FROM exam_questions WHERE exam_id = ?')
        .all(exam.id) as Array<{ question_id: number }>
    ).map((r) => Number(r.question_id));

    const fetchIds = Array.from(new Set([...linkedIds, ...questionOrder]));
    if (fetchIds.length > 0) {
      const placeholders = fetchIds.map(() => '?').join(',');
      const qRows = db
        .prepare(
          `SELECT id, subject, type, prompt, image_data, options_json, points, updated_at
           FROM questions WHERE id IN (${placeholders})`
        )
        .all(...fetchIds) as any[];
      qRows.forEach((q) => qMap.set(Number(q.id), q));
    }

    const formattedList = Array.from(qMap.values()).map((q) => {
      const qId = Number(q.id);
      const version = String(q.updated_at || '');
      const options = parseOptions(q.options_json).map((opt) => ({
        key: opt.key,
        text: opt.text,
        ...(opt.imageData
          ? {
              imageData:
                toStudentMediaUrl(qId, opt.imageData, version, opt.key) ||
                undefined,
            }
          : {}),
      }));
      return {
        id: qId,
        subject: String(q.subject),
        type: String(q.type),
        prompt: String(q.prompt),
        imageData: toStudentMediaUrl(qId, q.image_data, version),
        points: round2(Number(q.points) || 10),
        options,
      };
    });

    examQuestionsCache.set(exam.id, {
      expiresAt: nowMs + EXAM_QUESTIONS_CACHE_TTL_MS,
      questions: formattedList,
    });
    baseQuestionMap = new Map(formattedList.map((q) => [q.id, q]));
  }

  // Fill any missing question IDs (e.g. from teacher fallback pool) if not in cache
  const missingIds = questionOrder.filter((id) => !baseQuestionMap.has(id));
  if (missingIds.length > 0) {
    const placeholders = missingIds.map(() => '?').join(',');
    const extraRows = db
      .prepare(
        `SELECT id, subject, type, prompt, image_data, options_json, points, updated_at
         FROM questions WHERE id IN (${placeholders})`
      )
      .all(...missingIds) as any[];
    for (const q of extraRows) {
      const qId = Number(q.id);
      const version = String(q.updated_at || '');
      const options = parseOptions(q.options_json).map((opt) => ({
        key: opt.key,
        text: opt.text,
        ...(opt.imageData
          ? {
              imageData:
                toStudentMediaUrl(qId, opt.imageData, version, opt.key) ||
                undefined,
            }
          : {}),
      }));
      baseQuestionMap.set(qId, {
        id: qId,
        subject: String(q.subject),
        type: String(q.type),
        prompt: String(q.prompt),
        imageData: toStudentMediaUrl(qId, q.image_data, version),
        points: round2(Number(q.points) || 10),
        options,
      });
    }
  }

  const orderedQuestions = questionOrder
    .map((id) => baseQuestionMap.get(id))
    .filter((q): q is NonNullable<typeof q> => Boolean(q))
    .map((q) => ({
      id: q.id,
      subject: q.subject,
      type: q.type,
      prompt: q.prompt,
      imageData: q.imageData,
      points: q.points,
      options:
        exam.shuffleOptions && q.options.length > 0
          ? shuffleArray(q.options)
          : q.options,
    }));

  const savedAnswers = db
    .prepare('SELECT * FROM student_answers WHERE session_id = ?')
    .all(session.id) as any[];

  return {
    session: {
      id: Number(session.id),
      examId: Number(session.exam_id),
      status: session.status,
      startedAt: String(session.started_at),
      serverEndTime: String(session.server_end_time),
      submittedAt: session.submitted_at ? String(session.submitted_at) : null,
      lastSavedAt: String(session.last_saved_at),
      violationCount: Number(session.violation_count) || 0,
      finalScore: exam.allowStudentViewResult
        ? round2(Number(session.final_score) || 0)
        : null,
      essayGraded: Boolean(session.essay_graded),
    },
    examConfig: {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      examCode: exam.examCode,
      kkm: exam.kkm,
      allowStudentViewResult: exam.allowStudentViewResult,
      requireFullscreen: exam.requireFullscreen,
      detectTabSwitch: exam.detectTabSwitch,
      detectWindowBlur: exam.detectWindowBlur,
      blockCopyPaste: exam.blockCopyPaste,
      maxViolations: exam.maxViolations,
      violationAction: exam.violationAction,
    },
    questions: orderedQuestions,
    answers: savedAnswers.map((a) => ({
      questionId: Number(a.question_id),
      answerText: String(a.answer_text || ''),
      isFlagged: Boolean(a.is_flagged),
      updatedAt: String(a.updated_at),
    })),
    serverNow: now.toISOString(),
  };
}

function upsertAnswersBatch(
  sessionId: number,
  items: Array<{ questionId: number; answerText: string; isFlagged: boolean }>,
  nowIso: string
) {
  if (items.length === 0) return;
  const db = getDb();
  const existing = db
    .prepare(
      'SELECT id, question_id, answer_text, is_flagged FROM student_answers WHERE session_id = ?'
    )
    .all(sessionId) as Array<{
    id: number;
    question_id: number;
    answer_text: string;
    is_flagged: number;
  }>;
  const existingMap = new Map(
    existing.map((a) => [
      Number(a.question_id),
      {
        id: Number(a.id),
        answerText: String(a.answer_text || ''),
        isFlagged: Boolean(a.is_flagged),
      },
    ])
  );

  runInTransaction(() => {
    const updateStmt = db.prepare(
      'UPDATE student_answers SET answer_text = ?, is_flagged = ?, updated_at = ? WHERE id = ?'
    );
    const insertStmt = db.prepare(
      `INSERT INTO student_answers (session_id, question_id, answer_text, is_flagged, auto_points, manual_points, is_correct, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, NULL, ?)`
    );

    for (const item of items) {
      const qId = Number(item.questionId);
      if (!Number.isInteger(qId) || qId <= 0) continue;
      const prev = existingMap.get(qId);
      if (prev) {
        if (
          prev.answerText !== item.answerText ||
          prev.isFlagged !== item.isFlagged
        ) {
          updateStmt.run(
            item.answerText,
            item.isFlagged ? 1 : 0,
            nowIso,
            prev.id
          );
          prev.answerText = item.answerText;
          prev.isFlagged = item.isFlagged;
        }
      } else if (item.answerText.length > 0 || item.isFlagged) {
        const info = insertStmt.run(
          sessionId,
          qId,
          item.answerText,
          item.isFlagged ? 1 : 0,
          nowIso
        );
        existingMap.set(qId, {
          id: Number(info.lastInsertRowid),
          answerText: item.answerText,
          isFlagged: item.isFlagged,
        });
      }
    }
  });
}

export function autosaveStudentAnswers(
  sessionId: number,
  studentId: number,
  items: Array<{ questionId: number; answerText: string; isFlagged: boolean }>
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ? AND student_id = ?')
    .get(sessionId, studentId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  const now = new Date();
  const nowIso = now.toISOString();

  if (session.status === 'submitted' || session.status === 'timed_out') {
    return {
      locked: true,
      status: session.status,
      savedAt: String(session.last_saved_at),
      serverNow: nowIso,
    };
  }

  if (now >= new Date(session.server_end_time)) {
    return runInTransaction(() => {
      upsertAnswersBatch(Number(session.id), items, nowIso);
      const finalized = finalizeAndGradeSession(Number(session.id), 'timed_out');
      return {
        locked: true,
        status: finalized.status,
        savedAt: nowIso,
        serverNow: nowIso,
      };
    });
  }

  if (session.status === 'suspended') {
    return {
      locked: true,
      status: 'suspended',
      savedAt: String(session.last_saved_at),
      serverNow: nowIso,
    };
  }

  runInTransaction(() => {
    upsertAnswersBatch(Number(session.id), items, nowIso);
    db.prepare('UPDATE exam_sessions SET last_saved_at = ? WHERE id = ?').run(
      nowIso,
      session.id
    );
  });

  return {
    locked: false,
    status: session.status,
    savedAt: nowIso,
    serverNow: nowIso,
  };
}

export function recordStudentViolation(
  sessionId: number,
  studentId: number,
  input: { violationType: string; description: string }
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ? AND student_id = ?')
    .get(sessionId, studentId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  const exam = db
    .prepare('SELECT * FROM exams WHERE id = ?')
    .get(session.exam_id) as any;
  if (!exam) throw new Error('Data ujian tidak ditemukan.');

  if (session.status === 'submitted' || session.status === 'timed_out') {
    return {
      status: session.status,
      violationCount: Number(session.violation_count) || 0,
      maxViolations: Number(exam.max_violations) || 3,
      actionTaken: 'ignored_finished',
    };
  }

  const nextCount = (Number(session.violation_count) || 0) + 1;
  let nextStatus = session.status;
  let actionTaken: 'warning' | 'suspended' | 'auto_submitted' = 'warning';

  if (nextCount >= Number(exam.max_violations)) {
    if (exam.violation_action === 'auto_submit') {
      nextStatus = 'submitted';
      actionTaken = 'auto_submitted';
    } else {
      nextStatus = 'suspended';
      actionTaken = 'suspended';
    }
  }

  const nowIso = new Date().toISOString();
  runInTransaction(() => {
    db.prepare(
      `INSERT INTO violation_logs (session_id, exam_id, student_id, violation_type, description, action_taken, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      session.id,
      exam.id,
      studentId,
      input.violationType,
      input.description,
      actionTaken,
      nowIso
    );

    if (actionTaken === 'auto_submitted') {
      db.prepare('UPDATE exam_sessions SET violation_count = ? WHERE id = ?').run(
        nextCount,
        session.id
      );
      finalizeAndGradeSession(Number(session.id), 'submitted');
    } else {
      db.prepare(
        'UPDATE exam_sessions SET violation_count = ?, status = ? WHERE id = ?'
      ).run(nextCount, nextStatus, session.id);
    }
  });

  return {
    status: nextStatus,
    violationCount: nextCount,
    maxViolations: Number(exam.max_violations) || 3,
    actionTaken,
  };
}

export function verifyProctorPinAndUnlock(
  sessionId: number,
  studentId: number,
  pin: string
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ? AND student_id = ?')
    .get(sessionId, studentId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  const exam = db
    .prepare('SELECT * FROM exams WHERE id = ?')
    .get(session.exam_id) as any;
  if (!exam) throw new Error('Data ujian tidak ditemukan.');

  const expectedPin = String(exam.proctor_pin || '').trim();
  const providedPin = pin.trim();
  if (
    expectedPin.length !== providedPin.length ||
    !crypto.timingSafeEqual(
      Buffer.from(providedPin, 'utf8'),
      Buffer.from(expectedPin, 'utf8')
    )
  ) {
    throw new Error(
      'PIN verifikasi guru salah. Minta guru pengawas memasukkan PIN yang benar.'
    );
  }

  const now = new Date();
  if (now >= new Date(session.server_end_time)) {
    const finalized = finalizeAndGradeSession(Number(session.id), 'timed_out');
    return {
      unlocked: false,
      status: finalized.status,
      message:
        'Waktu ujian telah habis saat penangguhan. Jawaban tersimpan telah dikirim otomatis.',
    };
  }

  const nowIso = now.toISOString();
  db.prepare("UPDATE exam_sessions SET status = 'in_progress' WHERE id = ?").run(
    session.id
  );
  db.prepare(
    `INSERT INTO violation_logs (session_id, exam_id, student_id, violation_type, description, action_taken, occurred_at)
     VALUES (?, ?, ?, 'proctor_unlock', 'Penangguhan ujian dibuka oleh verifikasi PIN Guru Pengawas.', 'unlocked_by_teacher', ?)`
  ).run(session.id, exam.id, studentId, nowIso);

  return {
    unlocked: true,
    status: 'in_progress',
    message: 'Verifikasi guru berhasil. Siswa dapat melanjutkan ujian.',
  };
}

export function unlockSessionByTeacher(
  teacherId: number,
  sessionId: number,
  isSuperAdmin = false
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(sessionId) as any;
  if (!session) throw new Error('Sesi tidak ditemukan.');

  const exam = (isSuperAdmin
    ? db.prepare('SELECT * FROM exams WHERE id = ?').get(session.exam_id)
    : db
        .prepare('SELECT * FROM exams WHERE id = ? AND teacher_id = ?')
        .get(session.exam_id, teacherId)) as any;
  if (!exam) throw new Error('Anda tidak memiliki akses ke ujian ini.');

  const now = new Date();
  if (now >= new Date(session.server_end_time)) {
    return finalizeAndGradeSession(Number(session.id), 'timed_out');
  }

  const nowIso = now.toISOString();
  db.prepare("UPDATE exam_sessions SET status = 'in_progress' WHERE id = ?").run(
    session.id
  );
  db.prepare(
    `INSERT INTO violation_logs (session_id, exam_id, student_id, violation_type, description, action_taken, occurred_at)
     VALUES (?, ?, ?, 'proctor_unlock', 'Penangguhan dibuka langsung melalui Dashboard Guru.', 'unlocked_by_teacher', ?)`
  ).run(session.id, exam.id, session.student_id, nowIso);

  return db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(session.id) as any;
}

export function submitStudentExam(
  sessionId: number,
  studentId: number,
  finalAnswers?: Array<{ questionId: number; answerText: string; isFlagged: boolean }>
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ? AND student_id = ?')
    .get(sessionId, studentId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  if (finalAnswers && finalAnswers.length > 0 && session.status === 'in_progress') {
    upsertAnswersBatch(Number(session.id), finalAnswers, new Date().toISOString());
  }

  if (session.status === 'submitted' || session.status === 'timed_out') {
    return getStudentSessionResult(Number(session.id), studentId);
  }

  const now = new Date();
  const targetStatus =
    now >= new Date(session.server_end_time) ? 'timed_out' : 'submitted';
  finalizeAndGradeSession(Number(session.id), targetStatus);
  return getStudentSessionResult(Number(session.id), studentId);
}

export function getStudentSessionResult(sessionId: number, studentId: number) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ? AND student_id = ?')
    .get(sessionId, studentId) as any;
  if (!session) throw new Error('Sesi ujian tidak ditemukan.');

  const examRow = db
    .prepare('SELECT * FROM exams WHERE id = ?')
    .get(session.exam_id) as any;
  if (!examRow) throw new Error('Data ujian tidak ditemukan.');
  const exam = mapExamRow(examRow);

  const answers = db
    .prepare('SELECT answer_text FROM student_answers WHERE session_id = ?')
    .all(session.id) as Array<{ answer_text: string }>;

  const questionOrder: number[] = JSON.parse(session.question_order_json || '[]');
  const answeredCount = answers.filter(
    (a) => String(a.answer_text || '').trim().length > 0
  ).length;
  const finalScore = round2(Number(session.final_score) || 0);

  return {
    session: {
      id: Number(session.id),
      status: session.status,
      startedAt: String(session.started_at),
      submittedAt: session.submitted_at ? String(session.submitted_at) : null,
      violationCount: Number(session.violation_count) || 0,
      totalQuestions: questionOrder.length,
      answeredCount,
      allowStudentViewResult: exam.allowStudentViewResult,
      finalScore: exam.allowStudentViewResult ? finalScore : null,
      autoScore: exam.allowStudentViewResult
        ? round2(Number(session.auto_score) || 0)
        : null,
      essayScore: exam.allowStudentViewResult
        ? round2(Number(session.essay_score) || 0)
        : null,
      maxPossibleScore: exam.allowStudentViewResult
        ? round2(Number(session.max_possible_score) || 100)
        : null,
      kkm: exam.kkm,
      passedKkm: exam.allowStudentViewResult ? finalScore >= exam.kkm : null,
      essayGraded: Boolean(session.essay_graded),
      teacherNotes: exam.allowStudentViewResult
        ? String(session.teacher_notes || '')
        : '',
    },
    exam: {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      examCode: exam.examCode,
    },
  };
}

export function getStudentHistory(studentId: number) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT s.*, e.title AS exam_title, e.subject AS exam_subject, e.exam_code AS exam_code,
              e.allow_student_view_result AS allow_view, e.kkm AS exam_kkm
       FROM exam_sessions s
       JOIN exams e ON e.id = s.exam_id
       WHERE s.student_id = ?
       ORDER BY s.id DESC`
    )
    .all(studentId) as any[];

  return rows.map((s) => {
    const allowView = Boolean(s.allow_view);
    return {
      id: Number(s.id),
      examId: Number(s.exam_id),
      examTitle: String(s.exam_title || 'Ujian'),
      subject: String(s.exam_subject || '-'),
      examCode: String(s.exam_code || '-'),
      status: s.status,
      startedAt: String(s.started_at),
      submittedAt: s.submitted_at ? String(s.submitted_at) : null,
      violationCount: Number(s.violation_count) || 0,
      allowStudentViewResult: allowView,
      finalScore: allowView ? round2(Number(s.final_score) || 0) : null,
      kkm: Number(s.exam_kkm) || 75,
    };
  });
}

export function getTeacherDashboardData(teacherId: number, isSuperAdmin = false) {
  const db = getDb();
  const teacherExams = listTeacherExams(teacherId, isSuperAdmin);
  const teacherQuestions = listTeacherQuestions(teacherId, isSuperAdmin);

  const studentCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'siswa'")
    .get() as { cnt: number };

  const examIds = teacherExams.map((e) => e.id);
  let sessions: any[] = [];
  let violations: any[] = [];

  if (examIds.length > 0) {
    const placeholders = examIds.map(() => '?').join(',');
    sessions = db
      .prepare(
        `SELECT * FROM exam_sessions WHERE exam_id IN (${placeholders}) ORDER BY id DESC`
      )
      .all(...examIds) as any[];

    violations = db
      .prepare(
        `SELECT v.*, u.name AS student_name, u.username AS student_username, u.class_name AS student_class,
                e.title AS exam_title, e.exam_code AS exam_code
         FROM violation_logs v
         JOIN users u ON u.id = v.student_id
         JOIN exams e ON e.id = v.exam_id
         WHERE v.exam_id IN (${placeholders})
         ORDER BY v.id DESC`
      )
      .all(...examIds) as any[];
  }

  const completedSessions = sessions.filter(
    (s) => s.status === 'submitted' || s.status === 'timed_out'
  );
  const avgScore =
    completedSessions.length > 0
      ? round2(
          completedSessions.reduce(
            (acc, s) => acc + (Number(s.final_score) || 0),
            0
          ) / completedSessions.length
        )
      : 0;

  const examMap = new Map(teacherExams.map((e) => [e.id, e]));
  const passedCount = completedSessions.filter((s) => {
    const ex = examMap.get(Number(s.exam_id));
    return ex ? Number(s.final_score) >= ex.kkm : false;
  }).length;

  return {
    stats: {
      totalExams: teacherExams.length,
      totalQuestions: teacherQuestions.length,
      totalStudents: Number(studentCountRow?.cnt) || 0,
      totalSessions: sessions.length,
      activeOrSuspended: sessions.filter(
        (s) => s.status === 'in_progress' || s.status === 'suspended'
      ).length,
      completedCount: completedSessions.length,
      averageScore: avgScore,
      passRate:
        completedSessions.length > 0
          ? Math.round((passedCount / completedSessions.length) * 100)
          : 0,
      totalViolations: violations.filter(
        (v) => v.violation_type !== 'proctor_unlock'
      ).length,
    },
    recentExams: teacherExams.slice(0, 5),
    recentViolations: violations.slice(0, 8).map((v) => ({
      id: Number(v.id),
      sessionId: Number(v.session_id),
      examId: Number(v.exam_id),
      studentId: Number(v.student_id),
      violationType: String(v.violation_type),
      description: String(v.description),
      actionTaken: String(v.action_taken),
      occurredAt: String(v.occurred_at),
      studentName: String(v.student_name || 'Siswa'),
      studentUsername: String(v.student_username || '-'),
      studentClass: String(v.student_class || '-'),
      examTitle: String(v.exam_title || 'Ujian'),
      examCode: String(v.exam_code || '-'),
    })),
  };
}

export function getTeacherResults(
  teacherId: number,
  examIdFilter?: number,
  isSuperAdmin = false
) {
  const db = getDb();
  const teacherExams = listTeacherExams(teacherId, isSuperAdmin);
  const examIds = teacherExams
    .filter((e) => !examIdFilter || e.id === examIdFilter)
    .map((e) => e.id);

  if (examIds.length === 0) {
    return { exams: teacherExams, sessions: [] };
  }

  const placeholders = examIds.map(() => '?').join(',');
  const sessions = db
    .prepare(
      `SELECT s.*, u.name AS student_name, u.username AS student_username, u.class_name AS student_class
       FROM exam_sessions s
       JOIN users u ON u.id = s.student_id
       WHERE s.exam_id IN (${placeholders})
       ORDER BY s.id DESC`
    )
    .all(...examIds) as any[];

  const examMap = new Map(teacherExams.map((e) => [e.id, e]));
  const nowMs = Date.now();

  const enriched = sessions.map((s) => {
    const exam = examMap.get(Number(s.exam_id));
    const startMs = new Date(s.started_at).getTime() || nowMs;
    const endMs = s.submitted_at ? new Date(s.submitted_at).getTime() : nowMs;
    const durationSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
    const finalScore = round2(Number(s.final_score) || 0);
    const kkm = exam?.kkm ?? 75;

    return {
      id: Number(s.id),
      examId: Number(s.exam_id),
      studentId: Number(s.student_id),
      status: s.status,
      startedAt: String(s.started_at),
      serverEndTime: String(s.server_end_time),
      submittedAt: s.submitted_at ? String(s.submitted_at) : null,
      violationCount: Number(s.violation_count) || 0,
      autoScore: round2(Number(s.auto_score) || 0),
      essayScore: round2(Number(s.essay_score) || 0),
      maxPossibleScore: round2(Number(s.max_possible_score) || 100),
      finalScore,
      essayGraded: Boolean(s.essay_graded),
      teacherNotes: String(s.teacher_notes || ''),
      durationSeconds,
      studentName: String(s.student_name || 'Siswa'),
      studentUsername: String(s.student_username || '-'),
      studentClass: String(s.student_class || '-'),
      examTitle: exam?.title || 'Ujian',
      examCode: exam?.examCode || '-',
      kkm,
      passedKkm: finalScore >= kkm,
    };
  });

  return {
    exams: teacherExams,
    sessions: enriched,
  };
}

export function getTeacherSessionDetail(
  teacherId: number,
  sessionId: number,
  isSuperAdmin = false
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(sessionId) as any;
  if (!session) throw new Error('Sesi tidak ditemukan.');

  const examRow = (isSuperAdmin
    ? db.prepare('SELECT * FROM exams WHERE id = ?').get(session.exam_id)
    : db
        .prepare('SELECT * FROM exams WHERE id = ? AND teacher_id = ?')
        .get(session.exam_id, teacherId)) as any;
  if (!examRow) throw new Error('Anda tidak memiliki akses ke sesi ini.');

  const student = db
    .prepare('SELECT id, name, username, class_name FROM users WHERE id = ?')
    .get(session.student_id) as any;

  const qOrder: number[] = JSON.parse(session.question_order_json || '[]');
  const qMap = new Map<number, any>();
  if (qOrder.length > 0) {
    const placeholders = qOrder.map(() => '?').join(',');
    const qRows = db
      .prepare(`SELECT * FROM questions WHERE id IN (${placeholders})`)
      .all(...qOrder) as any[];
    qRows.forEach((q) => qMap.set(Number(q.id), q));
  }

  const ansRows = db
    .prepare('SELECT * FROM student_answers WHERE session_id = ?')
    .all(session.id) as any[];
  const ansMap = new Map(ansRows.map((a) => [Number(a.question_id), a]));

  const logs = db
    .prepare('SELECT * FROM violation_logs WHERE session_id = ? ORDER BY id DESC')
    .all(session.id) as any[];

  const items = qOrder
    .map((qId) => qMap.get(qId))
    .filter(Boolean)
    .map((q) => {
      const a = ansMap.get(Number(q.id));
      return {
        questionId: Number(q.id),
        type: String(q.type),
        prompt: String(q.prompt),
        imageData: q.image_data ? String(q.image_data) : null,
        options: parseOptions(q.options_json),
        correctAnswer: String(q.correct_answer),
        maxPoints: round2(Number(q.points) || 10),
        studentAnswer: a ? String(a.answer_text || '') : '',
        isFlagged: a ? Boolean(a.is_flagged) : false,
        autoPoints: a ? round2(Number(a.auto_points) || 0) : 0,
        manualPoints: a ? round2(Number(a.manual_points) || 0) : 0,
        isCorrect: a?.is_correct === null || a?.is_correct === undefined ? null : Boolean(a.is_correct),
      };
    });

  return {
    session: {
      id: Number(session.id),
      examId: Number(session.exam_id),
      studentId: Number(session.student_id),
      status: session.status,
      startedAt: String(session.started_at),
      serverEndTime: String(session.server_end_time),
      submittedAt: session.submitted_at ? String(session.submitted_at) : null,
      violationCount: Number(session.violation_count) || 0,
      autoScore: round2(Number(session.auto_score) || 0),
      essayScore: round2(Number(session.essay_score) || 0),
      maxPossibleScore: round2(Number(session.max_possible_score) || 100),
      finalScore: round2(Number(session.final_score) || 0),
      essayGraded: Boolean(session.essay_graded),
      teacherNotes: String(session.teacher_notes || ''),
    },
    exam: mapExamRow(examRow),
    student: student
      ? {
          id: Number(student.id),
          name: String(student.name),
          username: String(student.username),
          className: String(student.class_name || ''),
        }
      : null,
    items,
    violations: logs.map((v) => ({
      id: Number(v.id),
      sessionId: Number(v.session_id),
      examId: Number(v.exam_id),
      studentId: Number(v.student_id),
      violationType: String(v.violation_type),
      description: String(v.description),
      actionTaken: String(v.action_taken),
      occurredAt: String(v.occurred_at),
    })),
  };
}

export function gradeSessionEssays(
  teacherId: number,
  sessionId: number,
  grades: Array<{ questionId: number; manualPoints: number }>,
  teacherNotes: string,
  isSuperAdmin = false
) {
  const db = getDb();
  const session = db
    .prepare('SELECT * FROM exam_sessions WHERE id = ?')
    .get(sessionId) as any;
  if (!session) throw new Error('Sesi tidak ditemukan.');

  const exam = (isSuperAdmin
    ? db.prepare('SELECT id FROM exams WHERE id = ?').get(session.exam_id)
    : db
        .prepare('SELECT id FROM exams WHERE id = ? AND teacher_id = ?')
        .get(session.exam_id, teacherId)) as any;
  if (!exam) throw new Error('Anda tidak memiliki akses.');

  const qOrder: number[] = JSON.parse(session.question_order_json || '[]');
  const qMap = new Map<number, any>();
  if (qOrder.length > 0) {
    const placeholders = qOrder.map(() => '?').join(',');
    const qRows = db
      .prepare(`SELECT id, points FROM questions WHERE id IN (${placeholders})`)
      .all(...qOrder) as any[];
    qRows.forEach((q) => qMap.set(Number(q.id), q));
  }

  const nowIso = new Date().toISOString();

  return runInTransaction(() => {
    for (const item of grades) {
      const q = qMap.get(Number(item.questionId));
      if (!q) continue;
      const maxPts = round2(Number(q.points) || 0);
      const rawManual = Number(item.manualPoints);
      const boundedPoints = Number.isFinite(rawManual)
        ? round2(Math.max(0, Math.min(maxPts, rawManual)))
        : 0;

      const existing = db
        .prepare(
          'SELECT id FROM student_answers WHERE session_id = ? AND question_id = ?'
        )
        .get(session.id, item.questionId) as { id: number } | undefined;

      if (existing) {
        db.prepare(
          'UPDATE student_answers SET manual_points = ?, is_correct = ?, updated_at = ? WHERE id = ?'
        ).run(boundedPoints, boundedPoints > 0 ? 1 : 0, nowIso, existing.id);
      } else {
        db.prepare(
          `INSERT INTO student_answers (session_id, question_id, answer_text, is_flagged, auto_points, manual_points, is_correct, updated_at)
           VALUES (?, ?, '', 0, 0, ?, ?, ?)`
        ).run(session.id, item.questionId, boundedPoints, boundedPoints > 0 ? 1 : 0, nowIso);
      }
    }

    const allAnswers = db
      .prepare('SELECT auto_points, manual_points FROM student_answers WHERE session_id = ?')
      .all(session.id) as Array<{ auto_points: number; manual_points: number }>;

    const totalAutoPoints = round2(
      allAnswers.reduce((s, a) => s + (Number(a.auto_points) || 0), 0)
    );
    const totalEssayPoints = round2(
      allAnswers.reduce((s, a) => s + (Number(a.manual_points) || 0), 0)
    );
    const maxPossible = round2(Number(session.max_possible_score) || 100);

    const autoScorePct =
      maxPossible > 0
        ? Math.min(100, round2((totalAutoPoints / maxPossible) * 100))
        : 0;
    const essayScorePct =
      maxPossible > 0
        ? Math.min(100, round2((totalEssayPoints / maxPossible) * 100))
        : 0;
    const finalScorePct =
      maxPossible > 0
        ? Math.min(
            100,
            round2(((totalAutoPoints + totalEssayPoints) / maxPossible) * 100)
          )
        : 0;

    db.prepare(
      `UPDATE exam_sessions
       SET auto_score = ?, essay_score = ?, final_score = ?, essay_graded = 1, teacher_notes = ?
       WHERE id = ?`
    ).run(autoScorePct, essayScorePct, finalScorePct, teacherNotes, session.id);

    return {
      id: Number(session.id),
      finalScore: finalScorePct,
      autoScore: autoScorePct,
      essayScore: essayScorePct,
    };
  });
}

export function deleteStudentSession(
  teacherId: number,
  sessionId: number,
  isSuperAdmin = false
) {
  const db = getDb();
  const session = db
    .prepare('SELECT id, exam_id FROM exam_sessions WHERE id = ?')
    .get(sessionId) as { id: number; exam_id: number } | undefined;
  if (!session) throw new Error('Sesi tidak ditemukan.');

  const exam = isSuperAdmin
    ? db.prepare('SELECT id FROM exams WHERE id = ?').get(session.exam_id)
    : db
        .prepare('SELECT id FROM exams WHERE id = ? AND teacher_id = ?')
        .get(session.exam_id, teacherId);
  if (!exam) throw new Error('Anda tidak memiliki akses.');

  db.prepare('DELETE FROM exam_sessions WHERE id = ?').run(sessionId);
}

export function getTeacherViolationLogs(
  teacherId: number,
  examIdFilter?: number,
  isSuperAdmin = false
) {
  const db = getDb();
  const teacherExams = listTeacherExams(teacherId, isSuperAdmin);
  const examIds = teacherExams
    .filter((e) => !examIdFilter || e.id === examIdFilter)
    .map((e) => e.id);

  if (examIds.length === 0) {
    return { exams: teacherExams, logs: [] };
  }

  const placeholders = examIds.map(() => '?').join(',');
  const logs = db
    .prepare(
      `SELECT v.*, u.name AS student_name, u.username AS student_username, u.class_name AS student_class,
              e.title AS exam_title, e.exam_code AS exam_code
       FROM violation_logs v
       JOIN users u ON u.id = v.student_id
       JOIN exams e ON e.id = v.exam_id
       WHERE v.exam_id IN (${placeholders})
       ORDER BY v.id DESC`
    )
    .all(...examIds) as any[];

  return {
    exams: teacherExams,
    logs: logs.map((l) => ({
      id: Number(l.id),
      sessionId: Number(l.session_id),
      examId: Number(l.exam_id),
      studentId: Number(l.student_id),
      violationType: String(l.violation_type),
      description: String(l.description),
      actionTaken: String(l.action_taken),
      occurredAt: String(l.occurred_at),
      studentName: String(l.student_name || 'Siswa'),
      studentUsername: String(l.student_username || '-'),
      studentClass: String(l.student_class || '-'),
      examTitle: String(l.exam_title || 'Ujian'),
      examCode: String(l.exam_code || '-'),
    })),
  };
}

export function getSchoolSettings() {
  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM school_settings ORDER BY id ASC LIMIT 1')
    .get() as any;

  if (existing) {
    return {
      id: Number(existing.id),
      schoolName: String(existing.school_name),
      examTheme: String(existing.exam_theme),
      academicYear: String(existing.academic_year),
      footerText: String(existing.footer_text || '© Fikrul MKC · MKC CBT'),
      updatedAt: String(existing.updated_at),
    };
  }

  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO school_settings (school_name, exam_theme, academic_year, footer_text, updated_at)
       VALUES ('SDN 09 SADANIANG', 'Tes Akhir Semester', 'Tahun Pelajaran 2026/2027', '© Fikrul MKC · MKC CBT', ?)`
    )
    .run(now);

  return {
    id: Number(info.lastInsertRowid),
    schoolName: 'SDN 09 SADANIANG',
    examTheme: 'Tes Akhir Semester',
    academicYear: 'Tahun Pelajaran 2026/2027',
    footerText: '© Fikrul MKC · MKC CBT',
    updatedAt: now,
  };
}

export function updateSchoolSettings(input: {
  schoolName: string;
  examTheme: string;
  academicYear: string;
}) {
  const db = getDb();
  const existing = getSchoolSettings();
  const now = new Date().toISOString();
  const lockedFooter = existing.footerText || '© Fikrul MKC · MKC CBT';

  db.prepare(
    `UPDATE school_settings
     SET school_name = ?, exam_theme = ?, academic_year = ?, footer_text = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    input.schoolName.trim(),
    input.examTheme.trim(),
    input.academicYear.trim(),
    lockedFooter,
    now,
    existing.id
  );

  invalidatePortalInfoCache();
  return getSchoolSettings();
}

function computePublicPortalInfo() {
  const db = getDb();
  const settings = getSchoolSettings();
  const studentCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'siswa'")
    .get() as { cnt: number };
  const classCountRow = db
    .prepare(
      "SELECT COUNT(DISTINCT LOWER(TRIM(class_name))) AS cnt FROM users WHERE role = 'siswa' AND TRIM(class_name) != ''"
    )
    .get() as { cnt: number };
  const examCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exams WHERE is_published = 1')
    .get() as { cnt: number };
  const completedCountRow = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM exam_sessions WHERE status IN ('submitted', 'timed_out')"
    )
    .get() as { cnt: number };

  const hasEnvAdmin = Boolean(process.env.SUPER_ADMIN_PASSWORD?.trim());
  const needsAdminSetup = !hasEnvAdmin && !hasSuperAdminAccount();

  return {
    schoolName: settings.schoolName,
    examTheme: settings.examTheme,
    academicYear: settings.academicYear,
    footerText: settings.footerText,
    updatedAt: settings.updatedAt,
    needsAdminSetup,
    stats: {
      studentCount: Number(studentCountRow?.cnt) || 0,
      classCount: Number(classCountRow?.cnt) || 0,
      examCount: Number(examCountRow?.cnt) || 0,
      completedSessionCount: Number(completedCountRow?.cnt) || 0,
    },
  };
}

export function getPublicPortalInfo() {
  const now = Date.now();
  if (!portalInfoCache || portalInfoCache.expiresAt <= now) {
    portalInfoCache = {
      value: computePublicPortalInfo(),
      expiresAt: now + PORTAL_INFO_TTL_MS,
    };
  }
  return {
    ...portalInfoCache.value,
    serverTime: new Date().toISOString(),
  };
}
