// 雲端 Claude 驗證員格式與判決閘門的單元測試（純函式，不連網）。
// 跑法：node --test scripts/cloud-review-format.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCiGate,
  buildComment,
  buildErrorComment,
  checksTable,
  parseClaudeResult,
  redactSecrets,
  REQUIRED_CI_CHECKS,
  sanitizeComment,
  withReviewedHead,
} from './cloud-review/format.mjs';

const HEAD = 'abc1234def567890abcdef1234567890abcdef12';
const CHECK_GREEN = [
  ...REQUIRED_CI_CHECKS.map((name) => ({ name, bucket: 'pass' })),
  { name: '合併前獨立驗證', bucket: 'fail' },
  { name: '評估獨立驗證並寫入狀態', bucket: 'fail' },
];
const SAMPLE = REQUIRED_CI_CHECKS[0] ?? '其他檢查';

test('parseClaudeResult：讀 structured_output，stats 有 cost 與 tokens', () => {
  const out = JSON.stringify({
    is_error: false,
    structured_output: { verdict: '可合併', comment: '## 判決\n沒問題' },
    total_cost_usd: 0.5,
    num_turns: 8,
    usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
    modelUsage: { 'claude-sonnet-5-5': {} },
  });
  const r = parseClaudeResult(out);
  assert.equal(r.ok, true);
  assert.equal(r.verdict, '可合併');
  assert.equal(r.stats.costUsd, 0.5);
  assert.equal(r.stats.turns, 8);
  assert.equal(r.stats.model, 'claude-sonnet-5-5');
});

test('parseClaudeResult：structured_output 缺時可解析 result 字串 JSON', () => {
  const out = JSON.stringify({
    is_error: false,
    result: JSON.stringify({ verdict: '不可合併', comment: '必修 1 條' }),
    total_cost_usd: 0.1,
  });
  const r = parseClaudeResult(out);
  assert.equal(r.ok, true);
  assert.equal(r.verdict, '不可合併');
});

test('parseClaudeResult：非法 verdict／空 comment／is_error／非 JSON 都不算有效判決', () => {
  assert.equal(parseClaudeResult(JSON.stringify({ structured_output: { verdict: '好', comment: 'x' } })).ok, false);
  assert.equal(parseClaudeResult(JSON.stringify({ structured_output: { verdict: '可合併', comment: '  ' } })).ok, false);
  assert.equal(parseClaudeResult(JSON.stringify({ is_error: true, result: 'boom' })).ok, false);
  assert.equal(parseClaudeResult('not json').ok, false);
  assert.equal(parseClaudeResult('').ok, false);
});

test('applyCiGate：可合併＋CI 全綠維持可合併（忽略審查守門檢查）', () => {
  assert.deepEqual(applyCiGate('可合併', CHECK_GREEN), { verdict: '可合併', forcedReason: null });
});

test('applyCiGate：CI 紅／逾時／缺必要檢查，一律改判不可合併', () => {
  const redChecks = REQUIRED_CI_CHECKS.length > 0
    ? REQUIRED_CI_CHECKS.map((name, i) => ({ name, bucket: i === 0 ? 'fail' : 'pass' }))
    : [{ name: SAMPLE, bucket: 'fail' }];
  const red = applyCiGate('可合併', redChecks);
  assert.equal(red.verdict, '不可合併');
  assert.match(red.forcedReason, /CI 未全綠/);
  assert.equal(applyCiGate('可合併', CHECK_GREEN, { timedOut: true }).verdict, '不可合併');
  if (REQUIRED_CI_CHECKS.length > 0) {
    const missing = applyCiGate('可合併', []);
    assert.equal(missing.verdict, '不可合併');
    assert.match(missing.forcedReason, /等不到必要 CI 檢查/);
  }
});

test('applyCiGate：已判不可合併不會被翻成可合併', () => {
  const r = applyCiGate('不可合併', CHECK_GREEN);
  assert.equal(r.verdict, '不可合併');
  assert.equal(r.forcedReason, null);
});

test('buildComment：第一行符合 merge-gate 格式，片語與 head7 同一行', () => {
  const body = buildComment({
    verdict: '可合併',
    headSha: HEAD,
    comment: '## 判決\n沒問題',
    model: 'claude-sonnet-5-5',
    stats: { costUsd: 0.1234, turns: 5, usage: { input_tokens: 1, output_tokens: 2 } },
    checks: CHECK_GREEN,
  });
  const first = body.split('\n')[0];
  assert.match(first, /^獨立驗證：可合併 abc1234$/);
  assert.match(body, /CI 檢查/);
  if (REQUIRED_CI_CHECKS.length > 0) {
    assert.ok(body.includes(REQUIRED_CI_CHECKS[0]));
  }
  assert.doesNotMatch(body, /合併前獨立驗證/);
  assert.match(body, /US\$0\.1234/);
});

test('buildComment：不可合併列在首行且不被誤判成可合併', () => {
  const body = buildComment({
    verdict: '不可合併',
    headSha: HEAD,
    comment: '## 判決\n有 Important',
    checks: CHECK_GREEN,
    forcedReason: `CI 未全綠：${SAMPLE}=fail`,
  });
  assert.equal(body.split('\n')[0], '獨立驗證：不可合併 abc1234');
  assert.match(body, /外層流程改判/);
  assert.doesNotMatch(body, /^獨立驗證：可合併/m);
});

test('sanitizeComment：移除驗證員自己寫的判決行，不影響一般內容', () => {
  const out = sanitizeComment('獨立驗證：可合併 abc1234\n內容\n**獨立驗證：不可合併**');
  assert.equal(out, '內容');
});

test('redactSecrets：遮蔽實際金鑰值（含 URL/base64 變體）與常見金鑰樣式', () => {
  const key = 'trial-secret-value-1234567890';
  const base64 = Buffer.from(key, 'utf8').toString('base64');
  const out = redactSecrets(`key=${key} enc=${encodeURIComponent(key)} b64=${base64} sk-ant-api03-ABCDEFGH1234 ghp_ABCDEFGHIJKLMNOPQRST123456`, [key]);
  assert.doesNotMatch(out, new RegExp(key));
  assert.doesNotMatch(out, /sk-ant-/);
  assert.doesNotMatch(out, /ghp_/);
  assert.match(out, /\[REDACTED\]/);
});

test('sanitizeComment/buildComment/buildErrorComment：任何路徑都不讓金鑰字樣公開', () => {
  const leaked = '請看金鑰 sk-ant-api03-LEAKEDKEY123456 與 ghp_ABCDEFGHIJKLMNOPQRST123456';
  const cleaned = sanitizeComment(leaked);
  assert.doesNotMatch(cleaned, /sk-ant-|ABCDEFGHIJKLMNOPQRST123456/);
  const body = buildComment({
    verdict: '不可合併',
    headSha: HEAD,
    comment: `## 判決\n${leaked}`,
    stats: { costUsd: 0.1, turns: 1 },
    checks: CHECK_GREEN,
  });
  assert.doesNotMatch(body, /sk-ant-/);
  const err = buildErrorComment({ headSha: HEAD, error: `失敗 sk-ant-api03-LEAKEDKEY123456`, model: 'm' });
  assert.doesNotMatch(err, /sk-ant-/);
});

test('checksTable：轉義管道字元並排除内部忽略項', () => {
  const t = checksTable([{ name: 'a|b', bucket: 'pass' }, { name: '合併前獨立驗證', bucket: 'fail' }]);
  assert.ok(t.includes('a\\|b'));
  assert.doesNotMatch(t, /合併前獨立驗證/);
});

test('buildErrorComment：不包含可合併片語', () => {
  const body = buildErrorComment({ headSha: HEAD, error: '格式錯誤', model: 'm' });
  assert.doesNotMatch(body, /獨立驗證：可合併/);
  assert.match(body, /未產出有效判決/);
});

test('withReviewedHead：取代舊標記並附上新 head', () => {
  const out = withReviewedHead('PR 內容\n\n<!-- reviewed-head: 1111111 -->\n', HEAD);
  assert.equal(out, `PR 內容\n\n<!-- reviewed-head: ${HEAD} -->\n`);
  assert.equal(out.match(/reviewed-head:/g)?.length, 1);
});
