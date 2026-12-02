# MKC CBT — Firestore Security Specification (Phase 0)

## 1. Data Invariants

1. **Identity & Privilege Integrity**:
   - All writes and non-public reads require `request.auth != null && request.auth.token.email_verified == true`.
   - `/users/{uid}` `role` cannot be self-assigned arbitrarily:
     - `super_admin` is restricted to the bootstrapped verified admin email (`srinopismk@gmail.com`) or existing `/admins/{uid}`.
     - `guru` requires an existing `/teachers/{teacherDocId}` document whose `email` strictly equals `request.auth.token.email`.
     - `siswa` requires an existing `/student_claims/{claimId}` document matching `incoming().claimId` and `incoming().username`.
   - Once created, `users/{uid}` `uid`, `role`, `email`, and `createdAt` are immutable for non-admins.
2. **PII & Secret Isolation**:
   - `/portal_meta/public` contains ONLY non-PII school branding and aggregate integer counters (`list` forbidden).
   - `/questions/{questionId}` (contains `correctAnswer`) is readable ONLY by the owning `teacherUid` or Super Admin.
   - `/exams/{examId}` (contains `proctorPin`) is readable ONLY by the owning `teacherUid` or Super Admin.
   - `/exams/{examId}/public_questions/{questionId}` contains NO `correctAnswer` and is listable only while `isPublished == true`.
   - `/exams/{examId}/answer_key/summary` is readable by students ONLY after their `/exam_sessions/{examId}__{uid}` reaches `'submitted'` or `'timed_out'`.
   - `/students/{studentId}` (contains `accessPin` for printable cards) is strictly isolated to Super Admin and authorized staff emails (`staffEmails`), never students.
   - `/student_claims/{claimId}` forbids `list` (`allow list: if false`) and stores only SHA-256 `pinHash`, never plaintext PINs.
3. **Referential & Temporal Integrity**:
   - All `createdAt`, `updatedAt`, `startedAt`, `lastSavedAt`, `occurredAt` timestamps must match `request.time`.
   - `exam_sessions` can only be created when `/exams/{examId}` exists, `isPublished == true`, `studentUid == request.auth.uid`, and `sessionId == examId + '__' + request.auth.uid`.
   - `violation_logs` can only be created when the referenced `/exam_sessions/{sessionId}` exists and `teacherUid` matches that session's `teacherUid`.
4. **Terminal State Locking**:
   - Once `/exam_sessions/{sessionId}.status` becomes `'submitted'` or `'timed_out'`, students are strictly blocked from modifying answers, violationCount, or status. Only the owning teacher or Super Admin may grade essays / update teacherNotes.
5. **Path Hardening & Boundary Limits**:
   - Every document ID path variable is guarded by `isValidId()` (`^[a-zA-Z0-9_\-]+$`, `size() <= 260` for composite `sessionId` or `<= 128` for standard IDs).
   - Every string and list enforces explicit `.size()` bounds and strict `keys().hasAll(...)` / `keys().hasOnly(...)` / `affectedKeys().hasOnly(...)` checks.

---

## 2. The "Dirty Dozen" Adversarial Payloads

| # | Attack Vector | Target Collection | Malicious Payload / Request | Expected Result |
|---|---------------|-------------------|-----------------------------|-----------------|
| 1 | Self-Privilege Escalation | `/users/{attackerUid}` | `{ uid: attackerUid, role: "super_admin", username: "hacker", name: "Hacker", email: "evil@gmail.com", className: "Admin", createdAt: request.time, updatedAt: request.time }` | `PERMISSION_DENIED` |
| 2 | Unverified Email Spoof | `/admins/{uid}` | `auth: { uid: "u1", token: { email: "srinopismk@gmail.com", email_verified: false } }` creating admin doc | `PERMISSION_DENIED` |
| 3 | Ghost / Shadow Field Injection | `/exams/{examId}` | Valid exam payload + `{ ghostBackdoor: true }` on create or update | `PERMISSION_DENIED` |
| 4 | ID Poisoning (>128 chars / invalid chars) | `/questions/{badId}` | `badId = "a".repeat(200)` or `"../evil"` | `PERMISSION_DENIED` |
| 5 | Post-Submit Answer Tampering (Terminal State Bypass) | `/exam_sessions/{examId}__u1` | Student updates `answers` or resets `status: "in_progress"` after `existing().status == "submitted"` | `PERMISSION_DENIED` |
| 6 | Proctor PIN Brute/Bypass Unlock | `/exam_sessions/{examId}__u1` | Student updates `status: "in_progress"` from `"suspended"` with `proctorPinAttempt: "0000"` (`!= exam.proctorPin`) | `PERMISSION_DENIED` |
| 7 | Answer Key Sneak Read During Active Exam | `/exams/{examId}/answer_key/summary` | Student reads answer key while `exam_sessions/{examId}__u1.status == "in_progress"` | `PERMISSION_DENIED` |
| 8 | Cross-Teacher Question Hijack | `/questions/{qId}` | Teacher B attempts `update` or `delete` on Question owned by `teacherUid == Teacher A` | `PERMISSION_DENIED` |
| 9 | Student Roster PII Scraping | `/students` | Student attempts `list` or `get` on `/students/{studentId}` | `PERMISSION_DENIED` |
| 10 | Timestamp Forgery | `/exam_sessions/{examId}__u1` | Student sets `startedAt` or `updatedAt` to a past client timestamp (`!= request.time`) | `PERMISSION_DENIED` |
| 11 | Orphaned Violation Log Injection | `/violation_logs/{logId}` | Payload referencing non-existent `sessionId` or mismatched `teacherUid` | `PERMISSION_DENIED` |
| 12 | Unbounded Array / Value Poisoning | `/exams/{examId}` | `targetClasses: Array(100).fill("X")` (`size() > 50`) or `title: 12345` (wrong type) | `PERMISSION_DENIED` |
