// The project's shared memory, as an Obsidian vault in .orc/vault: plain markdown with
// [[wikilinks]], YAML frontmatter and tags, so it opens in Obsidian (graph view, backlinks)
// and any agent can read it. orc writes it as work happens:
//   Index.md            home: recent work, links to everything
//   Knowledge.md        facts agents learned ("tests need NODE_ENV=test"), newest first
//   Tasks/<date> <name> one note per workflow: goal, plan, each step, files, review
//   Files/<path>.md     per changed file: which tasks touched it and why
//   Agents/<model>.md   per model: what it worked on
//   Daily/<date>.md     a log of every turn, workflows and direct replies alike
// Agents get a short extract in their prompt (knowledge, recent work, history of the files
// they are about to touch), so what one agent learned reaches the next one.
import fs from 'node:fs';
import path from 'node:path';

const MAX_CONTEXT = 2500;
const pad = (n) => String(n).padStart(2, '0');
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d) => `${day(d)} ${pad(d.getHours())}${pad(d.getMinutes())}`;
const iso = (d) => `${day(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const oneLine = (s, n = 200) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// File names Obsidian and Windows both accept.
const safe = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'note';
const yamlList = (xs) => `[${xs.map((x) => JSON.stringify(String(x))).join(', ')}]`;
const fileRel = (f) => `Files/${f.split('/').map(safe).join('/')}`;
const fileLink = (f) => `[[${fileRel(f)}|${f}]]`;
const agentLink = (m) => `[[Agents/${safe(m)}|${m}]]`;
// Newest-first notes: a header, then "- " lines.
function prepend(text, line) {
  const cut = text.indexOf('\n- ');
  return cut < 0 ? `${text.replace(/\s*$/, '\n\n')}${line}\n` : `${text.slice(0, cut + 1)}${line}\n${text.slice(cut + 1)}`;
}

export class Vault {
  constructor(cwd) {
    this.cwd = cwd;
    this.dir = path.join(cwd, '.orc', 'vault');
  }
  p(rel) { return path.join(this.dir, rel); }
  read(rel) { try { return fs.readFileSync(this.p(rel), 'utf8'); } catch { return ''; } }
  write(rel, text) {
    fs.mkdirSync(path.dirname(this.p(rel)), { recursive: true });
    fs.writeFileSync(this.p(rel), text);
  }
  list(dir) { try { return fs.readdirSync(this.p(dir)).filter((f) => f.endsWith('.md')).sort().reverse(); } catch { return []; } }
  exists() { return fs.existsSync(this.p('Index.md')); }

  init() {
    if (this.exists()) return this;
    const name = path.basename(this.cwd);
    this.write('.obsidian/app.json', `${JSON.stringify({ alwaysUpdateLinks: true, newFileLocation: 'folder', newFileFolderPath: 'Notes' }, null, 2)}\n`);
    if (!this.read('Knowledge.md')) {
      this.write('Knowledge.md', `---\ntype: knowledge\ntags: [orc/knowledge]\n---\n# Knowledge\n\nFacts the agents learned about ${name}, newest first. Edit freely: every agent reads the top of this list.\n\n`);
    }
    if (!this.read('Notes/README.md')) this.write('Notes/README.md', '# Notes\n\nYour own notes. Agents read the vault when they need more context.\n');
    this.index();
    return this;
  }

  // Index.md is rebuilt from the folders, so it is never out of date.
  index() {
    const name = path.basename(this.cwd);
    const links = (dir, n) => this.list(dir).slice(0, n).map((f) => `- [[${dir}/${f.slice(0, -3)}]]`).join('\n') || '- nothing yet';
    this.write('Index.md', `---\ntype: index\ntags: [orc/index]\n---\n# ${name}\n\nShared memory of the agents working on this project, written by orc.\n\n`
      + '- [[Knowledge]]: facts the agents learned\n- [[Notes/README|Notes]]: your own notes\n- ORC.md in the project root: rules every agent follows\n\n'
      + `## Recent work\n${links('Tasks', 30)}\n\n## Days\n${links('Daily', 14)}\n\n## Weekly\n${links('Weekly', 12)}\n\n## Agents\n${links('Agents', 50)}\n`);
  }

  // Every .md file in the vault (relative, forward slashes), skipping .obsidian.
  allNotes(dir = '') {
    const out = [];
    let ents = [];
    try { ents = fs.readdirSync(this.p(dir), { withFileTypes: true }); } catch { return out; }
    for (const e of ents) {
      if (e.name === '.obsidian') continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...this.allNotes(rel));
      else if (e.name.endsWith('.md')) out.push(rel);
    }
    return out;
  }

  // Case-insensitive search; several words = all of them on the same line, any order.
  // Knowledge first, then the newest Tasks, then the rest.
  search(query, { limit = 20 } = {}) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const rank = (f) => (f === 'Knowledge.md' || f === 'Knowledge archive.md' ? 0 : f.startsWith('Tasks/') ? 1 : f.startsWith('Weekly/') ? 2 : 3);
    const files = this.allNotes().sort((a, b) => rank(a) - rank(b) || (b < a ? -1 : b > a ? 1 : 0));
    const hits = [];
    for (const file of files) {
      const lines = this.read(file).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const low = lines[i].toLowerCase();
        if (words.every((w) => low.includes(w))) hits.push({ file, line: i + 1, text: lines[i].trim() });
        if (hits.length >= limit) return hits;
      }
    }
    return hits;
  }

  // Dedupe Knowledge.md, keep the newest maxFacts, move the rest to Knowledge archive.md.
  tidy({ maxFacts = 60 } = {}) {
    const text = this.read('Knowledge.md');
    if (!text) return { removed: 0, archived: 0 };
    const lines = text.split('\n');
    const norm = (l) => l.replace(/\s*\(\[\[[^\]]*\]\]\)\s*$/, '').replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const seen = new Set();
    let removed = 0;
    const kept = [];
    for (const l of lines) {
      if (!l.startsWith('- ')) { kept.push(l); continue; }
      const k = norm(l);
      if (seen.has(k)) { removed++; continue; }
      seen.add(k);
      kept.push(l);
    }
    const factIdx = kept.map((l, i) => (l.startsWith('- ') ? i : -1)).filter((i) => i >= 0);
    const old = factIdx.slice(maxFacts);
    const drop = new Set(old);
    const archived = old.length;
    if (archived) {
      const moved = old.map((i) => kept[i]);
      let arch = this.read('Knowledge archive.md') || '---\ntype: knowledge-archive\ntags: [orc/knowledge]\n---\n# Knowledge archive\n\nOlder facts moved from [[Knowledge]].\n\n';
      const have = new Set(arch.split('\n').filter((l) => l.startsWith('- ')).map(norm));
      arch = `${arch.replace(/\s*$/, '\n')}${moved.filter((l) => !have.has(norm(l))).join('\n')}\n`;
      this.write('Knowledge archive.md', arch);
    }
    let out = kept.filter((_, i) => !drop.has(i)).join('\n');
    if (archived && !out.includes('[[Knowledge archive]]')) {
      const cut = out.indexOf('\n- ');
      const link = '\nOlder facts: [[Knowledge archive]]\n';
      out = cut < 0 ? `${out.replace(/\s*$/, '\n')}${link}` : `${out.slice(0, cut)}${link}${out.slice(cut)}`;
    }
    if (removed || archived) this.write('Knowledge.md', out);
    return { removed, archived };
  }

  // Weekly/<YYYY>-W<ww>.md: the ISO week that contains `when`, built from Tasks and Daily notes.
  weekly(when = new Date()) {
    this.init();
    const d = new Date(Date.UTC(when.getFullYear(), when.getMonth(), when.getDate()));
    const dow = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dow); // Thursday decides the ISO year
    const year = d.getUTCFullYear();
    const week = Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
    const name = `${year}-W${pad(week)}`;
    const mon = new Date(when.getFullYear(), when.getMonth(), when.getDate() - dow + 1);
    const days = Array.from({ length: 7 }, (_, i) => day(new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i)));
    const status = {};
    const models = {};
    const files = {};
    const facts = [];
    const tasks = [];
    for (const f of this.list('Tasks')) {
      const date = f.slice(0, 10);
      if (!days.includes(date)) continue;
      const txt = this.read(`Tasks/${f}`);
      const st = txt.match(/^status: (\S+)/m)?.[1] || 'unknown';
      status[st] = (status[st] || 0) + 1;
      tasks.push(`- [[Tasks/${f.slice(0, -3)}]] · ${st}`);
      for (const m of JSON.parse(`[${(txt.match(/^agents: \[(.*)\]$/m) || [, ''])[1]}]`)) models[m] = (models[m] || 0) + 1;
      for (const x of JSON.parse(`[${(txt.match(/^files: \[(.*)\]$/m) || [, ''])[1]}]`)) files[x] = (files[x] || 0) + 1;
      const learned = txt.match(/\*\*Learned\*\*\n((?:- .*\n?)+)/g) || [];
      for (const blk of learned) facts.push(...blk.split('\n').filter((l) => l.startsWith('- ')));
    }
    for (const dd of days) {
      for (const l of this.read(`Daily/${dd}.md`).split('\n')) {
        const m = l.match(/\[\[Agents\/([^\]|]*)\|/);
        if (m && !l.includes('workflow')) models[m[1]] = (models[m[1]] || 0) + 1;
      }
    }
    const rows = (o, n = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
    const body = [
      `---\ntype: weekly\nweek: ${name}\nfrom: ${days[0]}\nto: ${days[6]}\ntags: [orc/weekly]\n---`,
      `# ${name}\n\n${days[0]} to ${days[6]}`,
      `## Workflows by status\n${Object.keys(status).length ? rows(status).map(([k, v]) => `- ${k}: ${v}`).join('\n') : '- none'}`,
      `## Models used\n${rows(models).map(([k, v]) => `- ${agentLink(k)}: ${v}`).join('\n') || '- none'}`,
      `## Most changed files\n${rows(files).map(([k, v]) => `- ${fileLink(k)}: ${v}`).join('\n') || '- none'}`,
      `## Facts learned\n${facts.join('\n') || '- none'}`,
      `## Workflows\n${tasks.join('\n') || '- none'}`,
    ].join('\n\n');
    this.write(`Weekly/${name}.md`, `${body}\n`);
    this.index();
    return `Weekly/${name}.md`;
  }

  // Facts for the next agents, newest first, each with where it came from.
  learn(facts, source) {
    const clean = facts.map((f) => oneLine(f, 300)).filter(Boolean);
    if (!clean.length) return 0;
    this.init();
    let text = this.read('Knowledge.md');
    let added = 0;
    for (const f of clean.reverse()) {
      if (text.includes(`- ${f}`)) continue;
      text = prepend(text, `- ${f}${source ? ` (${source})` : ''}`);
      added++;
    }
    this.write('Knowledge.md', text);
    return added;
  }

  touch(file, line) {
    const rel = `${fileRel(file)}.md`;
    this.write(rel, prepend(this.read(rel) || `---\ntype: file\npath: ${JSON.stringify(file)}\ntags: [orc/file]\n---\n# ${file}\n\nWhat the agents did to this file, newest first.\n`, line));
  }
  agentLine(model, line) {
    const rel = `Agents/${safe(model)}.md`;
    this.write(rel, prepend(this.read(rel) || `---\ntype: agent\nmodel: ${JSON.stringify(model)}\ntags: [orc/agent]\n---\n# ${model}\n\nWork done by this model, newest first.\n`, line));
  }
  daily(line, when = new Date()) {
    const rel = `Daily/${day(when)}.md`;
    const now = this.read(rel) || `---\ntype: daily\ndate: ${day(when)}\ntags: [orc/daily]\n---\n# ${day(when)}\n\n`;
    this.write(rel, `${now.replace(/\s*$/, '\n')}${line}\n`);
  }

  // One workflow → Tasks/<date> <name>.md, plus file, agent, daily and knowledge entries.
  // t: { task, name, summary, status, mode, tokens, started: Date, files: [changed paths], reviews: [text],
  //      steps: [{ id, title, model, effort, status, summary, note, files, learned: [text] }] }
  recordTask(t) {
    this.init();
    const when = t.started || new Date();
    const title = `${stamp(when)} ${safe(t.name || 'task')}`;
    const link = `[[Tasks/${title}|${t.name || 'task'}]]`;
    const models = [...new Set(t.steps.map((s) => s.model).filter(Boolean))];
    const steps = t.steps.map((s) => [
      `### ${s.id} ${s.title}`,
      `- agent:: ${s.model ? agentLink(s.model) : '-'}${s.effort ? ` · ${s.effort}` : ''}`,
      `- status:: ${s.status || 'not run'}`,
      s.files?.length ? `- files:: ${s.files.map(fileLink).join(', ')}` : '',
      s.summary ? `\n${oneLine(s.summary, 2000)}` : '',
      s.note ? `\n> [!note] ${oneLine(s.note, 500)}` : '',
      s.learned?.length ? `\n**Learned**\n${s.learned.map((l) => `- ${oneLine(l, 300)}`).join('\n')}` : '',
    ].filter(Boolean).join('\n')).join('\n\n');
    const fm = ['---', 'type: task', `date: ${iso(when)}`, `status: ${t.status}`, `mode: ${t.mode || 'orchestrator'}`,
      `agents: ${yamlList(models)}`, `files: ${yamlList(t.files || [])}`, `tokens: ${t.tokens || 0}`,
      `tags: [orc/task, orc/${t.status}]`, '---'].join('\n');
    this.write(`Tasks/${title}.md`, `${fm}\n# ${t.name || 'task'}\n\n> ${oneLine(t.task, 1000)}\n\n## Plan\n${t.summary || '-'}\n\n## Steps\n${steps || '-'}\n\n`
      + `## Changed files\n${(t.files || []).map((f) => `- ${fileLink(f)}`).join('\n') || '- none'}\n`
      + `${t.reviews?.length ? `\n## Review\n${t.reviews.map((r) => `- ${oneLine(r, 400)}`).join('\n')}\n` : ''}`);
    for (const f of t.files || []) {
      const by = t.steps.find((s) => s.files?.includes(f) && s.summary)?.summary || t.summary;
      this.touch(f, `- ${iso(when)} ${link}: ${oneLine(by, 160)}`);
    }
    for (const s of t.steps) if (s.model && s.status) this.agentLine(s.model, `- ${iso(when)} ${link} ${s.id} ${s.status}: ${oneLine(s.summary || s.title, 140)}`);
    this.daily(`- ${hm(when)} workflow ${link} · ${t.status} · ${models.join(', ')}`, when);
    this.learn(t.steps.flatMap((s) => s.learned || []), link);
    this.index();
    return `Tasks/${title}.md`;
  }

  // A direct (chat) turn: a line in the daily note, plus file and agent history if it changed files.
  recordTurn({ task, reply, model, files = [], learned = [], when = new Date() }) {
    this.init();
    const dayLink = `[[Daily/${day(when)}]]`;
    this.daily(`- ${hm(when)} ${agentLink(model)} · ${oneLine(task, 120)} → ${oneLine(reply, 240)}${files.length ? ` · ${files.map(fileLink).join(', ')}` : ''}`, when);
    for (const f of files) this.touch(f, `- ${iso(when)} ${dayLink} ${model}: ${oneLine(task, 80)} → ${oneLine(reply, 120)}`);
    if (files.length) this.agentLine(model, `- ${iso(when)} ${dayLink}: ${oneLine(task, 140)}`);
    this.learn(learned, dayLink);
    this.index();
  }

  // What an agent gets in its prompt: the newest knowledge, recent work, and the history of
  // the files it is about to touch. Short on purpose; the vault has the rest.
  context(files = []) {
    if (!this.exists()) return '';
    const plain = (l) => l.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1').replace(/\[\[([^\]]*)\]\]/g, '$1');
    const parts = [];
    const facts = this.read('Knowledge.md').split('\n').filter((l) => l.startsWith('- ')).slice(0, 12);
    if (facts.length) parts.push(`Known facts:\n${facts.map((l) => l.replace(/\s*\(\[\[[^\]]*\]\]\)$/, '')).join('\n')}`);
    for (const f of files.slice(0, 6)) {
      const lines = this.read(`${fileRel(f)}.md`).split('\n').filter((l) => l.startsWith('- ')).slice(0, 3);
      if (lines.length) parts.push(`History of ${f}:\n${lines.map(plain).join('\n')}`);
    }
    const recent = this.list('Tasks').slice(0, 4);
    if (recent.length) {
      parts.push(`Recent work:\n${recent.map((f) => {
        const txt = this.read(`Tasks/${f}`);
        return `- ${f.slice(0, 15)} ${txt.match(/^status: (\S+)/m)?.[1] || ''}: ${oneLine(txt.match(/^> (.*)$/m)?.[1], 120)}`;
      }).join('\n')}`);
    }
    if (!parts.length) return '';
    const text = parts.join('\n\n');
    return `${text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT)}…` : text}\n(Full history: .orc/vault, Obsidian markdown. Read it when you need more.)`;
  }
}
