#!/usr/bin/env node
// 步驟 1（workflow 的「跑雲端 Claude 驗證員」）：只跑 Claude 驗證員，不持有 GitHub token。
// CI 等待與留言都在下一步 publish.mjs；Claude 驗證員程序活著的時候這步的環境只有 ANTHROPIC_API_KEY。
// 環境變數：PR_NUMBER、HEAD_SHA、REPO、REVIEW_MODEL、ANTHROPIC_API_KEY、RUNNER_TEMP。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeResult, redactSecrets } from './format.mjs';

const PR = process.env.PR_NUMBER;
const HEAD_SHA = process.env.HEAD_SHA;
const MODEL = process.env.REVIEW_MODEL || 'claude-sonnet-5-5';
const MAX_CLAUDE_MS = Number(process.env.REVIEW_CLAUDE_TIMEOUT_MS || 10 * 60 * 1000);
const BASE = process.env.RUNNER_TEMP || os.tmpdir();
const OUT_PATH = path.join(BASE, 'cloud-review-claude.json');
const SECRET_VALUES = [process.env.ANTHROPIC_API_KEY].filter(Boolean);

function writeResult(obj) {
  try {
    fs.writeFileSync(OUT_PATH, redactSecrets(JSON.stringify(obj, null, 2), SECRET_VALUES));
  } catch {
    // 不影響主流程
  }
}

// 除了提示詞禁止，再用 Claude Code 的 deny 權限規則把系統與家目錄路徑擋在 Read/Grep/Glob 之外：
// 驗證員持有 ANTHROPIC_API_KEY 所在的環境，若被 prompt injection 誘導去讀 /proc/self/environ 或父程序 environ 也會被拒絕。
export function deniedPaths() {
  const basePosix = String(BASE).replace(/\\/g, '/').replace(/^\/+/, '');
  return [
    '//proc/**',
    '//etc/**',
    '//sys/**',
    '//dev/**',
    '//root/**',
    '//run/**',
    '//tmp/**',
    `//${basePosix}/**`,
    '~/.claude/**',
    '~/.config/**',
    '~/.ssh/**',
    '~/.aws/**',
    '~/.gnupg/**',
    '~/.netrc',
    '~/.git-credentials',
    '~/.npmrc',
    '~/.docker/**',
    '~/.kube/**',
  ];
}

export function disallowedTools() {
  const paths = deniedPaths();
  return ['Read', 'Grep', 'Glob'].flatMap((tool) => paths.map((p) => `${tool}(${p})`)).join(',');
}

function claudeArgs() {
  const schema = JSON.stringify({
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['可合併', '不可合併'] },
      comment: { type: 'string' },
    },
    required: ['verdict', 'comment'],
    additionalProperties: false,
  });
  return [
    '-p',
    '請依 .github/cloud-review/instructions.md 的規則，驗證 review-context/ 與 pr/ 目錄裡的這張 PR；只回傳 schema 規定的 JSON。',
    '--model',
    MODEL,
    '--bare',
    '--system-prompt-file',
    '.github/cloud-review/instructions.md',
    '--tools',
    'Read,Grep,Glob',
    '--allowedTools',
    'Read,Grep,Glob',
    '--disallowedTools',
    disallowedTools(),
    '--permission-mode',
    'dontAsk',
    '--effort',
    'medium',
    '--json-schema',
    schema,
    '--output-format',
    'json',
    '--no-session-persistence',
    '--max-turns',
    '30',
    '--max-budget-usd',
    '1.5',
  ];
}

// claude 用檔案承接 stdout/stderr（不用 pipe）：若 claude 留下脫離的孫程序還握著 pipe，spawnSync 會一直等 EOF 而卡死。
function runClaude(args, env) {
  const outFile = path.join(BASE, 'claude-stdout.txt');
  const errFile = path.join(BASE, 'claude-stderr.txt');
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  const res = spawnSync('claude', args, {
    env,
    stdio: ['ignore', outFd, errFd],
    timeout: MAX_CLAUDE_MS,
    killSignal: 'SIGKILL',
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  const readAndRedact = (f) => {
    try {
      const raw = fs.readFileSync(f, 'utf8');
      const safe = redactSecrets(raw, SECRET_VALUES);
      if (safe !== raw) fs.writeFileSync(f, safe);
      return safe;
    } catch {
      return '';
    }
  };
  // artifact 會上傳 claude-stdout.txt / claude-stderr.txt，先遮蔽金鑰字樣再給外層使用。
  const stdout = readAndRedact(outFile);
  const stderr = readAndRedact(errFile);
  return {
    status: res.status,
    signal: res.signal,
    stdout,
    stderr,
    error: res.error,
  };
}

function redactReview(reviewed) {
  return {
    ...reviewed,
    comment: reviewed.comment ? redactSecrets(reviewed.comment, SECRET_VALUES) : reviewed.comment,
    error: reviewed.error ? redactSecrets(reviewed.error, SECRET_VALUES) : reviewed.error,
  };
}

function main() {
  if (!PR || !HEAD_SHA || !MODEL) {
    console.error('缺少 PR_NUMBER / HEAD_SHA / REVIEW_MODEL');
    process.exit(1);
  }
  const started = Date.now();
  console.log(`PR #${PR} head ${HEAD_SHA.slice(0, 7)}：啟動雲端 Claude 驗證員（${MODEL}，唯讀，上限 10 分鐘）`);
  const claude = runClaude(claudeArgs(), {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? os.tmpdir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: process.env.LANG ?? 'C.UTF-8',
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  });
  const reviewed = redactReview(parseClaudeResult(claude.stdout));
  const claudeSeconds = Math.round((Date.now() - started) / 1000);
  let error = reviewed.ok ? null : reviewed.error;
  if (!reviewed.ok && claude.error) {
    error = redactSecrets(`claude 執行失敗：${claude.error.message}（signal ${claude.signal ?? '-'}）`, SECRET_VALUES);
  }
  console.log(
    `Claude 結束：status=${claude.status} signal=${claude.signal ?? '-'} ok=${reviewed.ok} ${reviewed.ok ? reviewed.verdict : error}（${claudeSeconds}s）`,
  );
  if (claude.stderr) console.error(redactSecrets(claude.stderr.slice(-1500), SECRET_VALUES));
  writeResult({
    ok: reviewed.ok,
    verdict: reviewed.ok ? reviewed.verdict : null,
    comment: reviewed.ok ? reviewed.comment : null,
    error,
    stats: reviewed.ok ? reviewed.stats : null,
    claudeSeconds,
    claudeStatus: claude.status,
    claudeSignal: claude.signal ?? null,
  });
}

try {
  main();
} catch (err) {
  console.error(err?.stack ?? String(err));
  writeResult({ ok: false, error: `驗證員流程例外：${err?.message ?? err}` });
  process.exit(1);
}
