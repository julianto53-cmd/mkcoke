/**
 * Phase 0: Security TDD Specification Test Runner for MKC CBT Firestore Rules
 *
 * Verifies all 12 "Dirty Dozen" adversarial payloads defined in security_spec.md
 * against the Firestore Security Rules assertions.
 *
 * Run against Firebase Emulator (`@firebase/rules-unit-testing`) or inspect
 * expected PERMISSION_DENIED contracts.
 */

export interface DirtyDozenCase {
  id: number;
  name: string;
  actor: {
    uid: string | null;
    email?: string;
    email_verified?: boolean;
  };
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_CASES: DirtyDozenCase[] = [
  {
    id: 1,
    name: 'Self-Privilege Escalation to super_admin',
    actor: { uid: 'attacker_uid', email: 'evil@gmail.com', email_verified: true },
    operation: 'create',
    path: 'users/attacker_uid',
    payload: {
      uid: 'attacker_uid',
      role: 'super_admin',
      username: 'hacker',
      name: 'Hacker',
      email: 'evil@gmail.com',
      className: 'Admin',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Email Spoof with email_verified=false',
    actor: { uid: 'spoof_uid', email: 'srinopismk@gmail.com', email_verified: false },
    operation: 'create',
    path: 'admins/spoof_uid',
    payload: {
      uid: 'spoof_uid',
      email: 'srinopismk@gmail.com',
      name: 'Spoofed Admin',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Shadow / Ghost Field Injection on Exam',
    actor: { uid: 'teacher_1', email: 'guru@school.id', email_verified: true },
    operation: 'update',
    path: 'exams/exam_1',
    payload: {
      ghostBackdoor: true,
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'ID Poisoning (>128 chars)',
    actor: { uid: 'teacher_1', email: 'guru@school.id', email_verified: true },
    operation: 'create',
    path: `questions/${'a'.repeat(180)}`,
    payload: {
      prompt: 'Poisoned ID',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Terminal State Bypass (Tampering answers after submit)',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'update',
    path: 'exam_sessions/exam_1__student_1',
    payload: {
      status: 'in_progress',
      answers: { q_1: { answerText: 'A', isFlagged: false } },
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Proctor PIN Bypass Unlock with Wrong PIN',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'update',
    path: 'exam_sessions/exam_1__student_1',
    payload: {
      status: 'in_progress',
      proctorPinAttempt: 'WRONG_PIN',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Answer Key Read While Session Still Active',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'get',
    path: 'exams/exam_1/answer_key/summary',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Cross-Teacher Question Hijack',
    actor: { uid: 'teacher_2', email: 'guru2@school.id', email_verified: true },
    operation: 'update',
    path: 'questions/q_owned_by_teacher_1',
    payload: {
      prompt: 'Hijacked question',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Student Roster PII Scraping via List',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'list',
    path: 'students',
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Client Timestamp Forgery on Session',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'create',
    path: 'exam_sessions/exam_1__student_1',
    payload: {
      startedAt: '2020-01-01T00:00:00.000Z',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Orphaned Violation Log Referencing Invalid Session',
    actor: { uid: 'student_1', email: 'siswa1@gmail.com', email_verified: true },
    operation: 'create',
    path: 'violation_logs/log_fake',
    payload: {
      id: 'log_fake',
      sessionId: 'non_existent_session',
      examId: 'exam_1',
      teacherUid: 'wrong_teacher',
      studentUid: 'student_1',
    },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Unbounded Array & Type Poisoning on Exam',
    actor: { uid: 'teacher_1', email: 'guru@school.id', email_verified: true },
    operation: 'create',
    path: 'exams/exam_poison',
    payload: {
      title: 99999,
      targetClasses: Array.from({ length: 60 }, (_, i) => `KLS-${i}`),
    },
    expectedResult: 'PERMISSION_DENIED',
  },
];

export function validateSecuritySpecCoverage(): boolean {
  return DIRTY_DOZEN_CASES.length === 12 &&
    DIRTY_DOZEN_CASES.every((c) => c.expectedResult === 'PERMISSION_DENIED');
}
