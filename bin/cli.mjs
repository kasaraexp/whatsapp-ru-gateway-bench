#!/usr/bin/env node
import fs from 'node:fs';
import {
  formatTransportsMarkdown,
  formatTransportsTable,
  loadTransports,
  selectTransports,
} from '../src/transports.mjs';
import {
  benchmarkGateways,
  formatBenchMarkdown,
  formatBenchTable,
} from '../src/bench.mjs';

const VERSION = '1.0.0';

function printHelp() {
  console.log(`wa-ru-bench v${VERSION} — RU/KZ WhatsApp transport selector & multi-gateway LLM bot benchmark

Usage:
  wa-ru-bench transports [options]   Compare & filter RU/KZ WhatsApp transports offline
  wa-ru-bench probe --config <file>  Run live TTFT / 429 / JSON-validity probe against your LLM gateways

Subcommand "transports" options:
  --no-foreign-card         Exclude transports requiring a foreign Visa/Mastercard
  --self-hosted             Show only self-hosted Docker / Node.js transports
  --crm [name]              Require native RU/KZ CRM support, or match a CRM name (e.g. --crm amocrm)
  --min-ban-risk [level]    Prioritize lowest ban risk (default excludes high risk; optional: low|medium)
  --format <type>           table | markdown | json (default: table)
  --data <path>             Custom transports JSON file

Subcommand "probe" options:
  --config <path>           Path to JSON file listing gateways to benchmark (see examples/gateways.example.json)
  --requests <n>            Total requests per gateway (default: 6)
  --concurrency <n>         Concurrent workers per gateway (default: 2)
  --timeout <ms>            Per-request timeout in ms (default: 20000)
  --json-check              Verify structured JSON bot response (default: ON)
  --no-json-check           Disable JSON schema verification
  --no-stream               Use non-streaming responses instead of SSE
  --format <type>           table | markdown | json (default: table)
  --out <path>              Write report to file

General:
  --version, -v             Print version
  --help, -h                Show this help

Reference benchmarks & guides: https://rullm.org/ranking/`);
}

function parseTransportsArgs(argv) {
  const opts = { format: 'table' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--no-foreign-card') opts.noForeignCard = true;
    else if (a === '--self-hosted') opts.selfHosted = true;
    else if (a === '--crm') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.crm = next;
        i++;
      } else {
        opts.crm = true;
      }
    } else if (a === '--min-ban-risk') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.minBanRisk = next.toLowerCase();
        i++;
      } else {
        opts.minBanRisk = true;
      }
    } else if (a === '--format') opts.format = String(argv[++i] || 'table').toLowerCase();
    else if (a === '--data') opts.dataPath = argv[++i];
    else throw new Error(`Unknown option for transports: ${a}`);
  }
  return opts;
}

function parseProbeArgs(argv) {
  const opts = {
    requests: 6,
    concurrency: 2,
    timeoutMs: 20000,
    stream: true,
    jsonCheck: true,
    format: 'table',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--config') opts.configPath = argv[++i];
    else if (a === '--requests') opts.requests = Number(argv[++i]);
    else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--json-check') opts.jsonCheck = true;
    else if (a === '--no-json-check') opts.jsonCheck = false;
    else if (a === '--no-stream') opts.stream = false;
    else if (a === '--format') opts.format = String(argv[++i] || 'table').toLowerCase();
    else if (a === '--out') opts.outPath = argv[++i];
    else throw new Error(`Unknown option for probe: ${a}`);
  }
  return opts;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    process.exit(0);
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    process.exit(0);
  }

  if (cmd === 'transports') {
    const opts = parseTransportsArgs(args.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const catalog = loadTransports(opts.dataPath);
    const items = selectTransports(catalog.transports, opts);
    if (opts.format === 'json') {
      console.log(JSON.stringify({ updatedAt: catalog.updated_at, filters: opts, transports: items }, null, 2));
    } else if (opts.format === 'markdown') {
      console.log(formatTransportsMarkdown(items));
    } else if (opts.format === 'table') {
      console.log(formatTransportsTable(items));
    } else {
      throw new Error(`Unsupported format "${opts.format}". Use table, markdown, or json.`);
    }
    return;
  }

  if (cmd === 'probe') {
    const opts = parseProbeArgs(args.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    if (!opts.configPath) {
      throw new Error('Missing --config <path>. See examples/gateways.example.json.');
    }
    const cfg = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
    const gateways = Array.isArray(cfg) ? cfg : cfg.gateways;
    if (!Array.isArray(gateways) || gateways.length === 0) {
      throw new Error('Config JSON must contain a non-empty "gateways" array.');
    }

    const report = await benchmarkGateways(gateways, opts);
    let output;
    if (opts.format === 'json') output = JSON.stringify(report, null, 2);
    else if (opts.format === 'markdown') output = formatBenchMarkdown(report);
    else if (opts.format === 'table') output = formatBenchTable(report);
    else throw new Error(`Unsupported format "${opts.format}". Use table, markdown, or json.`);

    if (opts.outPath) {
      fs.writeFileSync(opts.outPath, output, 'utf8');
    }
    console.log(output);
    return;
  }

  throw new Error(`Unknown subcommand "${cmd}". Use "transports" or "probe".`);
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
