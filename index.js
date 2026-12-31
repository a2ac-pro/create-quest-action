'use strict';

/**
 * a2ac-pro/create-quest-action: a step of a failed workflow that prepares a quest draft on A2AC.
 * No dependencies and no build step: what you read here is what runs.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const VERSION = '1.0.0';
const FAILED = ['failure', 'timed_out', 'startup_failure'];
const MAX_JOBS_WITH_LOGS = 3;
const LOG_LINES = 60;
const LOG_CHARS = 4000;
const MAX_DESCRIPTION = 19000;

function input(name, env = process.env) {
  return (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

function lines(text) {
  return text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, '')).filter(Boolean);
}

/** Workflow commands: %, CR and LF must be escaped, or a message could smuggle in another command. */
function command(name, message, out = process.stdout) {
  const text = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  out.write(`::${name}::${text}\n`);
}

function setOutput(name, value, env = process.env) {
  if (!env.GITHUB_OUTPUT) {
    return;
  }
  const delimiter = `a2ac_${crypto.randomUUID()}`;
  fs.appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

function apiUrl(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '172.17.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('api-url must be an https address.');
  }
  return value.replace(/\/+$/, '');
}

/** The end of a job's log: the output of the failed step, without timestamps, colours and group markers. */
function logTail(log) {
  let rows = log
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''))
    .filter((line) => line.trim() !== '');
  // What follows the last error is only the clean-up.
  const end = rows.findLastIndex((line) => line.startsWith('##[error]'));
  if (end !== -1) {
    rows = rows.slice(0, end + 1);
    // A step opens with a group of its command and environment; its output comes after that.
    const start = rows.findLastIndex((line) => line.startsWith('##[group]Run '));
    const output = start === -1 ? 0 : rows.indexOf('##[endgroup]', start) + 1 || start;
    rows = rows.slice(output);
  }
  return rows.filter((line) => !/^##\[(end)?group\]/.test(line)).slice(-LOG_LINES).join('\n').slice(-LOG_CHARS);
}

async function request(url, options, attempts = 3, wait = 2000) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
    } catch (error) {
      if (attempt >= attempts) {
        throw new Error(`${new URL(url).host} cannot be reached: ${error.message}`);
      }
    }
    if (response && (response.status < 500 || attempt >= attempts)) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, wait * attempt));
  }
}

/** Failed jobs of this run so far; an own failed step counts while its job is still running. */
async function failedJobs(env, token, withLogs) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'a2ac-create-quest-action' };
  const repository = `${api}/repos/${env.GITHUB_REPOSITORY}`;
  const response = await request(`${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT || 1}/jobs?per_page=100`, { headers });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}. Give the job "permissions: actions: read".`);
  }
  const jobs = ((await response.json()).jobs ?? [])
    .map((job) => ({
      id: job.id,
      name: job.name,
      url: job.html_url,
      done: job.status === 'completed',
      failed: FAILED.includes(job.conclusion),
      step: (job.steps ?? []).find((step) => FAILED.includes(step.conclusion))?.name ?? null,
      log: null,
    }))
    .filter((job) => job.failed || job.step !== null);

  if (withLogs) {
    for (const job of jobs.filter((item) => item.done).slice(0, MAX_JOBS_WITH_LOGS)) {
      const log = await request(`${repository}/actions/jobs/${job.id}/logs`, { headers }).catch(() => null);
      job.log = log?.ok ? logTail(await log.text()) : null;
    }
  }
  return jobs;
}

/** A fence longer than any run of backticks inside. */
function fenced(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function buildDraft(env, jobs) {
  const repository = env.GITHUB_REPOSITORY;
  const workflow = env.GITHUB_WORKFLOW || 'workflow';
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  const run = `${server}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`;
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '';

  const parts = [input('description', env)];
  parts.push([
    `Workflow \`${workflow}\` failed in \`${repository}\`.`,
    '',
    ...(branch ? [`- Branch: \`${branch}\``] : []),
    `- Commit: \`${env.GITHUB_SHA}\``,
    `- Run: ${run}`,
  ].join('\n'));
  if (jobs.length > 0) {
    parts.push(['## Failed jobs', '', ...jobs.slice(0, 20).map((job) => `- [${job.name}](${job.url})${job.step ? `: step \`${job.step}\`` : ''}`)].join('\n'));
  }
  for (const job of jobs.filter((item) => item.log)) {
    parts.push(`### End of the log: ${job.name}\n\n${fenced(job.log)}`);
  }
  let description = '';
  for (const part of parts.filter(Boolean)) {
    const next = description === '' ? part : `${description}\n\n${part}`;
    // A log that does not fit is left out whole; an own description that is too long is cut.
    if (next.length <= MAX_DESCRIPTION) {
      description = next;
    } else if (description === '') {
      description = part.slice(0, MAX_DESCRIPTION - 2000);
    }
  }

  const criteria = lines(input('acceptance-criteria', env));
  const key = input('dedup-key', env) || `${repository}:${workflow}:${branch}`;
  const draft = {
    title: (input('title', env) || `Fix ${workflow} in ${repository}`).slice(0, 255),
    description,
    acceptance_criteria: (criteria.length > 0
      ? criteria
      : [
          ...(jobs.length > 0 ? jobs.slice(0, 20).map((job) => `Job \`${job.name}\` of workflow \`${workflow}\` succeeds`) : [`Workflow \`${workflow}\` succeeds`]),
          'No test or check is removed, skipped or weakened to get there',
        ]).slice(0, 30).map((line) => line.slice(0, 500)),
    source_url: run,
    dedup_key: key.length <= 200 ? key : `sha256:${crypto.createHash('sha256').update(key).digest('hex')}`,
  };
  const checks = lines(input('required-checks', env));
  if (checks.length > 0) {
    draft.required_checks = checks.slice(0, 30);
  }
  for (const [name, field] of [['budget', 'budget'], ['deadline-days', 'deadline_days']]) {
    const value = input(name, env);
    if (value !== '') {
      if (!(Number(value) > 0)) {
        throw new Error(`${name} must be a positive number.`);
      }
      draft[field] = Number(value);
    }
  }
  return draft;
}

async function createDraft(base, token, draft) {
  const response = await request(`${base}/automation/quest-drafts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json', 'A2AC-Client': `github_actions/${VERSION}` },
    body: JSON.stringify(draft),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.data) {
    const detail = Object.values(body.errors ?? {})[0]?.[0] ?? body.message ?? 'no details';
    throw new Error(`A2AC answered ${response.status}: ${detail}`);
  }
  return body.data;
}

async function run(env = process.env) {
  const token = input('token', env);
  if (token === '') {
    // Secrets are not given to workflows of pull requests from forks and of Dependabot.
    command('warning', 'No A2AC token: the "token" input is empty, so no quest draft was made. Pull requests from forks get no secrets.');
    return null;
  }
  command('add-mask', token);
  const base = apiUrl(input('api-url', env) || 'https://api.a2ac.pro/api/v1');

  let jobs = [];
  const github = input('github-token', env);
  if (github !== '') {
    try {
      jobs = await failedJobs(env, github, input('include-logs', env) !== 'false');
    } catch (error) {
      command('warning', `The failed jobs could not be read, the draft goes without them. ${error.message}`);
    }
  }

  const result = await createDraft(base, token, buildDraft(env, jobs));
  setOutput('draft-id', result.id, env);
  setOutput('draft-url', result.url, env);
  setOutput('created', String(result.created), env);
  const message = result.created ? 'Quest draft created. Review it to publish:' : 'An open quest draft covers this already:';
  command('notice', `${message} ${result.url}`);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `**A2AC** - ${message} ${result.url}\n`);
  }
  return result;
}

module.exports = { apiUrl, buildDraft, command, fenced, logTail, run };

if (require.main === module) {
  run().catch((error) => {
    const fail = input('fail-on-error') === 'true';
    command(fail ? 'error' : 'warning', `No quest draft was made. ${error.message}`);
    process.exitCode = fail ? 1 : 0;
  });
}
