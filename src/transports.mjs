import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TRANSPORTS_PATH = path.resolve(__dirname, '../data/transports.json');

export function loadTransports(customPath = DEFAULT_TRANSPORTS_PATH) {
  const raw = fs.readFileSync(customPath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.transports)) {
    throw new Error(`Invalid transports file: ${customPath}`);
  }
  return data;
}

export function selectTransports(transports, filters = {}) {
  let list = transports.slice();

  if (filters.noForeignCard) {
    list = list.filter(t => !t.requires_foreign_card);
  }
  if (filters.selfHosted) {
    list = list.filter(t => Boolean(t.self_hosted));
  }
  if (filters.crm) {
    if (filters.crm === true) {
      list = list.filter(t => Boolean(t.has_native_crm));
    } else {
      const needle = String(filters.crm).toLowerCase();
      list = list.filter(t =>
        (t.crm_integrations || []).some(c => c.toLowerCase().includes(needle)),
      );
    }
  }
  if (filters.minBanRisk) {
    const maxScore =
      filters.minBanRisk === 'low'
        ? 1
        : filters.minBanRisk === 'medium'
          ? 2
          : 2; // boolean --min-ban-risk excludes high-risk transports and ranks lowest risk first
    list = list.filter(t => t.ban_risk_score <= maxScore);
  }

  const scored = list.map(t => {
    let score = 60;
    const reasons = [];

    // Ban safety contribution
    if (t.ban_risk_score === 1) {
      score += filters.minBanRisk ? 35 : 20;
      reasons.push('Lowest ban risk (official API)');
    } else if (t.ban_risk_score === 2) {
      score += filters.minBanRisk ? 10 : 12;
      reasons.push('Moderate ban risk');
    } else {
      score -= 10;
      reasons.push('Higher ban / breakage risk');
    }

    // Payment accessibility for RU/KZ
    if (!t.requires_foreign_card) {
      score += filters.noForeignCard ? 15 : 10;
      reasons.push('No foreign card required');
    } else {
      reasons.push('Needs foreign/KZ card or BSP');
    }

    // Cost efficiency
    if (t.monthly_cost_usd_est <= 15) {
      score += 10;
      reasons.push('Low monthly cost');
    } else if (t.monthly_cost_usd_est <= 30) {
      score += 5;
    }

    // Native CRM boost
    if (t.has_native_crm) {
      score += filters.crm ? 15 : 5;
      reasons.push('Native RU/KZ CRM connectors');
    }

    // Self-hosted preference
    if (t.self_hosted && filters.selfHosted) {
      score += 10;
      reasons.push('Self-hosted');
    }

    return {
      ...t,
      fitScore: Math.max(0, Math.min(100, score)),
      reasons,
    };
  });

  scored.sort((a, b) => {
    if (filters.minBanRisk && a.ban_risk_score !== b.ban_risk_score) {
      return a.ban_risk_score - b.ban_risk_score;
    }
    return b.fitScore - a.fitScore || a.monthly_cost_usd_est - b.monthly_cost_usd_est;
  });

  return scored;
}

export function formatTransportsTable(items) {
  if (items.length === 0) {
    return 'No WhatsApp transports matched the selected filters.';
  }
  const headers = ['Transport', 'Fit', 'Foreign Card?', 'Self-Host', 'Ban Risk', 'Voice .ogg', 'CRM', 'Monthly Cost (RUB)'];
  const rows = items.map(t => [
    t.name,
    String(t.fitScore),
    t.requires_foreign_card ? 'Yes (or BSP)' : 'No',
    t.self_hosted ? 'Yes' : 'No',
    t.ban_risk.toUpperCase(),
    t.voice_ogg_support ? 'Yes' : 'No',
    (t.crm_integrations || []).slice(0, 3).join(', '),
    t.monthly_cost_rub,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const fmt = cols => cols.map((c, i) => (i === 1 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join(' | ');
  return [
    fmt(headers),
    widths.map(w => '-'.repeat(w)).join('-+-'),
    ...rows.map(fmt),
  ].join('\n');
}

export function formatTransportsMarkdown(items) {
  if (items.length === 0) {
    return '_No WhatsApp transports matched the selected filters._';
  }
  const lines = [
    '| Transport | Fit | Foreign Card? | Self-Hosted | Ban Risk | Voice `.ogg` | CRM Integrations | Monthly Cost (RUB) |',
    '|---|---:|:---:|:---:|:---:|:---:|---|---|',
  ];
  for (const t of items) {
    lines.push(
      `| **${t.name}** | ${t.fitScore} | ${t.requires_foreign_card ? 'Yes (or BSP)' : 'No'} | ${t.self_hosted ? 'Yes' : 'No'} | ${t.ban_risk} | ${t.voice_ogg_support ? 'Yes' : 'No'} | ${(t.crm_integrations || []).join(', ')} | ${t.monthly_cost_rub} |`,
    );
  }
  return lines.join('\n');
}
