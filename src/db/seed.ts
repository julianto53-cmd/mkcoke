import { getDb, initDb } from './sqlite.ts';
import {
  getSchoolSettings,
  syncEnvSuperAdminIfConfigured,
} from './repository.ts';

let seedPromise: Promise<void> | null = null;

export function seedInitialDemoContent(ownerUserId: number): void {
  const db = getDb();
  const qCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM questions')
    .get() as { cnt: number };
  if (Number(qCountRow?.cnt) > 0) {
    return;
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const endTime = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

  const sampleQuestions = [
    {
      subject: 'Informatika & Literasi Digital',
      type: 'pg',
      prompt:
        'Dalam sistem basis data relasional (SQL), perintah yang digunakan untuk mengambil data tertentu dari tabel berdasarkan kondisi tertentu adalah...',
      optionsJson: JSON.stringify([
        { key: 'A', text: 'SELECT ... FROM ... WHERE ...' },
        { key: 'B', text: 'INSERT INTO ... VALUES ...' },
        { key: 'C', text: 'ALTER TABLE ... ADD COLUMN ...' },
        { key: 'D', text: 'DROP TABLE ... IF EXISTS ...' },
      ]),
      correctAnswer: 'A',
      points: 15,
      difficulty: 'mudah',
    },
    {
      subject: 'Informatika & Literasi Digital',
      type: 'pg',
      prompt:
        'Mengapa aplikasi ujian berbasis komputer (CBT) menggunakan timer yang disinkronkan dengan waktu server dibandingkan hanya mengandalkan jam perangkat siswa?',
      optionsJson: JSON.stringify([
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
      ]),
      correctAnswer: 'B',
      points: 15,
      difficulty: 'sedang',
    },
    {
      subject: 'Informatika & Literasi Digital',
      type: 'benar_salah',
      prompt:
        'Pernyataan: Browser web standar dapat mengunci sistem operasi perangkat siswa 100% tanpa bantuan aplikasi kiosk atau perangkat terkelola (managed device).',
      optionsJson: null,
      correctAnswer: 'SALAH',
      points: 15,
      difficulty: 'sedang',
    },
    {
      subject: 'Informatika & Literasi Digital',
      type: 'benar_salah',
      prompt:
        'Pernyataan: Prepared statement atau parameterized query pada SQL membantu melindungi aplikasi dari serangan SQL Injection.',
      optionsJson: null,
      correctAnswer: 'BENAR',
      points: 15,
      difficulty: 'mudah',
    },
    {
      subject: 'Informatika & Literasi Digital',
      type: 'isian',
      prompt:
        'Singkatan dari mekanisme keamanan web yang mencegah situs eksternal mengirimkan permintaan berbahaya atas nama sesi pengguna yang sedang login adalah ____ (4 huruf).',
      optionsJson: null,
      correctAnswer: 'CSRF,XSRF',
      points: 20,
      difficulty: 'sedang',
    },
    {
      subject: 'Informatika & Literasi Digital',
      type: 'uraian',
      prompt:
        'Jelaskan dua manfaat fitur autosave berkala pada aplikasi asesmen digital bagi siswa yang mengalami gangguan jaringan internet di sekolah.',
      optionsJson: null,
      correctAnswer:
        'Rubrik: (1) Jawaban tersimpan bertahap di server sehingga progres tidak hilang saat koneksi terputus; (2) Jawaban dapat dipulihkan otomatis saat koneksi kembali tanpa mengulang dari awal.',
      points: 20,
      difficulty: 'sulit',
    },
  ];

  const insertQ = db.prepare(
    `INSERT INTO questions (teacher_id, subject, type, prompt, image_data, options_json, correct_answer, points, difficulty, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
  );
  const createdQIds: number[] = [];
  for (const q of sampleQuestions) {
    const info = insertQ.run(
      ownerUserId,
      q.subject,
      q.type,
      q.prompt,
      q.optionsJson,
      q.correctAnswer,
      q.points,
      q.difficulty,
      nowIso,
      nowIso
    );
    createdQIds.push(Number(info.lastInsertRowid));
  }

  const existingExam = db
    .prepare("SELECT id FROM exams WHERE exam_code = 'UJIAN2026'")
    .get();
  if (!existingExam) {
    const examInfo = db
      .prepare(
        `INSERT INTO exams (
          teacher_id, title, subject, exam_code, description, duration_minutes,
          start_time, end_time, question_count, kkm, shuffle_questions, shuffle_options,
          allow_student_view_result, is_published, require_fullscreen, detect_tab_switch,
          detect_window_blur, block_copy_paste, max_violations, violation_action,
          proctor_pin, target_classes_json, created_at
        ) VALUES (?, ?, ?, 'UJIAN2026', ?, 45, ?, ?, ?, 75, 0, 0, 1, 1, 1, 1, 1, 1, 3, 'suspend', '998877', '[]', ?)`
      )
      .run(
        ownerUserId,
        'Penilaian Tengah Semester — Informatika & Keamanan Digital',
        'Informatika & Literasi Digital',
        'Asesmen digital berbasis CBT dengan pemantauan Exam Mode, autosave berkala, dan sinkronisasi waktu server.',
        startTime,
        endTime,
        createdQIds.length,
        nowIso
      );

    const examId = Number(examInfo.lastInsertRowid);
    const linkStmt = db.prepare(
      'INSERT INTO exam_questions (exam_id, question_id, order_index) VALUES (?, ?, ?)'
    );
    createdQIds.forEach((qId, idx) => {
      linkStmt.run(examId, qId, idx);
    });
  }
}

async function runSeed(): Promise<void> {
  await initDb();
  getDb();
  getSchoolSettings();
  await syncEnvSuperAdminIfConfigured();
}

export async function ensureSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = runSeed().catch((err) => {
      seedPromise = null;
      console.error('Database seed failed:', err);
      throw new Error('Gagal menyiapkan database Node.js CBT.', { cause: err });
    });
  }
  return seedPromise;
}
