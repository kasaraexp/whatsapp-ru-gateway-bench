import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import {
  benchmarkGateway,
  benchmarkGateways,
  formatBenchMarkdown,
  formatBenchTable,
  percentile,
  validateJsonOutput,
} from '../src/bench.mjs';
import {
  formatTransportsMarkdown,
  formatTransportsTable,
  loadTransports,
  selectTransports,
} from '../src/transports.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/cli.mjs');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function startMockServer() {
  let openaiCounter = 0;
  let rateLimitCounter = 0;
  const seenHeaders = { openai: null, anthropic: null };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    // OpenAI SSE route with controlled latency variation
    if (req.url === '/openai/v1/chat/completions') {
      seenHeaders.openai = { ...req.headers };
      const idx = ++openaiCounter;
      const delayMs = idx === 5 ? 90 : 20;
      await sleep(delayMs);

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"{\\"intent\\":\\"booking\\","}}]}\n\n');
      await sleep(15);
      res.write('data: {"choices":[{"delta":{"content":"\\"reply\\":\\"Да, работаем в субботу до 18:00.\\"}"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"completion_tokens":18}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // Anthropic SSE route verifying x-api-key & anthropic-version
    if (req.url === '/anthropic/v1/messages') {
      seenHeaders.anthropic = { ...req.headers };
      await sleep(15);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: content_block_delta\n');
      res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"intent\\":\\"support\\",\\"reply\\":\\"Записали на 14:00!\\"}"}}\n\n');
      res.write('event: message_delta\n');
      res.write('data: {"type":"message_delta","usage":{"output_tokens":14}}\n\n');
      res.end();
      return;
    }

    // Route returning 429 on 50% of calls and 503 on 25% of calls
    if (req.url === '/flaky/v1/chat/completions') {
      const idx = ++rateLimitCounter;
      if (idx % 4 === 1 || idx % 4 === 2) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limited' } }));
        return;
      }
      if (idx % 4 === 3) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"intent":"sales","reply":"Ок"}' } }],
          usage: { completion_tokens: 10 },
        }),
      );
      return;
    }

    // Route returning invalid JSON text
    if (req.url === '/badjson/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Извините, я просто обычный текст без JSON' } }],
          usage: { completion_tokens: 12 },
        }),
      );
      return;
    }

    // Route simulating a stalled upstream timeout
    if (req.url === '/slow/v1/chat/completions') {
      await sleep(300);
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, seenHeaders });
    });
  });
}

test('percentile and validateJsonOutput work accurately', () => {
  assert.equal(percentile([10, 20, 30, 40, 100], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 100], 95), 100);
  assert.equal(percentile([], 50), null);

  assert.equal(validateJsonOutput('{"intent":"support","reply":"ok"}', ['intent', 'reply']).valid, true);
  assert.equal(
    validateJsonOutput('```json\n{"intent":"sales","reply":"hi"}\n```', ['intent', 'reply']).valid,
    true,
  );
  assert.equal(validateJsonOutput('{"intent":"sales"}', ['intent', 'reply']).valid, false);
  assert.equal(validateJsonOutput('not json at all', ['intent']).valid, false);
});

test('probe engine measures OpenAI/Anthropic SSE TTFT, headers, 429/5xx rates, and invalid JSON', async () => {
  const { server, baseUrl, seenHeaders } = await startMockServer();
  try {
    const report = await benchmarkGateways(
      [
        {
          name: 'mock-openai',
          protocol: 'openai',
          baseUrl: `${baseUrl}/openai/v1`,
          apiKey: 'sk-openai-test',
          model: 'mock-gpt',
        },
        {
          name: 'mock-anthropic',
          protocol: 'anthropic',
          baseUrl: `${baseUrl}/anthropic/v1`,
          apiKey: 'sk-ant-test',
          model: 'mock-claude',
        },
        {
          name: 'mock-flaky',
          protocol: 'openai',
          baseUrl: `${baseUrl}/flaky/v1`,
          apiKey: 'sk-flaky',
          model: 'mock-flaky',
        },
        {
          name: 'mock-badjson',
          protocol: 'openai',
          baseUrl: `${baseUrl}/badjson/v1`,
          apiKey: 'sk-badjson',
          model: 'mock-badjson',
        },
      ],
      { requests: 4, concurrency: 1, stream: true, jsonCheck: true, timeoutMs: 5000 },
    );

    const [oa, ant, flaky, badJson] = report.results;

    // Verify OpenAI headers & SSE metrics
    assert.equal(seenHeaders.openai.authorization, 'Bearer sk-openai-test');
    assert.equal(oa.succeeded, 4);
    assert.equal(oa.rate429Pct, 0);
    assert.equal(oa.jsonValidPct, 100);
    assert.ok(oa.ttftP50Ms >= 10);
    assert.ok(oa.ttftP95Ms >= oa.ttftP50Ms);
    assert.ok(oa.avgTokPerSec > 0);

    // Verify Anthropic headers & SSE metrics
    assert.equal(seenHeaders.anthropic['x-api-key'], 'sk-ant-test');
    assert.equal(seenHeaders.anthropic['anthropic-version'], '2023-06-01');
    assert.equal(seenHeaders.anthropic.authorization, undefined);
    assert.equal(ant.succeeded, 4);
    assert.equal(ant.jsonValidPct, 100);

    // Verify 429 and 5xx counting (2x 429, 1x 503, 1x 200 out of 4)
    assert.equal(flaky.succeeded, 1);
    assert.equal(flaky.rate429Pct, 50);
    assert.equal(flaky.rate5xxPct, 25);
    assert.equal(flaky.errorRatePct, 75);

    // Verify invalid JSON detection
    assert.equal(badJson.succeeded, 4);
    assert.equal(badJson.jsonValidPct, 0);

    // Verify Markdown and Table formatters
    const md = formatBenchMarkdown(report);
    assert.match(md, /mock-openai/);
    assert.match(md, /mock-anthropic/);
    assert.match(md, /50%/);
    assert.match(md, /rullm\.org\/audit\//);

    const tbl = formatBenchTable(report);
    assert.match(tbl, /p50 TTFT/);
    assert.match(tbl, /mock-flaky/);
  } finally {
    server.close();
  }
});

test('transport selector filters by card requirement, self-hosted, CRM, and ban risk', () => {
  const catalog = loadTransports();
  assert.equal(catalog.transports.length, 5);

  const noCard = selectTransports(catalog.transports, { noForeignCard: true });
  assert.equal(noCard.length, 4);
  assert.ok(noCard.every(t => !t.requires_foreign_card));

  const selfHosted = selectTransports(catalog.transports, { selfHosted: true });
  assert.deepEqual(
    selfHosted.map(t => t.id).sort(),
    ['evolution-api', 'wwebjs'],
  );

  const crmNative = selectTransports(catalog.transports, { crm: true });
  assert.deepEqual(
    crmNative.map(t => t.id).sort(),
    ['green-api', 'wazzup24'],
  );

  const amoCrm = selectTransports(catalog.transports, { crm: 'amocrm' });
  assert.equal(amoCrm.length, 2);

  const lowestBan = selectTransports(catalog.transports, { minBanRisk: true });
  assert.equal(lowestBan[0].id, 'meta-cloud-api');
  assert.ok(lowestBan.every(t => t.ban_risk !== 'high'));

  assert.match(formatTransportsTable(noCard), /Evolution API/);
  assert.match(formatTransportsMarkdown(noCard), /GREEN-API/);
});

test('CLI transports and --help subcommands exit cleanly', () => {
  const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /wa-ru-bench/);
  assert.match(helpOut, /transports/);
  assert.match(helpOut, /probe/);

  const jsonOut = execFileSync(
    process.execPath,
    [CLI_PATH, 'transports', '--no-foreign-card', '--crm', '--format', 'json'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.transports.length, 2);
});

test('probe engine counts timeouts and CLI probe subcommand works end-to-end', async () => {
  const { server, baseUrl } = await startMockServer();
  const tmpCfg = path.join(os.tmpdir(), `wa-ru-bench-cfg-${Date.now()}.json`);
  try {
    const slowRes = await benchmarkGateway(
      {
        name: 'mock-slow',
        protocol: 'openai',
        baseUrl: `${baseUrl}/slow/v1`,
        apiKey: 'sk-test',
        model: 'mock-slow',
      },
      { requests: 2, concurrency: 2, timeoutMs: 60 },
    );
    assert.equal(slowRes.succeeded, 0);
    assert.equal(slowRes.timeoutCount, 2);
    assert.equal(slowRes.errorRatePct, 100);

    fs.writeFileSync(
      tmpCfg,
      JSON.stringify({
        gateways: [
          {
            name: 'cli-openai',
            protocol: 'openai',
            baseUrl: `${baseUrl}/openai/v1`,
            apiKey: 'sk-cli',
            model: 'mock-gpt',
          },
        ],
      }),
      'utf8',
    );

    const { stdout: out } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'probe', '--config', tmpCfg, '--requests', '2', '--concurrency', '1', '--format', 'json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].name, 'cli-openai');
    assert.equal(parsed.results[0].succeeded, 2);
    assert.equal(parsed.results[0].jsonValidPct, 100);
  } finally {
    if (fs.existsSync(tmpCfg)) fs.unlinkSync(tmpCfg);
    server.closeAllConnections?.();
    server.close();
  }
});
