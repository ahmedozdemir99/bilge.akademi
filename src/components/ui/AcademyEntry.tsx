import { ArrowRight, GraduationCap, LibraryBig, Presentation } from 'lucide-react';

export type LoginEntry = 'student' | 'teacher';

export const loginEntries = [
  { id: 'student', title: 'Öğrenci Girişi', description: 'Dersler ve kişisel çalışmalar', icon: GraduationCap },
  { id: 'teacher', title: 'Öğretmen Girişi', description: 'Onaylı öğretmen hesapları', icon: Presentation },
] as const;

export function AcademyEntry({ onSelect, demoSignedIn }: {
  onSelect: (entry: LoginEntry) => void;
  demoSignedIn: boolean;
}) {
  return (
    <main className="grid min-h-dvh place-items-center bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100 sm:p-8">
      <section className="w-full max-w-xl rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-10" aria-labelledby="academy-entry-title">
        <div className="mb-5 grid size-12 place-items-center rounded-2xl bg-indigo-700 text-white">
          <LibraryBig aria-hidden="true" className="size-6" />
        </div>
        <h1 id="academy-entry-title" className="text-3xl font-bold tracking-tight sm:text-4xl">Bilge Akademi</h1>
        {demoSignedIn ? (
          <>
            <p className="mt-3 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              Oturumunuz açık. Yalnızca örnek verileri görmek için tanıtım bağlantısını gizli sekmede açın.
            </p>
            <a href="/" className="mt-6 inline-flex min-h-11 items-center rounded-xl bg-indigo-700 px-4 py-2 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700">
              Hesabıma dön <ArrowRight aria-hidden="true" className="ml-2 size-4" />
            </a>
          </>
        ) : (
          <>
            <p className="mt-3 text-sm leading-relaxed text-slate-600 dark:text-slate-300">Hesabınızla giriş yapın. Görünüm, hesabınızın yetkisine göre açılır.</p>
            <div className="mt-7 grid gap-3 sm:grid-cols-2">
              {loginEntries.map(({ id, title, description, icon: Icon }) => (
                <button key={id} type="button" onClick={() => onSelect(id)} aria-label={title} className="flex min-h-20 min-w-0 items-center gap-3 rounded-2xl border border-slate-200 p-3 text-left transition-colors hover:border-indigo-500 hover:bg-indigo-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700 dark:border-slate-700 dark:hover:border-indigo-400 dark:hover:bg-slate-800">
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
                    <Icon aria-hidden="true" className="size-5" />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-bold">{title}</span>
                    <span className="mt-1 block text-xs text-slate-600 dark:text-slate-300">{description}</span>
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
      </section>
    </main>
  );
}
