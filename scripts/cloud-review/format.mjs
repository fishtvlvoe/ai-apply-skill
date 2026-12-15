// 雲端 Claude 驗證員的輸出解析與留言格式（純函式，供 review.mjs、publish.mjs 與單元測試共用）。
// 合併關卡 merge-gate.sh 的規則：第一行「獨立驗證：可合併 <head7>」或「獨立驗證：不可合併 <head7>」，
// 片語與 head7 必須同一行；同一個 head 有任何一行「獨立驗證：待修／不可合併」就擋合併。

export const VERDICTS = ['可合併', '不可合併'];
// 自己這個 job 與 review-guard 的狀態檢查不算 CI：不然驗證員會一直等自己跑完而逾時
export const IGNORED_CHECK_NAMES = new Set([
  '雲端 Claude 驗證員',
  '合併前獨立驗證',
  '評估獨立驗證並寫入狀態',
]);
export const REQUIRED_CI_CHECKS = [];

export function isGreenBucket(bucket) {
  return bucket === 'pass' || bucket === 'skipping';
}

export function extractJson(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) throw new Error('claude 沒有輸出');
  try {
    return JSON.parse(text);
  } catch {
    // claude --output-format json 理論上只印一個 JSON；保險起見抓最後一個 JSON 物件。
    const start = text.lastIndexOf('\n{');
    if (start >= 0) return JSON.parse(text.slice(start + 1));
    throw new Error('claude 輸出不是合法 JSON');
  }
}

export function parseClaudeResult(stdout) {
  let raw;
  try {
    raw = extractJson(stdout);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (raw.is_error) {
    return { ok: false, error: `claude 回報錯誤：${String(raw.result ?? raw.subtype ?? 'unknown').slice(0, 300)}` };
  }
  let structured = raw.structured_output;
  if (!structured && typeof raw.result === 'string') {
    try {
      structured = JSON.parse(raw.result);
    } catch {
      structured = null;
    }
  }
  if (!structured || typeof structured !== 'object') {
    return { ok: false, error: 'claude 沒有回傳結構化判決（structured_output 為空）' };
  }
  const verdict = structured.verdict;
  const comment = typeof structured.comment === 'string' ? structured.comment.trim() : '';
  if (!VERDICTS.includes(verdict)) {
    return { ok: false, error: `verdict 不合法：${String(verdict)}` };
  }
  if (!comment) {
    return { ok: false, error: 'comment 為空' };
  }
  return {
    ok: true,
    verdict,
    comment,
    stats: {
      model: raw.modelUsage ? Object.keys(raw.modelUsage)[0] : null,
      turns: raw.num_turns ?? null,
      costUsd: typeof raw.total_cost_usd === 'number' ? raw.total_cost_usd : null,
      usage: raw.usage ?? null,
      durationMs: raw.duration_ms ?? null,
    },
  };
}

// 金鑰與憑證字樣的輸出遮蔽（defense in depth：即使驗證員被 prompt injection 說服想貼出金鑰，也不讓它出現在留言或 log）。
// secretValues 是實際環境變數值（例如 ANTHROPIC_API_KEY），連同 URL-encoded 與 base64 形式都遮蔽；樣式清單再擋常見金鑰前綴。
export const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecrets(text, secretValues = []) {
  let out = String(text ?? '');
  for (const raw of secretValues ?? []) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length < 8) continue;
    const variants = new Set([
      value,
      encodeURIComponent(value),
      Buffer.from(value, 'utf8').toString('base64'),
    ]);
    for (const variant of variants) {
      if (variant && variant.length >= 8) out = out.split(variant).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out;
}

// 把驗證員 comment 裡自己寫的判決行拿掉，避免和外層產生的第一行衝突（也避免不小心多出「不可合併」行）；
// 並做最後一層金鑰字樣遮蔽（publish 步驟沒有 ANTHROPIC_API_KEY，所以實際金鑰值在 review.mjs 那步先遮過）。
export function sanitizeComment(comment) {
  return redactSecrets(
    String(comment ?? '')
      .split('\n')
      .filter((line) => !/^\s*(?:[*#>`-]+\s*)?獨立驗證：/.test(line))
      .join('\n')
      .trim(),
  );
}

export function checksTable(checks) {
  const rows = (checks ?? []).filter((c) => !IGNORED_CHECK_NAMES.has(c.name));
  if (rows.length === 0) return '（沒有讀到 CI 檢查結果）';
  const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    '| 檢查 | 結果 |',
    '|---|---|',
    ...rows.map((c) => `| ${esc(c.name)} | ${esc(c.bucket || c.state || 'unknown')} |`),
  ].join('\n');
}

export function applyCiGate(verdict, checks, { timedOut = false } = {}) {
  if (verdict !== '可合併') return { verdict, forcedReason: null };
  const rows = (checks ?? []).filter((c) => !IGNORED_CHECK_NAMES.has(c.name));
  const names = new Set(rows.map((c) => c.name));
  const missing = REQUIRED_CI_CHECKS.filter((n) => !names.has(n));
  if (missing.length > 0) {
    return { verdict: '不可合併', forcedReason: `等不到必要 CI 檢查：${missing.join('、')}` };
  }
  if (timedOut) {
    return { verdict: '不可合併', forcedReason: '等待 CI 完成逾時' };
  }
  const notGreen = rows.filter((c) => !isGreenBucket(c.bucket));
  if (notGreen.length > 0) {
    return {
      verdict: '不可合併',
      forcedReason: `CI 未全綠：${notGreen.map((c) => `${c.name}=${c.bucket}`).join('、')}`,
    };
  }
  return { verdict, forcedReason: null };
}

export function buildComment({
  verdict,
  headSha,
  comment,
  model,
  stats = {},
  checks = [],
  forcedReason = null,
}) {
  const head7 = String(headSha).slice(0, 7);
  if (!VERDICTS.includes(verdict)) throw new Error(`invalid verdict: ${verdict}`);
  const usage = stats.usage ?? {};
  const tokens = [
    `input ${usage.input_tokens ?? 0}`,
    `cache write ${usage.cache_creation_input_tokens ?? 0}`,
    `cache read ${usage.cache_read_input_tokens ?? 0}`,
    `output ${usage.output_tokens ?? 0}`,
  ].join('、');
  const cost = typeof stats.costUsd === 'number' ? `US$${stats.costUsd.toFixed(4)}` : '未回報';
  const body = [
    `獨立驗證：${verdict} ${head7}`,
    '',
    ...(forcedReason ? [`> 外層流程改判：${forcedReason}`, ''] : []),
    sanitizeComment(comment),
    '',
    '---',
    '### CI 檢查（外層流程等待後附加）',
    checksTable(checks),
    '',
    `自動化：GitHub Actions「雲端 Claude 獨立驗證」／${model ?? stats.model ?? 'claude'}／head \`${headSha}\``,
    `花費：${cost}（turns ${stats.turns ?? '?'}；${tokens}）`,
    '',
  ].join('\n');
  return redactSecrets(body);
}

export function buildErrorComment({ headSha, error, model, checks = [] }) {
  const head7 = String(headSha).slice(0, 7);
  return [
    '雲端 Claude 驗證員本次**未產出有效判決**（不構成可合併依據）。',
    '',
    `原因：${redactSecrets(String(error).slice(0, 500))}`,
    `head：${head7}（${headSha}）`,
    '',
    '### CI 檢查（僅供參考）',
    checksTable(checks),
    '',
    `自動化：GitHub Actions「雲端 Claude 獨立驗證」／${model ?? 'claude'}`,
  ].join('\n');
}

export function withReviewedHead(body, headSha) {
  const cleaned = String(body ?? '').replace(/<!--\s*reviewed-head:[^>]*-->\s*/g, '').trimEnd();
  return `${cleaned}\n\n<!-- reviewed-head: ${headSha} -->\n`;
}
