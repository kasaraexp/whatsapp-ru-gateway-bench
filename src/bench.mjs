import { performance } from 'node:perf_hooks';

export const DEFAULT_SYSTEM_PROMPT =
  'You are a concise Russian-language WhatsApp support bot. Reply strictly with valid JSON matching {"intent":"support|sales|booking","reply":"short answer in Russian"}. No markdown fences.';

export const DEFAULT_USER_PROMPT =
  'Здравствуйте! Подскажите, работаете ли вы в субботу и можно ли записаться на 14:00?';

export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function resolveEndpoint(baseUrl, protocol = 'openai') {
  const clean = normalizeBaseUrl(baseUrl);
  const proto = String(protocol || 'openai').toLowerCase();
  const suffix = proto === 'anthropic' ? '/messages' : '/chat/completions';
  if (/\/v1$/i.test(clean)) return `${clean}${suffix}`;
  return `${clean}/v1${suffix}`;
}

export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Math.round(sorted[idx]);
}

export function stripMarkdownCodeFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function validateJsonOutput(text, requiredKeys = []) {
  const cleaned = stripMarkdownCodeFence(text);
  if (!cleaned) return { valid: false, reason: 'empty output' };
  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, reason: 'not a JSON object' };
    }
    for (const key of requiredKeys) {
      if (!(key in parsed)) {
        return { valid: false, reason: `missing key "${key}"` };
      }
    }
    return { valid: true, parsed };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

function buildProbeRequest(gateway, opts) {
  const protocol = String(gateway.protocol || 'openai').toLowerCase();
  const endpoint = resolveEndpoint(gateway.baseUrl, protocol);
  const apiKey = gateway.apiKey || (gateway.apiKeyEnv ? process.env[gateway.apiKeyEnv] || '' : '');
  const stream = opts.stream !== false;
  const systemPrompt = opts.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  const userPrompt = opts.userPrompt || DEFAULT_USER_PROMPT;
  const maxTokens = Number(opts.maxTokens || 160);

  const headers = {
    'content-type': 'application/json',
    ...(gateway.extraHeaders || {}),
  };

  let body;
  if (protocol === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = gateway.anthropicVersion || '2023-06-01';
    body = {
      model: gateway.model,
      max_tokens: maxTokens,
      stream,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    };
  } else {
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    body = {
      model: gateway.model,
      max_tokens: maxTokens,
      stream,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    };
    if (stream && gateway.streamIncludeUsage !== false) {
      body.stream_options = { include_usage: true };
    }
  }

  return { protocol, endpoint, headers, body };
}

async function consumeSseResponse(res, protocol, tStart) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let ttftMs = null;
  let usageOutputTokens = null;

  const processLine = rawLine => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (protocol === 'anthropic') {
      if (parsed.type === 'content_block_delta' && typeof parsed.delta?.text === 'string' && parsed.delta.text.length > 0) {
        if (ttftMs === null) ttftMs = performance.now() - tStart;
        text += parsed.delta.text;
      }
      if (typeof parsed.usage?.output_tokens === 'number') {
        usageOutputTokens = parsed.usage.output_tokens;
      }
      if (typeof parsed.message?.usage?.output_tokens === 'number') {
        usageOutputTokens = parsed.message.usage.output_tokens;
      }
    } else {
      const delta = parsed.choices?.[0]?.delta;
      const piece = typeof delta?.content === 'string' ? delta.content : '';
      if (piece.length > 0) {
        if (ttftMs === null) ttftMs = performance.now() - tStart;
        text += piece;
      }
      if (typeof parsed.usage?.completion_tokens === 'number') {
        usageOutputTokens = parsed.usage.completion_tokens;
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) processLine(line);
  }
  if (buffer.trim()) processLine(buffer);

  return { text, ttftMs, usageOutputTokens };
}

async function consumeJsonResponse(res, protocol, tStart) {
  const data = await res.json();
  const ttftMs = performance.now() - tStart;
  let text = '';
  let usageOutputTokens = null;

  if (protocol === 'anthropic') {
    if (Array.isArray(data.content)) {
      text = data.content.filter(b => b.type === 'text').map(b => b.text).join('');
    }
    if (typeof data.usage?.output_tokens === 'number') {
      usageOutputTokens = data.usage.output_tokens;
    }
  } else {
    text = data.choices?.[0]?.message?.content || '';
    if (typeof data.usage?.completion_tokens === 'number') {
      usageOutputTokens = data.usage.completion_tokens;
    }
  }
  return { text, ttftMs, usageOutputTokens };
}

export async function runSingleProbe(gateway, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || gateway.timeoutMs || 20000);
  const jsonCheck = opts.jsonCheck !== false;
  const requiredKeys = opts.requiredKeys || (opts.systemPrompt ? [] : ['intent', 'reply']);
  const { protocol, endpoint, headers, body } = buildProbeRequest(gateway, opts);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('TIMEOUT')), timeoutMs);
  const tStart = performance.now();

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });

    const status = res.status;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      clearTimeout(timer);
      return {
        ok: false,
        status,
        is429: status === 429,
        is5xx: status >= 500,
        isTimeout: false,
        ttftMs: null,
        totalMs: Math.round(performance.now() - tStart),
        tokensOut: 0,
        tokPerSec: null,
        jsonValid: false,
        error: `HTTP ${status}`,
      };
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const isSse = body.stream && contentType.includes('text/event-stream');
    const parsed = isSse
      ? await consumeSseResponse(res, protocol, tStart)
      : await consumeJsonResponse(res, protocol, tStart);
    clearTimeout(timer);

    const totalMs = Math.max(1, performance.now() - tStart);
    const ttftMs = parsed.ttftMs ?? totalMs;
    const estTokens = parsed.usageOutputTokens ?? Math.max(1, Math.ceil(parsed.text.length / 3.2));
    const genSec = Math.max(0.001, (totalMs - (isSse ? ttftMs : 0)) / 1000);
    const tokPerSec = isSse && totalMs > ttftMs
      ? Math.round((estTokens / genSec) * 10) / 10
      : Math.round((estTokens / (totalMs / 1000)) * 10) / 10;

    const jsonVerdict = jsonCheck ? validateJsonOutput(parsed.text, requiredKeys) : { valid: true };

    return {
      ok: true,
      status,
      is429: false,
      is5xx: false,
      isTimeout: false,
      ttftMs: Math.round(ttftMs),
      totalMs: Math.round(totalMs),
      tokensOut: estTokens,
      tokPerSec,
      jsonValid: jsonVerdict.valid,
      jsonError: jsonVerdict.valid ? null : jsonVerdict.reason,
      error: null,
    };
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err?.name === 'AbortError' || String(err?.message || '').includes('TIMEOUT');
    return {
      ok: false,
      status: 0,
      is429: false,
      is5xx: false,
      isTimeout,
      ttftMs: null,
      totalMs: Math.round(performance.now() - tStart),
      tokensOut: 0,
      tokPerSec: null,
      jsonValid: false,
      error: isTimeout ? `Timeout (${timeoutMs}ms)` : String(err?.message || err),
    };
  }
}

export async function benchmarkGateway(gateway, opts = {}) {
  const totalRequests = Math.max(1, Math.round(Number(opts.requests || 6)));
  const concurrency = Math.max(1, Math.min(totalRequests, Math.round(Number(opts.concurrency || 2))));
  const samples = new Array(totalRequests);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) return;
      samples[idx] = await runSingleProbe(gateway, opts);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const succeeded = samples.filter(s => s.ok);
  const count429 = samples.filter(s => s.is429).length;
  const count5xx = samples.filter(s => s.is5xx).length;
  const timeoutCount = samples.filter(s => s.isTimeout).length;
  const jsonValidCount = succeeded.filter(s => s.jsonValid).length;
  const ttfts = succeeded.map(s => s.ttftMs).filter(Number.isFinite);
  const totals = succeeded.map(s => s.totalMs).filter(Number.isFinite);
  const tpsList = succeeded.map(s => s.tokPerSec).filter(Number.isFinite);

  const avgTokPerSec = tpsList.length > 0
    ? Math.round((tpsList.reduce((a, b) => a + b, 0) / tpsList.length) * 10) / 10
    : null;

  return {
    name: gateway.name || gateway.baseUrl,
    protocol: String(gateway.protocol || 'openai').toLowerCase(),
    model: gateway.model,
    endpoint: resolveEndpoint(gateway.baseUrl, gateway.protocol || 'openai'),
    totalRequests,
    concurrency,
    succeeded: succeeded.length,
    failed: totalRequests - succeeded.length,
    errorRatePct: Math.round(((totalRequests - succeeded.length) / totalRequests) * 1000) / 10,
    rate429Pct: Math.round((count429 / totalRequests) * 1000) / 10,
    rate5xxPct: Math.round((count5xx / totalRequests) * 1000) / 10,
    timeoutCount,
    ttftP50Ms: percentile(ttfts, 50),
    ttftP95Ms: percentile(ttfts, 95),
    totalP50Ms: percentile(totals, 50),
    totalP95Ms: percentile(totals, 95),
    avgTokPerSec,
    jsonValidPct: succeeded.length > 0 ? Math.round((jsonValidCount / succeeded.length) * 1000) / 10 : 0,
    samples,
  };
}

export async function benchmarkGateways(gateways, opts = {}) {
  const results = [];
  for (const gw of gateways) {
    results.push(await benchmarkGateway(gw, opts));
  }
  return {
    timestamp: new Date().toISOString(),
    options: {
      requests: Number(opts.requests || 6),
      concurrency: Number(opts.concurrency || 2),
      stream: opts.stream !== false,
      jsonCheck: opts.jsonCheck !== false,
      timeoutMs: Number(opts.timeoutMs || 20000),
    },
    results,
  };
}

const fmtMs = v => (v === null || v === undefined ? 'n/a' : `${v} ms`);
const fmtNum = v => (v === null || v === undefined ? 'n/a' : String(v));

export function formatBenchTable(report) {
  const headers = ['Gateway', 'Proto', 'Model', 'OK', 'p50 TTFT', 'p95 TTFT', 'tok/s', '429 %', '5xx %', 'JSON %'];
  const rows = report.results.map(r => [
    r.name,
    r.protocol,
    r.model,
    `${r.succeeded}/${r.totalRequests}`,
    fmtMs(r.ttftP50Ms),
    fmtMs(r.ttftP95Ms),
    fmtNum(r.avgTokPerSec),
    `${r.rate429Pct}%`,
    `${r.rate5xxPct}%`,
    `${r.jsonValidPct}%`,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const fmt = cols => cols.map((c, i) => (i >= 3 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join(' | ');
  return [
    `WhatsApp/IM LLM Gateway Probe (${report.timestamp} | req=${report.options.requests}, conc=${report.options.concurrency})`,
    '',
    fmt(headers),
    widths.map(w => '-'.repeat(w)).join('-+-'),
    ...rows.map(fmt),
  ].join('\n');
}

export function formatBenchMarkdown(report) {
  const lines = [
    `### WhatsApp / IM LLM Gateway Benchmark`,
    '',
    `- **Timestamp:** ${report.timestamp}`,
    `- **Load profile:** ${report.options.requests} requests/gateway, concurrency ${report.options.concurrency}, stream=${report.options.stream}, jsonCheck=${report.options.jsonCheck}`,
    '',
    '| Gateway | Protocol | Model | Success | p50 TTFT | p95 TTFT | Avg tok/s | 429 % | 5xx % | Valid JSON |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of report.results) {
    lines.push(
      `| **${r.name}** | \`${r.protocol}\` | \`${r.model}\` | ${r.succeeded}/${r.totalRequests} | ${fmtMs(r.ttftP50Ms)} | ${fmtMs(r.ttftP95Ms)} | ${fmtNum(r.avgTokPerSec)} | ${r.rate429Pct}% | ${r.rate5xxPct}% | ${r.jsonValidPct}% |`,
    );
  }
  lines.push('');
  lines.push('> Independent community benchmark methodology: https://rullm.org/audit/');
  return lines.join('\n');
}
