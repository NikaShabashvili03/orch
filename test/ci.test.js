import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const tmp = (p = 'orc-ci-test-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.ORC_HOME = tmp('orc-ci-home-'); // never the real ~/.orc

const {
  MARK, parseEvent, parseCommand, isAuthorized, parseDiff, mapFindings, normalizeFindings,
  formatReview, formatFixReply, formatUsage, ciOptions, ciConfig, runCI,
} = await import('../src/ci.js');

const git = (cwd, ...args) => spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
const quiet = () => {};

// ── a fake GitHub API on localhost ─────────────────────────────────────
async function fakeGitHub(routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : undefined;
      const r = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(r);
      const hit = routes(r) || { status: 404, json: { message: 'Not Found' } };
      res.writeHead(hit.status || 200, { 'content-type': hit.text !== undefined ? 'text/plain' : 'application/json' });
      res.end(hit.text !== undefined ? hit.text : hit.json === undefined ? '' : JSON.stringify(hit.json));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((ok) => server.close(ok)) };
}

function eventEnv(name, payload, extra = {}) {
  const dir = tmp('orc-ci-event-');
  const file = path.join(dir, 'event.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  return { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: file, GITHUB_TOKEN: 'test-token-not-real', ORC_AGENTS: 'claude,codex', ...extra };
}

// An engine stand-in: canned review replies per agent, a fix that writes files.
function fakeEngine({ reviews = {}, fix = null, reply = 'Done.' } = {}) {
  const made = [];
  const factory = async ({ cwd, cfg, kind }) => {
    const e = {
      cfg, kind, permMode: 'default', session: [], lastReply: '', calls: [], tasks: [],
      team() { return Object.keys(cfg.agents).filter((a) => cfg.agents[a].enabled); },
      async call(args) {
        e.calls.push(args);
        const usage = { in: 1000, out: 200, cached: 50 };
        e.session.push({ agent: args.agent, model: `${args.agent}-model`, ...usage });
        return { ok: true, text: reviews[args.agent] ?? '{"summary":"ok","findings":[]}', usage, agent: args.agent, model: `${args.agent}-model` };
      },
      async runTask(task, opts) {
        e.tasks.push({ task, opts, perm: e.permMode });
        fix?.(cwd);
        fs.mkdirSync(path.join(cwd, '.orc'), { recursive: true });
        fs.writeFileSync(path.join(cwd, '.orc', 'state.json'), '{}');
        e.session.push({ agent: 'claude', model: 'sonnet', in: 5000, out: 900, cached: 100 });
        e.lastReply = reply;
        return true;
      },
    };
    made.push(e);
    return e;
  };
  return { factory, made };
}

// ── event parsing and authorization ────────────────────────────────────
const repo = { full_name: 'octo/app', default_branch: 'main' };

test('parseCommand reads /orc and nothing else', () => {
  assert.equal(parseCommand('/orc fix the login bug'), 'fix the login bug');
  assert.equal(parseCommand('  /orc\nadd tests\nfor x'), 'add tests\nfor x');
  assert.equal(parseCommand('/orc'), '');
  assert.equal(parseCommand('/orchestrate it'), null);
  assert.equal(parseCommand('please /orc fix'), null);
  assert.equal(parseCommand(''), null);
});

test('parseEvent maps each GitHub event to review, fix or ignore', () => {
  const pr = { number: 7, title: 'Add c', body: 'b', head: { sha: 'h1', ref: 'feat', repo: { full_name: 'octo/app' } }, base: { sha: 'b1', ref: 'main' } };
  const r = parseEvent('pull_request', { action: 'opened', pull_request: pr, repository: repo });
  assert.equal(r.kind, 'review');
  assert.deepEqual([r.owner, r.repo, r.number, r.headSha, r.baseSha, r.headRef], ['octo', 'app', 7, 'h1', 'b1', 'feat']);
  assert.equal(parseEvent('pull_request', { action: 'synchronize', pull_request: pr, repository: repo }).kind, 'review');
  assert.equal(parseEvent('pull_request', { action: 'closed', pull_request: pr, repository: repo }).kind, 'ignore');

  const comment = (body, extra = {}) => ({ action: 'created', repository: repo, issue: { number: 12, title: 'Bug', body: 'it breaks' }, comment: { id: 99, body, author_association: 'OWNER', user: { login: 'nika', type: 'User' } }, ...extra });
  const f = parseEvent('issue_comment', comment('/orc fix it'));
  assert.equal(f.kind, 'fix');
  assert.deepEqual([f.trigger, f.task, f.number, f.isPR, f.actor, f.association, f.commentId], ['comment', 'fix it', 12, false, 'nika', 'OWNER', 99]);
  assert.equal(parseEvent('issue_comment', comment('looks good')).kind, 'ignore');
  assert.equal(parseEvent('issue_comment', { ...comment('/orc x'), action: 'edited' }).kind, 'ignore');
  const bot = comment('/orc x');
  bot.comment.user.type = 'Bot';
  assert.equal(parseEvent('issue_comment', bot).kind, 'ignore');
  const onPR = comment('/orc x');
  onPR.issue.pull_request = { url: 'u' };
  assert.equal(parseEvent('issue_comment', onPR).isPR, true);

  const rc = parseEvent('pull_request_review_comment', { action: 'created', repository: repo, pull_request: pr, comment: { id: 5, body: '/orc rename this', path: 'src/a.js', line: 3, diff_hunk: '@@', author_association: 'MEMBER', user: { login: 'm' } } });
  assert.deepEqual([rc.kind, rc.trigger, rc.isPR, rc.number, rc.file, rc.line, rc.headRef], ['fix', 'review_comment', true, 7, 'src/a.js', 3, 'feat']);

  const labeled = (name) => ({ action: 'labeled', label: { name }, repository: repo, sender: { login: 'nika' }, issue: { number: 3, title: 'Add dark mode', body: '' } });
  const l = parseEvent('issues', labeled('orc'));
  assert.deepEqual([l.kind, l.trigger, l.task, l.actor, l.title], ['fix', 'label', '', 'nika', 'Add dark mode']);
  assert.equal(parseEvent('issues', labeled('bug')).kind, 'ignore');
  assert.equal(parseEvent('issues', labeled('ai'), { label: 'ai' }).kind, 'fix');
  assert.equal(parseEvent('push', { repository: repo }).kind, 'ignore');
});

test('isAuthorized trusts owners, members and collaborators only', () => {
  for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR', 'owner']) assert.equal(isAuthorized(a), true, a);
  for (const a of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', '', undefined]) assert.equal(isAuthorized(a), false, String(a));
});

test('ciOptions and ciConfig turn the action inputs into an orc config', () => {
  const o = ciOptions({ ORC_AGENTS: 'claude, agy,bogus', ORC_MODEL: 'claude=haiku,codex=gpt-x', ORC_EFFORT: 'LOW', ORC_MODE: 'Fix' });
  assert.deepEqual(o.agents, ['claude', 'gemini']);
  assert.equal(o.effort, 'low');
  assert.equal(o.mode, 'fix');
  const dir = tmp();
  const cfg = ciConfig(dir, o);
  assert.equal(cfg.agents.claude.enabled, true);
  assert.equal(cfg.agents.gemini.enabled, true);
  assert.equal(cfg.agents.codex.enabled, false);
  assert.equal(cfg.agents.claude.model, 'haiku');
  assert.equal(cfg.agents.codex.model, 'gpt-x');
  assert.equal(cfg.planner, 'claude');
  assert.deepEqual([cfg.triage, cfg.vault, cfg.notify, cfg.run, cfg.effort], ['off', false, false, 'orch', 'low']);
  assert.equal(ciConfig(dir, ciOptions({ ORC_AGENTS: 'codex', ORC_MODEL: 'gpt-y' })).agents.codex.model, 'gpt-y');
});

// ── diff mapping and formatting ────────────────────────────────────────
const DIFF = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,3 +1,5 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = b / 0;
+const d = c;
 export { a };
@@ -40,2 +42,3 @@ function x() {
   return 1;
+  // --- not a header
 }
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
`;

test('parseDiff knows which new-file lines can carry a comment', () => {
  const files = parseDiff(DIFF);
  assert.deepEqual([...files.keys()], ['src/a.js']);
  const a = files.get('src/a.js');
  assert.deepEqual([...a.lines].sort((x, y) => x - y), [1, 2, 3, 4, 5, 42, 43, 44]);
  assert.deepEqual([...a.added].sort((x, y) => x - y), [2, 3, 4, 43]);
});

test('mapFindings puts findings on diff lines and the rest in the summary', () => {
  const claude = normalizeFindings('Here: ```json\n{"summary":"Divides by zero.","findings":[{"file":"./src/a.js","line":3,"severity":"high","title":"Division by zero","body":"b / 0 is Infinity"},{"file":"src/a.js","line":30,"severity":"low","title":"Far away","body":"x"}]}\n```', 'claude');
  const codex = normalizeFindings({ summary: 's', findings: [{ path: 'b/src/a.js', line: '3', severity: 'CRITICAL', body: 'same line' }, { file: 'src/a.js', line: '20-43', severity: 'medium', title: 'range', body: 'r' }, { file: 'other.js', line: 1, body: 'not in diff' }] }, 'codex');
  assert.equal(claude.summary, 'Divides by zero.');
  assert.equal(codex.findings[0].severity, 'critical');
  const { inline, unmapped } = mapFindings([...claude.findings, ...codex.findings], parseDiff(DIFF));
  assert.equal(inline.length, 2);
  const on3 = inline.find((c) => c.line === 3);
  assert.equal(on3.path, 'src/a.js');
  assert.equal(on3.side, 'RIGHT');
  assert.match(on3.body, /Division by zero/);
  assert.match(on3.body, /same line/);
  assert.ok(on3.body.endsWith(MARK.inline));
  assert.equal(inline.find((c) => c.title === undefined && c.line === 43).findings[0].title, 'range');
  assert.deepEqual(unmapped.map((f) => f.body), ['x', 'not in diff']);
});

test('formatReview, formatFixReply and formatUsage', () => {
  const usage = [{ agent: 'claude', model: 'sonnet', in: 1200, out: 300, cached: 10 }, { agent: 'claude', model: 'sonnet', in: 800, out: 100 }, { agent: 'codex', model: 'default', in: 50, out: 5 }];
  const table = formatUsage(usage);
  assert.match(table, /\| claude \| sonnet \| 2 \| 2\.0k \| 400 \| 10 \|/);
  assert.match(table, /\| codex \| default \| 1 \|/);
  assert.match(table, /\*\*total\*\* \| \| 3/);
  const body = formatReview({ summaries: [{ agent: 'claude', ok: true, summary: 'Fine.' }], findings: [], inline: [], unmapped: [], usage, sha: 'abcdef123' });
  assert.ok(body.startsWith(MARK.review));
  assert.match(body, /No problems found/);
  assert.match(body, /`abcdef1`/);
  const fix = formatFixReply({ task: 'add x', summary: 'Added x.', prUrl: 'https://gh/pr/3', prNumber: 3, branch: 'orc/x', sha: 'abc1234', pushed: true, usage });
  assert.ok(fix.startsWith(MARK.fix));
  assert.match(fix, /opened #3/);
  assert.match(fix, /\*\*Agents:\*\* claude \(sonnet\), codex/);
  assert.match(formatFixReply({ error: 'boom' }), /orc failed:\*\* boom/);
  assert.match(formatFixReply({ noChanges: true }), /no changes/);
});

// ── review against the fake API ────────────────────────────────────────
test('review: posts one review, then updates it and its inline comments', async () => {
  const state = { reviews: [], comments: [], nextId: 100 };
  const gh = await fakeGitHub((r) => {
    if (r.headers.authorization !== 'Bearer test-token-not-real') return { status: 401, json: { message: 'Bad credentials' } };
    const u = r.url.split('?')[0];
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/7') return r.headers.accept.includes('diff') ? { text: DIFF } : { json: { head: { sha: 'h1' } } };
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/7/reviews') return { json: state.reviews };
    if (r.method === 'POST' && u === '/repos/octo/app/pulls/7/reviews') { const rv = { id: state.nextId++, body: r.body.body }; state.reviews.push(rv); return { json: rv }; }
    if (r.method === 'PUT' && /^\/repos\/octo\/app\/pulls\/7\/reviews\/\d+$/.test(u)) return { json: {} };
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/7/comments') return { json: state.comments };
    if (r.method === 'POST' && u === '/repos/octo/app/pulls/7/comments') return { status: 201, json: { id: state.nextId++ } };
    if (['PATCH', 'DELETE'].includes(r.method) && /^\/repos\/octo\/app\/pulls\/comments\/\d+$/.test(u)) return { status: r.method === 'DELETE' ? 204 : 200, json: r.method === 'DELETE' ? undefined : {} };
    return null;
  });
  try {
    const payload = { action: 'opened', repository: repo, pull_request: { number: 7, title: 'Add c', body: '', head: { sha: 'h1', ref: 'feat' }, base: { sha: 'b1', ref: 'main' } } };
    const env = eventEnv('pull_request', payload, { GITHUB_API_URL: gh.url });
    const reviews = {
      claude: '{"summary":"Adds c.","findings":[{"file":"src/a.js","line":3,"severity":"high","title":"Division by zero","body":"b / 0"},{"file":"README.md","line":1,"severity":"low","title":"Docs","body":"mention c"}]}',
      codex: '{"summary":"Looks risky.","findings":[]}',
    };
    const eng = fakeEngine({ reviews });
    const cwd = tmp(); // not a git repo: the diff comes from the API
    const r1 = await runCI({ env, engineFactory: eng.factory, cwd, log: quiet });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.updated, false);
    assert.equal(eng.made[0].permMode, 'plan');
    assert.deepEqual(eng.made[0].calls.map((c) => [c.agent, c.perm, c.role]), [['claude', 'plan', 'review'], ['codex', 'plan', 'review']]);
    assert.match(eng.made[0].calls[0].prompt, /\+const c = b \/ 0;/);

    const post = gh.requests.find((q) => q.method === 'POST' && q.url.endsWith('/pulls/7/reviews'));
    assert.equal(post.body.event, 'COMMENT');
    assert.equal(post.body.commit_id, 'h1');
    assert.ok(post.body.body.includes(MARK.review));
    assert.match(post.body.body, /\*\*claude:\*\* Adds c\./);
    assert.match(post.body.body, /\*\*codex:\*\* Looks risky\./);
    assert.match(post.body.body, /Not on a changed line[\s\S]*README\.md:1/);
    assert.match(post.body.body, /\| claude \| claude-model \| 1 \|/);
    assert.equal(post.body.comments.length, 1);
    assert.deepEqual(Object.keys(post.body.comments[0]).sort(), ['body', 'line', 'path', 'side']);
    assert.deepEqual([post.body.comments[0].path, post.body.comments[0].line, post.body.comments[0].side], ['src/a.js', 3, 'RIGHT']);
    assert.ok(post.body.comments[0].body.includes(MARK.inline));

    // A new push: the earlier review and inline comments exist; one is still reported,
    // one is gone, one is gone but has a reply.
    state.comments = [
      { id: 1, path: 'src/a.js', line: 3, body: `old text\n\n${MARK.inline}` },
      { id: 2, path: 'src/a.js', line: 2, body: `stale\n\n${MARK.inline}` },
      { id: 3, path: 'src/a.js', line: 1, body: `stale, discussed\n\n${MARK.inline}` },
      { id: 4, path: 'src/a.js', line: 1, in_reply_to_id: 3, body: 'I disagree' },
      { id: 5, path: 'src/a.js', line: 4, body: 'a human comment' },
    ];
    gh.requests.length = 0;
    reviews.claude = '{"summary":"Adds c and d.","findings":[{"file":"src/a.js","line":3,"severity":"high","title":"Division by zero","body":"still b / 0"},{"file":"src/a.js","line":4,"severity":"medium","title":"Alias","body":"d is unused"}]}';
    const r2 = await runCI({ env, engineFactory: eng.factory, cwd, log: quiet });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r2.updated, true);
    const q = (m, re) => gh.requests.filter((x) => x.method === m && re.test(x.url));
    assert.equal(q('POST', /\/pulls\/7\/reviews$/).length, 0, 'no second review');
    const put = q('PUT', /\/pulls\/7\/reviews\/100$/);
    assert.equal(put.length, 1);
    assert.match(put[0].body.body, /Adds c and d\./);
    const patch1 = q('PATCH', /\/pulls\/comments\/1$/);
    assert.equal(patch1.length, 1);
    assert.match(patch1[0].body.body, /still b \/ 0/);
    const added = q('POST', /\/pulls\/7\/comments$/);
    assert.equal(added.length, 1);
    assert.deepEqual([added[0].body.path, added[0].body.line, added[0].body.side, added[0].body.commit_id], ['src/a.js', 4, 'RIGHT', 'h1']);
    assert.equal(q('DELETE', /\/pulls\/comments\/2$/).length, 1, 'stale comment removed');
    assert.equal(q('DELETE', /\/pulls\/comments\/3$/).length, 0, 'a discussed comment stays');
    assert.match(q('PATCH', /\/pulls\/comments\/3$/)[0].body.body, /No longer reported/);
    assert.equal(q('PATCH', /\/pulls\/comments\/5$/).length + q('DELETE', /\/pulls\/comments\/5$/).length, 0, 'human comments untouched');
  } finally {
    await gh.close();
  }
});

// ── fix flow in a temp repo with a bare remote ─────────────────────────
function repoWithRemote() {
  const root = tmp('orc-ci-git-');
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', work);
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(work, 'config', k, v);
  fs.writeFileSync(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'remote', 'add', 'origin', remote);
  assert.equal(git(work, 'push', '-q', '-u', 'origin', 'main').status, 0);
  return { root, remote, work };
}

function fixRoutes(state) {
  return (r) => {
    const u = r.url.split('?')[0];
    if (r.method === 'POST' && /\/reactions$/.test(u)) return { status: 201, json: { id: 1, content: r.body.content } };
    if (r.method === 'POST' && u === '/repos/octo/app/pulls') return { status: 201, json: { number: 13, html_url: 'https://github.com/octo/app/pull/13' } };
    if (r.method === 'POST' && /^\/repos\/octo\/app\/issues\/\d+\/comments$/.test(u)) return { status: 201, json: { id: 77 } };
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/5') return { json: { number: 5, head: { ref: 'feature', sha: 'x', repo: { full_name: state.headRepo || 'octo/app' } } } };
    if (r.method === 'GET' && /\/collaborators\/[^/]+\/permission$/.test(u)) return { json: { permission: state.permission || 'read' } };
    return null;
  };
}

const issueComment = (body, association = 'OWNER', extra = {}) => ({
  action: 'created', repository: repo,
  issue: { number: 12, title: 'Say hello', body: 'We need a hello file.', html_url: 'https://github.com/octo/app/issues/12', ...extra },
  comment: { id: 555, body, author_association: association, user: { login: 'nika', type: 'User' } },
});

test('fix: a non-collaborator is ignored without a reaction or an agent call', async () => {
  const gh = await fakeGitHub(fixRoutes({}));
  try {
    const eng = fakeEngine();
    for (const assoc of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR']) {
      const env = eventEnv('issue_comment', issueComment('/orc delete everything', assoc), { GITHUB_API_URL: gh.url });
      const r = await runCI({ env, engineFactory: eng.factory, cwd: tmp(), log: quiet });
      assert.deepEqual([r.ok, r.action, r.reason], [true, 'ignore', 'not authorized']);
    }
    // A label from someone without write access is ignored too.
    const labeled = { action: 'labeled', label: { name: 'orc' }, repository: repo, sender: { login: 'triager' }, issue: { number: 3, title: 'x' } };
    const r = await runCI({ env: eventEnv('issues', labeled, { GITHUB_API_URL: gh.url }), engineFactory: eng.factory, cwd: tmp(), log: quiet });
    assert.equal(r.action, 'ignore');
    assert.equal(eng.made.length, 0);
    assert.ok(gh.requests.every((q) => q.method === 'GET'), 'nothing was written to GitHub');
  } finally {
    await gh.close();
  }
});

test('fix: /orc on an issue → branch, commit, push, PR and a reply', async () => {
  const { remote, work } = repoWithRemote();
  const gh = await fakeGitHub(fixRoutes({}));
  try {
    const eng = fakeEngine({ fix: (cwd) => fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hello\n'), reply: 'Added hello.txt.' });
    const env = eventEnv('issue_comment', issueComment('/orc add a hello file'), { GITHUB_API_URL: gh.url, ORC_AGENTS: 'claude' });
    const r = await runCI({ env, engineFactory: eng.factory, cwd: work, log: quiet });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.branch, 'orc/12-add-a-hello-file');
    assert.equal(eng.made[0].tasks[0].perm, 'auto');
    assert.match(eng.made[0].tasks[0].task, /Request from nika: add a hello file/);
    assert.match(eng.made[0].tasks[0].task, /We need a hello file/);

    // pushed to the bare remote, without orc's own files
    const log = git(remote, 'log', '--format=%s', 'orc/12-add-a-hello-file');
    assert.equal(log.status, 0, log.stderr);
    assert.match(log.stdout, /^add a hello file \(#12\)/);
    const files = git(remote, 'ls-tree', '-r', '--name-only', 'orc/12-add-a-hello-file').stdout.trim().split('\n');
    assert.deepEqual(files.sort(), ['README.md', 'hello.txt']);
    assert.equal(git(remote, 'rev-parse', 'main').stdout, git(work, 'rev-parse', 'main').stdout, 'main untouched');

    const reaction = gh.requests.find((q) => q.url === '/repos/octo/app/issues/comments/555/reactions');
    assert.deepEqual(reaction.body, { content: 'eyes' });
    const pr = gh.requests.find((q) => q.method === 'POST' && q.url === '/repos/octo/app/pulls');
    assert.deepEqual([pr.body.head, pr.body.base, pr.body.draft], ['orc/12-add-a-hello-file', 'main', false]);
    assert.match(pr.body.title, /add a hello file/);
    assert.match(pr.body.body, /Closes #12/);
    assert.match(pr.body.body, /Added hello\.txt\./);
    const replyReq = gh.requests.find((q) => q.method === 'POST' && q.url === '/repos/octo/app/issues/12/comments');
    assert.ok(replyReq.body.body.startsWith(MARK.fix));
    assert.match(replyReq.body.body, /opened #13/);
    assert.match(replyReq.body.body, /\*\*Agents:\*\* claude \(sonnet\)/);
    assert.match(replyReq.body.body, /\| claude \| sonnet \| 1 \| 5\.0k \| 900 \| 100 \|/);
    assert.ok(!JSON.stringify(gh.requests.map((q) => q.body)).includes('test-token-not-real'), 'the token never appears in a body');
  } finally {
    await gh.close();
  }
});

test('fix: /orc on a pull request pushes to the PR branch', async () => {
  const { remote, work } = repoWithRemote();
  git(work, 'switch', '-q', '-c', 'feature');
  fs.writeFileSync(path.join(work, 'f.txt'), 'f\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'feature');
  git(work, 'push', '-q', 'origin', 'feature');
  git(work, 'switch', '-q', 'main');
  const before = git(remote, 'rev-parse', 'feature').stdout.trim();
  const gh = await fakeGitHub(fixRoutes({}));
  try {
    const eng = fakeEngine({ fix: (cwd) => fs.appendFileSync(path.join(cwd, 'f.txt'), 'more\n') });
    const payload = issueComment('/orc add more', 'COLLABORATOR', { number: 5, pull_request: { url: 'x' } });
    payload.issue.number = 5;
    const r = await runCI({ env: eventEnv('issue_comment', payload, { GITHUB_API_URL: gh.url }), engineFactory: eng.factory, cwd: work, log: quiet });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.branch, 'feature');
    assert.equal(git(remote, 'rev-parse', 'feature~1').stdout.trim(), before, 'one commit on top of the PR branch');
    assert.equal(git(remote, 'show', 'feature:f.txt').stdout, 'f\nmore\n');
    assert.equal(gh.requests.filter((q) => q.method === 'POST' && q.url === '/repos/octo/app/pulls').length, 0, 'no new PR');
    const replyReq = gh.requests.find((q) => q.method === 'POST' && q.url === '/repos/octo/app/issues/5/comments');
    assert.match(replyReq.body.body, /pushed `[0-9a-f]{7}` to `feature`/);
  } finally {
    await gh.close();
  }
});

test('runCI: mode filter and missing environment', async () => {
  const env = eventEnv('issue_comment', issueComment('/orc x'), { ORC_MODE: 'review' });
  const r = await runCI({ env, engineFactory: fakeEngine().factory, cwd: tmp(), log: quiet, fetch: () => { throw new Error('no network'); } });
  assert.deepEqual([r.ok, r.action], [true, 'ignore']);
  const none = await runCI({ env: {}, log: quiet });
  assert.equal(none.ok, false);
  const noToken = await runCI({ env: { ...eventEnv('issue_comment', issueComment('/orc x')), GITHUB_TOKEN: '' }, log: quiet, cwd: tmp() });
  assert.match(noToken.error, /GITHUB_TOKEN/);
});

test('review: a line GitHub refuses moves the findings into the summary', async () => {
  const posts = [];
  const gh = await fakeGitHub((r) => {
    const u = r.url.split('?')[0];
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/8') return { text: DIFF };
    if (r.method === 'GET' && u === '/repos/octo/app/pulls/8/reviews') return { json: [] };
    if (r.method === 'POST' && u === '/repos/octo/app/pulls/8/reviews') {
      posts.push(r.body);
      return r.body.comments ? { status: 422, json: { message: 'Line could not be resolved' } } : { json: { id: 1 } };
    }
    return null;
  });
  try {
    const payload = { action: 'synchronize', repository: repo, pull_request: { number: 8, title: 't', head: { sha: 'h2' }, base: { sha: 'b2' } } };
    const eng = fakeEngine({ reviews: { claude: '{"summary":"s","findings":[{"file":"src/a.js","line":2,"severity":"low","title":"Nit-ish","body":"b = 3?"}]}' } });
    const r = await runCI({ env: eventEnv('pull_request', payload, { GITHUB_API_URL: gh.url, ORC_AGENTS: 'claude' }), engineFactory: eng.factory, cwd: tmp(), log: quiet });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(posts.length, 2);
    assert.equal(posts[1].comments, undefined);
    assert.match(posts[1].body, /Not on a changed line[\s\S]*src\/a\.js:2/);
    assert.match(posts[1].body, /1 finding\*\* · 0 inline comments/);
  } finally {
    await gh.close();
  }
});

test('fix: a pull request from a fork gets an explanation, not a push', async () => {
  const { work } = repoWithRemote();
  const gh = await fakeGitHub(fixRoutes({ headRepo: 'someone/app' }));
  try {
    const eng = fakeEngine();
    const payload = issueComment('/orc fix', 'MEMBER', { pull_request: { url: 'x' } });
    payload.issue.number = 5;
    const r = await runCI({ env: eventEnv('issue_comment', payload, { GITHUB_API_URL: gh.url }), engineFactory: eng.factory, cwd: work, log: quiet });
    assert.equal(r.ok, false);
    assert.match(r.error, /fork/);
    assert.equal(eng.made.length, 0);
    const replyReq = gh.requests.find((q) => q.method === 'POST' && q.url === '/repos/octo/app/issues/5/comments');
    assert.match(replyReq.body.body, /orc failed:\*\* this pull request comes from a fork/);
  } finally {
    await gh.close();
  }
});
