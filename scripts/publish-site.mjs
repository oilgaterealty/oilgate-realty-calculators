#!/usr/bin/env node
// Oilgate site publisher, version 1. Same file in every site repo; the original is in
// oilgate-mcp/site-publisher. Settings for this repo are in publish.config.json.
//
// Tests, builds and publishes main to Cloudflare, checks the live site, and puts the
// previous version back if the check fails. Runs the same in GitHub Actions and on a PC.
//
//   node scripts/publish-site.mjs plan [--resume]      decide what needs publishing, change nothing
//   node scripts/publish-site.mjs prepare              run the tests and the build
//   node scripts/publish-site.mjs release [--resume]   upload, check, undo if it is bad
//   node scripts/publish-site.mjs run [--resume]       all three, for a PC
//   node scripts/publish-site.mjs undo <site> <id>     put an earlier version back
//   node scripts/publish-site.mjs status
//
// --resume: a person says main is right, for example after an undo or after the database
// changes in main have been applied.
// Env: CLOUDFLARE_API_TOKEN (publishing key of the account in the settings), GH_TOKEN (reads test results).

import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNTS = { realty: 'd89433a4f23085ae180ad50e3ad20812', ai: '4c883fbcb3e3d13215ee4bd3c777e91e' };
const WRANGLER = 'wrangler@4.177.0';
const WIN = process.platform === 'win32';
const ONLINE = Boolean(process.env.GITHUB_ACTIONS);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const short = (v) => String(v || 'unknown').slice(0, 8);

// ---------- decisions (pure, covered by tests) ----------

// 'dir/' = everything under it, '*.md' = that ending anywhere, anything else = that exact file.
export const matches = (file, patterns = []) =>
  patterns.some((p) => (p.endsWith('/') ? file.startsWith(p) : p.startsWith('*') ? file.endsWith(p.slice(1)) : file === p));

export const affects = (file, site, config) =>
  !matches(file, [...(config.database || []), ...(config.ignore || []), ...(site.ignore || [])]) &&
  (!site.only || matches(file, site.only));

export const commitIn = (text) => String(text || '').match(/\b[0-9a-f]{40}\b/)?.[0] || '';

// Worker versions that really went live, newest code first. A version can also be uploaded and never
// used, so the list of deployments decides, not the list of versions.
// Changing a secret makes a new version of the same code. It keeps the commit of the version before it,
// but only when that one was both the newest and the live one. Otherwise nobody can tell, so it stays empty.
export function readHistory(deployments, versions) {
  const byAge = [...versions].sort((a, b) => ((a.metadata?.created_on || '') < (b.metadata?.created_on || '') ? -1 : 1));
  const made = new Map();
  let liveBefore = '';
  for (const d of [...deployments].sort((a, b) => (a.created_on < b.created_on ? -1 : 1))) {
    if (d.versions?.length !== 1) { liveBefore = ''; continue; }
    const id = d.versions[0].version_id;
    const at = byAge.findIndex((v) => v.id === id);
    if (!made.has(id) && at >= 0) {
      const v = byAge[at];
      const note = v.annotations?.['workers/message'] || '';
      let commit = commitIn(note);
      if (!commit && v.annotations?.['workers/triggered_by'] === 'secret' && at > 0 && byAge[at - 1].id === liveBefore) commit = made.get(liveBefore)?.commit || '';
      made.set(id, { id, created: v.metadata?.created_on || '', commit, note });
    }
    liveBefore = id;
  }
  return [...made.values()].sort((a, b) => (a.created < b.created ? 1 : -1));
}

// What to do with one site.
//   known        the live version's commit is one this copy can look up
//   inMain       ... and it is part of main
//   changes      files that differ between the live version and main and matter to this site
//   undone       files an undo took back that main has not put back too
//   database     database files changed since the live version
export function decide({ head, live, known, inMain, mainIsOlder = false, changes = [], undone = [], database = [], resume = false, hold = '' }) {
  if (head === live) return { action: 'skip', live: true, reason: 'This version is already live.' };
  if (hold) return { action: 'hold', reason: hold };
  if (mainIsOlder && !resume) return { action: 'skip', reason: 'A newer version is already published.' };
  if (known && inMain && changes.length === 0) return { action: 'skip', reason: 'Nothing on this site has changed.' };
  if (resume) return { action: 'publish', reason: 'Asked for by hand.' };
  if (!known) {
    return { action: 'hold', reason: 'Nobody recorded which code is live now, so main could take something off. Check that main has it all, then run "Publish site" by hand.' };
  }
  if (!inMain) {
    return { action: 'hold', reason: `The live version (${short(live)}) has code that is not in main, so publishing main would take it off. Merge that code first, or run this again by hand if main is right.` };
  }
  if (undone.length) {
    return { action: 'hold', reason: `The last release was undone, and main still has the undone change (${undone.slice(0, 5).join(', ')}). Take it out of main, or run this again by hand once main is right.` };
  }
  if (database.length) {
    return { action: 'hold', reason: `Database changes came with this (${database.slice(0, 5).join(', ')}${database.length > 5 ? ` and ${database.length - 5} more` : ''}). Apply them first, then run "Publish site" by hand and the site goes live.` };
  }
  return { action: 'publish', reason: `${changes.length} file(s) changed.` };
}

// 'pass' | 'wait' | 'fail' | 'none'
export function readTests(statuses, wanted) {
  const latest = new Map();
  for (const s of statuses) if (!latest.has(s.context)) latest.set(s.context, s.state);
  const states = wanted.map((name) => latest.get(name));
  if (states.some((s) => s === 'failure' || s === 'error')) return 'fail';
  if (states.every((s) => s === 'success')) return 'pass';
  return states.every((s) => !s) ? 'none' : 'wait';
}

// The same for a GitHub workflow of the repo. Runs come newest first.
export function readRuns(runs, name) {
  const run = runs.find((r) => r.name === name && r.head_branch === 'main' && r.event !== 'pull_request');
  if (!run) return 'none';
  if (run.status !== 'completed') return 'wait';
  return run.conclusion === 'success' ? 'pass' : 'fail';
}

// 'ok' | 'wrong' (bad or old content) | 'unknown' (blocked before we could see it)
export function judge({ status, mitigated, body, expected, contains }) {
  if (mitigated || status === 429) return 'unknown';
  if (status !== 200) return 'wrong';
  if (expected && sha256(body) !== sha256(expected)) return 'wrong';
  if (contains && !body.toString('utf8').includes(contains)) return 'wrong';
  return 'ok';
}

// Cloudflare may rewrite pages on the real address, so the page has to load and point at the new
// code, and a few of the new code files have to match exactly.
export function pickFiles(files, indexHtml = '') {
  const code = files.filter((f) => /\.(js|css|mjs)$/.test(f) && !/(^|\/)[_.]/.test(f));
  const named = code.filter((f) => /[-.][A-Za-z0-9_-]{6,}\.(js|css|mjs)$/.test(f));
  const linked = named.filter((f) => indexHtml.includes(f));
  return { linked: linked[0] || '', sample: [...new Set([...linked, ...named, ...code])].slice(0, 4) };
}

// One good look is enough. A bad look counts until a good one, also when later looks get no answer.
// A site that never answers at all is down, which is as bad. A block or a rate limit says nothing about the site.
export const settle = (verdicts) => {
  if (verdicts.includes('ok')) return 'ok';
  if (verdicts.includes('wrong')) return 'wrong';
  return verdicts.length && verdicts.every((v) => v === 'down') ? 'wrong' : 'unknown';
};

// Mistakes in the settings stop everything instead of skipping a check.
export function checkConfig(c) {
  const problems = [];
  if (!ACCOUNTS[c.account]) problems.push('account must be realty or ai');
  if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo || '')) problems.push('repo must be owner/name');
  if (c.testsFrom && (!Array.isArray(c.testsFrom) || !c.testsFrom.length)) problems.push('testsFrom must name at least one test');
  if (c.testsFrom && c.workflow?.after) problems.push('use testsFrom or workflow.after, not both');
  if (!Array.isArray(c.tests) || !c.tests.length || c.tests.some((t) => typeof t !== 'string' || !t.trim())) problems.push('tests must hold at least one command, and no empty ones');
  if (!c.sites?.length || c.sites.some((s) => !hosts[s.kind] || !s.name || !/^https:\/\//.test(s.url || '') || !(s.dir || s.config))) problems.push('every site needs kind, name, url, and dir or config');
  if (problems.length) throw new Error(`publish.config.json: ${problems.join('; ')}.`);
  return c;
}

// Code files the live page names whose own name changes with their content, like index-CSgoem2z.js.
export const namedFiles = (html) =>
  [...new Set([...String(html).matchAll(/[\w./-]*?([\w.-]+-[A-Za-z0-9_-]{8}\.(?:js|css))\b/g)].map((m) => m[1]))];

// Which commits could a by-hand upload be? The one that was newest at that time first, then its neighbours.
// Commits come newest first, as { sha, time }.
export function guesses(commits, uploaded, most = 3) {
  const at = commits.findIndex((c) => c.time <= uploaded);
  if (at < 0) return [];
  return [commits[at], commits[at - 1], commits[at + 1]].filter(Boolean).slice(0, most).map((c) => c.sha);
}

// ---------- plumbing ----------

let settings;
const config = () => (settings ??= checkConfig(JSON.parse(fs.readFileSync(path.join(ROOT, 'publish.config.json'), 'utf8'))));
const accountId = () => ACCOUNTS[config().account];
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitOk = (...args) => spawnSync('git', args, { cwd: ROOT, stdio: 'ignore' }).status === 0;
const hasCommit = (c) => Boolean(c) && gitOk('cat-file', '-e', `${c}^{commit}`);
const isIn = (a, b) => gitOk('merge-base', '--is-ancestor', a, b);
const changed = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b).split('\0').filter(Boolean);

function say(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

async function getJson(url, init = {}, tries = init.method ? 1 : 4) { // never repeat a change by itself
  for (let n = 1; ; n += 1) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) }).catch((err) => { if (n >= tries) throw err; });
    if (res) {
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      if ((res.status < 500 && res.status !== 429) || n >= tries) {
        throw new Error(`${new URL(url).host} answered ${res.status}. ${(json.errors || []).map((e) => `${e.code} ${e.message}`).join('; ') || json.message || ''}`);
      }
    }
    await sleep(n * 3000);
  }
}

function cf(route, init = {}) {
  const key = process.env.CLOUDFLARE_API_TOKEN;
  if (!key) throw new Error('CLOUDFLARE_API_TOKEN is missing, so nothing can be published.');
  return getJson(`https://api.cloudflare.com/client/v4/accounts/${accountId()}${route}`, {
    ...init, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  }).then((j) => j.result);
}

// One shape for both kinds of site: what is live, and what was published, newest first.
const hosts = {
  pages: {
    async live(site) {
      const d = (await cf(`/pages/projects/${site.name}`)).canonical_deployment;
      return d && { id: d.id, created: d.created_on, commit: commitIn(d.deployment_trigger?.metadata?.commit_hash), note: d.deployment_trigger?.metadata?.commit_message || '' };
    },
    async published(site) {
      return (await cf(`/pages/projects/${site.name}/deployments?env=production&per_page=25`))
        .filter((d) => d.latest_stage?.status === 'success')
        .map((d) => ({ id: d.id, created: d.created_on, commit: commitIn(d.deployment_trigger?.metadata?.commit_hash), note: d.deployment_trigger?.metadata?.commit_message || '' }));
    },
    restore: (site, id) => cf(`/pages/projects/${site.name}/deployments/${id}/rollback`, { method: 'POST' }),
    command: (site, head, title, mark) => ['pages', 'deploy', path.resolve(ROOT, site.dir), '--project-name', site.name, '--branch', 'main', '--commit-hash', head, '--commit-message', `${title} ${mark}`, '--commit-dirty=false'],
    files: (site, base = ROOT) => path.resolve(base, site.dir),
  },
  worker: {
    async live(site) {
      const d = (await cf(`/workers/scripts/${site.name}/deployments`)).deployments[0];
      if (d.versions.length !== 1) throw new Error(`${site.name} is being rolled out in steps by someone, so nothing was changed.`);
      // Asked by its own id, so it still answers when the history does not.
      const id = d.versions[0].version_id;
      const v = await cf(`/workers/scripts/${site.name}/versions/${id}`);
      const note = v.annotations?.['workers/message'] || '';
      return { id, created: v.metadata?.created_on || '', note, commit: commitIn(note) || (await this.published(site)).find((p) => p.id === id)?.commit || '' };
    },
    async published(site) {
      const { deployments } = await cf(`/workers/scripts/${site.name}/deployments`);
      const versions = (await cf(`/workers/scripts/${site.name}/versions?per_page=50`)).items;
      for (const id of new Set(deployments.flatMap((d) => d.versions.map((v) => v.version_id)))) {
        if (!versions.some((v) => v.id === id)) versions.push(await cf(`/workers/scripts/${site.name}/versions/${id}`));
      }
      return readHistory(deployments, versions);
    },
    restore: (site, id) => cf(`/workers/scripts/${site.name}/deployments`, {
      method: 'POST',
      body: JSON.stringify({ strategy: 'percentage', versions: [{ version_id: id, percentage: 100 }], annotations: { 'workers/message': 'Put back by the site publisher' } }),
    }),
    command: (site, head, title, mark) => ['deploy', '--config', path.resolve(ROOT, site.config), '--keep-vars', '--message', `main ${head} ${mark}`],
    files(site, base = ROOT) {
      const file = path.resolve(base, site.config);
      const dir = site.dir || fs.readFileSync(file, 'utf8').match(/^\s*"?directory"?\s*[:=]\s*"([^"]+)"/m)?.[1];
      return dir ? path.resolve(site.dir ? base : path.dirname(file), dir) : '';
    },
  },
};
const host = (site) => hosts[site.kind];

async function waitForLive(site, id) {
  for (let i = 0; i < 20; i += 1) {
    if ((await host(site).live(site))?.id === id) return;
    await sleep(3000);
  }
  throw new Error(`Cloudflare did not make ${short(id)} live.`);
}

async function makeLive(site, id) {
  let failed = null;
  await host(site).restore(site, id).catch((err) => { failed = err; });
  await waitForLive(site, id).catch((err) => { throw failed || err; }); // a lost answer can still have worked
}

async function look(url, want) {
  const verdicts = [];
  for (let i = 0; i < 8 && !verdicts.includes('ok'); i += 1) {
    if (i) await sleep(3000);
    try {
      const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'Mozilla/5.0 (compatible; site-publisher)' }, signal: AbortSignal.timeout(15000) });
      verdicts.push(judge({ status: res.status, mitigated: res.headers.get('cf-mitigated'), body: Buffer.from(await res.arrayBuffer()), ...want }));
    } catch { verdicts.push('down'); }
  }
  return settle(verdicts);
}

function listFiles(dir, base = '') {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(dir, path.posix.join(base, e.name)) : [path.posix.join(base, e.name)]);
}

async function checkSite(site, proof, code) {
  const dir = host(site).files(site);
  const index = dir && fs.existsSync(path.join(dir, 'index.html')) ? fs.readFileSync(path.join(dir, 'index.html'), 'utf8') : '';
  const { sample } = pickFiles(listFiles(dir), index);
  const looks = (site.load?.length ? site.load : ['/']).map((p, i) => [p, { contains: i === 0 && index.includes(code) ? code : undefined }]);
  for (const f of [proof, ...sample].filter(Boolean)) looks.push([`/${encodeURI(f)}`, { expected: fs.readFileSync(path.join(dir, f)) }]);
  const bad = []; const unsure = [];
  await Promise.all(looks.map(async ([p, want]) => {
    const verdict = await look(new URL(p, site.url).href, want);
    if (verdict === 'wrong') bad.push(p); else if (verdict === 'unknown') unsure.push(p);
  }));
  return { bad, unsure, checked: looks.length };
}

// ---------- commands ----------

const RECOGNISED = () => path.join(git('rev-parse', '--absolute-git-dir'), 'publish-recognised.json');

// Someone uploaded by hand and left no commit. Build the likely commits and see which one gives the files
// the live page names. Those names change with the content, so a match means the site runs that code.
// It changes nothing. No match leaves the site on hold.
async function recognise(site, live, head) {
  const page = await fetch(site.url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  const wanted = namedFiles(page);
  if (!wanted.length || !live?.created || git('rev-parse', '--is-shallow-repository') === 'true') return '';
  const commits = git('log', '--first-parent', '-n', '40', '--format=%H %ct', head).split('\n').map((l) => l.split(' ')).map(([sha, t]) => ({ sha, time: Number(t) * 1000 }));
  for (const sha of guesses(commits, Date.parse(live.created))) {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'site-live-'));
    try {
      // The online copy fetches old files only when asked, and a private repo wants the run's own GitHub token for that.
      const key = ONLINE && process.env.GH_TOKEN;
      const made = spawnSync('git', ['worktree', 'add', '--detach', '--force', copy, sha], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...(key && { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${key}`).toString('base64')}` }) } });
      if (made.status !== 0) throw new Error(made.stderr.trim().split('\n').pop());
      if (config().install) sh(config().install, {}, copy);
      for (const c of config().build || []) sh(c, { SITE_COMMIT: sha }, copy);
      const built = new Set(listFiles(host(site).files(site, copy)).map((f) => path.posix.basename(f)));
      if (wanted.every((f) => built.has(f))) { say(`${site.name}: uploaded by hand, and it runs ${short(sha)} from main.`); return sha; }
    } catch (err) { console.log(`Could not compare with ${short(sha)}: ${err.message}`); } finally {
      spawnSync('git', ['worktree', 'remove', '--force', copy], { cwd: ROOT, stdio: 'ignore' });
    }
  }
  return '';
}

async function planSite(site, head, resume) {
  const live = await host(site).live(site);
  if (live && !live.commit && !resume && !site.hold && !config().hold && !site.loadOnly) {
    const seen = fs.existsSync(RECOGNISED()) ? JSON.parse(fs.readFileSync(RECOGNISED(), 'utf8')) : {}; // the release step asks again
    live.commit = seen[live.id] ??= await recognise(site, live, head);
    fs.writeFileSync(RECOGNISED(), JSON.stringify(seen));
  }
  const published = await host(site).published(site);
  const known = hasCommit(live?.commit);
  const inMain = known && isIn(live.commit, head);
  const touches = (from, to) => changed(from, to).filter((f) => affects(f, site, config()));
  const changes = known ? touches(live.commit, head) : [];
  const newest = published[0];
  let undone = [];
  if (live && newest && newest.id !== live.id && newest.commit !== live.commit) {
    undone = known && hasCommit(newest.commit) ? touches(live.commit, newest.commit).filter((f) => changes.includes(f)) : ['a version this copy does not know'];
  }
  const decision = decide({
    head, live: live?.commit, known, inMain, changes, undone, resume,
    mainIsOlder: known && !inMain && isIn(head, live.commit),
    database: inMain ? changed(live.commit, head).filter((f) => matches(f, config().database)) : [],
    hold: site.hold || config().hold || '',
  });
  return { site, live, published, decision };
}

function github(route) {
  const key = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  return getJson(`https://api.github.com/repos/${config().repo}${route}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
}

// Did the online tests pass on exactly this version? 'pass' | 'wait' | 'fail' | 'none'
async function testsAnswer(head) {
  const { testsFrom, workflow } = config();
  if (testsFrom) return readTests(await github(`/commits/${head}/statuses?per_page=100`), testsFrom);
  if (workflow?.after) return readRuns((await github(`/actions/runs?head_sha=${head}&per_page=100`)).workflow_runs, workflow.after);
  return 'none';
}

// The newest main, asked now. This copy can be older than a hold or a database change that just landed.
async function mainNow() {
  const sha = await github('/commits/main').then((c) => c.sha).catch((err) => { if (ONLINE || !process.env.PUBLISH_OFFLINE) throw err; return ''; });
  return sha || git('ls-remote', 'origin', `refs/heads/${git('rev-parse', '--abbrev-ref', 'HEAD')}`).split(/\s/)[0]; // a person chose the GitLab copy because GitHub is down
}

// Another publish or undo of this repo that is active online right now.
async function activeRun(states, wanted) {
  try {
    for (const status of states) {
      const { workflow_runs: runs } = await github(`/actions/workflows/publish-site.yml/runs?status=${status}&per_page=100`);
      if (runs.some((r) => String(r.id) !== process.env.GITHUB_RUN_ID && wanted(r))) return true;
    }
    return false;
  } catch (err) { if (ONLINE) throw err; return false; }
}
const isUndo = (r) => String(r.display_title).startsWith('Undo');

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function plan({ resume, localTests }) {
  if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('This copy has unsaved edits. Commit or discard them first.');
  const head = git('rev-parse', 'HEAD');
  const plans = await Promise.all(config().sites.map((s) => planSite(s, head, resume)));
  const holds = [];
  for (const p of plans) {
    say(`${p.site.name}: ${{ skip: 'not published', hold: 'ON HOLD', publish: 'will publish' }[p.decision.action]}. ${p.decision.reason}`);
    if (p.decision.action === 'hold') holds.push(`${p.site.name}: ${p.decision.reason}`);
  }
  let go = plans.filter((p) => p.decision.action === 'publish');
  let runTests = true;
  if (go.length && (config().testsFrom || config().workflow?.after)) {
    const tests = await testsAnswer(head).catch((err) => { if (localTests) return 'none'; throw err; });
    if (tests === 'pass') runTests = false;
    else if (tests === 'fail') throw new Error('The online tests failed on this version, so it was not published.');
    else if (!localTests && !(tests === 'none' && resume)) { say('The online tests have not finished on this version. It is published when they pass.'); go = []; }
  }
  output('go', go.length > 0);
  output('tests', runTests);
  // A hold that is written in the settings is expected, so only the others count as a failure.
  const loud = plans.filter((p) => p.decision.action === 'hold' && !(p.site.hold || config().hold));
  return { head, go, runTests, holds, problem: loud.length ? `On hold. ${loud.map((p) => `${p.site.name}: ${p.decision.reason}`).join(' | ')}` : '' };
}

function sh(command, env = {}, cwd = ROOT) {
  console.log(`\n> ${command}`);
  const clean = { ...process.env, CI: '1', ...config().env, ...env };
  for (const name of Object.keys(clean)) if (/^(CLOUDFLARE_API_TOKEN|GH_TOKEN|GITHUB_TOKEN|GIT_CONFIG_.*)$/i.test(name)) delete clean[name]; // the app's own code never sees a key
  if (spawnSync(command, { cwd, shell: true, stdio: 'inherit', env: clean }).status !== 0) throw new Error(`This step failed, so nothing was published: ${command}`);
}

function prepare(runTests) {
  if (config().install) sh(config().install);
  if (runTests) for (const c of config().tests) sh(c);
  for (const c of config().build || []) sh(c, { SITE_COMMIT: git('rev-parse', 'HEAD') });
  for (const site of config().sites) {
    const dir = host(site).files(site);
    for (const old of listFiles(dir).filter((f) => /(^|\/)publish-[0-9a-f]{12}\.txt$/.test(f))) fs.rmSync(path.join(dir, old));
    if (dir && !fs.existsSync(dir)) throw new Error(`The build did not make ${path.relative(ROOT, dir)}. Nothing was published.`);
    if (site.minFiles && listFiles(dir).length < site.minFiles) throw new Error(`The build made only ${listFiles(dir).length} files. Nothing was published.`);
    if (!site.loadOnly && !pickFiles(listFiles(dir)).sample.length) throw new Error(`${site.name} has no code file to compare on the live site. Set "loadOnly" if loading the page is check enough.`);
    // No page may ship a master key.
    for (const f of listFiles(dir).filter((n) => /\.(html|js|mjs|css|json|txt|map)$/.test(n))) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const hit = findKey(text);
      if (hit) throw new Error(`${f} holds ${hit}. Nothing was published.`);
    }
  }
  fs.writeFileSync(PREPARED(), JSON.stringify({ head: git('rev-parse', 'HEAD'), tests: runTests ? 'here' : 'online' }));
}

// Written by prepare, so a release never uploads something that was not tested and built from this version.
const PREPARED = () => path.join(git('rev-parse', '--absolute-git-dir'), 'publish-prepared.json');

async function mayUpload(head) {
  const done = fs.existsSync(PREPARED()) ? JSON.parse(fs.readFileSync(PREPARED(), 'utf8')) : {};
  if (done.head !== head) throw new Error('This version was not tested and built here, so it was not published.');
  const tests = await testsAnswer(head).catch((err) => { if (ONLINE || done.tests === 'online') throw err; return 'none'; });
  if (tests === 'fail' || (done.tests === 'online' && tests !== 'pass')) throw new Error('The online tests are not green on this version, so it was not published.');
  if ((await mainNow()) !== head) return 'A newer change is in main and has its own run, so this one stopped.';
  if (await activeRun(['in_progress', 'queued', 'pending', 'waiting'], ONLINE ? isUndo : () => true)) throw new Error('An undo or another publish is running online, so this publish stopped.');
  return '';
}

// Written in pieces so a repo's own secret scan does not take this line for a key.
const SECRET_KEY = new RegExp(`\\b(${['sk_live', 'rk_live', 'sb_secret', 'sbp', 'ghp', 'gho', 'github_pat'].map((p) => `${p}[_]`).join('|')})[A-Za-z0-9_]{20,}`);
export function findKey(text) {
  if (/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----\s*[A-Za-z0-9+/=]{20}/.test(text)) return 'a private key';
  if (SECRET_KEY.test(text)) return 'a secret key';
  for (const [, body] of text.matchAll(/\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\./g)) {
    try { if (JSON.parse(Buffer.from(body, 'base64url').toString()).role === 'service_role') return 'a database master key'; } catch { /* not a token */ }
  }
  return '';
}

function upload(site, head, mark) {
  const title = git('log', '-1', '--format=%s').replace(/[^\w .,:;()#/-]/g, ' ').slice(0, 200) || 'main';
  const args = ['--yes', WRANGLER, ...host(site).command(site, head, title, mark)];
  return spawnSync(WIN ? 'npx.cmd' : 'npx', WIN ? args.map((a) => `"${a}"`) : args, {
    cwd: path.resolve(ROOT, site.cwd || '.'), shell: WIN, timeout: 10 * 60000, stdio: 'inherit',
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId(), WRANGLER_SEND_METRICS: 'false', CI: '1' },
  }).status === 0;
}

async function releaseSite({ site, live: before }, head) {
  if ((await host(site).live(site))?.id !== before?.id) throw new Error('Someone changed the live version just now, so this publish stopped. Run it again.');
  const stop = await mayUpload(head);
  if (stop) { say(`${site.name}: ${stop}`); return; }
  const code = randomBytes(6).toString('hex'); // finds this very upload again, at Cloudflare and on the live site
  const mark = `[publish ${code}]`;
  const dir = host(site).files(site);
  const proof = dir && !site.loadOnly ? `${fs.existsSync(path.join(dir, 'assets')) ? 'assets/' : ''}publish-${code}.txt` : '';
  if (proof) {
    fs.writeFileSync(path.join(dir, proof), `${head}\n`);
    const index = path.join(dir, 'index.html'); // the page itself has to be the new one too
    if (fs.existsSync(index)) fs.writeFileSync(index, `${fs.readFileSync(index, 'utf8').replace(/\n<!-- publish [0-9a-f]{12} -->\n$/, '')}\n<!-- publish ${code} -->\n`);
  }
  const uploaded = upload(site, head, mark);
  let made = null;
  for (let i = 0; i < 12 && !made; i += 1) {
    if (i) await sleep(3000);
    const mine = (p) => p?.note?.includes(mark);
    made = await host(site).published(site).then((all) => all.find(mine)).catch(() => null)
      || await host(site).live(site).then((p) => (mine(p) ? p : null)).catch(() => null);
  }
  if (!made) {
    const now = await host(site).live(site).catch(() => null);
    throw new Error(`The upload ${uploaded ? 'finished, but Cloudflare does not list it' : 'failed'}. Live now: ${short(now?.id)}${now && now.id === before?.id ? ', the same as before' : `, look at ${site.url}. The version before was ${before?.id}`}.`);
  }
  let problem = ''; let result = { bad: [], unsure: [], checked: 0 };
  try {
    await waitForLive(site, made.id);
    result = await checkSite(site, proof, code);
    if (result.bad.length) problem = `These did not come out right: ${result.bad.join(', ')}.`;
  } catch (err) { problem = err.message; }
  if (problem) {
    const now = await host(site).live(site);
    if (now.id !== made.id) throw new Error(`${problem} The live version is ${short(now.id)}, not this one, so nothing was changed.`);
    if (!before) throw new Error(`${problem} There is no earlier version to put back.`);
    try { await makeLive(site, before.id); } catch (err) {
      throw new Error(`${problem} Putting ${before.id} back also failed (${err.message}). Run undo with it now.`);
    }
    throw new Error(`${problem} The site was put back to ${short(before.id)}.`);
  }
  if (result.unsure.length) throw new Error(`Published ${short(made.id)}, but these could not be checked: ${result.unsure.join(', ')}. Look at ${site.url}. To undo it, use ${before?.id}.`);
  say(`Published ${head.slice(0, 7)} to ${site.url} as ${short(made.id)}. ${result.checked} things checked. To undo it, run "Publish site" with undo set to: ${site.name} ${before?.id || ''}`);
}

async function release({ head, go }) {
  const failed = [];
  for (const p of go) await releaseSite(p, head).catch((err) => failed.push(`${p.site.name}: ${err.message}`)); // one at a time, in the order of the settings
  if (failed.length) throw new Error(failed.join(' | '));
}

async function undo(name, id) {
  const site = config().sites.find((s) => s.name === name);
  if (!site) throw new Error(`Name the site first: ${config().sites.map((s) => s.name).join(', ')}.`);
  if (!/^[0-9a-f-]{8,36}$/.test(id || '')) throw new Error('Give the id of the version to put back.');
  for (let i = 0; await activeRun(['in_progress'], (r) => !isUndo(r)); i += 1) {
    if (!i) say('A publish is running. The undo starts when it is done.');
    if (i > 210) throw new Error('A publish has been running for 35 minutes. Stop it in Actions, then undo again.');
    await sleep(10000);
  }
  const hits = (await host(site).published(site)).filter((p) => p.id.startsWith(id));
  if (hits.length !== 1) throw new Error(`${id} was not found among the last published versions.`);
  await makeLive(site, hits[0].id);
  const seen = await look(site.url, {});
  if (seen !== 'ok') throw new Error(`${short(hits[0].id)} is live, but ${site.url} ${seen === 'wrong' ? 'does not load' : 'could not be checked'}.`);
  say(`Undone. ${site.name} is back on ${short(hits[0].id)} (${short(hits[0].commit)}). Publishing waits until the bad change is out of main, or until someone runs "Publish site" by hand.`);
}

async function status() {
  for (const site of config().sites) {
    const live = await host(site).live(site);
    say(`${site.name}: live ${live?.id}, commit ${short(live?.commit)}, ${site.url}. Main: ${git('rev-parse', '--short=8', 'HEAD')}.`);
    for (const p of (await host(site).published(site)).slice(0, 6)) console.log(`  ${p.id}  ${short(p.commit)}  ${p.created}`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const resume = rest.includes('--resume');
  const localTests = rest.includes('--local-tests');
  if (command === 'plan') { const p = await plan({ resume, localTests }); if (p.problem && !p.go.length) throw new Error(p.problem); return undefined; }
  if (command === 'prepare') return prepare(!rest.includes('--tests-passed'));
  if (command === 'release' || command === 'run') {
    const p = await plan({ resume, localTests: localTests || command === 'release' });
    if (command === 'run' && p.go.length) prepare(p.runTests);
    await release(p);
    if (p.problem) throw new Error(p.problem);
    return undefined;
  }
  if (command === 'undo') return undo(...rest);
  if (command === 'status') return status();
  throw new Error('Use: plan | prepare | release | run | undo <site> <id> | status');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${err.message}` : err.message);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${err.message}\n`);
    process.exitCode = 1;
  });
}
