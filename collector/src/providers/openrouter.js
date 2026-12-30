import { home, configFile, openrouterSamplesFile } from '../paths.js';
import { platform } from '../platform/index.js';
import { join } from '../util/path.js';
import { readJson, writeJsonAtomic } from '../files.js';
import { CollectError, fetchJson } from '../http.js';
import { t } from '../i18n.js';

const KEY_URL = 'https://openrouter.ai/api/v1/key';
const USER_AGENT = 'tokenbar/0.1';
const USAGE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const SAMPLE_KEEP_MS = 45 * 24 * 60 * 60 * 1000;
const RANGES = ['today', 'week', 'month', 'all'];

const configHome = () => platform.env().XDG_CONFIG_HOME || join(home(), '.config');
export const keyFile = () => join(configHome(), 'openrouter.key');

function payloadData(payload) {
  return payload?.data && typeof payload.data === 'object' ? payload.data : payload;
}

function isoSeconds(value) {
  const at = Date.parse(value || '');
  return Number.isFinite(at) ? new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
}

function windowKind(reset) {
  return ['daily', 'weekly', 'monthly'].includes(reset) ? reset : 'limit';
}

function windowLabel(kind) {
  if (kind === 'daily') return t('label.day');
  if (kind === 'weekly') return t('label.week');
  if (kind === 'monthly') return t('label.month');
  return t('label.limit');
}

function windowMinutes(kind) {
  if (kind === 'daily') return 24 * 60;
  if (kind === 'weekly') return 7 * 24 * 60;
  if (kind === 'monthly') return 30 * 24 * 60;
  return undefined;
}

function spendForReset(data, reset) {
  if (reset === 'daily') return Number(data?.usage_daily);
  if (reset === 'weekly') return Number(data?.usage_weekly);
  if (reset === 'monthly') return Number(data?.usage_monthly);
  return Number(data?.usage);
}

// Créditos da OpenRouter mais o custo BYOK do mesmo período. A página Activity
// soma os dois; os campos usage_* sozinhos ficam só com os créditos.
function periodSpend(data, creditsField, byokField) {
  const credits = Number(data?.[creditsField]);
  const byok = Number(data?.[byokField]);
  if (!Number.isFinite(credits) && !Number.isFinite(byok)) return null;
  return (Number.isFinite(credits) ? credits : 0) + (Number.isFinite(byok) ? byok : 0);
}

export function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function resolveTimeZone(value) {
  const text = String(value || '').trim();
  if (!text || text === 'auto') return systemTimeZone();
  try {
    Intl.DateTimeFormat('en-US', { timeZone: text });
    return text;
  } catch {
    return systemTimeZone();
  }
}

function zonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(ms));
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return {
    year: Number(value('year')),
    month: Number(value('month')),
    day: Number(value('day')),
    hour: Number(value('hour')),
    minute: Number(value('minute')),
    second: Number(value('second')),
    weekday: value('weekday')
  };
}

// Meia-noite local nesse fuso, em UTC. A busca corrige o palpite pelo próprio fuso.
export function zonedMidnightUtc(year, month, day, timeZone) {
  let utc = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 4; i++) {
    const parts = zonedParts(utc, timeZone);
    const seen = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const wanted = Date.UTC(year, month - 1, day, 0, 0, 0);
    const delta = wanted - seen;
    if (delta === 0) break;
    utc += delta;
  }
  return utc;
}

export function rangeStartMs(range, nowMs, timeZone) {
  if (range === 'all') return null;
  const parts = zonedParts(nowMs, timeZone);
  if (range === 'month') return zonedMidnightUtc(parts.year, parts.month, 1, timeZone);
  if (range === 'week') {
    const back = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[parts.weekday] ?? 0;
    const noon = zonedMidnightUtc(parts.year, parts.month, parts.day, timeZone) + 12 * 60 * 60 * 1000;
    const monday = zonedParts(noon - back * 24 * 60 * 60 * 1000, timeZone);
    return zonedMidnightUtc(monday.year, monday.month, monday.day, timeZone);
  }
  return zonedMidnightUtc(parts.year, parts.month, parts.day, timeZone);
}

// Gasto desde o início do período, pela diferença do total acumulado.
// Sem uma amostra anterior a esse instante, devolve null.
export function spendSince(samples, startMs, currentUsd) {
  if (!Number.isFinite(currentUsd) || !Number.isFinite(startMs)) return null;
  let baseline = null;
  for (const sample of samples) {
    if (!Number.isFinite(sample?.at) || !Number.isFinite(sample?.usd)) continue;
    if (sample.at <= startMs) baseline = sample;
    else break;
  }
  if (!baseline || currentUsd + 1e-9 < baseline.usd) return null;
  return Math.max(currentUsd - baseline.usd, 0);
}

function fallbackSpend(mapped, range) {
  if (range === 'week') return mapped.costWeekUsd;
  if (range === 'month') return mapped.costMonthUsd;
  if (range === 'all') return mapped.costAllUsd;
  return mapped.costUsd;
}

async function readOpenRouterPrefs() {
  const raw = (await readJson(configFile())) || {};
  const range = RANGES.includes(raw.openrouter?.range) ? raw.openrouter.range : 'today';
  return { range, timeZone: resolveTimeZone(raw.openrouter?.timezone) };
}

async function loadSamples() {
  const saved = await readJson(openrouterSamplesFile());
  const samples = Array.isArray(saved?.samples) ? saved.samples : [];
  return samples
    .filter((sample) => Number.isFinite(sample?.at) && Number.isFinite(sample?.usd))
    .sort((a, b) => a.at - b.at);
}

async function recordSample(samples, nowMs, usd) {
  if (!Number.isFinite(usd)) return samples;
  const last = samples[samples.length - 1];
  const next = (!last || last.usd !== usd || nowMs - last.at >= 60_000)
    ? [...samples, { at: nowMs, usd }]
    : samples;
  const kept = next.filter((sample) => nowMs - sample.at <= SAMPLE_KEEP_MS);
  await writeJsonAtomic(openrouterSamplesFile(), { version: 1, samples: kept }).catch(() => {});
  return kept;
}

// GET /api/v1/key: gasto do dia UTC, gasto do mês UTC e, se a chave tiver teto, um percentual.
export function mapOpenRouterKey(payload) {
  const data = payloadData(payload) || {};
  const daily = periodSpend(data, 'usage_daily', 'byok_usage_daily');
  const weekly = periodSpend(data, 'usage_weekly', 'byok_usage_weekly');
  const monthly = periodSpend(data, 'usage_monthly', 'byok_usage_monthly');
  const lifetime = periodSpend(data, 'usage', 'byok_usage');
  const limit = Number(data.limit);
  const remaining = Number(data.limit_remaining);
  const reset = String(data.limit_reset || '').toLowerCase();
  const windows = [];

  if (Number.isFinite(limit) && limit > 0) {
    const spent = Number.isFinite(remaining) ? Math.max(limit - remaining, 0) : spendForReset(data, reset);
    if (Number.isFinite(spent)) {
      const kind = windowKind(reset);
      const window = {
        kind,
        label: windowLabel(kind),
        usedPct: Math.round(Math.min(Math.max((spent / limit) * 100, 0), 100)),
        resetsAt: isoSeconds(data?.effective_budget?.resets_at)
      };
      const minutes = windowMinutes(kind);
      if (minutes) window.windowMinutes = minutes;
      windows.push(window);
    }
  }

  return {
    windows,
    costUsd: daily,
    costWeekUsd: weekly,
    costMonthUsd: monthly,
    costAllUsd: lifetime
  };
}

async function readApiKey() {
  const path = keyFile();
  if (await platform.exists(path)) {
    try {
      const text = String(await platform.readText(path)).trim();
      if (text) return text;
    } catch {
      // Arquivo ilegível: cai para a variável de ambiente, se houver.
    }
  }
  const env = String(platform.env().OPENROUTER_API_KEY || '').trim();
  return env || null;
}

let cached = null;

async function fetchKeyPayload() {
  const key = await readApiKey();
  if (!key) throw new CollectError('unauthorized', t('openrouter.noKey', { hint: t('openrouter.hint') }));
  const now = Date.now();
  if (cached && cached.key === key && now - cached.at < 15_000) return cached.payload;
  try {
    const payload = await fetchJson(KEY_URL, {
      accept: 'application/json',
      authorization: `Bearer ${key}`,
      'user-agent': USER_AGENT
    });
    cached = { key, at: now, payload };
    return payload;
  } catch (error) {
    if (error instanceof CollectError && error.status === 'unauthorized') {
      error.message = t('openrouter.refused', { hint: t('openrouter.hint') });
    }
    throw error;
  }
}

export const openrouterProviders = [
  {
    id: 'openrouter',
    label: 'OR',
    name: 'OpenRouter',
    source: '~/.config/openrouter.key',
    minIntervalMs: USAGE_MIN_INTERVAL_MS,

    async exists() {
      return Boolean(await readApiKey());
    },

    async fetchLimits() {
      const mapped = mapOpenRouterKey(await fetchKeyPayload());
      return { plan: null, windows: mapped.windows };
    },

    async usageToday(_usageCache, now = new Date()) {
      try {
        const mapped = mapOpenRouterKey(await fetchKeyPayload());
        if (!Number.isFinite(mapped.costUsd) && !Number.isFinite(mapped.costAllUsd)) return null;
        const prefs = await readOpenRouterPrefs();
        const nowMs = now.getTime();
        const samples = await recordSample(await loadSamples(), nowMs, mapped.costAllUsd);
        const todayStart = rangeStartMs('today', nowMs, prefs.timeZone);
        const todaySpend = spendSince(samples, todayStart, mapped.costAllUsd);
        const rangeStart = rangeStartMs(prefs.range, nowMs, prefs.timeZone);
        const ranged = prefs.range === 'all'
          ? mapped.costAllUsd
          : spendSince(samples, rangeStart, mapped.costAllUsd);
        const spendUsd = Number.isFinite(ranged) ? ranged : fallbackSpend(mapped, prefs.range);
        return {
          tokens: null,
          costUsd: Number.isFinite(todaySpend) ? todaySpend : mapped.costUsd,
          spendUsd,
          spendPeriod: prefs.range,
          unpricedTokens: 0,
          breakdown: null,
          models: [],
          sessions: []
        };
      } catch {
        return null;
      }
    }
  }
];
