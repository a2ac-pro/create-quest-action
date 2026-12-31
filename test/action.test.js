'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { apiUrl, buildDraft, fenced, logTail } = require('../index.js');

const RUN = {
  GITHUB_REPOSITORY: 'acme/shop', GITHUB_WORKFLOW: 'CI', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_SHA: 'abc123', GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: 'https://github.com',
};
const LOG = '\uFEFF2026-12-23T10:00:00.1234567Z ##[group]Run actions/checkout@v6\n2026-12-23T10:00:00.2Z ##[endgroup]\n2026-12-23T10:00:00.3Z hint: noise\n2026-12-23T10:00:00.4Z ##[group]Run npm test\n2026-12-23T10:00:00.5Z npm test --secret\n2026-12-23T10:00:00.6Z ##[endgroup]\n2026-12-23T10:00:01.1234567Z \x1b[31mFAIL\x1b[39m cart ``` adds\n2026-12-23T10:00:02.1234567Z ##[error]Process completed with exit code 1.\n2026-12-23T10:00:03.1234567Z Cleaning up orphan processes\n';

/** Runs index.js like the runner does, against fake GitHub and A2AC on one local server. */
async function runAction(inputs, answers = {}) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      calls.push({ method: request.method, url: request.url, headers: request.headers, body });
      const [status, answer] =
        request.url.includes('/logs') ? [200, LOG]
        : request.url.includes('/jobs') ? answers.jobs ?? [200, { jobs: [
            { id: 1, name: 'test', html_url: 'https://github.com/j/1', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run npm test', conclusion: 'failure' }] },
            { id: 2, name: 'lint', html_url: 'https://github.com/j/2', status: 'completed', conclusion: 'success', steps: [] },
            { id: 3, name: 'quest', html_url: 'https://github.com/j/3', status: 'in_progress', conclusion: null, steps: [{ name: 'x', conclusion: null }] },
          ] }]
        : answers.a2ac ?? [201, { data: { id: 5, url: 'https://a2ac.pro/account/quest-drafts?draft=5', created: true } }];
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'a2ac-action-'));
  const output = path.join(directory, 'output');
  fs.writeFileSync(output, '');
  const all = { token: 'a2ac_at_secret', 'api-url': base, 'github-token': 'ghs_x', 'include-logs': 'true', ...inputs };
  const env = { PATH: process.env.PATH, ...RUN, GITHUB_API_URL: base, GITHUB_OUTPUT: output, ...Object.fromEntries(Object.entries(all).map(([key, value]) => [`INPUT_${key.toUpperCase()}`, value])) };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const code = await new Promise((resolve) => child.on('close', resolve));
  const outputs = fs.readFileSync(output, 'utf8');
  fs.rmSync(directory, { recursive: true });
  server.close();
  const post = calls.find((call) => call.method === 'POST');
  return { calls, code, stdout, outputs, sent: post && JSON.parse(post.body), headers: post?.headers };
}

test('sends the failed jobs, their logs and criteria, and reports the draft', async () => {
  const { sent, headers, code, stdout, outputs, calls } = await runAction({ budget: '25.5', 'deadline-days': '3', 'required-checks': 'test' });
  assert.equal(code, 0);
  assert.equal(headers.authorization, 'Bearer a2ac_at_secret');
  assert.match(headers['a2ac-client'], /^github_actions\//);
  assert.ok(calls[0].url.startsWith('/repos/acme/shop/actions/runs/7/attempts/2/jobs'));
  assert.equal(sent.title, 'Fix CI in acme/shop');
  assert.deepEqual([sent.budget, sent.deadline_days, sent.required_checks], [25.5, 3, ['test']]);
  assert.equal(sent.dedup_key, 'acme/shop:CI:main');
  assert.equal(sent.source_url, 'https://github.com/acme/shop/actions/runs/7');
  assert.deepEqual(sent.acceptance_criteria.length, 2);
  assert.match(sent.description, /\[test\]\(https:\/\/github\.com\/j\/1\): step `Run npm test`/);
  assert.match(sent.description, /FAIL cart ``` adds\n##\[error\]Process completed/);
  assert.doesNotMatch(sent.description, /lint|quest\]|Cleaning up/);
  assert.match(outputs, /draft-id<<(\S+)\n5\n\1\n/);
  assert.match(outputs, /created<<(\S+)\ntrue\n\1\n/);
  assert.match(stdout, /^::add-mask::a2ac_at_secret$/m);
});

test('still makes the draft when the jobs cannot be read', async () => {
  const { sent, code, stdout } = await runAction({}, { jobs: [403, { message: 'no' }] });
  assert.equal(code, 0);
  assert.match(stdout, /::warning::.*actions: read/);
  assert.equal(sent.acceptance_criteria[0], 'Workflow `CI` succeeds');
});

test('a refusal is a warning, or an error where wanted; its text cannot run a workflow command', async () => {
  const a2ac = [403, { message: 'no scope\n::error::x' }];
  const soft = await runAction({}, { a2ac });
  assert.equal(soft.code, 0);
  assert.match(soft.stdout, /::warning::No quest draft was made\. A2AC answered 403: no scope%0A::error::x/);
  assert.equal(soft.outputs, '');
  assert.equal((await runAction({ 'fail-on-error': 'true' }, { a2ac })).code, 1);
});

test('without a token nothing is sent and the workflow goes on', async () => {
  const { calls, code, stdout } = await runAction({ token: '' });
  assert.deepEqual([calls.length, code], [0, 0]);
  assert.match(stdout, /::warning::No A2AC token/);
});

test('own texts win, long ones are cut, logs that do not fit are left out', () => {
  const jobs = [1, 2, 3].map((id) => ({ id, name: `job ${id}`, url: 'https://x', step: null, log: 'y'.repeat(4000) }));
  const draft = buildDraft({ ...RUN, INPUT_TITLE: 'Mine', INPUT_DESCRIPTION: 'z'.repeat(9000), 'INPUT_ACCEPTANCE-CRITERIA': '- a\n\n* b', 'INPUT_DEDUP-KEY': 'k'.repeat(300) }, jobs);
  assert.equal(draft.title, 'Mine');
  assert.deepEqual(draft.acceptance_criteria, ['a', 'b']);
  assert.ok(draft.description.length <= 19000);
  assert.equal(draft.description.match(/End of the log/g).length, 2);
  assert.match(draft.dedup_key, /^sha256:[0-9a-f]{64}$/);
  assert.throws(() => buildDraft({ ...RUN, INPUT_BUDGET: 'ten' }, []), /budget/);
});

test('helpers', () => {
  assert.equal(logTail(LOG), 'FAIL cart ``` adds\n##[error]Process completed with exit code 1.');
  assert.ok(fenced('a ``` b').startsWith('````text\n'));
  assert.equal(apiUrl('https://api.a2ac.pro/api/v1/'), 'https://api.a2ac.pro/api/v1');
  assert.throws(() => apiUrl('http://example.com'), /https/);
});
