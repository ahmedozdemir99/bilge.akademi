import { formatPracticeForAnalysis } from '../../src/utils/practiceAnalysis';
import firebaseConfig from '../../firebase-applet-config.json';

interface D1PreparedStatement {
  bind(...values: Array<string | number>): D1PreparedStatement;
  run<T = unknown>(): Promise<{ results?: T[] }>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<Array<{ results?: T[] }>>;
}

interface PagesEnv {
  GEMINI_API_KEY?: string;
  'Gemini API Key'?: string;
  AI_LIMITS?: D1Database;
}

interface PagesContext {
  request: Request;
  env: PagesEnv;
  params: { path?: string | string[] };
}

const PRIMARY_MODEL = 'gemini-3.8-flash';
const FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const ALLOWED_TTS_VOICES = new Set(['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']);
const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

const PRIMARY_TIMEOUT_MS = 15000;
const FALLBACK_TIMEOUT_MS = 12000;
const ASSISTANT_FAST_TIMEOUT_MS = 20000;
const DISCOVERY_TIMEOUT_MS = 6000;
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;

interface DiscoveredModelsCache {
  keyHash: string;
  expiresAt: number;
  primary: string | null;
  fallback: string | null;
  extras: string[];
  tts: string | null;
}

let discoveredModelsCache: DiscoveredModelsCache | null = null;

function getKeyFingerprint(apiKey: string): string {
  return `${apiKey.slice(0, 6)}:${apiKey.slice(-6)}:${apiKey.length}`;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      ...(extraHeaders ?? {}),
    },
  });
}

async function verifyFirebaseUser(request: Request): Promise<{ uid: string } | null> {
  const authorization = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const idToken = match?.[1]?.trim();
  if (!idToken || idToken.length > 8192 || !firebaseConfig.apiKey) return null;

  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!response.ok) return null;

    const payload = await response.json() as {
      users?: Array<{ localId?: string; emailVerified?: boolean; disabled?: boolean }>;
    };
    const user = payload.users?.[0];
    if (!user?.localId || user.emailVerified !== true || user.disabled === true) return null;
    return { uid: user.localId };
  } catch {
    return null;
  }
}

const AI_RATE_LIMITS = {
  shortWindowMs: 10 * 60 * 1000,
  shortWindowMax: 20,
  dailyWindowMs: 24 * 60 * 60 * 1000,
  dailyWindowMax: 150,
} as const;

async function consumeAIUsageLimit(
  db: D1Database,
  uid: string,
  now = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const shortStart = Math.floor(now / AI_RATE_LIMITS.shortWindowMs) * AI_RATE_LIMITS.shortWindowMs;
  const dailyStart = Math.floor(now / AI_RATE_LIMITS.dailyWindowMs) * AI_RATE_LIMITS.dailyWindowMs;
  const statement = (bucket: string, windowStart: number, max: number) =>
    db.prepare(`INSERT INTO ai_usage_limits (uid, bucket, window_start, request_count)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(uid, bucket, window_start) DO UPDATE
      SET request_count = request_count + 1
      WHERE request_count < ?
      RETURNING request_count`).bind(uid, bucket, windowStart, max);

  const results = await db.batch([
    statement('10m', shortStart, AI_RATE_LIMITS.shortWindowMax),
    statement('daily', dailyStart, AI_RATE_LIMITS.dailyWindowMax),
  ]);
  const shortAllowed = (results[0]?.results?.length ?? 0) > 0;
  const dailyAllowed = (results[1]?.results?.length ?? 0) > 0;

  if (!shortAllowed || !dailyAllowed) {
    const nextWindow = !shortAllowed
      ? shortStart + AI_RATE_LIMITS.shortWindowMs
      : dailyStart + AI_RATE_LIMITS.dailyWindowMs;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((nextWindow - now) / 1000)),
    };
  }

  // Keep the small usage table bounded without adding work to every request.
  if (now - dailyStart < 60_000) {
    await db.prepare('DELETE FROM ai_usage_limits WHERE window_start < ?').bind(dailyStart).run();
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

function getApiKey(env: PagesEnv): string | null {
  const configuredKeys = [env.GEMINI_API_KEY, env['Gemini API Key']];
  return configuredKeys
    .map((key) => key?.trim())
    .find((key) => key && key !== 'MY_GEMINI_API_KEY') ?? null;
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof Error) {
    if (err.name === 'AbortError') return true;
    const msg = err.message;
    return (
      msg.includes('GEMINI_TIMEOUT') ||
      msg.includes('DEADLINE_EXCEEDED') ||
      msg.includes('504') ||
      msg.toLowerCase().includes('timed out') ||
      msg.toLowerCase().includes('timeout')
    );
  }
  const raw = String(err);
  return raw.includes('GEMINI_TIMEOUT') || raw.includes('DEADLINE_EXCEEDED') || raw.includes('504');
}

function isModelNotFoundError(msg: string): boolean {
  return (
    msg.includes('NOT_FOUND') ||
    msg.includes('404 ') ||
    msg.startsWith('404') ||
    msg.toLowerCase().includes('is not found') ||
    msg.toLowerCase().includes('not supported for generatecontent')
  );
}

function isQuotaError(msg: string): boolean {
  return (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('429 ') ||
    msg.startsWith('429') ||
    msg.toLowerCase().includes('quota')
  );
}

function isPermanentError(msg: string): boolean {
  return (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('401 ') ||
    msg.includes('403 ') ||
    msg.includes('INVALID_ARGUMENT')
  );
}

function formatGeminiError(rawOrErr: unknown): { status: number; message: string; code: string } {
  const raw = rawOrErr instanceof Error ? rawOrErr.message : String(rawOrErr);

  if (
    raw.includes('API_KEY_INVALID') ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('401') ||
    raw.includes('403')
  ) {
    return {
      status: 403,
      code: 'AUTH_ERROR',
      message:
        'Gemini API anahtarı geçersiz veya yetkisiz görünüyor. Yönetici, sitenin GEMINI_API_KEY ayarını kontrol edebilir.',
    };
  }
  if (isTimeoutError(rawOrErr)) {
    return {
      status: 504,
      code: 'TIMEOUT',
      message:
        'Yapay zekâ isteği zaman aşımına uğradı. Lütfen birkaç saniye sonra tekrar deneyin.',
    };
  }
  if (isQuotaError(raw)) {
    return {
      status: 429,
      code: 'QUOTA_EXHAUSTED',
      message:
        'Gemini API anahtarının kullanım kotası veya hız sınırı doldu (429). Başka modele otomatik geçiş bunu çözmez; kota yenilendiğinde yeniden deneyin veya Google AI Studio > Usage bölümünden ilgili proje ve model kotasını kontrol edin.',
    };
  }
  if (isModelNotFoundError(raw)) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message:
        'İstenen yapay zekâ modeli bulunamadı veya şu anda bu API anahtarıyla erişilemiyor. Lütfen daha sonra tekrar deneyin.',
    };
  }
  return {
    status: 500,
    code: 'UPSTREAM_ERROR',
    message:
      'Yapay zekâ servisine bağlanırken bir hata oluştu. Lütfen birkaç saniye sonra tekrar deneyin.',
  };
}

interface GeminiRestResult {
  text: string;
  modelUsed: string;
}

function supportsLowThinking(model: string): boolean {
  const m = model.toLowerCase();
  if (m.includes('lite') || m.includes('2.5')) return false;
  return m.startsWith('gemini-4') || m.startsWith('gemini-3');
}

function rankTextFlashModels(modelIds: string[]): {
  primary: string | null;
  fallback: string | null;
  extras: string[];
} {
  const disallowedFragments = [
    'embedding',
    'imagen',
    'veo',
    'lyria',
    'aqa',
    'tts',
    'image',
    'live',
    'transcribe',
    'audio',
    'robotics',
    'computer-use',
    'deep-research',
    'customtools',
    'exp-image',
    'bisect',
  ];

  const isLegacyDeprecated = (id: string) =>
    /(^|-)gemini-(1\.0|1\.5|2\.0|pro($|-))/.test(id) || id === 'gemini-pro';

  const candidates = modelIds
    .map((id) => id.replace(/^models\//, '').trim())
    .filter((id) => id.startsWith('gemini'))
    .filter((id) => !disallowedFragments.some((frag) => id.includes(frag)))
    .filter((id) => !isLegacyDeprecated(id));

  const scorePrimary = (id: string): number => {
    if (id === PRIMARY_MODEL) return 1000;
    if (/^gemini-4.*flash|^gemini-4-hydrogen/.test(id)) return 950;
    if (/^gemini-3\.\d+-flash(?!-lite)/.test(id)) return 900;
    if (/^gemini-3-flash(?!-lite)/.test(id)) return 870;
    if (id === 'gemini-flash-latest') return 840;
    if (/flash(?!-lite)/.test(id) && !id.includes('2.5')) return 800;
    if (/^gemini-2\.5-flash(?!-lite)/.test(id)) return 650;
    if (/flash/.test(id)) return 500;
    return 100;
  };

  const scoreFallback = (id: string): number => {
    if (id === FALLBACK_MODEL) return 1000;
    if (/^gemini-3\.\d+-flash-lite/.test(id)) return 950;
    if (/^gemini-3-flash-lite/.test(id)) return 900;
    if (id === 'gemini-flash-lite-latest') return 860;
    if (/flash-lite/.test(id) && !id.includes('2.5')) return 820;
    if (/^gemini-2\.5-flash-lite/.test(id)) return 650;
    if (/lite/.test(id)) return 550;
    if (/flash/.test(id)) return 400;
    return 100;
  };

  const sortedPrimary = [...candidates].sort((a, b) => scorePrimary(b) - scorePrimary(a));
  const primary = sortedPrimary[0] ?? null;

  const sortedFallback = [...candidates]
    .filter((id) => id !== primary)
    .sort((a, b) => scoreFallback(b) - scoreFallback(a));
  const fallback = sortedFallback[0] ?? null;
  const extras = sortedFallback.slice(1, 3);

  return { primary, fallback, extras };
}

function pickBestTtsModel(modelIds: string[]): string | null {
  const candidates = modelIds
    .map((id) => id.replace(/^models\//, '').trim())
    .filter((id) => id.startsWith('gemini') && id.includes('tts'));
  if (candidates.length === 0) return null;
  const preferred = [
    TTS_MODEL,
    'gemini-3.8-flash-tts',
    'gemini-3.1-flash-lite-tts',
  ];
  for (const p of preferred) {
    if (candidates.includes(p)) return p;
  }
  return candidates.find((id) => id.includes('flash-lite-tts')) ?? candidates[0] ?? null;
}

async function discoverAccessibleModels(apiKey: string): Promise<DiscoveredModelsCache> {
  const keyHash = getKeyFingerprint(apiKey);
  if (
    discoveredModelsCache &&
    discoveredModelsCache.keyHash === keyHash &&
    discoveredModelsCache.expiresAt > Date.now()
  ) {
    return discoveredModelsCache;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100`,
      {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      }
    );
    if (!res.ok) {
      return { keyHash, expiresAt: Date.now() + 30_000, primary: null, fallback: null, extras: [], tts: null };
    }
    const payload = (await res.json().catch(() => ({}))) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const generateContentIds = (payload.models ?? [])
      .filter(
        (m) =>
          typeof m.name === 'string' &&
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent')
      )
      .map((m) => m.name as string);

    const { primary, fallback, extras } = rankTextFlashModels(generateContentIds);
    const tts = pickBestTtsModel(generateContentIds);

    discoveredModelsCache = {
      keyHash,
      expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
      primary,
      fallback,
      extras,
      tts,
    };
    return discoveredModelsCache;
  } catch {
    return { keyHash, expiresAt: Date.now() + 30_000, primary: null, fallback: null, extras: [], tts: null };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callGeminiModel(
  apiKey: string,
  model: string,
  prompt: string,
  opts: {
    systemInstruction?: string;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    useLowThinking?: boolean;
    timeoutMs?: number;
  }
): Promise<GeminiRestResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const generationConfig: Record<string, unknown> = {};
  if (opts.responseMimeType) generationConfig.responseMimeType = opts.responseMimeType;
  if (opts.responseSchema) generationConfig.responseSchema = opts.responseSchema;
  if (opts.useLowThinking && supportsLowThinking(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
  }

  const payload: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
  };
  if (opts.systemInstruction) {
    payload.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), opts.timeoutMs ?? PRIMARY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; status?: string; code?: number };
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    };

    controller.signal.throwIfAborted();
    if (!res.ok) {
      const errMsg = data.error?.message || data.error?.status || `HTTP ${res.status}`;
      throw new Error(`${res.status} ${errMsg}`);
    }

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');

    return { text, modelUsed: model };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('GEMINI_TIMEOUT: Yapay zekâ isteği zaman aşımına uğradı.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function generateResilient(
  apiKey: string,
  prompt: string,
  opts: {
    systemInstruction?: string;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    preferFastModel?: boolean;
  } = {}
): Promise<GeminiRestResult> {
  const keyHash = getKeyFingerprint(apiKey);
  const cached =
    discoveredModelsCache &&
    discoveredModelsCache.keyHash === keyHash &&
    discoveredModelsCache.expiresAt > Date.now()
      ? discoveredModelsCache
      : null;

  const initialQueue: Array<{ model: string; useLowThinking: boolean; timeoutMs: number }> = [];
  const pushUnique = (model: string | null | undefined, useLowThinking: boolean, timeoutMs: number) => {
    if (!model) return;
    if (initialQueue.some((entry) => entry.model === model)) return;
    initialQueue.push({ model, useLowThinking, timeoutMs });
  };

  if (opts.preferFastModel) {
    pushUnique(cached?.fallback ?? FALLBACK_MODEL, false, ASSISTANT_FAST_TIMEOUT_MS);
  }
  if (cached?.primary) {
    pushUnique(cached.primary, true, PRIMARY_TIMEOUT_MS);
    pushUnique(cached.fallback, false, FALLBACK_TIMEOUT_MS);
  }
  pushUnique(PRIMARY_MODEL, true, PRIMARY_TIMEOUT_MS);
  pushUnique(FALLBACK_MODEL, false, FALLBACK_TIMEOUT_MS);

  let lastError: unknown = null;
  let sawModelNotFound = false;

  for (const entry of initialQueue) {
    try {
      return await callGeminiModel(apiKey, entry.model, prompt, {
        ...opts,
        useLowThinking: entry.useLowThinking,
        timeoutMs: entry.timeoutMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If a model rejects thinkingConfig with INVALID_ARGUMENT, retry that same model without thinkingConfig.
      if (entry.useLowThinking && msg.includes('INVALID_ARGUMENT') && msg.toLowerCase().includes('thinking')) {
        try {
          return await callGeminiModel(apiKey, entry.model, prompt, {
            ...opts,
            useLowThinking: false,
            timeoutMs: entry.timeoutMs,
          });
        } catch (retryErr) {
          lastError = retryErr;
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          if (isPermanentError(retryMsg) || isQuotaError(retryMsg)) throw retryErr;
          if (isModelNotFoundError(retryMsg)) sawModelNotFound = true;
          continue;
        }
      }

      if (isPermanentError(msg) || isQuotaError(msg)) {
        // Quota is project/API-key scoped; trying another model only burns more requests.
        throw err;
      }
      if (isModelNotFoundError(msg)) {
        sawModelNotFound = true;
      }
      lastError = err;
    }
  }

  // If static models were not found for this API key, dynamically discover active Flash / Flash-Lite models.
  if (sawModelNotFound) {
    const discovered = await discoverAccessibleModels(apiKey);
    const dynamicQueue: Array<{ model: string; useLowThinking: boolean; timeoutMs: number }> = [];
    const triedSet = new Set(initialQueue.map((e) => e.model));

    for (const candidate of [discovered.primary, discovered.fallback, ...discovered.extras]) {
      if (candidate && !triedSet.has(candidate)) {
        dynamicQueue.push({
          model: candidate,
          useLowThinking: candidate === discovered.primary,
          timeoutMs: candidate === discovered.primary ? PRIMARY_TIMEOUT_MS : FALLBACK_TIMEOUT_MS,
        });
        triedSet.add(candidate);
      }
    }

    for (const entry of dynamicQueue) {
      try {
        return await callGeminiModel(apiKey, entry.model, prompt, {
          ...opts,
          useLowThinking: entry.useLowThinking,
          timeoutMs: entry.timeoutMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPermanentError(msg) || isQuotaError(msg)) throw err;
        lastError = err;
      }
    }
  }

  throw lastError ?? new Error('500 Yapay zekâ yanıtı oluşturulamadı.');
}

function safeParseJson<T = Record<string, unknown>>(rawText: string): T {
  const cleaned = (rawText || '{}')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned || '{}') as T;
}

function toArabicIndicNumber(n: number): string {
  return String(n)
    .split('')
    .map((ch) => ARABIC_DIGITS[Number(ch)] ?? ch)
    .join('');
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    });
  }

  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');

  /* ---------------- HEALTH CHECK ---------------- */
  if (route === 'health' && request.method === 'GET') {
    const cached =
      discoveredModelsCache && discoveredModelsCache.expiresAt > Date.now()
        ? discoveredModelsCache
        : null;
    return jsonResponse({
      ok: true,
      runtime: 'cloudflare-pages',
      aiConfigured: Boolean(getApiKey(env)),
      model: cached?.primary ?? PRIMARY_MODEL,
      fallbackModel: cached?.fallback ?? FALLBACK_MODEL,
      ttsModel: cached?.tts ?? TTS_MODEL,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  /* ---------------- QURAN ARABIC SCRIPT PROXY ---------------- */
  if (route === 'quran/arabic' && request.method === 'GET') {
    const type = String(url.searchParams.get('type') || '');
    const ref = String(url.searchParams.get('ref') || '');
    if (type !== 'surah' && type !== 'ayah') {
      return jsonResponse({ error: 'Geçersiz tür. surah veya ayah bekleniyor.' }, 400);
    }
    if (!/^\d+(:\d+)?$/.test(ref)) {
      return jsonResponse({ error: 'Geçersiz sure/ayet referansı.' }, 400);
    }

    try {
      const endpoint =
        type === 'surah'
          ? `https://api.alquran.cloud/v1/surah/${ref}/quran-uthmani`
          : `https://api.alquran.cloud/v1/ayah/${ref}/quran-uthmani`;
      const upstream = await fetch(endpoint);
      if (!upstream.ok) {
        return jsonResponse({ error: 'Arapça mushaf metni alınamadı.' }, 502);
      }
      const payload = (await upstream.json()) as {
        data?: {
          text?: string;
          ayahs?: Array<{ numberInSurah: number; text: string }>;
        };
      };

      if (type === 'ayah' && payload.data?.text) {
        return jsonResponse(
          { arabicText: payload.data.text.trim() },
          200,
          { 'Cache-Control': 'public, max-age=86400' }
        );
      }

      if (type === 'surah' && Array.isArray(payload.data?.ayahs)) {
        const surahNo = Number(ref);
        const basmalaPrefix = 'بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ';
        let basmala: string | undefined;
        const formattedAyahs = payload.data.ayahs.map((a, idx) => {
          let text = a.text.trim();
          if (surahNo !== 1 && surahNo !== 9 && idx === 0 && text.startsWith(basmalaPrefix)) {
            basmala = basmalaPrefix;
            text = text.slice(basmalaPrefix.length).trim();
          }
          return `${text} ﴿${toArabicIndicNumber(a.numberInSurah)}﴾`;
        });
        return jsonResponse(
          { arabicText: formattedAyahs.join(' '), basmala },
          200,
          { 'Cache-Control': 'public, max-age=86400' }
        );
      }

      return jsonResponse({ error: 'Beklenmeyen API yanıtı.' }, 502);
    } catch {
      return jsonResponse({ error: 'Arapça metin sunucusuna ulaşılamadı.' }, 502);
    }
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Geçersiz istek yöntemi.' }, 405);
  }

  // Other websites must not spend the server's AI quota from a visitor's browser.
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) {
    return jsonResponse({ error: 'Bu istek kabul edilmiyor.' }, 403);
  }

  const firebaseUser = await verifyFirebaseUser(request);
  if (!firebaseUser) {
    return jsonResponse(
      { error: 'Yapay zekâ hizmeti için doğrulanmış hesabınızla giriş yapın.', code: 'AUTH_REQUIRED' },
      401,
      { 'WWW-Authenticate': 'Bearer' },
    );
  }

  const apiKey = getApiKey(env);
  if (!apiKey) {
    return jsonResponse(
      {
        error:
          'Yapay zekâ servisi henüz yapılandırılmadı. Site yöneticisinin GEMINI_API_KEY gizli değişkenini tanımlaması gerekiyor.',
        code: 'MISSING_API_KEY',
      },
      503
    );
  }

  if (route === 'ai/connection') {
    const headers = { 'Cache-Control': 'no-store' };
    try {
      const upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (upstream.ok) return jsonResponse({ ok: true }, 200, headers);

      const body = await upstream.json().catch(() => null) as { error?: { status?: string; message?: string } } | null;
      const error = formatGeminiError(`${upstream.status} ${body?.error?.status ?? ''} ${body?.error?.message ?? ''}`);
      return jsonResponse({ error: error.message, code: error.code }, error.status, headers);
    } catch (error) {
      const formatted = formatGeminiError(error);
      return jsonResponse({ error: formatted.message, code: formatted.code }, formatted.status, headers);
    }
  }

  if (!env.AI_LIMITS) {
    return jsonResponse(
      { error: 'Yapay zekâ kullanım sınırı şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin.', code: 'RATE_LIMIT_UNAVAILABLE' },
      503,
    );
  }

  try {
    const usage = await consumeAIUsageLimit(env.AI_LIMITS, firebaseUser.uid);
    if (!usage.allowed) {
      return jsonResponse(
        { error: 'Kullanım sınırına ulaştınız. Belirtilen süre geçince yeniden deneyin.', code: 'RATE_LIMITED' },
        429,
        { 'Retry-After': String(usage.retryAfterSeconds), 'Cache-Control': 'no-store' },
      );
    }
  } catch {
    return jsonResponse(
      { error: 'Kullanım sınırı denetlenemedi. Güvenlik için istek işleme alınmadı.', code: 'RATE_LIMIT_CHECK_FAILED' },
      503,
    );
  }

  const body = await readJsonBody(request);

  try {
    /* ---------------- AI TTS ---------------- */
    if (route === 'ai/tts') {
      const { text, voiceName, style } = body;
      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        return jsonResponse({ error: 'Seslendirilecek metin boş olamaz.' }, 400);
      }
      const cleanText = text.trim().slice(0, 1200);
      const selectedVoice =
        typeof voiceName === 'string' && ALLOWED_TTS_VOICES.has(voiceName) ? voiceName : 'Kore';
      const styleKey = typeof style === 'string' ? style.trim().slice(0, 140) : '';

      const requestTts = async (modelId: string, includeStyle: boolean) => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), FALLBACK_TIMEOUT_MS);
        try {
          const ttsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
          const ttsRes = await fetch(ttsUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    includeStyle && styleKey
                      ? { text: cleanText, speechMetadata: { style: styleKey } }
                      : { text: cleanText },
                  ],
                },
              ],
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: selectedVoice },
                  },
                },
              },
            }),
            signal: controller.signal,
          });
          const ttsData = (await ttsRes.json().catch(() => ({}))) as {
            error?: { message?: string };
            candidates?: Array<{
              content?: {
                parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }>;
              };
            }>;
          };
          if (!ttsRes.ok) {
            throw new Error(`${ttsRes.status} ${ttsData.error?.message || 'TTS Hatası'}`);
          }
          return ttsData;
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') {
            throw new Error('GEMINI_TIMEOUT: Seslendirme isteği zaman aşımına uğradı.');
          }
          throw err;
        } finally {
          clearTimeout(timeoutId);
        }
      };

      let ttsData;
      const initialTtsModel =
        discoveredModelsCache && discoveredModelsCache.expiresAt > Date.now() && discoveredModelsCache.tts
          ? discoveredModelsCache.tts
          : TTS_MODEL;

      try {
        ttsData = await requestTts(initialTtsModel, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isModelNotFoundError(msg)) {
          const discovered = await discoverAccessibleModels(apiKey);
          if (discovered.tts && discovered.tts !== initialTtsModel) {
            ttsData = await requestTts(discovered.tts, false);
          } else {
            throw err;
          }
        } else if (msg.includes('INVALID_ARGUMENT') && styleKey) {
          ttsData = await requestTts(initialTtsModel, false);
        } else {
          throw err;
        }
      }

      const audioPart = ttsData.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      if (!audioPart?.data) {
        return jsonResponse({ error: 'Ses verisi oluşturulamadı. Lütfen tekrar deneyin.' }, 502);
      }
      return jsonResponse({
        audioBase64: audioPart.data,
        mimeType: audioPart.mimeType || 'audio/wav',
        voiceName: selectedVoice,
      });
    }

    /* ---------------- COMMON AI ASSISTANT ---------------- */
    if (route === 'ai/assistant') {
      const { message, moduleContext, roleView, history } = body;
      if (!message || typeof message !== 'string' || message.trim().length === 0) {
        return jsonResponse({ error: 'Lütfen bir soru veya talep yazın.' }, 400);
      }
      const safeModule = String(moduleContext || 'Genel Platform').slice(0, 60);
      const safeRole = roleView === 'student' ? 'Öğrenci' : 'Öğretmen';
      const conversationLines = Array.isArray(history)
        ? history
            .slice(-8)
            .map(
              (m: { role?: string; text?: string }) =>
                `${m.role === 'user' ? 'Kullanıcı' : 'Asistan'}: ${String(m.text ?? '').slice(0, 800)}`
            )
            .join('\n')
        : '';

      const systemInstruction = `Sen BİLGE AKADEMİ platformunun ortak Türkçe Yapay Zekâ Eğitim Asistanısın.
Kullanıcının mevcut rol görünümü: ${safeRole}.
Kullanıcının bulunduğu modül bağlamı: ${safeModule}.

Görevlerin:
- Türkçe doğal, akıcı ve akademik açıdan özenli bir dille yanıt ver.
- Basit sorulara kısa ve doğrudan yanıt ver. Ayrıntılı açıklama ve materyal taleplerinde istenen kapsamı karşıla.
- Ders anlat, örnekler sun, çalışma planı öner ve öğretmenlere ders materyali / rubrik / soru taslağı hazırlamada destek ol.
- Öğrenci hakkında kesin psikolojik veya akademik teşhis koyma; yapıcı rehberlik sun.
- Tarihî veya bilimsel konularda kesin kaynak yoksa belirsizliği açıkça ifade et.
- Özel öğrenci verileri sana gönderilmedikçe tahmin yürütme.`;

      const fullPrompt = conversationLines
        ? `Önceki konuşma özeti:\n${conversationLines}\n\nYeni kullanıcı mesajı:\n${message.slice(0, 2000)}`
        : message.slice(0, 2000);

      const res = await generateResilient(apiKey, fullPrompt, { systemInstruction, preferFastModel: true });
      const reply = res.text.trim();
      if (!reply) {
        return jsonResponse({ error: 'Yapay zekâ yanıt üretemedi. Sorunuzu başka bir şekilde yazıp tekrar deneyin.', code: 'EMPTY_REPLY' }, 502);
      }
      return jsonResponse({ reply });
    }

    /* ---------------- SOCRATIC DIALOGUE ---------------- */
    if (route === 'ai/socratic-dialogue') {
      const { topic, philosopherPersona, message, history } = body;
      if (!message || typeof message !== 'string') {
        return jsonResponse({ error: 'Lütfen bir düşünce veya argüman yazın.' }, 400);
      }
      const personaText =
        philosopherPersona && philosopherPersona !== 'Sokratik Rehber'
          ? `Tarihî filozof ${String(philosopherPersona).slice(0, 60)} düşünce çizgisini eğitim amaçlı bir simülasyon olarak temsil ediyorsun. Yanıtında bunun tarihî bir simülasyon olduğunu hissettir, dogma dayatma.`
          : 'Tarafsız ve sorgulayıcı bir Sokratik felsefe rehberisin.';

      const historyLines = Array.isArray(history)
        ? history
            .slice(-8)
            .map(
              (m: { role?: string; text?: string }) =>
                `${m.role === 'user' ? 'Katılımcı' : 'Rehber'}: ${String(m.text ?? '').slice(0, 600)}`
            )
            .join('\n')
        : '';

      const prompt = `Felsefi Konu: ${String(topic || 'Bilgi ve Hakikat').slice(0, 120)}
${historyLines ? `Önceki Diyalog:\n${historyLines}\n\n` : ''}Katılımcının Yeni Argümanı: ${message.slice(0, 1500)}`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction: `${personaText}
Türkçe yanıt ver. Görevlerin:
1. Katılımcının argümanındaki temel varsayımı nazikçe özetle.
2. Varsa gizli bir çelişkiyi veya sınır durumunu kibar biçimde işaret et.
3. Farklı bir felsefi akımdan kısa bir karşıt bakış açısı sun.
4. Katılımcıyı daha derine düşünmeye davet eden 1–2 güçlü Sokratik soru sor.`,
      });
      return jsonResponse({ reply: res.text || 'Yanıt oluşturulamadı.' });
    }

    /* ---------------- PHILOSOPHER COMPARE ---------------- */
    if (route === 'ai/philosopher-compare') {
      const { philosopherA, philosopherB } = body;
      if (!philosopherA || !philosopherB) {
        return jsonResponse({ error: 'Karşılaştırma için iki filozof seçilmelidir.' }, 400);
      }
      const prompt = `${String(philosopherA).slice(0, 60)} ve ${String(philosopherB).slice(0, 60)} filozoflarını Türkçe olarak şu 5 başlıkta akademik düzeyde karşılaştır:
1. Bilgi anlayışı (epistemoloji)
2. Varlık anlayışı (ontoloji)
3. Ahlak anlayışı (etik)
4. Toplum ve siyaset görüşleri
5. Ortak ve farklı düşünceleri`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction: 'Nesnel, akademik ve anlaşılır Türkçe felsefe karşılaştırması yap. Yalnızca JSON döndür.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            epistemology: { type: 'STRING' },
            ontology: { type: 'STRING' },
            ethics: { type: 'STRING' },
            politicsAndSociety: { type: 'STRING' },
            commonalities: { type: 'ARRAY', items: { type: 'STRING' } },
            differences: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: [
            'epistemology',
            'ontology',
            'ethics',
            'politicsAndSociety',
            'commonalities',
            'differences',
          ],
        },
      });
      return jsonResponse({ comparison: safeParseJson(res.text) });
    }

    /* ---------------- MATH SOLVE ---------------- */
    if (route === 'ai/math-solve') {
      const { problem, topic, gradeLevel } = body;
      if (!problem || typeof problem !== 'string' || problem.trim().length < 2) {
        return jsonResponse({ error: 'Lütfen çözülecek bir matematik problemi yazın.' }, 400);
      }
      const prompt = `Sen BİLGE AKADEMİ Ortaokul (5–8. Sınıf & LGS) Matematik Öğretmenisin. Aşağıdaki matematik problemini MEB ortaokul müfredatına uygun 6 aşamalı yöntemle Türkçe çöz.
Matematiksel ifadeler için geçerli LaTeX sözdizimi kullan (ör. 3x + 5 = 20, a^2 + b^2 = c^2, \\sqrt{64} = 8, \\text{EBOB}(36, 48) = 12).
Her adımın hem Türkçe açıklamasını hem de saf LaTeX formülünü (dolar işareti olmadan) ver. Lise düzeyinde kapsam dışı kavramlar (parabol, fonksiyon, türev, integral, trigonometri) kullanma.

Konu: ${String(topic || 'Ortaokul Matematik').slice(0, 60)}
Seviye: ${String(gradeLevel || '8. Sınıf (LGS)').slice(0, 40)}
Problem: ${problem.slice(0, 1200)}`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'İşlem hatası yapma; sonucu mutlaka yerine koyarak doğrula. Saf LaTeX ifadelerini $ veya $$ sarmalayıcısı olmadan latex alanına yaz. Yalnızca JSON döndür.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            analysis: { type: 'STRING' },
            givens: { type: 'ARRAY', items: { type: 'STRING' } },
            targets: { type: 'ARRAY', items: { type: 'STRING' } },
            method: { type: 'STRING' },
            steps: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  title: { type: 'STRING' },
                  explanation: { type: 'STRING' },
                  latex: { type: 'STRING' },
                },
                required: ['title', 'explanation', 'latex'],
              },
            },
            finalAnswerLatex: { type: 'STRING' },
            finalAnswerText: { type: 'STRING' },
            verification: { type: 'STRING' },
            alternativeMethod: { type: 'STRING' },
          },
          required: [
            'analysis',
            'givens',
            'targets',
            'method',
            'steps',
            'finalAnswerLatex',
            'finalAnswerText',
            'verification',
            'alternativeMethod',
          ],
        },
      });
      return jsonResponse({ solution: safeParseJson(res.text) });
    }

    /* ---------------- MATH EXERCISE ---------------- */
    if (route === 'ai/math-exercise') {
      const { gradeLevel, topic, difficulty } = body;
      const prompt = `MEB Ortaokul müfredatına (5–8. Sınıf & LGS) tam uyumlu olacak şekilde "${String(gradeLevel || '8. Sınıf (LGS)').slice(0, 30)}" seviyesinde, "${String(topic || 'Birinci Dereceden Denklemler').slice(0, 60)}" konusunda, "${String(difficulty || 'orta').slice(0, 20)}" zorluk derecesinde TEK bir özgün Türkçe matematik alıştırma sorusu üret.
Lise konularına (parabol, fonksiyon, ikinci dereceden denklem, trigonometri) kesinlikle girme.
Cevabı net sayısal veya kısa cebirsel ifade olsun.
Ayrıca öğrenci yanlış cevap verirse aşamalı gösterilecek 3 kademeli ipucu ve eksiksiz adım adım çözüm açıklaması üret.`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'Doğru cevabın kesin doğruluğunu kontrol et. expressionLatex alanına $ işareti olmadan geçerli LaTeX yaz. Yalnızca JSON döndür.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            questionText: { type: 'STRING' },
            expressionLatex: { type: 'STRING' },
            acceptedAnswers: { type: 'ARRAY', items: { type: 'STRING' } },
            answerDisplayLatex: { type: 'STRING' },
            hints: { type: 'ARRAY', items: { type: 'STRING' } },
            fullSolution: { type: 'STRING' },
          },
          required: [
            'questionText',
            'expressionLatex',
            'acceptedAnswers',
            'answerDisplayLatex',
            'hints',
            'fullSolution',
          ],
        },
      });
      return jsonResponse({ exercise: safeParseJson(res.text) });
    }

    /* ---------------- HISTORY TUTOR ---------------- */
    if (route === 'ai/history-tutor') {
      const { mode, level, topic, periodA, periodB } = body;
      const safeLevel = String(level || 'Ortaokul (5–8. Sınıf)').slice(0, 40);
      const prompt =
        mode === 'compare'
          ? `İki tarihî dönemi "${safeLevel}" düzeyinde karşılaştır:
Dönem 1: ${String(periodA || 'Anadolu Selçuklu Devleti').slice(0, 100)}
Dönem 2: ${String(periodB || 'Osmanlı Devleti').slice(0, 100)}
Siyasi yapı, kültür-bilim, ekonomi ve toplumsal dönüşüm eksenlerinde ortak ve farklı yönleri açıkla.`
          : `Şu tarihî olay/konuyu "${safeLevel}" seviyesine uygun biçimde anlat:
Konu: ${String(topic || '').slice(0, 300)}
Nedenler, gelişim süreci, kısa ve uzun vadeli sonuçlar, tarihsel önem ve güvenilir akademik kaynak önerilerini sun.`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'Sen nesnel, bilimsel ve Türkçe çalışan bir tarih öğretmenisin. Kaynaklarla kesin doğrulanmayan veya tarihçiler arasında tartışmalı olan noktaları kesin gerçek gibi sunma; akademik ihtiyatla belirt. Yalnızca JSON şemasına uy.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            overview: { type: 'STRING' },
            causesAndContext: { type: 'ARRAY', items: { type: 'STRING' } },
            keyDevelopments: { type: 'ARRAY', items: { type: 'STRING' } },
            consequences: { type: 'ARRAY', items: { type: 'STRING' } },
            historicalCaution: { type: 'STRING' },
            recommendedSources: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: [
            'title',
            'overview',
            'causesAndContext',
            'keyDevelopments',
            'consequences',
            'historicalCaution',
            'recommendedSources',
          ],
        },
      });
      return jsonResponse({ lesson: safeParseJson(res.text) });
    }

    /* ---------------- POEM ANALYSIS ---------------- */
    if (route === 'ai/poem-analysis') {
      const { title, genre, content, algorithmicSummary } = body;
      if (!content || typeof content !== 'string' || content.trim().length < 5) {
        return jsonResponse({ error: 'Analiz edilecek şiir metni çok kısa.' }, 400);
      }
      const prompt = `Sen deneyimli bir Türk Dili ve Edebiyatı akademisyeni ve şiir eleştirmenisin.
Kullanıcının yazdığı aşağıdaki şiiri Türkçe olarak derinlemesine ancak yapıcı bir dille analiz et.

Şiir Başlığı: ${String(title || 'Başlıksız').slice(0, 120)}
Tür: ${String(genre || 'Genel').slice(0, 50)}
Algoritmik Ön Ölçüm: ${String(algorithmicSummary || 'Yok').slice(0, 400)}

Şiir Metni:
${content.slice(0, 4000)}`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'Türk edebiyatı terminolojisine uygun, yapıcı, şiiri zenginleştirmeye odaklı JSON çıktısı üret. Belirsiz kafiye veya redif durumlarını dürüstçe belirt.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            themeAndEmotion: { type: 'STRING' },
            imageryAnalysis: { type: 'ARRAY', items: { type: 'STRING' } },
            literaryDevices: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  device: { type: 'STRING' },
                  example: { type: 'STRING' },
                  explanation: { type: 'STRING' },
                },
                required: ['device', 'example', 'explanation'],
              },
            },
            rhymeAndRedifComment: { type: 'STRING' },
            meterComment: { type: 'STRING' },
            strengths: { type: 'ARRAY', items: { type: 'STRING' } },
            suggestions: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: [
            'themeAndEmotion',
            'imageryAnalysis',
            'literaryDevices',
            'rhymeAndRedifComment',
            'meterComment',
            'strengths',
            'suggestions',
          ],
        },
      });
      return jsonResponse({ analysis: safeParseJson(res.text) });
    }

    /* ---------------- POEM GENERATE ---------------- */
    if (route === 'ai/poem-generate') {
      const { theme, genre, emotion, lineCount, syllableMeter, rhymeScheme } = body;
      const lines = Math.max(4, Math.min(24, Number(lineCount) || 8));
      const prompt = `Aşağıdaki ölçütlere uygun, tamamen özgün, edebi değeri yüksek Türkçe bir şiir yaz.
Hiçbir şairin telifli metnini kopyalama.

Tema: ${String(theme || 'Doğa ve Zaman').slice(0, 80)}
Şiir Türü: ${String(genre || 'Lirik').slice(0, 40)}
Ana Duygu: ${String(emotion || 'Umut ve Huzur').slice(0, 60)}
Dize Sayısı: ${lines} dize
Hece Ölçüsü Hedefi: ${String(syllableMeter || '11li hece ölçüsü').slice(0, 40)}
Kafiye Düzeni Hedefi: ${String(rhymeScheme || 'abab (Çapraz)').slice(0, 40)}

Her dizenin hece sayısını seçilen ölçüye mümkün olduğunca tam uydur.`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction: 'Yalnızca JSON şemasına uygun özgün Türkçe şiir ve kısa edebi not üret.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            poem: { type: 'STRING' },
            poeticNote: { type: 'STRING' },
          },
          required: ['title', 'poem', 'poeticNote'],
        },
      });
      return jsonResponse({ result: safeParseJson(res.text) });
    }

    /* ---------------- STUDENT ANALYSIS ---------------- */
    if (route === 'ai/student-analysis') {
      const { anonymousCode, gradeLevel, subjectAverages, recentGrades, attendanceSummary, practiceExamSummary } = body;
      if (!anonymousCode || !Array.isArray(subjectAverages)) {
        return jsonResponse({ error: 'Geçersiz analiz isteği. Anonim öğrenci akademik verileri eksik.' }, 400);
      }
      const att = (attendanceSummary ?? {}) as Record<string, unknown>;
      const prompt = `Sen BİLGE AKADEMİ eğitim platformunun deneyimli bir eğitim danışmanı ve ölçme-değerlendirme uzmanısın.
Aşağıdaki tamamen anonimleştirilmiş öğrenci akademik verilerini Türkçe olarak analiz et.

Anonim Öğrenci Kodu: ${String(anonymousCode).slice(0, 32)}
Sınıf Seviyesi: ${Number(gradeLevel) || 'Belirtilmedi'}. Sınıf
Ders Bazlı Ortalamalar:
${subjectAverages
  .slice(0, 20)
  .map(
    (s: { subject?: string; average?: number; count?: number }) =>
      `- ${String(s.subject ?? '').slice(0, 60)}: ${Number(s.average ?? 0).toFixed(1)} (${Number(s.count ?? 0)} sınav)`
  )
  .join('\n')}

Son Sınav Seyri:
${
  (Array.isArray(recentGrades) ? recentGrades.slice(0, 15) : [])
    .map(
      (g: { date?: string; subject?: string; examType?: string; score?: number; maxScore?: number }) =>
        `- ${String(g.date ?? '').slice(0, 10)} | ${String(g.subject ?? '').slice(0, 40)} (${String(g.examType ?? '').slice(0, 20)}): ${Number(g.score ?? 0)}/${Number(g.maxScore ?? 100)}`
    )
    .join('\n') || 'Henüz not kaydı bulunmuyor.'
}

Deneme Sonuçları:
${formatPracticeForAnalysis(practiceExamSummary)}

Devam Özeti: Katılım ${Number(att.present || 0)}, Mazeretli ${Number(att.excused || 0)}, Mazeretsiz ${Number(att.unexcused || 0)}, Geç ${Number(att.late || 0)}.`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'Yalnızca istenen JSON şemasına uygun, yapıcı, bilimsel ve Türkçe pedagojik değerlendirme üret. Kesin tanı veya yargılayıcı ifadeler kullanma.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            summary: { type: 'STRING' },
            strengths: { type: 'ARRAY', items: { type: 'STRING' } },
            growthAreas: { type: 'ARRAY', items: { type: 'STRING' } },
            studyRecommendations: { type: 'ARRAY', items: { type: 'STRING' } },
            attendanceNote: { type: 'STRING' },
            pedagogicalDisclaimer: { type: 'STRING' },
          },
          required: [
            'summary',
            'strengths',
            'growthAreas',
            'studyRecommendations',
            'attendanceNote',
            'pedagogicalDisclaimer',
          ],
        },
      });
      return jsonResponse({ analysis: safeParseJson(res.text) });
    }

    /* ---------------- CLASS ANALYSIS ---------------- */
    if (route === 'ai/class-analysis') {
      const { className, gradeLevel, studentCount, overallAverage, subjectBreakdown, attendanceTotals, gradeCount, practiceExamSummary } = body;
      if (!className || !Array.isArray(subjectBreakdown)) {
        return jsonResponse({ error: 'Sınıf analizi için gerekli özet veriler eksik.' }, 400);
      }
      const att = (attendanceTotals ?? {}) as Record<string, unknown>;
      const prompt = `Sen BİLGE AKADEMİ platformunun eğitim koordinatörüsün. Aşağıdaki toplulaştırılmış ve anonim sınıf verilerini inceleyerek öğretmene sınıf genelinde gelişim önerileri sun.

Sınıf: ${String(className).slice(0, 60)} (${Number(gradeLevel) || '?'}. Sınıf)
Öğrenci Sayısı: ${Number(studentCount) || 0}
Genel Not Ortalaması: ${gradeCount === 0 ? 'Not kaydı yok' : Number(overallAverage || 0).toFixed(1)}

Ders Dağılımı:
${subjectBreakdown
  .slice(0, 20)
  .map(
    (item: { subject?: string; average?: number; examCount?: number }) =>
      `- ${String(item.subject ?? '').slice(0, 60)}: ${Number(item.average ?? 0).toFixed(1)} (${Number(item.examCount ?? 0)} not kaydı)`
  )
  .join('\n')}

Deneme Sonuçları:
${formatPracticeForAnalysis(practiceExamSummary)}

Toplam Devam Özeti: Katılım ${Number(att.present || 0)}, Mazeretli ${Number(att.excused || 0)}, Mazeretsiz ${Number(att.unexcused || 0)}, Geç ${Number(att.late || 0)}.`;

      const res = await generateResilient(apiKey, prompt, {
        systemInstruction:
          'Öğretmene yönelik, somut, yapıcı, Türkçe pedagojik sınıf raporu üret. Yalnızca JSON şemasına uy.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            overview: { type: 'STRING' },
            strongSubjects: { type: 'ARRAY', items: { type: 'STRING' } },
            focusSubjects: { type: 'ARRAY', items: { type: 'STRING' } },
            teachingStrategies: { type: 'ARRAY', items: { type: 'STRING' } },
            disclaimer: { type: 'STRING' },
          },
          required: ['overview', 'strongSubjects', 'focusSubjects', 'teachingStrategies', 'disclaimer'],
        },
      });
      return jsonResponse({ analysis: safeParseJson(res.text) });
    }

    return jsonResponse({ error: `Bilinmeyen API uç noktası: /api/${route}` }, 404);
  } catch (error) {
    const formatted = formatGeminiError(error);
    return jsonResponse({ error: formatted.message, code: formatted.code }, formatted.status);
  }
}
