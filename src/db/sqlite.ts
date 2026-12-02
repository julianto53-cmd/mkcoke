import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import initSqlJs, { Database as SqlJsDatabase, SqlValue } from 'sql.js';

const require = createRequire(import.meta.url);

export interface StatementWrapper {
  get: (...params: unknown[]) => any;
  all: (...params: unknown[]) => any[];
  run: (...params: unknown[]) => {
    changes: number;
    lastInsertRowid: number;
  };
}

export interface DbWrapper {
  exec: (sql: string) => void;
  prepare: (sql: string) => StatementWrapper;
}

let rawDb: SqlJsDatabase | null = null;
let initPromise: Promise<void> | null = null;
let transactionDepth = 0;

let isDirty = false;
let debounceTimer: NodeJS.Timeout | null = null;
let maxWaitTimer: NodeJS.Timeout | null = null;
let activeFlushPromise: Promise<void> | null = null;
let shutdownHooksRegistered = false;

const PERSIST_DEBOUNCE_MS = 1200;
const PERSIST_MAX_WAIT_MS = 4000;

function resolveDbPath(): string {
  const configured = process.env.DB_PATH?.trim();
  if (configured) {
    return path.resolve(process.cwd(), configured);
  }
  return path.resolve(process.cwd(), 'data', 'mkc_cbt.db');
}

function clearPersistTimers(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (maxWaitTimer) {
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
  }
}

export function persistDbSync(): void {
  if (!rawDb) return;
  clearPersistTimers();
  isDirty = false;
  const dbPath = resolveDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const data = rawDb.export();
  const tmpPath = `${dbPath}.${process.pid}.sync.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(data));
  fs.renameSync(tmpPath, dbPath);
}

export async function flushDbToDisk(): Promise<void> {
  if (!rawDb) return;
  if (activeFlushPromise) {
    await activeFlushPromise;
    if (!isDirty) return;
  }

  clearPersistTimers();
  if (!isDirty) return;

  const runFlush = async () => {
    while (isDirty && rawDb) {
      isDirty = false;
      const dbPath = resolveDbPath();
      await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
      const data = rawDb.export();
      const tmpPath = `${dbPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmpPath, Buffer.from(data));
      await fs.promises.rename(tmpPath, dbPath);
    }
  };

  activeFlushPromise = runFlush().finally(() => {
    activeFlushPromise = null;
  });

  await activeFlushPromise;
}

function schedulePersistDb(): void {
  if (!rawDb) return;
  isDirty = true;

  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    void flushDbToDisk().catch((err) => {
      console.error('Async DB persist error:', err);
      isDirty = true;
    });
  }, PERSIST_DEBOUNCE_MS);
  if (typeof debounceTimer.unref === 'function') {
    debounceTimer.unref();
  }

  if (!maxWaitTimer) {
    maxWaitTimer = setTimeout(() => {
      void flushDbToDisk().catch((err) => {
        console.error('Async DB max-wait persist error:', err);
        isDirty = true;
      });
    }, PERSIST_MAX_WAIT_MS);
    if (typeof maxWaitTimer.unref === 'function') {
      maxWaitTimer.unref();
    }
  }
}

function registerShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;

  const flushOnExit = () => {
    if (isDirty) {
      try {
        persistDbSync();
      } catch (err) {
        console.error('Failed to flush DB on exit:', err);
      }
    }
  };

  process.once('beforeExit', flushOnExit);
  process.once('SIGINT', () => {
    flushOnExit();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    flushOnExit();
    process.exit(0);
  });
}

function normalizeBindParams(params: unknown[]): SqlValue[] {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (typeof p === 'number' || typeof p === 'string') return p;
    if (p instanceof Uint8Array) return p;
    return String(p);
  });
}

function initSchema(db: SqlJsDatabase): void {
  db.run(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      email TEXT,
      role TEXT NOT NULL DEFAULT 'siswa',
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
      type TEXT NOT NULL,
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
    CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    CREATE INDEX IF NOT EXISTS idx_questions_teacher ON questions(teacher_id);
    CREATE INDEX IF NOT EXISTS idx_exams_teacher ON exams(teacher_id);
    CREATE INDEX IF NOT EXISTS idx_exams_code ON exams(exam_code);
    CREATE INDEX IF NOT EXISTS idx_exam_questions_exam ON exam_questions(exam_id);
    CREATE INDEX IF NOT EXISTS idx_exam_questions_order ON exam_questions(exam_id, order_index);
    CREATE INDEX IF NOT EXISTS idx_sessions_exam_student ON exam_sessions(exam_id, student_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exam_status ON exam_sessions(exam_id, status);
    CREATE INDEX IF NOT EXISTS idx_answers_session ON student_answers(session_id);
    CREATE INDEX IF NOT EXISTS idx_answers_session_q ON student_answers(session_id, question_id);
    CREATE INDEX IF NOT EXISTS idx_violations_exam ON violation_logs(exam_id);
  `);
}

export async function initDb(): Promise<void> {
  if (rawDb) return;
  if (!initPromise) {
    initPromise = (async () => {
      const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
      const SQL = await initSqlJs({
        locateFile: () => wasmPath,
      });

      const dbPath = resolveDbPath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });

      const existed = fs.existsSync(dbPath);
      if (existed) {
        const fileBuffer = fs.readFileSync(dbPath);
        rawDb = new SQL.Database(fileBuffer);
      } else {
        rawDb = new SQL.Database();
      }

      initSchema(rawDb);
      persistDbSync();
      registerShutdownHooks();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

const dbWrapper: DbWrapper = {
  exec(sql: string) {
    if (!rawDb) {
      throw new Error('Database belum diinisialisasi.');
    }
    rawDb.run(sql);
  },
  prepare(sql: string): StatementWrapper {
    return {
      get(...params: unknown[]) {
        if (!rawDb) {
          throw new Error('Database belum diinisialisasi.');
        }
        const stmt = rawDb.prepare(sql);
        try {
          if (params.length > 0) {
            stmt.bind(normalizeBindParams(params));
          }
          if (!stmt.step()) {
            return undefined;
          }
          return stmt.getAsObject();
        } finally {
          stmt.free();
        }
      },
      all(...params: unknown[]) {
        if (!rawDb) {
          throw new Error('Database belum diinisialisasi.');
        }
        const stmt = rawDb.prepare(sql);
        const rows: any[] = [];
        try {
          if (params.length > 0) {
            stmt.bind(normalizeBindParams(params));
          }
          while (stmt.step()) {
            rows.push(stmt.getAsObject());
          }
          return rows;
        } finally {
          stmt.free();
        }
      },
      run(...params: unknown[]) {
        if (!rawDb) {
          throw new Error('Database belum diinisialisasi.');
        }
        const stmt = rawDb.prepare(sql);
        try {
          if (params.length > 0) {
            stmt.bind(normalizeBindParams(params));
          }
          stmt.step();
        } finally {
          stmt.free();
        }
        const changes = rawDb.getRowsModified();
        const rowIdRes = rawDb.exec('SELECT last_insert_rowid() AS id');
        const lastInsertRowid = Number(rowIdRes[0]?.values[0]?.[0] || 0);
        if (transactionDepth === 0) {
          schedulePersistDb();
        }
        return { changes, lastInsertRowid };
      },
    };
  },
};

export function getDb(): DbWrapper {
  if (!rawDb) {
    throw new Error('Database belum siap. Pastikan initDb() telah dipanggil.');
  }
  return dbWrapper;
}

export function runInTransaction<T>(fn: () => T): T {
  const db = getDb();
  const isOuter = transactionDepth === 0;
  if (isOuter) {
    db.exec('BEGIN');
  }
  transactionDepth += 1;
  try {
    const result = fn();
    transactionDepth -= 1;
    if (isOuter) {
      db.exec('COMMIT');
      schedulePersistDb();
    }
    return result;
  } catch (err) {
    transactionDepth = Math.max(0, transactionDepth - 1);
    if (isOuter) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}
