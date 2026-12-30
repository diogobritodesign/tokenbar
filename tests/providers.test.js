import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import * as antigravity from '../collector/src/providers/antigravity.js';
import * as claude from '../collector/src/providers/claude.js';
import * as codex from '../collector/src/providers/codex.js';
import * as copilot from '../collector/src/providers/copilot.js';
import * as cursor from '../collector/src/providers/cursor.js';
import * as openrouter from '../collector/src/providers/openrouter.js';
import { setLanguage } from '../collector/src/i18n.js';
import { tempDir } from './helpers.js';

// JWT de mentira só para testes (payload: {"sub":"google-oauth2|user_TEST123"}).
function fakeJwt(sub = 'google-oauth2|user_TEST123') {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
  return `${header}.${payload}.sig`;
}

// Rótulos e nomes abaixo são os de português.
test.beforeEach(() => setLanguage('pt'));

test('Claude: janelas de 5 h e semanal, com duração e percentual limitado a 0-100', () => {
  const windows = claude.mapWindows({
    five_hour: { utilization: 17.4, resets_at: '2026-10-13T15:00:00.281Z' },
    seven_day: { utilization: 142, resets_at: null },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 3, resets_at: '2026-10-17T09:00:00Z' }
  });
  assert.deepEqual(windows, [
    { kind: 'session', label: '5h', windowMinutes: 300, usedPct: 17, resetsAt: '2026-10-13T15:00:00Z' },
    { kind: 'weekly', label: 'Semana', windowMinutes: 10080, usedPct: 100, resetsAt: null },
    { kind: 'weekly-model', label: 'Sonnet', windowMinutes: 10080, usedPct: 3, resetsAt: '2026-10-17T09:00:00Z' }
  ]);
  assert.deepEqual(claude.mapWindows({}), []);
});

test('Claude: rótulo do plano', () => {
  assert.equal(claude.planLabel({ subscriptionType: 'pro', rateLimitTier: 'default_claude_ai' }), 'Pro');
  assert.equal(claude.planLabel({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' }), 'Max 20x');
  assert.equal(claude.planLabel({}), null);
});

test('Claude: descobre a conta padrão e as pastas ~/.claude-<nome> com login ou conversas', async (t) => {
  const home = await tempDir(t);
  await fs.mkdir(path.join(home, '.claude'));
  await fs.mkdir(path.join(home, '.claude-trabalho'));
  await fs.writeFile(path.join(home, '.claude-trabalho', '.credentials.json'), '{}');
  await fs.mkdir(path.join(home, '.claude-antiga', 'projects'), { recursive: true });
  await fs.mkdir(path.join(home, '.claude-backup'));
  await fs.writeFile(path.join(home, '.claude-arquivo'), 'não é pasta');

  await fs.mkdir(path.join(home, '.claude_pessoal'));
  await fs.writeFile(path.join(home, '.claude_pessoal', '.credentials.json'), '{}');
  const extra = path.join(home, 'contas', 'cliente');
  await fs.mkdir(path.join(extra, 'projects'), { recursive: true });

  const accounts = await claude.discoverClaudeAccounts(home, ['~/contas/cliente', '/não/existe', 'relativo'], {});
  assert.deepEqual(accounts.map((a) => [a.id, a.label, a.name, a.source]), [
    ['claude-main', 'CLD', 'Claude 1', '~/.claude'],
    ['claude-2', 'CLD2', 'Claude 2', '~/.claude-antiga'],
    ['claude-3', 'CLD3', 'Claude 3', '~/.claude-trabalho'],
    ['claude-4', 'CLD4', 'Claude 4', '~/.claude_pessoal'],
    ['claude-5', 'CLD5', 'Claude 5', '~/contas/cliente']
  ]);
  const only = await claude.discoverClaudeAccounts(await tempDir(t), [], {});
  assert.deepEqual(only.map((a) => a.name), ['Claude']);
});

test('Antigravity: grupos viram janelas com 5 h antes de semanal', () => {
  const windows = antigravity.mapWindows({
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { window: 'weekly', remainingFraction: 0.64, resetTime: '2026-10-20T00:49:48Z' },
            { window: '5h', remainingFraction: 1, resetTime: '2026-10-13T19:44:43Z' },
            { window: 'monthly', remainingFraction: 0.5 },
            { window: '5h', remainingFraction: 0.1, disabled: true }
          ]
        },
        { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0 }] }
      ]
    }
  });
  assert.deepEqual(windows.map((w) => [w.group, w.label, w.usedPct, w.resetsAt]), [
    ['Gemini', '5h', 0, '2026-10-13T19:44:43Z'],
    ['Gemini', 'Semana', 36, '2026-10-20T00:49:48Z'],
    ['Claude/GPT', '5h', 100, null]
  ]);
  assert.deepEqual(antigravity.mapWindows(null), []);
});

test('Antigravity: plano sem o prefixo "Google AI"', () => {
  assert.equal(antigravity.planFrom({ userStatus: { userTier: { name: 'Google AI Pro' } } }), 'Pro');
  assert.equal(antigravity.planFrom({ userStatus: { planStatus: { planInfo: { planName: 'Free' } } } }), 'Free');
  assert.equal(antigravity.planFrom({}), null);
});

test('Copilot: cotas com franquia viram janelas mensais; ilimitada e sem franquia ficam de fora', () => {
  const windows = copilot.mapWindows({
    quota_reset_date_utc: '2026-11-01T00:00:00.000Z',
    quota_snapshots: {
      chat: { entitlement: 200, percent_remaining: 75.4, unlimited: false },
      completions: { entitlement: 2000, percent_remaining: 100, unlimited: true },
      premium_interactions: { entitlement: 0, percent_remaining: 0, unlimited: false }
    }
  });
  assert.deepEqual(windows, [{
    kind: 'monthly',
    label: 'Chat',
    windowMinutes: 30 * 24 * 60,
    usedPct: 25,
    resetsAt: '2026-11-01T00:00:00Z'
  }]);
  assert.equal(copilot.planLabel({ access_type_sku: 'free_limited_copilot', copilot_plan: 'individual' }), 'Free');
  assert.equal(copilot.planLabel({ access_type_sku: 'monthly_subscriber', copilot_plan: 'individual' }), 'Individual');
});

test('Codex: janela curta é sessão, longa é semanal; reset como instante ou como prazo', () => {
  const now = Date.parse('2026-10-13T12:00:00Z');
  assert.deepEqual(codex.toWindow({ used_percent: 42.6, limit_window_seconds: 18000, reset_at: 1791900000 }, now), {
    kind: 'session',
    label: '5h',
    windowMinutes: 300,
    usedPct: 43,
    resetsAt: new Date(1791900000 * 1000).toISOString().replace('.000Z', 'Z')
  });
  const weekly = codex.toWindow({ used_percent: 5, limit_window_seconds: 604800, reset_after_seconds: 3600 }, now);
  assert.deepEqual([weekly.kind, weekly.label, weekly.windowMinutes, weekly.resetsAt], ['weekly', 'Semana', 10080, '2026-10-13T13:00:00Z']);
  assert.equal(codex.toWindow(null, now), null);
  assert.equal(codex.toWindow({ limit_window_seconds: 18000 }, now), null);
});

test('Cursor: cookie de sessão e id WorkOS a partir do JWT', () => {
  const token = fakeJwt('auth0|user_ABC');
  assert.equal(cursor.workosUserId(token), 'user_ABC');
  assert.equal(cursor.sessionCookie(token), `WorkosCursorSessionToken=user_ABC%3A%3A${token}`);
  assert.equal(cursor.workosUserId('nao-e-jwt'), null);
  assert.equal(cursor.sessionCookie('nao-e-jwt'), null);
});

test('Cursor: ciclo mensal, ilimitado, on-demand e pool semanal em epoch ms', () => {
  assert.deepEqual(cursor.mapWindows({
    isUnlimited: false,
    billingCycleStart: '2026-10-01T00:00:00.000Z',
    billingCycleEnd: '2026-11-01T00:00:00.000Z',
    individualUsage: { plan: { enabled: true, totalPercentUsed: 37.4 } }
  }), [{
    kind: 'monthly',
    label: 'Plano',
    windowMinutes: 31 * 24 * 60,
    usedPct: 37,
    resetsAt: '2026-11-01T00:00:00Z'
  }]);
  assert.equal(cursor.mapWindows({
    isUnlimited: true,
    billingCycleEnd: '2026-11-01T00:00:00Z'
  })[0].usedPct, 0);
  assert.deepEqual(cursor.mapWindows({
    billingCycleStart: '2026-10-13T00:00:00Z',
    billingCycleEnd: '2026-10-20T00:00:00Z',
    individualUsage: {
      plan: { enabled: true, totalPercentUsed: 10 },
      onDemand: { enabled: true, used: 25, limit: 100 }
    }
  }).map((w) => [w.kind, w.label, w.usedPct]), [['weekly', 'Semana', 10], ['weekly', 'Extra', 25]]);
  // Resposta do DashboardService (Premium): epoch em ms + planUsage no topo.
  const weekly = cursor.mapWindows(cursor.normalizeCursorUsage({
    billingCycleStart: '1792084777248',
    billingCycleEnd: '1792689577248',
    planUsage: { totalPercentUsed: 8.277, autoPercentUsed: 8.277, apiPercentUsed: 0 }
  }));
  assert.equal(weekly[0].kind, 'weekly');
  assert.equal(weekly[0].label, 'Semana');
  assert.equal(weekly[0].usedPct, 8);
  assert.equal(cursor.planLabel('premium'), 'Premium');
  assert.equal(cursor.planLabel(''), null);
});

test('Cursor: agregado do painel vira tokens e custo do dia', () => {
  const usage = cursor.mapAggregatedUsage({
    totalCostCents: 2167.69,
    aggregations: [
      {
        modelIntent: 'composer-2.5',
        inputTokens: '1000',
        outputTokens: '200',
        cacheReadTokens: '8000',
        cacheWriteTokens: '0',
        totalCents: 1500.5
      },
      {
        modelIntent: 'claude-4-sonnet',
        inputTokens: '100',
        outputTokens: '50',
        cacheReadTokens: '0',
        cacheWriteTokens: '0',
        totalCents: 667.19
      }
    ]
  });
  assert.equal(usage.tokens, 9350);
  assert.equal(usage.costUsd, 21.68);
  assert.deepEqual(usage.breakdown, { input: 1100, output: 250, cacheWrite: 0, cacheRead: 8000 });
  assert.deepEqual(usage.models.map((m) => [m.model, m.tokens, m.costUsd]), [
    ['composer-2.5', 9200, 15.01],
    ['claude-4-sonnet', 150, 6.67]
  ]);
  assert.equal(cursor.mapAggregatedUsage({ aggregations: [] }), null);
  assert.equal(cursor.mapAggregatedUsage(null), null);

  const noon = new Date(2026, 9, 16, 12, 0, 0);
  const { startMs, endMs } = cursor.localDayBoundsMs(noon);
  assert.equal(new Date(startMs).getHours(), 0);
  assert.equal(endMs - startMs, 24 * 60 * 60 * 1000 - 1);

  assert.deepEqual(cursor.mapPlanSpend({
    planUsage: { totalSpend: 1234, includedSpend: 1000, used: 50 }
  }), {
    tokens: 50, costUsd: 12.34, unpricedTokens: 0, breakdown: null, models: [], sessions: []
  });
  assert.equal(cursor.mapPlanSpend({
    planUsage: { totalPercentUsed: 44, used: 0 }
  }), null, 'percentual sem totalSpend não vira dólar');
});

test('Cursor: descobre CLI e perfis IDE; deduplica a mesma conta', async (t) => {
  const config = await tempDir(t);
  const tokenA = fakeJwt('google-oauth2|user_AAAA');
  const tokenB = fakeJwt('google-oauth2|user_BBBB');

  await fs.mkdir(path.join(config, 'cursor'), { recursive: true });
  await fs.writeFile(path.join(config, 'cursor', 'auth.json'), JSON.stringify({ accessToken: tokenA }));

  // Só a CLI.
  let accounts = await cursor.discoverCursorAccounts(config);
  assert.deepEqual(accounts.map((a) => [a.id, a.label, a.name]), [['cursor-cli', 'CUR', 'Cursor']]);

  // Mesmo usuário no IDE: fica só o IDE.
  const ideDb = path.join(config, 'Cursor', 'User', 'globalStorage');
  await fs.mkdir(ideDb, { recursive: true });
  await seedCursorDb(path.join(ideDb, 'state.vscdb'), tokenA);
  accounts = await cursor.discoverCursorAccounts(config);
  assert.deepEqual(accounts.map((a) => [a.id, a.label, a.name]), [['cursor-ide', 'CUR', 'Cursor']]);

  // Conta diferente na CLI: as duas aparecem.
  await fs.writeFile(path.join(config, 'cursor', 'auth.json'), JSON.stringify({ accessToken: tokenB }));
  accounts = await cursor.discoverCursorAccounts(config);
  assert.deepEqual(accounts.map((a) => [a.id, a.label, a.name]), [
    ['cursor-ide', 'CUR', 'Cursor 1'],
    ['cursor-cli', 'CUR2', 'Cursor 2']
  ]);
});

async function seedCursorDb(dbPath, accessToken) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  await execFileAsync('python3', ['-c', `
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)")
con.execute("INSERT INTO ItemTable VALUES (?, ?)", ("cursorAuth/accessToken", sys.argv[2]))
con.execute("INSERT INTO ItemTable VALUES (?, ?)", ("cursorAuth/stripeMembershipType", "premium"))
con.commit()
`, dbPath, accessToken]);
}

test('em inglês, os rótulos e nomes gerados pelo coletor mudam', async (t) => {
  setLanguage('en');
  assert.equal(claude.mapWindows({ seven_day: { utilization: 1 } })[0].label, 'Week');
  assert.equal(codex.toWindow({ used_percent: 5, limit_window_seconds: 604800 }, 0).label, 'Week');
  assert.equal(cursor.mapWindows({
    billingCycleEnd: '2026-11-01T00:00:00Z',
    individualUsage: { plan: { enabled: true, totalPercentUsed: 1 } }
  })[0].label, 'Plan');
  const quota = { entitlement: 10, percent_remaining: 50, unlimited: false };
  assert.deepEqual(copilot.mapWindows({ quota_snapshots: { completions: quota } }).map((w) => w.label), ['Code']);
  const home = await tempDir(t);
  await fs.mkdir(path.join(home, '.claude-x', 'projects'), { recursive: true });
  assert.equal((await claude.discoverClaudeAccounts(home, [], {}))[0].name, 'Claude 1');
});

test('Antigravity: token CSRF lido do ambiente do processo (versões 2.x)', () => {
  assert.equal(antigravity.tokenFromEnviron('A=1\0ANTIGRAVITY_SERVER_CSRF_TOKEN=abc-123\0B=2'), 'abc-123');
  assert.equal(antigravity.tokenFromEnviron('A=1\0B=2'), '');
  assert.equal(antigravity.tokenFromEnviron(''), '');
});

test('Antigravity: dois grupos com o mesmo nome curto mantêm o nome original', () => {
  const windows = antigravity.mapWindows({
    groups: [
      { displayName: 'Gemini Pro', buckets: [{ window: 'weekly', remainingFraction: 0.5 }] },
      { displayName: 'Gemini Flash', buckets: [{ window: 'weekly', remainingFraction: 1 }] }
    ]
  });
  assert.deepEqual(windows.map((w) => [w.group, w.usedPct]), [['Gemini', 50], ['Gemini Flash', 0]]);
});

test('Claude: pasta nova não muda o id das contas que já existiam', async (t) => {
  const home = await tempDir(t);
  await fs.mkdir(path.join(home, '.claude'));
  await fs.mkdir(path.join(home, '.claude-meu', 'projects'), { recursive: true });
  const known = {};
  let accounts = await claude.discoverClaudeAccounts(home, [], known);
  assert.deepEqual(accounts.map((a) => a.id), ['claude-main', 'claude-2']);

  // "a-nova" vem antes de "meu" na ordem alfabética, mas pega o próximo número.
  await fs.mkdir(path.join(home, '.claude-a-nova', 'projects'), { recursive: true });
  accounts = await claude.discoverClaudeAccounts(home, [], known);
  assert.deepEqual(accounts.map((a) => [a.id, a.label, a.name, a.source]), [
    ['claude-main', 'CLD', 'Claude 1', '~/.claude'],
    ['claude-2', 'CLD2', 'Claude 2', '~/.claude-meu'],
    ['claude-3', 'CLD3', 'Claude 3', '~/.claude-a-nova']
  ]);

  // Uma pasta que some não libera o número para outra.
  await fs.rm(path.join(home, '.claude-meu'), { recursive: true });
  await fs.mkdir(path.join(home, '.claude-z', 'projects'), { recursive: true });
  accounts = await claude.discoverClaudeAccounts(home, [], known);
  assert.deepEqual(accounts.map((a) => a.id), ['claude-main', 'claude-3', 'claude-4']);
});

test('OpenRouter: chave com teto vira percentual; sem teto fica o gasto do dia e do mês', () => {
  assert.deepEqual(openrouter.mapOpenRouterKey({
    data: {
      limit: 20,
      limit_remaining: 5,
      limit_reset: 'monthly',
      usage_daily: 1.25,
      usage_monthly: 4.5,
      effective_budget: { resets_at: '2027-01-01T00:00:00.000Z' }
    }
  }), {
    windows: [{
      kind: 'monthly',
      label: 'Mês',
      windowMinutes: 30 * 24 * 60,
      usedPct: 75,
      resetsAt: '2027-01-01T00:00:00Z'
    }],
    costUsd: 1.25,
    costWeekUsd: null,
    costMonthUsd: 4.5,
    costAllUsd: null
  });
  assert.deepEqual(openrouter.mapOpenRouterKey({
    data: { limit: null, usage_daily: 0.42, usage_weekly: 1.1, usage_monthly: 5.89, usage: 8, byok_usage_daily: 0.1, byok_usage_weekly: 0.2, byok_usage_monthly: 0.2, byok_usage: 0.3 }
  }), { windows: [], costUsd: 0.52, costWeekUsd: 1.3, costMonthUsd: 6.09, costAllUsd: 8.3 });
});

test('OpenRouter: o gasto do período usa a amostra anterior ao início no fuso escolhido', () => {
  const start = openrouter.rangeStartMs('today', Date.parse('2026-12-30T16:00:00Z'), 'America/Denver');
  assert.equal(new Date(start).toISOString(), '2026-12-30T07:00:00.000Z');
  const samples = [
    { at: Date.parse('2026-12-30T06:50:00Z'), usd: 3.5 },
    { at: Date.parse('2026-12-30T15:00:00Z'), usd: 5.1 }
  ];
  assert.equal(Math.round(openrouter.spendSince(samples, start, 5.89) * 100) / 100, 2.39);
  assert.equal(openrouter.spendSince(samples.slice(1), start, 5.89), null);
});

test('OpenRouter: chave recusada vira unauthorized sem gravar a chave', async (t) => {
  const dir = await tempDir(t);
  const previousConfig = process.env.XDG_CONFIG_HOME;
  const previousKey = process.env.OPENROUTER_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.OPENROUTER_API_KEY;
  await fs.writeFile(path.join(dir, 'openrouter.key'), 'sk-or-test-secret\n');
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://openrouter.ai/api/v1/key');
    assert.equal(init?.headers?.authorization, 'Bearer sk-or-test-secret');
    assert.equal(init?.headers?.['user-agent'], 'tokenbar/0.1');
    return new Response(JSON.stringify({ error: { message: 'invalid' } }), { status: 401 });
  };
  try {
    assert.equal(await openrouter.openrouterProviders[0].exists(), true);
    await assert.rejects(
      () => openrouter.openrouterProviders[0].fetchLimits(),
      (error) => error.status === 'unauthorized' && !String(error.message).includes('sk-or-test-secret')
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfig;
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  }
});

test('Claude: numeração fixa — sem arquivo, segue a ordem alfabética', () => {
  const known = {};
  assert.equal(claude.assignAccountNumbers(['/h/.claude-b', '/h/.claude-c'], known), true);
  assert.deepEqual(known, { '/h/.claude-b': 2, '/h/.claude-c': 3 });
  assert.equal(claude.assignAccountNumbers(['/h/.claude-b', '/h/.claude-c'], known), false);
});
