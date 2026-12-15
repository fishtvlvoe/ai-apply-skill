#!/usr/bin/env node
// 步驟 2（workflow 的「等 CI 完成、套用閘門並留言」）：Claude 已經結束，只有這一步拿到 GitHub token。
// 環境變數：PR_NUMBER、HEAD_SHA、REPO、GH_TOKEN、REVIEW_MODEL、RUNNER_TEMP。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyCiGate,
  buildComment,
  buildErrorComment,
  IGNORED_CHECK_NAMES,
  REQUIRED_CI_CHECKS,
  withReviewedHead,
} from './format.mjs';

const PR = process.env.PR_NUMBER;
const HEAD_SHA = process.env.HEAD_SHA;
const REPO = process.env.REPO;
const MODEL = process.env.REVIEW_MODEL || 'claude-sonnet-5-5';
const TOKEN = process.env.GH_TOKEN ?? '';
const MAX_WAIT_MS = Number(process.env.REVIEW_MAX_WAIT_MS || 25 * 60 * 1000);
const POLL_MS = Number(process.env.REVIEW_POLL_MS || 15 * 1000);
const BASE = process.env.RUNNER_TEMP || os.tmpdir();
const CLAUDE_PATH = path.join(BASE, 'cloud-review-claude.json');
const RESULT_PATH = path.join(BASE, 'cloud-review-result.json');

if (!PR || !HEAD_SHA || !REPO) {
  console.error('缺少 PR_NUMBER / HEAD_SHA / REPO');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'ai-apply-skill-cloud-review',
};

async function api(method, endpoint, body) {
  try {
    const res = await fetch(`https://api.github.com${endpoint}`, {
      method,
      headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data, text };
  } catch (err) {
    return { ok: false, status: 0, data: null, text: String(err?.message ?? err) };
  }
}

// 直接查 GitHub REST API（不用 gh pr checks：runner 的 gh 版本不一定有 bucket 欄位，失敗時會安靜回空陣列而空等）
async function listChecks() {
  const latest = new Map();
  for (let page = 1; page <= 5; page++) {
    const res = await api(
      'GET',
      `/repos/${REPO}/commits/${HEAD_SHA}/check-runs?per_page=100&page=${page}`,
    );
    if (!res.ok) {
      console.warn(`check-runs API 失敗：HTTP ${res.status} ${String(res.text).slice(0, 200)}`);
      break;
    }
    const runs = res.data?.check_runs ?? [];
    for (const cr of runs) {
      const bucket =
        cr.status !== 'completed'
          ? 'pending'
          : cr.conclusion === 'success'
            ? 'pass'
            : cr.conclusion === 'neutral' || cr.conclusion === 'skipped'
              ? 'skipping'
              : 'fail';
      const prev = latest.get(cr.name);
      if (prev && prev._id > cr.id) continue;
      latest.set(cr.name, {
        _id: cr.id,
        name: cr.name,
        state: cr.status === 'completed' ? cr.conclusion : cr.status,
        bucket,
        link: cr.html_url,
      });
    }
    if (runs.length < 100 || page * 100 >= (res.data?.total_count ?? 0)) break;
  }
  return [...latest.values()].map(({ _id, ...rest }) => rest);
}

async function waitForChecks() {
  const start = Date.now();
  let timedOut = false;
  let checks = [];
  for (;;) {
    checks = await listChecks();
    const relevant = checks.filter((c) => !IGNORED_CHECK_NAMES.has(c.name));
    const pending = relevant.filter((c) => c.bucket === 'pending');
    const haveRequired = REQUIRED_CI_CHECKS.every((n) => relevant.some((c) => c.name === n));
    const observedEnough = REQUIRED_CI_CHECKS.length > 0 || Date.now() - start >= 30000;
    if (haveRequired && pending.length === 0 && observedEnough) break;
    if (Date.now() - start > MAX_WAIT_MS) {
      timedOut = true;
      break;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { checks, timedOut };
}

function writeResult(obj) {
  try {
    fs.writeFileSync(RESULT_PATH, JSON.stringify(obj, null, 2));
  } catch {
    // 不影響主流程
  }
}

function stepSummary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  }
}

function readReviewed() {
  if (!fs.existsSync(CLAUDE_PATH)) return { ok: false, error: '沒有讀到 Claude 驗證結果檔（驗證員步骤可能提前失敗）' };
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_PATH, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Claude 結果檔無法解析：${err?.message ?? err}` };
  }
}

async function main() {
  const started = Date.now();
  const reviewed = readReviewed();
  let checks = [];
  let timedOut = false;
  if (reviewed.ok) {
    console.log('等待 CI 檢查完成…');
    ({ checks, timedOut } = await waitForChecks());
    console.log(
      `CI 等待結束（逾時=${timedOut}）：${checks
        .filter((c) => !IGNORED_CHECK_NAMES.has(c.name))
        .map((c) => `${c.name}=${c.bucket}`)
        .join('、')}`,
    );
  } else {
    checks = await listChecks();
  }

  const stats = reviewed.ok ? (reviewed.stats ?? null) : null;
  let verdict = null;
  let body;
  if (reviewed.ok) {
    const gated = applyCiGate(reviewed.verdict, checks, { timedOut });
    verdict = gated.verdict;
    body = buildComment({
      verdict,
      headSha: HEAD_SHA,
      comment: reviewed.comment,
      model: MODEL,
      stats,
      checks,
      forcedReason: gated.forcedReason,
    });
  } else {
    body = buildErrorComment({
      headSha: HEAD_SHA,
      error: reviewed.error ?? '未知錯誤',
      model: MODEL,
      checks,
    });
  }

  const posted = await api('POST', `/repos/${REPO}/issues/${PR}/comments`, { body });
  if (!posted.ok) {
    console.error(`留言失敗：HTTP ${posted.status} ${String(posted.text).slice(0, 500)}`);
    writeResult({ ok: false, error: 'post comment failed', checks });
    process.exit(1);
  }
  console.log('已留言到 PR');

  if (verdict === '可合併') {
    const view = await api('GET', `/repos/${REPO}/pulls/${PR}`);
    if (view.ok) {
      const updated = withReviewedHead(view.data?.body ?? '', HEAD_SHA);
      const edited = await api('PATCH', `/repos/${REPO}/pulls/${PR}`, { body: updated });
      console.log(`reviewed-head 標記：${edited.ok ? '已更新' : `更新失敗（HTTP ${edited.status}，不影響判決留言）`}`);
    } else {
      console.error(`讀取 PR body 失敗：HTTP ${view.status}`);
    }
  }

  const cost = stats?.costUsd;
  stepSummary(
    [
      `## 雲端 Claude 驗證員：${verdict ?? '無有效判決'}`,
      `- PR：#${PR}　head：\`${HEAD_SHA.slice(0, 7)}\`　model：\`${MODEL}\``,
      `- 花費：${typeof cost === 'number' ? `US$${cost.toFixed(4)}` : '未回報'}　turns：${stats?.turns ?? '?'}　Claude 耗時：${reviewed.claudeSeconds ?? '?'}s`,
      `- CI：${checks
        .filter((c) => !IGNORED_CHECK_NAMES.has(c.name))
        .map((c) => `${c.name}=${c.bucket}`)
        .join('、')}`,
    ].join('\n'),
  );
  writeResult({
    ok: Boolean(reviewed.ok),
    verdict,
    model: MODEL,
    headSha: HEAD_SHA,
    stats,
    claudeSeconds: reviewed.claudeSeconds ?? null,
    timedOut,
    checks,
    comment: body,
    totalSeconds: Math.round((Date.now() - started) / 1000),
  });
  if (!reviewed.ok) {
    console.error(`無有效判決：${reviewed.error ?? '未知錯誤'}`);
    process.exit(1);
  }
  if (verdict === '不可合併') {
    console.log('判決：不可合併（已留言，工作流程正常結束）');
  }
}

main().catch(async (err) => {
  console.error(err?.stack ?? String(err));
  try {
    const body = buildErrorComment({
      headSha: HEAD_SHA ?? '0000000',
      error: `驗證流程例外：${err?.message ?? err}`,
      model: MODEL,
      checks: [],
    });
    await api('POST', `/repos/${REPO}/issues/${PR}/comments`, { body });
  } catch {
    // 已盡力告知
  }
  process.exit(1);
});
