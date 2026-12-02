import { useEffect, useState } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { AuditLogView } from './components/AuditLogView';
import { ExamManagementView } from './components/ExamManagementView';
import { ExamModeSettingsView } from './components/ExamModeSettingsView';
import { LoginView } from './components/LoginView';
import { QuestionBankView } from './components/QuestionBankView';
import { ResultsView } from './components/ResultsView';
import { SchoolSettingsView } from './components/SchoolSettingsView';
import { StudentAccountsView } from './components/StudentAccountsView';
import { StudentPortal } from './components/StudentPortal';
import { SuperAdminSettingsView } from './components/SuperAdminSettingsView';
import { TeacherAccountsView } from './components/TeacherAccountsView';
import { TeacherDashboard } from './components/TeacherDashboard';
import { TeacherLayout, TeacherTab } from './components/TeacherLayout';
import {
  getPublicPortalInfo,
  logoutFirebase,
  restoreSessionFromFirebaseUser,
  restoreStudentSessionFromStorage,
} from './lib/cbtFirestore';
import { auth, testConnection } from './lib/firebase';
import {
  AuthUser,
  ExamLookupResponse,
  PublicPortalInfo,
  UserRole,
} from './types/cbt';

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [initialLookup, setInitialLookup] = useState<ExamLookupResponse | null>(
    null
  );
  const [portalInfo, setPortalInfo] = useState<PublicPortalInfo | null>(null);
  const [teacherTab, setTeacherTab] = useState<TeacherTab>('dashboard');
  const [previewStudentMode, setPreviewStudentMode] = useState(false);
  const [booting, setBooting] = useState(true);

  const loadPortalInfo = async () => {
    try {
      const info = await getPublicPortalInfo();
      setPortalInfo(info);
    } catch {
      // ignore fallback
    }
  };

  useEffect(() => {
    let active = true;
    const withTimeout = <T,>(
      promise: Promise<T>,
      ms: number,
      fallback: T
    ): Promise<T> =>
      new Promise((resolve) => {
        const timer = window.setTimeout(() => resolve(fallback), ms);
        promise
          .then((val) => {
            window.clearTimeout(timer);
            resolve(val);
          })
          .catch(() => {
            window.clearTimeout(timer);
            resolve(fallback);
          });
      });

    const boot = async () => {
      try {
        void testConnection();
        const fbUser = await withTimeout<User | null>(
          new Promise<User | null>((resolve) => {
            const unsub = onAuthStateChanged(auth, (u) => {
              unsub();
              resolve(u);
            });
          }),
          6000,
          auth.currentUser
        );
        const [restoredGoogleUser, restoredStudent, info] = await Promise.all([
          withTimeout(
            restoreSessionFromFirebaseUser(fbUser).catch(() => null),
            7000,
            null
          ),
          withTimeout(
            restoreStudentSessionFromStorage().catch(() => null),
            5000,
            null
          ),
          withTimeout(
            getPublicPortalInfo().catch(() => null),
            6000,
            null
          ),
        ]);
        if (!active) return;
        if (info) setPortalInfo(info);
        const restored = restoredGoogleUser || restoredStudent;
        if (restored) setUser(restored);
      } finally {
        if (active) setBooting(false);
      }
    };
    boot();
    return () => {
      active = false;
    };
  }, []);

  const handleAuthSuccess = (params: {
    user: AuthUser;
    intendedMode: UserRole;
    initialExamLookup?: ExamLookupResponse | null;
  }) => {
    setInitialLookup(params.initialExamLookup || null);
    setUser(params.user);
    setTeacherTab('dashboard');
    setPreviewStudentMode(
      params.user.role !== 'siswa' &&
        params.intendedMode === 'siswa' &&
        Boolean(params.initialExamLookup)
    );
    loadPortalInfo();
  };

  const handleLogout = async () => {
    await logoutFirebase().catch(() => undefined);
    setUser(null);
    setInitialLookup(null);
    setPreviewStudentMode(false);
    loadPortalInfo();
  };

  if (booting) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="text-sm font-medium text-slate-500">
          Memuat sistem asesmen MKC CBT...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <LoginView
        portalInfo={portalInfo}
        onRefreshPortalInfo={loadPortalInfo}
        onSuccess={handleAuthSuccess}
      />
    );
  }

  if (user.role === 'siswa' || previewStudentMode) {
    return (
      <StudentPortal
        user={user}
        initialLookup={initialLookup}
        portalInfo={portalInfo}
        onExitPreview={
          user.role !== 'siswa'
            ? () => {
                setPreviewStudentMode(false);
                setInitialLookup(null);
              }
            : undefined
        }
        onLogout={handleLogout}
      />
    );
  }

  return (
    <TeacherLayout
      user={user}
      activeTab={teacherTab}
      onTabChange={setTeacherTab}
      onPreviewStudent={() => setPreviewStudentMode(true)}
      onLogout={handleLogout}
    >
      {teacherTab === 'dashboard' && (
        <TeacherDashboard
          user={user}
          onNavigate={setTeacherTab}
          onPortalUpdated={loadPortalInfo}
        />
      )}
      {teacherTab === 'questions' && <QuestionBankView user={user} />}
      {teacherTab === 'exams' && <ExamManagementView user={user} />}
      {teacherTab === 'exam-mode' && <ExamModeSettingsView user={user} />}
      {teacherTab === 'results' && <ResultsView user={user} />}
      {teacherTab === 'audit-log' && <AuditLogView user={user} />}
      {teacherTab === 'teachers' && user.role === 'super_admin' && (
        <TeacherAccountsView />
      )}
      {teacherTab === 'school-settings' && user.role === 'super_admin' && (
        <SchoolSettingsView
          onUpdated={(settings) => {
            setPortalInfo((prev) =>
              prev
                ? {
                    ...prev,
                    schoolName: settings.schoolName,
                    examTheme: settings.examTheme,
                    academicYear: settings.academicYear,
                    footerText: settings.footerText,
                  }
                : null
            );
            loadPortalInfo();
          }}
        />
      )}
      {teacherTab === 'super-admin-settings' && user.role === 'super_admin' && (
        <SuperAdminSettingsView
          user={user}
          onUserUpdated={(updated) => setUser(updated)}
        />
      )}
      {teacherTab === 'students' && <StudentAccountsView user={user} />}
    </TeacherLayout>
  );
}
