import express, { Request, Response } from 'express';
import { getDb } from '../db/sqlite.ts';
import { verifyFirebaseIdToken } from '../lib/firebaseTokenVerifier.ts';

const SUPER_ADMIN_EMAIL = 'srinopismk@gmail.com';

function readLegacyStats() {
  const db = getDb();

  const settingsRow = db
    .prepare(
      'SELECT school_name, exam_theme, academic_year, footer_text FROM school_settings ORDER BY id ASC LIMIT 1'
    )
    .get() as
    | {
        school_name?: string;
        exam_theme?: string;
        academic_year?: string;
        footer_text?: string;
      }
    | undefined;

  const stuRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'siswa'")
    .get() as { cnt?: number } | undefined;

  const classRow = db
    .prepare(
      "SELECT COUNT(DISTINCT TRIM(class_name)) AS cnt FROM users WHERE role = 'siswa' AND TRIM(class_name) != ''"
    )
    .get() as { cnt?: number } | undefined;

  const qRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM questions')
    .get() as { cnt?: number } | undefined;

  const exRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exams')
    .get() as { cnt?: number } | undefined;

  const sessRow = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM exam_sessions WHERE status IN ('submitted', 'timed_out')"
    )
    .get() as { cnt?: number } | undefined;

  const studentCount = Number(stuRow?.cnt) || 0;
  const classCount = Number(classRow?.cnt) || 0;
  const questionCount = Number(qRow?.cnt) || 0;
  const examCount = Number(exRow?.cnt) || 0;
  const completedSessionCount = Number(sessRow?.cnt) || 0;

  return {
    hasLegacyData: studentCount > 0 || questionCount > 0 || examCount > 0,
    schoolName: String(settingsRow?.school_name || 'SDN MEMPAWAH TIMUR'),
    examTheme: String(settingsRow?.exam_theme || 'Tes Akhir Semester'),
    academicYear: String(
      settingsRow?.academic_year || 'Tahun Pelajaran 2026/2027'
    ),
    footerText: String(settingsRow?.footer_text || '© Fikrul MKC · MKC CBT'),
    studentCount,
    classCount,
    questionCount,
    examCount,
    completedSessionCount,
  };
}

export function createLegacyRouter() {
  const router = express.Router();

  router.get('/stats', (_req: Request, res: Response) => {
    try {
      res.json(readLegacyStats());
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Gagal membaca statistik data lama.',
      });
    }
  });

  router.get('/export', async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';

      if (!token) {
        return res.status(401).json({
          error: 'Token autentikasi Firebase diperlukan untuk mengekspor data lama.',
        });
      }

      const decoded = await verifyFirebaseIdToken(token);
      if (decoded.email !== SUPER_ADMIN_EMAIL) {
        return res.status(403).json({
          error: 'Hanya Super Admin yang diizinkan mengekspor data lama.',
        });
      }

      const db = getDb();
      const stats = readLegacyStats();

      const studentRows = db
        .prepare(
          `SELECT id, username, name, class_name, access_pin, created_at
           FROM users
           WHERE role = 'siswa'
           ORDER BY class_name ASC, name ASC, id ASC`
        )
        .all() as Array<{
        id: number;
        username: string;
        name: string;
        class_name: string;
        access_pin: string | null;
        created_at: string;
      }>;

      const students = studentRows.map((s) => ({
        legacyId: Number(s.id),
        username: String(s.username || '').trim().toLowerCase(),
        name: String(s.name || '').trim(),
        className: String(s.class_name || '').trim() || 'Umum',
        accessPin: String(s.access_pin || '123456').trim() || '123456',
        createdAt: String(s.created_at || ''),
      }));

      const questionRows = db
        .prepare(
          `SELECT id, subject, type, prompt, image_data, options_json, correct_answer, points, difficulty, created_at
           FROM questions
           ORDER BY id ASC`
        )
        .all() as Array<{
        id: number;
        subject: string;
        type: string;
        prompt: string;
        image_data: string | null;
        options_json: string | null;
        correct_answer: string;
        points: number;
        difficulty: string;
        created_at: string;
      }>;

      const questions = questionRows.map((q) => {
        let parsedOptions: Array<{ key: string; text: string; imageData?: string }> = [];
        if (q.options_json) {
          try {
            const raw = JSON.parse(q.options_json);
            if (Array.isArray(raw)) {
              parsedOptions = raw.slice(0, 8).map((o: any) => ({
                key: String(o?.key || '').trim(),
                text: String(o?.text || ''),
                ...(o?.imageData ? { imageData: String(o.imageData) } : {}),
              }));
            }
          } catch {
            parsedOptions = [];
          }
        }
        return {
          legacyId: Number(q.id),
          subject: String(q.subject || '').trim(),
          type: (['pg', 'isian', 'benar_salah', 'uraian'].includes(q.type)
            ? q.type
            : 'pg') as 'pg' | 'isian' | 'benar_salah' | 'uraian',
          prompt: String(q.prompt || ''),
          imageData: q.image_data ? String(q.image_data) : null,
          options: parsedOptions,
          correctAnswer: String(q.correct_answer || ''),
          points: Number(q.points) || 10,
          difficulty: (['mudah', 'sedang', 'sulit'].includes(q.difficulty)
            ? q.difficulty
            : 'sedang') as 'mudah' | 'sedang' | 'sulit',
          createdAt: String(q.created_at || ''),
        };
      });

      const examRows = db
        .prepare('SELECT * FROM exams ORDER BY id ASC')
        .all() as Array<any>;
      const eqRows = db
        .prepare(
          'SELECT exam_id, question_id FROM exam_questions ORDER BY exam_id ASC, order_index ASC'
        )
        .all() as Array<{ exam_id: number; question_id: number }>;

      const eqMap = new Map<number, number[]>();
      for (const eq of eqRows) {
        const list = eqMap.get(Number(eq.exam_id)) || [];
        list.push(Number(eq.question_id));
        eqMap.set(Number(eq.exam_id), list);
      }

      const exams = examRows.map((ex) => {
        let targetClasses: string[] = [];
        if (ex.target_classes_json) {
          try {
            const parsed = JSON.parse(String(ex.target_classes_json));
            if (Array.isArray(parsed)) {
              targetClasses = parsed.map(String).filter(Boolean);
            }
          } catch {
            targetClasses = [];
          }
        }
        return {
          legacyId: Number(ex.id),
          title: String(ex.title || ''),
          subject: String(ex.subject || ''),
          examCode: String(ex.exam_code || '').trim().toUpperCase(),
          description: String(ex.description || ''),
          durationMinutes: Number(ex.duration_minutes) || 60,
          startTime: String(ex.start_time || ''),
          endTime: String(ex.end_time || ''),
          questionCount: Number(ex.question_count) || 10,
          kkm: Number(ex.kkm ?? 75),
          shuffleQuestions: Boolean(ex.shuffle_questions),
          shuffleOptions: Boolean(ex.shuffle_options),
          allowStudentViewResult: Boolean(ex.allow_student_view_result),
          isPublished: Boolean(ex.is_published),
          requireFullscreen: Boolean(ex.require_fullscreen),
          detectTabSwitch: Boolean(ex.detect_tab_switch),
          detectWindowBlur: Boolean(ex.detect_window_blur),
          blockCopyPaste: Boolean(ex.block_copy_paste),
          maxViolations: Number(ex.max_violations) || 3,
          violationAction:
            ex.violation_action === 'auto_submit' ? 'auto_submit' : 'suspend',
          proctorPin: String(ex.proctor_pin || '998877'),
          targetClasses,
          legacyQuestionIds: eqMap.get(Number(ex.id)) || [],
        };
      });

      res.json({
        stats,
        schoolSettings: {
          schoolName: stats.schoolName,
          examTheme: stats.examTheme,
          academicYear: stats.academicYear,
          footerText: stats.footerText,
        },
        students,
        questions,
        exams,
      });
    } catch (err: any) {
      const msg = err?.message || 'Gagal mengekspor data lama.';
      const status =
        msg.includes('Token') || msg.includes('kedaluwarsa') || msg.includes('Sertifikat')
          ? 401
          : 500;
      res.status(status).json({ error: msg });
    }
  });

  return router;
}
