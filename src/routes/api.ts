import express, { Request, Response } from 'express';
import {
  autosaveStudentAnswers,
  claimInitialSuperAdmin,
  createExam,
  createQuestion,
  createQuestionsBatch,
  createStudentAccount,
  createTeacherAccount,
  deleteExam,
  deleteQuestion,
  deleteStudentAccount,
  deleteStudentSession,
  deleteTeacherAccount,
  getPublicPortalInfo,
  getQuestionMediaBinary,
  getSchoolSettings,
  getStudentHistory,
  getStudentSessionResult,
  getTeacherDashboardData,
  getTeacherResults,
  getTeacherSessionDetail,
  getTeacherViolationLogs,
  getUserByUsername,
  gradeSessionEssays,
  hasSuperAdminAccount,
  importStudentAccountsBatch,
  invalidatePortalInfoCache,
  listStudentClasses,
  listStudents,
  listTeacherExams,
  listTeacherQuestions,
  listTeachers,
  lookupExamByCodeForStudent,
  recordStudentViolation,
  startOrResumeStudentSession,
  submitStudentExam,
  unlockSessionByTeacher,
  updateExam,
  updateQuestion,
  updateSchoolSettings,
  updateSuperAdminCredentials,
  verifyProctorPinAndUnlock,
  verifyUserCredential,
} from '../db/repository.ts';
import { ensureSeeded, seedInitialDemoContent } from '../db/seed.ts';
import {
  issueCsrfToken,
  normalizeExamCode,
  parseDecimalValue,
  round2,
  sanitizeText,
  signSessionToken,
  verifyMediaToken,
} from '../lib/security.ts';
import {
  AuthRequest,
  requireAuth,
  requireCsrf,
  requireRole,
} from '../middleware/auth.ts';

function parseNumericId(raw: string | undefined): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw Object.assign(new Error('ID parameter tidak valid.'), { statusCode: 400 });
  }
  return num;
}

function validateImageDataUrl(raw: unknown, maxBytes: number, label: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    if (trimmed.length > 2000) {
      throw Object.assign(
        new Error(`URL gambar ${label} terlalu panjang.`),
        { statusCode: 400 }
      );
    }
    return trimmed;
  }
  if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    throw Object.assign(new Error(`Format gambar ${label} tidak valid.`), {
      statusCode: 400,
    });
  }
  if (trimmed.length > maxBytes) {
    throw Object.assign(
      new Error(`Ukuran gambar ${label} melebihi batas yang diizinkan.`),
      { statusCode: 400 }
    );
  }
  return trimmed;
}

function validateQuestionPayload(body: any) {
  const subject = sanitizeText(body?.subject, 120);
  const type = body?.type;
  const prompt = sanitizeText(body?.prompt, 4000);
  const correctAnswer = sanitizeText(body?.correctAnswer, 2000);

  const rawPoints = body?.points;
  let points = 10;
  if (
    rawPoints !== undefined &&
    rawPoints !== null &&
    String(rawPoints).trim() !== ''
  ) {
    const parsedNum = Number(String(rawPoints).trim().replace(',', '.'));
    if (!Number.isFinite(parsedNum) || parsedNum < 0.1 || parsedNum > 100) {
      throw Object.assign(
        new Error(
          'Bobot poin harus berupa angka antara 0.1 hingga 100 (contoh: 2.5 atau 10).'
        ),
        { statusCode: 400 }
      );
    }
    points = round2(parsedNum);
  }

  const difficulty = ['mudah', 'sedang', 'sulit'].includes(body?.difficulty)
    ? body.difficulty
    : 'sedang';

  if (!subject) {
    throw Object.assign(new Error('Mata pelajaran wajib diisi.'), { statusCode: 400 });
  }
  if (!['pg', 'isian', 'benar_salah', 'uraian'].includes(type)) {
    throw Object.assign(new Error('Tipe soal tidak valid.'), { statusCode: 400 });
  }
  if (!prompt) {
    throw Object.assign(new Error('Teks pertanyaan soal wajib diisi.'), {
      statusCode: 400,
    });
  }

  const imageData = validateImageDataUrl(body?.imageData, 2_000_000, 'soal');

  let options: Array<{ key: string; text: string; imageData?: string }> = [];
  if (type === 'pg') {
    const rawOpts = Array.isArray(body?.options) ? body.options : [];
    const parsedOpts: Array<{ key: string; text: string; imageData?: string }> =
      [];
    for (const o of rawOpts.slice(0, 10)) {
      const key = sanitizeText(o?.key, 8).toUpperCase();
      const text = sanitizeText(o?.text, 1000);
      const optImg = validateImageDataUrl(
        o?.imageData,
        1_200_000,
        `opsi ${key || ''}`
      );
      if (key && (text || optImg)) {
        parsedOpts.push({
          key,
          text,
          ...(optImg ? { imageData: optImg } : {}),
        });
      }
    }
    if (parsedOpts.length < 2) {
      throw Object.assign(
        new Error(
          'Soal Pilihan Ganda minimal memiliki 2 opsi jawaban (teks atau gambar).'
        ),
        { statusCode: 400 }
      );
    }
    if (!parsedOpts.some((o) => o.key === correctAnswer.toUpperCase())) {
      throw Object.assign(
        new Error('Kunci jawaban PG harus sesuai dengan salah satu huruf opsi.'),
        { statusCode: 400 }
      );
    }
    options = parsedOpts;
  } else if (type === 'benar_salah') {
    const norm = correctAnswer.toUpperCase();
    if (norm !== 'BENAR' && norm !== 'SALAH') {
      throw Object.assign(
        new Error('Kunci jawaban Benar-Salah harus BENAR atau SALAH.'),
        { statusCode: 400 }
      );
    }
  } else if (!correctAnswer) {
    throw Object.assign(
      new Error('Kunci jawaban / pedoman penskoran wajib diisi.'),
      { statusCode: 400 }
    );
  }

  return {
    subject,
    type: type as 'pg' | 'isian' | 'benar_salah' | 'uraian',
    prompt,
    imageData: imageData || null,
    options,
    correctAnswer:
      type === 'pg' || type === 'benar_salah'
        ? correctAnswer.toUpperCase()
        : correctAnswer,
    points,
    difficulty,
  };
}

function validateExamPayload(body: any) {
  const title = sanitizeText(body?.title, 150);
  const subject = sanitizeText(body?.subject, 120);
  const examCode = normalizeExamCode(body?.examCode);
  const description = sanitizeText(body?.description || '', 1000);
  const durationMinutes = Math.max(
    1,
    Math.min(360, Math.round(Number(body?.durationMinutes) || 60))
  );
  const startTime = new Date(body?.startTime);
  const endTime = new Date(body?.endTime);
  const kkm = Math.max(0, Math.min(100, Math.round(Number(body?.kkm) ?? 75)));
  const questionIds: number[] = Array.isArray(body?.questionIds)
    ? body.questionIds
        .map((n: any) => Number(n))
        .filter((n: number) => Number.isInteger(n) && n > 0)
        .slice(0, 200)
    : [];
  const questionCount = Math.max(
    1,
    Math.min(
      200,
      Math.round(Number(body?.questionCount) || questionIds.length || 10)
    )
  );
  const maxViolations = Math.max(
    1,
    Math.min(20, Math.round(Number(body?.maxViolations) || 3))
  );
  const violationAction: 'suspend' | 'auto_submit' =
    body?.violationAction === 'auto_submit' ? 'auto_submit' : 'suspend';
  const proctorPin =
    sanitizeText(body?.proctorPin || '998877', 32) || '998877';
  const targetClasses: string[] = Array.isArray(body?.targetClasses)
    ? (Array.from(
        new Set(
          body.targetClasses
            .map((c: any) => sanitizeText(c, 60))
            .filter(Boolean)
        )
      ).slice(0, 50) as string[])
    : [];

  if (!title) {
    throw Object.assign(new Error('Judul ujian wajib diisi.'), { statusCode: 400 });
  }
  if (!subject) {
    throw Object.assign(new Error('Mata pelajaran ujian wajib diisi.'), {
      statusCode: 400,
    });
  }
  if (!examCode || examCode.length < 4) {
    throw Object.assign(
      new Error('Kode ujian minimal 4 karakter alfanumerik.'),
      { statusCode: 400 }
    );
  }
  if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) {
    throw Object.assign(new Error('Jadwal mulai dan selesai harus valid.'), {
      statusCode: 400,
    });
  }
  if (endTime <= startTime) {
    throw Object.assign(
      new Error('Waktu selesai ujian harus lebih akhir dari waktu mulai.'),
      { statusCode: 400 }
    );
  }
  if (proctorPin.length < 4) {
    throw Object.assign(new Error('PIN verifikasi guru minimal 4 karakter.'), {
      statusCode: 400,
    });
  }

  return {
    title,
    subject,
    examCode,
    description,
    durationMinutes,
    startTime,
    endTime,
    questionCount,
    kkm,
    shuffleQuestions: Boolean(body?.shuffleQuestions),
    shuffleOptions: Boolean(body?.shuffleOptions),
    allowStudentViewResult: Boolean(body?.allowStudentViewResult),
    isPublished: body?.isPublished !== false,
    requireFullscreen: body?.requireFullscreen !== false,
    detectTabSwitch: body?.detectTabSwitch !== false,
    detectWindowBlur: body?.detectWindowBlur !== false,
    blockCopyPaste: body?.blockCopyPaste !== false,
    maxViolations,
    violationAction,
    proctorPin,
    targetClasses,
    questionIds,
  };
}

function sendError(res: Response, err: any, fallbackStatus = 400) {
  const status =
    typeof err?.statusCode === 'number'
      ? err.statusCode
      : err?.message?.includes('tidak ditemukan')
      ? 404
      : err?.message?.includes('tidak memiliki akses')
      ? 403
      : fallbackStatus;
  return res.status(status).json({
    error: err?.message || 'Terjadi kesalahan pada server.',
  });
}

export function createApiRouter() {
  const router = express.Router();

  router.use(async (_req, res, next) => {
    try {
      await ensureSeeded();
      next();
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Database belum siap.' });
    }
  });

  // Public portal status
  router.get('/public/portal-info', (_req: Request, res: Response) => {
    try {
      res.json(getPublicPortalInfo());
    } catch (err) {
      sendError(res, err, 500);
    }
  });

  // Signed cacheable binary endpoint for question & option images
  router.get('/question-media/:id', (req: Request, res: Response) => {
    try {
      const id = parseNumericId(req.params.id);
      const version = typeof req.query.v === 'string' ? req.query.v : '';
      const opt = typeof req.query.opt === 'string' ? req.query.opt : '';
      const sig = typeof req.query.sig === 'string' ? req.query.sig : '';

      if (!verifyMediaToken(id, `${version}:${opt || 'main'}`, sig)) {
        return res.status(403).end();
      }

      const media = getQuestionMediaBinary(id, opt || undefined);
      if (!media) {
        return res.status(404).end();
      }

      res.setHeader('Content-Type', media.mimeType);
      res.setHeader('ETag', media.etag);
      res.setHeader('Cache-Control', 'private, max-age=86400');

      if (req.headers['if-none-match'] === media.etag) {
        return res.status(304).end();
      }

      return res.send(media.buffer);
    } catch {
      return res.status(400).end();
    }
  });

  // One-time initial Super Admin setup (only unlocked when no env password & no admin exists)
  router.post('/auth/setup-admin', async (req: Request, res: Response) => {
    try {
      if (process.env.SUPER_ADMIN_PASSWORD?.trim() || hasSuperAdminAccount()) {
        return res.status(409).json({
          error: 'Akun Super Admin sudah dikonfigurasi dan dikunci.',
        });
      }

      const username = sanitizeText(req.body?.username || 'webadmin', 64)
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '');
      const name =
        sanitizeText(req.body?.name || 'Super Admin MKC CBT', 100) ||
        'Super Admin MKC CBT';
      const password = String(req.body?.password ?? '').trim();

      if (!/^[a-z0-9._-]{3,64}$/.test(username)) {
        return res.status(400).json({
          error:
            'Username minimal 3 karakter (huruf kecil, angka, titik, garis bawah, atau strip).',
        });
      }
      if (password.length < 6) {
        return res.status(400).json({
          error: 'Kata sandi Super Admin minimal 6 karakter.',
        });
      }

      const admin = await claimInitialSuperAdmin({ username, name, password });
      seedInitialDemoContent(admin.id);
      invalidatePortalInfoCache();

      const token = signSessionToken({
        userId: admin.id,
        uid: admin.uid,
        username: admin.username,
        name: admin.name,
        role: admin.role,
      });
      const csrfToken = issueCsrfToken(admin.uid);

      return res.status(201).json({
        token,
        csrfToken,
        user: {
          id: admin.id,
          uid: admin.uid,
          username: admin.username,
          name: admin.name,
          email: admin.email,
          role: admin.role,
          className: admin.className,
        },
      });
    } catch (err) {
      return sendError(res, err, 400);
    }
  });

  // Login for Siswa, Guru, and Super Admin
  router.post('/auth/login', async (req: Request, res: Response) => {
    try {
      const requestedRole = req.body?.role;
      const role: 'super_admin' | 'guru' | 'siswa' =
        requestedRole === 'super_admin'
          ? 'super_admin'
          : requestedRole === 'guru'
          ? 'guru'
          : 'siswa';

      const cleanUsername = sanitizeText(req.body?.username, 64)
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '');
      const rawSecret = String(req.body?.credential ?? '').trim();

      if (!cleanUsername || !rawSecret) {
        return res.status(400).json({
          error:
            role === 'siswa'
              ? 'Username/NIS dan PIN siswa wajib diisi.'
              : 'Username dan kata sandi wajib diisi.',
        });
      }

      const user = getUserByUsername(cleanUsername);
      if (!user) {
        return res.status(401).json({
          error:
            role === 'siswa'
              ? 'Username/NIS atau PIN siswa tidak cocok.'
              : role === 'super_admin'
              ? 'Username atau kata sandi Super Admin salah.'
              : 'Username atau kata sandi guru salah.',
        });
      }

      const validCredential = await verifyUserCredential(user, rawSecret);

      if (!validCredential) {
        return res.status(401).json({
          error:
            role === 'siswa'
              ? 'Username/NIS atau PIN siswa tidak cocok.'
              : role === 'super_admin'
              ? 'Username atau kata sandi Super Admin salah.'
              : 'Username atau kata sandi guru salah.',
        });
      }

      const roleAllowed =
        role === 'siswa'
          ? user.role === 'siswa'
          : role === 'super_admin'
          ? user.role === 'super_admin'
          : user.role === 'guru' || user.role === 'super_admin';

      if (!roleAllowed) {
        return res.status(403).json({
          error:
            role === 'siswa'
              ? 'Akun ini adalah akun Guru/Admin. Gunakan mode Login Guru / Admin.'
              : role === 'super_admin'
              ? 'Username atau kata sandi Super Admin salah.'
              : 'Username atau kata sandi guru salah.',
        });
      }

      const token = signSessionToken({
        userId: user.id,
        uid: user.uid,
        username: user.username,
        name: user.name,
        role: user.role,
      });
      const csrfToken = issueCsrfToken(user.uid);

      let initialExamLookup = null;
      const cleanCode = normalizeExamCode(req.body?.examCode || '');
      if (user.role === 'siswa' && cleanCode) {
        initialExamLookup = lookupExamByCodeForStudent(
          cleanCode,
          user.id,
          user.role
        );
      }

      return res.json({
        token,
        csrfToken,
        user: {
          id: user.id,
          uid: user.uid,
          username: user.username,
          name: user.name,
          email: user.email,
          role: user.role,
          className: user.className,
        },
        initialExamLookup,
      });
    } catch (err) {
      return sendError(res, err, 400);
    }
  });

  router.get('/auth/me', requireAuth, (req: AuthRequest, res: Response) => {
    res.json({ user: req.authUser });
  });

  router.post(
    '/auth/logout',
    requireAuth,
    requireCsrf,
    (_req: AuthRequest, res: Response) => {
      res.json({ success: true });
    }
  );

  // Super Admin: School settings
  router.get(
    '/admin/school-settings',
    requireAuth,
    requireRole('super_admin'),
    (_req: AuthRequest, res: Response) => {
      try {
        res.json({ settings: getSchoolSettings() });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.put(
    '/admin/school-settings',
    requireAuth,
    requireRole('super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const schoolName = sanitizeText(req.body?.schoolName, 120);
        const examTheme = sanitizeText(req.body?.examTheme, 120);
        const academicYear = sanitizeText(req.body?.academicYear || '', 80);
        if (!schoolName || schoolName.length < 2) {
          return res.status(400).json({
            error: 'Nama sekolah wajib diisi (minimal 2 karakter).',
          });
        }
        if (!examTheme || examTheme.length < 2) {
          return res.status(400).json({
            error: 'Tema ujian wajib diisi (minimal 2 karakter).',
          });
        }
        const settings = updateSchoolSettings({
          schoolName,
          examTheme,
          academicYear,
        });
        return res.json({ settings });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  // Super Admin: Update own credentials
  router.put(
    '/admin/super-admin-credentials',
    requireAuth,
    requireRole('super_admin'),
    requireCsrf,
    async (req: AuthRequest, res: Response) => {
      try {
        const rawUsername = String(req.body?.username ?? '')
          .trim()
          .toLowerCase();
        const cleanName =
          sanitizeText(req.body?.name ?? req.authUser!.name, 100) ||
          req.authUser!.name;
        const currentPassword = String(req.body?.currentPassword ?? '');
        const newPassword = String(req.body?.newPassword ?? '');

        if (!/^[a-z0-9._-]{3,64}$/.test(rawUsername)) {
          return res.status(400).json({
            error:
              'Username minimal 3 karakter dan hanya boleh huruf kecil, angka, titik (.), garis bawah (_), atau strip (-).',
          });
        }
        if (!currentPassword.trim()) {
          return res.status(400).json({
            error: 'Kata sandi saat ini wajib diisi untuk verifikasi.',
          });
        }
        if (newPassword && newPassword.trim().length < 6) {
          return res.status(400).json({
            error: 'Kata sandi baru minimal 6 karakter.',
          });
        }

        const result = await updateSuperAdminCredentials(req.authUser!.id, {
          name: cleanName,
          username: rawUsername,
          currentPassword,
          newPassword,
        });

        const token = signSessionToken({
          userId: result.user.id,
          uid: result.user.uid,
          username: result.user.username,
          name: result.user.name,
          role: result.user.role,
        });
        const csrfToken = issueCsrfToken(result.user.uid);

        return res.json({
          user: {
            id: result.user.id,
            uid: result.user.uid,
            username: result.user.username,
            name: result.user.name,
            email: result.user.email,
            role: result.user.role,
            className: result.user.className,
          },
          passwordChanged: result.passwordChanged,
          token,
          csrfToken,
        });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  // Super Admin: Teachers
  router.get(
    '/admin/teachers',
    requireAuth,
    requireRole('super_admin'),
    (_req: AuthRequest, res: Response) => {
      try {
        res.json({ teachers: listTeachers() });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.post(
    '/admin/teachers',
    requireAuth,
    requireRole('super_admin'),
    requireCsrf,
    async (req: AuthRequest, res: Response) => {
      try {
        const username = sanitizeText(req.body?.username, 40)
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, '');
        const name = sanitizeText(req.body?.name, 100);
        const contactEmail = sanitizeText(req.body?.email || '', 120).toLowerCase();
        const password = String(req.body?.password ?? '').trim();
        const className =
          sanitizeText(req.body?.className || '', 80) || 'Guru Mata Pelajaran';

        if (!username || username.length < 3) {
          return res.status(400).json({ error: 'Username guru minimal 3 karakter.' });
        }
        if (!name) {
          return res.status(400).json({ error: 'Nama lengkap guru wajib diisi.' });
        }
        if (!password || password.length < 6) {
          return res
            .status(400)
            .json({ error: 'Kata sandi login guru minimal 6 karakter.' });
        }
        if (contactEmail && !contactEmail.includes('@')) {
          return res.status(400).json({ error: 'Format email kontak tidak valid.' });
        }

        const teacher = await createTeacherAccount({
          username,
          name,
          email: contactEmail || null,
          className,
          password,
        });
        return res.status(201).json({ teacher });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.delete(
    '/admin/teachers/:id',
    requireAuth,
    requireRole('super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        deleteTeacherAccount(id);
        res.json({ success: true });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  // Teacher & Super Admin routes
  router.get(
    '/teacher/dashboard',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const isSuper = req.authUser!.role === 'super_admin';
        res.json(getTeacherDashboardData(req.authUser!.id, isSuper));
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.get(
    '/teacher/students',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (_req: AuthRequest, res: Response) => {
      try {
        res.json({ students: listStudents() });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.post(
    '/teacher/students',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    async (req: AuthRequest, res: Response) => {
      try {
        const username = sanitizeText(req.body?.username, 40)
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, '');
        const name = sanitizeText(req.body?.name, 100);
        const className = sanitizeText(req.body?.className, 60) || 'Umum';
        const pin = sanitizeText(req.body?.pin, 32);

        if (!username || username.length < 3) {
          return res.status(400).json({ error: 'Username/NIS minimal 3 karakter.' });
        }
        if (!name) {
          return res.status(400).json({ error: 'Nama lengkap siswa wajib diisi.' });
        }
        if (!pin || pin.length < 4) {
          return res.status(400).json({ error: 'PIN siswa minimal 4 karakter.' });
        }

        const student = await createStudentAccount({
          username,
          name,
          className,
          pin,
        });
        return res.status(201).json({ student });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/teacher/students/import',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    async (req: AuthRequest, res: Response) => {
      try {
        const rawList = Array.isArray(req.body?.students) ? req.body.students : [];
        if (rawList.length === 0) {
          return res.status(400).json({
            error: 'Daftar akun siswa untuk diimpor tidak boleh kosong.',
          });
        }
        const sanitized = rawList
          .slice(0, 500)
          .map((item: any) => ({
            username: sanitizeText(item?.username, 40)
              .toLowerCase()
              .replace(/[^a-z0-9._-]/g, ''),
            name: sanitizeText(item?.name, 100),
            className: sanitizeText(item?.className || 'Umum', 60) || 'Umum',
            pin: sanitizeText(item?.pin, 32),
          }))
          .filter(
            (s: any) =>
              s.username.length >= 3 && s.name && s.pin && s.pin.length >= 4
          );

        const result = await importStudentAccountsBatch(sanitized);
        return res.json(result);
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.delete(
    '/teacher/students/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        deleteStudentAccount(id);
        res.json({ success: true });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.get(
    '/teacher/classes',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (_req: AuthRequest, res: Response) => {
      try {
        res.json({ classes: listStudentClasses() });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  // Questions
  router.get(
    '/teacher/questions',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const isSuper = req.authUser!.role === 'super_admin';
        res.json({ questions: listTeacherQuestions(req.authUser!.id, isSuper) });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.post(
    '/teacher/questions',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const payload = validateQuestionPayload(req.body);
        const question = createQuestion(req.authUser!.id, payload);
        res.status(201).json({ question });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/teacher/questions/import',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const rawItems = Array.isArray(req.body?.questions)
          ? req.body.questions
          : [];
        if (rawItems.length === 0) {
          return res.status(400).json({
            error: 'Daftar soal untuk diimpor tidak boleh kosong.',
          });
        }
        const validated = rawItems.slice(0, 300).map((item: any, idx: number) => {
          try {
            return validateQuestionPayload(item);
          } catch (err: any) {
            throw Object.assign(
              new Error(`Baris soal #${idx + 1}: ${err?.message || 'Data soal tidak valid.'}`),
              { statusCode: err?.statusCode || 400 }
            );
          }
        });
        const created = createQuestionsBatch(req.authUser!.id, validated);
        return res.json({ importedCount: created.length, questions: created });
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.put(
    '/teacher/questions/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const payload = validateQuestionPayload(req.body);
        const isSuper = req.authUser!.role === 'super_admin';
        const question = updateQuestion(req.authUser!.id, id, payload, isSuper);
        res.json({ question });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.delete(
    '/teacher/questions/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const isSuper = req.authUser!.role === 'super_admin';
        deleteQuestion(req.authUser!.id, id, isSuper);
        res.json({ success: true });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  // Exams
  router.get(
    '/teacher/exams',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const isSuper = req.authUser!.role === 'super_admin';
        res.json({ exams: listTeacherExams(req.authUser!.id, isSuper) });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.post(
    '/teacher/exams',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const payload = validateExamPayload(req.body);
        const exam = createExam(req.authUser!.id, payload);
        res.status(201).json({ exam });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.put(
    '/teacher/exams/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const payload = validateExamPayload(req.body);
        const isSuper = req.authUser!.role === 'super_admin';
        const exam = updateExam(req.authUser!.id, id, payload, isSuper);
        res.json({ exam });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.delete(
    '/teacher/exams/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const isSuper = req.authUser!.role === 'super_admin';
        deleteExam(req.authUser!.id, id, isSuper);
        res.json({ success: true });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  // Teacher Results & Grading
  router.get(
    '/teacher/results',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const examIdFilter = req.query.examId
          ? Number(req.query.examId)
          : undefined;
        const isSuper = req.authUser!.role === 'super_admin';
        res.json(
          getTeacherResults(
            req.authUser!.id,
            Number.isInteger(examIdFilter) ? examIdFilter : undefined,
            isSuper
          )
        );
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.get(
    '/teacher/results/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const isSuper = req.authUser!.role === 'super_admin';
        res.json(getTeacherSessionDetail(req.authUser!.id, id, isSuper));
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/teacher/results/:id/grade',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const rawGrades = Array.isArray(req.body?.grades) ? req.body.grades : [];
        const grades = rawGrades.map((g: any) => ({
          questionId: Number(g?.questionId),
          manualPoints: parseDecimalValue(g?.manualPoints, 0, 0, 100),
        }));
        const teacherNotes = sanitizeText(req.body?.teacherNotes || '', 1000);
        const isSuper = req.authUser!.role === 'super_admin';
        const session = gradeSessionEssays(
          req.authUser!.id,
          id,
          grades,
          teacherNotes,
          isSuper
        );
        res.json({ session });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/teacher/results/:id/unlock',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const isSuper = req.authUser!.role === 'super_admin';
        const session = unlockSessionByTeacher(req.authUser!.id, id, isSuper);
        res.json({ session });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.delete(
    '/teacher/results/:id',
    requireAuth,
    requireRole('super_admin', 'guru'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const id = parseNumericId(req.params.id);
        const isSuper = req.authUser!.role === 'super_admin';
        deleteStudentSession(req.authUser!.id, id, isSuper);
        res.json({ success: true });
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.get(
    '/teacher/violations',
    requireAuth,
    requireRole('super_admin', 'guru'),
    (req: AuthRequest, res: Response) => {
      try {
        const examIdFilter = req.query.examId
          ? Number(req.query.examId)
          : undefined;
        const isSuper = req.authUser!.role === 'super_admin';
        res.json(
          getTeacherViolationLogs(
            req.authUser!.id,
            Number.isInteger(examIdFilter) ? examIdFilter : undefined,
            isSuper
          )
        );
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  // Student Exam Routes (also accessible in previewStudentMode for Guru / Super Admin)
  router.post(
    '/student/exam-lookup',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const code = normalizeExamCode(req.body?.examCode);
        if (!code) {
          return res
            .status(400)
            .json({ error: 'Masukkan kode ujian terlebih dahulu.' });
        }
        return res.json(
          lookupExamByCodeForStudent(
            code,
            req.authUser!.id,
            req.authUser!.role
          )
        );
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.get(
    '/student/history',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    (req: AuthRequest, res: Response) => {
      try {
        res.json({ history: getStudentHistory(req.authUser!.id) });
      } catch (err) {
        sendError(res, err, 500);
      }
    }
  );

  router.post(
    '/student/exams/:id/start',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const examId = parseNumericId(req.params.id);
        res.json(
          startOrResumeStudentSession(
            examId,
            req.authUser!.id,
            req.authUser!.role
          )
        );
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/student/sessions/:id/autosave',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const sessionId = parseNumericId(req.params.id);
        const rawAnswers = Array.isArray(req.body?.answers)
          ? req.body.answers
          : [];
        const items = rawAnswers
          .map((a: any) => ({
            questionId: Number(a?.questionId),
            answerText: sanitizeText(a?.answerText ?? '', 8000),
            isFlagged: Boolean(a?.isFlagged),
          }))
          .filter((a: any) => Number.isInteger(a.questionId) && a.questionId > 0);
        res.json(autosaveStudentAnswers(sessionId, req.authUser!.id, items));
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/student/sessions/:id/violations',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const sessionId = parseNumericId(req.params.id);
        const violationType =
          sanitizeText(req.body?.violationType, 40) || 'tab_switch';
        const description =
          sanitizeText(req.body?.description, 500) ||
          'Terdeteksi aktivitas meninggalkan halaman ujian.';
        res.json(
          recordStudentViolation(sessionId, req.authUser!.id, {
            violationType,
            description,
          })
        );
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/student/sessions/:id/verify-proctor',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const sessionId = parseNumericId(req.params.id);
        const pin = sanitizeText(req.body?.pin, 32);
        if (!pin) {
          return res.status(400).json({ error: 'Masukkan PIN verifikasi guru.' });
        }
        return res.json(verifyProctorPinAndUnlock(sessionId, req.authUser!.id, pin));
      } catch (err) {
        return sendError(res, err, 400);
      }
    }
  );

  router.post(
    '/student/sessions/:id/submit',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    requireCsrf,
    (req: AuthRequest, res: Response) => {
      try {
        const sessionId = parseNumericId(req.params.id);
        const rawAnswers = Array.isArray(req.body?.answers)
          ? req.body.answers
          : undefined;
        const finalAnswers = rawAnswers
          ? rawAnswers
              .map((a: any) => ({
                questionId: Number(a?.questionId),
                answerText: sanitizeText(a?.answerText ?? '', 8000),
                isFlagged: Boolean(a?.isFlagged),
              }))
              .filter(
                (a: any) => Number.isInteger(a.questionId) && a.questionId > 0
              )
          : undefined;
        res.json(submitStudentExam(sessionId, req.authUser!.id, finalAnswers));
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  router.get(
    '/student/sessions/:id/result',
    requireAuth,
    requireRole('siswa', 'guru', 'super_admin'),
    (req: AuthRequest, res: Response) => {
      try {
        const sessionId = parseNumericId(req.params.id);
        res.json(getStudentSessionResult(sessionId, req.authUser!.id));
      } catch (err) {
        sendError(res, err, 400);
      }
    }
  );

  return router;
}
