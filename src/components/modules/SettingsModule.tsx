import { CloudDataNotice } from '../ui/CloudDataNotice';
import React, { useEffect, useState } from 'react';
import {
  Database,
  Loader2,
  LogIn,
  LogOut,
  Moon,
  RotateCcw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { useAcademy } from '../../context/AcademyContext';
import { uploadLocalToCloud, downloadCloudToLocal } from '../../lib/cloudBackup';
import { canTransferBackup, hasLinkedGoogle } from '../../utils/backupAccess';
import { WorkspaceRoleControl } from '../ui/WorkspaceRoleControl';
import { TeacherApprovals } from '../ui/TeacherApprovals';

export function SettingsModule() {
  const {
    user,
    profile,
    profileIssue,
    retryProfile,
    teacherCloudStatus,
    retryTeacherData,
    isDemoMode,
    setSignInOpen,
    signOutUser,
    updateProfileInfo,
    theme,
    setTheme,
    workspaceView,
    compactMode,
    setCompactMode,
    seedDemoToFirestore,
    resetDemoData,
  } = useAcademy();

  const [displayName, setDisplayName] = useState(profile?.displayName ?? '');
  const [schoolName, setSchoolName] = useState(profile?.schoolName ?? 'Bilge Akademi');
  const [branch, setBranch] = useState(profile?.branch ?? 'Genel Eğitim');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaveMessage, setProfileSaveMessage] = useState('');
  const [seeding, setSeeding] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');

  const canBackup = canTransferBackup(user);

  const runBackup = async (direction: 'upload' | 'download') => {
    if (!user || !canBackup || syncing) return;
    if (direction === 'download' && !window.confirm('Buluttaki eksik kayıtlar bu tarayıcının yerel demo arşivine kopyalanır. Bu kopya oturum kapatıldığında da görülebilir. Yalnızca kişisel cihazda devam edin. Devam edilsin mi?')) return;
    setSyncing(true);
    setSyncMessage('');
    try {
      const count = direction === 'upload'
        ? await uploadLocalToCloud(user.uid, profile?.role)
        : await downloadCloudToLocal(user.uid, profile?.role);
      setSyncMessage(direction === 'upload'
        ? `${count} yeni kayıt buluta eklendi. Mevcut bulut kayıtları korunmuştur.`
        : `${count} yeni kayıt yerel arşive eklendi. Yerel kayıtları görmek için oturumu kapatıp sayfayı yenileyin.`);
    } catch (error) {
      setSyncMessage(`İşlem tamamlanamadı: ${error instanceof Error ? error.message : 'Bilinmeyen hata'}`);
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    if (profile) {
      setDisplayName(profile.displayName);
      setSchoolName(profile.schoolName ?? 'Bilge Akademi');
      setBranch(profile.branch ?? 'Genel Eğitim');
    }
  }, [profile]);

  const handleProfileSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    setProfileSaveMessage('');
    try {
      if (!navigator.onLine) throw new Error('İnternet bağlantısı yok.');
      await Promise.race([
        updateProfileInfo(schoolName, branch, displayName),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Firebase yanıt vermedi. Bağlantınızı kontrol edip yeniden deneyin.')), 12000)),
      ]);
      setProfileSaveMessage('Profil bilgileri kaydedildi.');
    } catch (error) {
      setProfileSaveMessage(error instanceof Error ? error.message : 'Profil kaydedilemedi.');
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
          Platform Tercihleri ve Güvenlik
        </p>
        <h1 className="mt-1 text-2xl sm:text-3xl font-semibold text-navy-900 dark:text-white tracking-tight">
          Ayarlar ve Hesap Yönetimi
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Oturumunuzu, görünüm temanızı ve veri ayarlarınızı yönetin.
        </p>
      </div>

      <TeacherApprovals />

      {/* Account & Auth */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-navy-900 dark:text-white">
              Kimlik Doğrulama ve Bulut Eşitleme
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {user
                ? `Hesap açık · ${user.email ?? user.displayName ?? 'Bilge Akademi'}${hasLinkedGoogle(user) ? ' · Google bağlı' : ''}`
                : 'Şu anda yerel tarayıcı destekli Demo Modundasınız. Kalıcı bulut kayıtları için hesabınızla giriş yapın.'}
            </p>
          </div>
          {user ? (
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogOut className="w-4 h-4" />
              <span>Oturumu Kapat</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setSignInOpen(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-navy-900 text-white hover:bg-navy-800 dark:bg-teal-600 dark:hover:bg-teal-500 cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogIn className="w-4 h-4" />
              <span>Giriş Yap</span>
            </button>
          )}
        </div>

        {profileIssue && <CloudDataNotice status={profileIssue} onRetry={retryProfile} label="Hesap profili" />}
        {user && profile && (
          <form onSubmit={handleProfileSave} className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="prof-name" className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                Ad Soyad
              </label>
              <input
                id="prof-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={100}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label htmlFor="prof-school" className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                Okul / Kurum
              </label>
              <input
                id="prof-school"
                type="text"
                value={schoolName}
                onChange={(e) => setSchoolName(e.target.value)}
                maxLength={120}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label htmlFor="prof-branch" className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                Branş / Alan
              </label>
              <input
                id="prof-branch"
                type="text"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                maxLength={80}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
            {profileSaveMessage && <p role="status" className="sm:col-span-3 text-sm text-slate-700 dark:text-slate-200">{profileSaveMessage}</p>}
            <div className="sm:col-span-3 flex justify-end">
              <button
                type="submit"
                disabled={savingProfile}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-navy-900 text-white hover:bg-navy-800 dark:bg-teal-600 dark:hover:bg-teal-500 disabled:opacity-60 cursor-pointer"
              >
                {savingProfile ? 'Kaydediliyor...' : 'Profil Bilgilerini Kaydet'}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Theme & Role View Preferences */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-6">
        <h2 className="text-base font-semibold text-navy-900 dark:text-white">
          Görünüm ve Çalışma Modu
        </h2>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <p className="mb-2 text-sm font-medium text-slate-700 dark:text-slate-300">
              Renk Teması
            </p>
            <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1.5 dark:bg-slate-950">
              <button
                type="button"
                onClick={() => setTheme('light')}
                aria-pressed={theme === 'light'}
                className="appearance-option cursor-pointer"
              >
                <Sun aria-hidden="true" className="size-4 shrink-0" />
                <span>Açık Tema</span>
              </button>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                aria-pressed={theme === 'dark'}
                className="appearance-option cursor-pointer"
              >
                <Moon aria-hidden="true" className="size-4 shrink-0" />
                <span>Koyu Tema</span>
              </button>
            </div>
          </div>

          <div>
            <p className="mb-2 text-sm font-medium text-slate-700 dark:text-slate-300">
              {isDemoMode ? 'Demo Görünümü' : 'Hesap Görünümü'}
            </p>
            <WorkspaceRoleControl />
          </div>
        </div>

        <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
          <div>
            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
              Yoğun Tablo Görünümü
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Öğrenci ve sınav tablolarında daha fazla satırı tek ekranda gösterir.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={compactMode}
            onClick={() => setCompactMode(!compactMode)}
            className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer ${
              compactMode ? 'bg-teal-600' : 'bg-slate-300 dark:bg-slate-700'
            }`}
          >
            <span
              className={`block w-5 h-5 rounded-full bg-white transition-transform ${
                compactMode ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      </section>

      {/* Data Tools & Privacy */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-teal-600 dark:text-teal-400" />
          <h2 className="text-base font-semibold text-navy-900 dark:text-white">
            Veri Yönetimi ve Gizlilik İlkeleri
          </h2>
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
          Öğrenci verileri Firestore güvenlik kurallarıyla yalnızca ilgili öğretmenin kimliğine
          (<code className="font-mono text-xs">teacherId == auth.uid</code>) kilitlidir. Yapay zekâ
          analizine gönderilen verilerden ad-soyad, okul numarası ve kişisel rehberlik notları
          otomatik olarak çıkarılır.
        </p>

        <section aria-label="Bulut yedekleme ve geri yükleme" className="space-y-3 rounded-xl border border-teal-500/30 p-4">
          <h3 className="font-semibold text-sm">Bulut Yedekleme ve Geri Yükleme</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Bu aktarım için doğrulanmış Bilge Akademi hesabı yeterlidir. Google Drive ve Ortak Deneme arşivi ayrı işlemlerdir ve Google hesabı bağlantısı gerektirir.
            Öğretmen verileri yalnızca onaylı öğretmen hesaplarında aktarılır. Yalnızca eksik kayıtlar eklenir; mevcut kayıtların üzerine yazılmaz.
            Hazır demo örnekleri ve başka bir hesaba ait yerel kopyalar buluta yüklenmez.
          </p>
          {canBackup ? (
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={syncing} onClick={() => void runBackup('upload')}
                className="rounded-lg bg-teal-600 px-4 py-2 text-sm text-white disabled:opacity-50">
                Yerel Kayıtları Buluta Yedekle
              </button>
              <button type="button" disabled={syncing} onClick={() => void runBackup('download')}
                className="rounded-lg border border-slate-400 px-4 py-2 text-sm disabled:opacity-50">
                Buluttan Bu Tarayıcıya Geri Yükle
              </button>
            </div>
          ) : user ? (
            <p role="status" className="text-xs">İşlem yapmak için e-posta adresinizi doğrulayın ve yeniden giriş yapın.</p>
          ) : (
            <button type="button" onClick={() => setSignInOpen(true)} className="rounded-lg border border-slate-400 px-4 py-2 text-sm">
              Yedekleme İçin Giriş Yap
            </button>
          )}
          {syncing && <p role="status" className="text-sm">Kayıtlar işleniyor...</p>}
          {syncMessage && <p role="status" className="text-sm">{syncMessage}</p>}
        </section>

        {user && workspaceView === 'teacher' && teacherCloudStatus !== 'ready' && (
          <CloudDataNotice status={teacherCloudStatus} onRetry={retryTeacherData} />
        )}
        <div className="control-grid gap-3 pt-2">
          {user && workspaceView === 'teacher' && (
            <button
              type="button"
              disabled={seeding || teacherCloudStatus !== 'ready'}
              onClick={async () => {
                setSeeding(true);
                try {
                  await seedDemoToFirestore();
                } finally {
                  setSeeding(false);
                }
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
            >
              {seeding ? <Loader2 className="w-4 h-4 animate-spin" /> : <Database className="w-4 h-4 text-teal-600" />}
              <span>{seeding ? 'Yükleniyor...' : 'Örnek Sınıfları Firestore Hesabıma Ekle'}</span>
            </button>
          )}
          {isDemoMode && (
            <button
              type="button"
              onClick={resetDemoData}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4 text-gold-600" />
              <span>Demo Örnek Verilerini Sıfırla</span>
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
