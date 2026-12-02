-- Skema SQLite Lokal untuk Aplikasi MKC CBT (Node.js)
-- Seluruh data disimpan secara mandiri pada masing-masing server/hosting Node.js
-- di file data/mkc_cbt.db (atau lokasi yang diatur pada DB_PATH di .env).
-- Tidak menggunakan database cloud eksternal (Vercel, Neon/PostgreSQL, maupun Firestore).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'siswa', -- 'super_admin' | 'guru' | 'siswa'
  class_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  access_pin TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS school_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_name TEXT NOT NULL DEFAULT 'SDN 09 SADANIANG',
  exam_theme TEXT NOT NULL DEFAULT 'Tes Akhir Semester',
  academic_year TEXT NOT NULL DEFAULT 'Tahun Pelajaran 2026/2027',
  footer_text TEXT NOT NULL DEFAULT '© Fikrul MKC · MKC CBT',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  type TEXT NOT NULL, -- 'pg' | 'isian' | 'benar_salah' | 'uraian'
  prompt TEXT NOT NULL,
  image_data TEXT,
  options_json TEXT,
  correct_answer TEXT NOT NULL,
  points REAL NOT NULL DEFAULT 10,
  difficulty TEXT NOT NULL DEFAULT 'sedang',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subject TEXT NOT NULL,
  exam_code TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL DEFAULT 60,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  question_count INTEGER NOT NULL DEFAULT 10,
  kkm INTEGER NOT NULL DEFAULT 75,
  shuffle_questions INTEGER NOT NULL DEFAULT 1,
  shuffle_options INTEGER NOT NULL DEFAULT 1,
  allow_student_view_result INTEGER NOT NULL DEFAULT 0,
  is_published INTEGER NOT NULL DEFAULT 1,
  require_fullscreen INTEGER NOT NULL DEFAULT 1,
  detect_tab_switch INTEGER NOT NULL DEFAULT 1,
  detect_window_blur INTEGER NOT NULL DEFAULT 1,
  block_copy_paste INTEGER NOT NULL DEFAULT 1,
  max_violations INTEGER NOT NULL DEFAULT 3,
  violation_action TEXT NOT NULL DEFAULT 'suspend',
  proctor_pin TEXT NOT NULL DEFAULT '998877',
  target_classes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exam_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  order_index INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS exam_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'in_progress',
  question_order_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  server_end_time TEXT NOT NULL,
  submitted_at TEXT,
  last_saved_at TEXT NOT NULL,
  violation_count INTEGER NOT NULL DEFAULT 0,
  auto_score REAL NOT NULL DEFAULT 0,
  essay_score REAL NOT NULL DEFAULT 0,
  max_possible_score REAL NOT NULL DEFAULT 100,
  final_score REAL NOT NULL DEFAULT 0,
  essay_graded INTEGER NOT NULL DEFAULT 0,
  teacher_notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS student_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES exam_sessions(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  answer_text TEXT NOT NULL DEFAULT '',
  is_flagged INTEGER NOT NULL DEFAULT 0,
  auto_points REAL NOT NULL DEFAULT 0,
  manual_points REAL NOT NULL DEFAULT 0,
  is_correct INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS violation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES exam_sessions(id) ON DELETE CASCADE,
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  violation_type TEXT NOT NULL,
  description TEXT NOT NULL,
  action_taken TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_questions_teacher ON questions(teacher_id);
CREATE INDEX IF NOT EXISTS idx_exams_teacher ON exams(teacher_id);
CREATE INDEX IF NOT EXISTS idx_exam_questions_exam ON exam_questions(exam_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exam_student ON exam_sessions(exam_id, student_id);
CREATE INDEX IF NOT EXISTS idx_answers_session ON student_answers(session_id);
CREATE INDEX IF NOT EXISTS idx_violations_exam ON violation_logs(exam_id);
