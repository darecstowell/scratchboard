import { test, writeRepo } from './context.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { get } from 'node:http';

const cli = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

async function localConfig(base, root) {
  try {
    return JSON.parse(await readFile(join(resolvePath(base, root), 'scratchboard.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

/** The session file is the only source of settings, so a fixture's own config is inlined. */
async function writeSession(path, roots) {
  const base = dirname(path);
  const boards = await Promise.all(roots.map(async (root) => {
    const config = await localConfig(base, root);
    return config ? { root, config } : { root };
  }));
  await writeFile(path, JSON.stringify({ boards }));
}

async function launch(t, cwd, args = []) {
  const child = spawn(process.execPath, [cli, '--serve', '--no-open', ...args], { cwd });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const url = /http:\/\/127\.0\.0\.1:\d+\//;
  const listening = new Promise((resolve) => {
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(url);
      if (match) resolve(match[0]);
    });
  });
  let timeout;
  const base = await Promise.race([
    listening,
    closed.then(() => { throw new Error(`server exited: ${errors}`); }),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`server did not start: ${errors}`)), 5000);
    }),
  ]).finally(() => clearTimeout(timeout));
  return { base, get errors() { return errors; } };
}

async function loadPayload(base, route) {
  const response = await fetch(new URL(route, base));
  assert.equal(response.status, 200);
  const page = await response.text();
  const data = page.match(/<script type="application\/json" id="payload">([^<]+)<\/script>/);
  assert.ok(data, `missing board payload at ${route}`);
  return JSON.parse(data[1]);
}

async function writeBoard(root, title) {
  await mkdir(join(root, 'tickets', 'todo'), { recursive: true });
  await writeFile(join(root, 'tickets', 'todo', '1-one.md'), `---\ntitle: ${title} ticket\n---\n# ${title} ticket\n`);
  await writeFile(join(root, 'scratchboard.json'), JSON.stringify({ title, tickets: 'tickets/**/*.md', format: 'yaml-frontmatter', idPattern: '^(\\d+)-', lanes: [{name:'Todo', match:{path:'tickets/todo/**'}}] }));
}

async function checkout(root, title) {
  await writeBoard(root, title);
  execFileSync('git', ['init', '-q', root]);
}

test('plain directories and checkout subdirectories serve tickets with local dates', async (t) => {
  const dir = await writeRepo(t);
  const plain = join(dir, 'plain');
  const repository = join(dir, 'repository');
  const nested = join(repository, 'nested');
  await writeBoard(plain, 'Plain');
  await checkout(repository, 'Outer');
  await writeBoard(nested, 'Nested');
  const ticketPath = 'tickets/todo/1-one.md';
  const commitDate = new Date(2020, 3, 12, 12).toISOString();
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Scratchboard Test', '-c', 'user.email=scratchboard@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture'], {
    env: { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate },
  });
  const mtime = new Date(2023, 6, 9, 12);
  await utimes(join(plain, ticketPath), mtime, mtime);
  await utimes(join(nested, ticketPath), mtime, mtime);
  const session = join(dir, 'live.json');
  await writeSession(session, ['plain', nested]);
  const { base } = await launch(t, process.cwd(), ['--config', session]);

  for (const [route, expectedTitle, source, date] of [
    ['/', 'Plain ticket', 'mtime', '2023-07-09'],
    ['/boards/1', 'Nested ticket', 'git', '2020-04-12'],
  ]) {
    const payload = await loadPayload(base, route);
    assert.deepEqual(payload.tickets.map(({ id, title, path, date_source, created, updated }) =>
      [id, title, path, date_source, created, updated]), [['1', expectedTitle, ticketPath, source, date, date]]);
  }
});

test('one live server switches between ordered checkout boards', async (t) => {
  const dir = await writeRepo(t);
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  await checkout(first, 'Alpha');
  await checkout(second, 'Beta');
  const session = join(dir, 'scratchboard.json');
  await writeSession(session, ['first', second]);
  await mkdir(join(first, 'tickets', 'exporter', 'issues'), { recursive: true });
  await writeFile(join(first, 'tickets', 'exporter', 'spec.md'), '# Alpha exporter\n\nRead the [build ticket](issues/01-build.md).\n');
  await writeFile(join(first, 'tickets', 'exporter', 'issues', '01-build.md'), '# Build the Alpha exporter\n');
  const { base } = await launch(t, dir);
  const page = await (await fetch(base)).text();
  assert.match(page, /Alpha ticket/);
  assert.match(page, /Build the Alpha exporter/);
  assert.match(page, /Read the \[build ticket\]\(issues\/01-build\.md\)/);
  assert.doesNotMatch(page, /Beta ticket/);
  assert.ok(page.indexOf('href="/boards/0" aria-current="page"') < page.indexOf('href="/boards/1"'));
  const other = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(other, /Beta ticket/);
  assert.match(other, /href="\/boards\/1" aria-current="page"/);
  assert.doesNotMatch(other, /Alpha ticket|Alpha exporter/);
});

async function runCli(cwd, args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const [code] = await once(child, 'close');
  return { code, errors };
}

test('a malformed live session config reports its path and reason', async (t) => {
  const dir = await writeRepo(t);
  const session = join(dir, 'live.json');
  for (const [contents, reason] of [
    ['{invalid', /is not valid JSON/],
    ['{"boards":null}', /boards must be a non-empty array/],
    ['{"boards":[]}', /boards must be a non-empty array/],
    ['{"boards":[{"root":""}]}', /boards\[0\]\.root must be a non-empty string/],
    ['{"boards":["first"]}', /boards\[0\] must be an object/],
    ['{"boards":[{"root":"first","config":[]}]}', /boards\[0\]\.config must be an object/],
  ]) {
    await writeFile(session, contents);
    const { code, errors } = await runCli(dir, ['--serve', '--no-open', '--config', 'live.json']);
    assert.equal(code, 1, contents);
    assert.match(errors, reason);
    assert.ok(errors.includes(session));
  }
});

test('a live session config is rejected by single-board commands', async (t) => {
  const dir = await writeRepo(t);
  const session = join(dir, 'scratchboard.json');
  const contents = JSON.stringify({ boards: [{ root: '.' }] });
  await writeFile(session, contents);
  for (const args of [
    ['init', '--yes'], ['--scan'], ['--no-open'], ['--out', 'board.html'],
    ['--serve', '--scan'], ['--serve', '--out', 'board.html'], ['init', '--serve', '--yes'],
  ]) {
    const { code, errors } = await runCli(dir, args);
    assert.equal(code, 1, args.join(' '));
    assert.match(errors, /live session config requires --serve/);
    assert.ok(errors.includes(session));
  }
  assert.equal(await readFile(session, 'utf8'), contents);
});

test('the CLI rejects the retired --repositories flag', async () => {
  const { code, errors } = await runCli(process.cwd(), ['--serve', '--no-open', '--repositories', 'boards.json']);
  assert.equal(code, 1);
  assert.match(errors, /unknown flag: --repositories/);
});

test('edits reach only the event stream for their board', async (t) => {
  const dir = await writeRepo(t);
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  await checkout(first, 'Alpha');
  await writeFile(join(first, 'scratchboard.json'), JSON.stringify({ title: 'Alpha', tickets: 'tickets/**/*.md', format: 'yaml-frontmatter', idPattern: '^(\\d+)-', lanes: [{ name: 'Todo', match: { path: 'tickets/todo/**' } }], alphaOnlyWarning: true }));
  await mkdir(join(second, '.scratch', 'todo'), { recursive: true });
  execFileSync('git', ['init', '-q', second]);
  for (let id = 1; id <= 3; id++) {
    await writeFile(join(second, '.scratch', 'todo', `${id}-item.md`), `---\ntitle: Beta ${id}\n---\n# Beta ${id}\n`);
  }
  for (const [root, base, title] of [[first, 'tickets', 'Alpha effort'], [second, '.scratch', 'Beta effort']]) {
    await mkdir(join(root, base, 'effort', 'issues'), { recursive: true });
    await writeFile(join(root, base, 'effort', 'map.md'), `# ${title}\n`);
    await writeFile(join(root, base, 'effort', 'issues', '01-decision.md'), `# ${title} decision\n`);
  }
  const session = join(dir, 'live.json');
  await writeSession(session, [first, second]);
  const { base } = await launch(t, process.cwd(), ['--config', session]);
  const alphaPage = await (await fetch(new URL('/boards/0', base))).text();
  const betaPage = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(alphaPage, /Alpha effort decision/);
  assert.doesNotMatch(alphaPage, /Beta effort decision/);
  assert.match(betaPage, /Beta effort decision/);
  assert.doesNotMatch(betaPage, /Alpha effort decision/);
  async function stream(path) {
    return new Promise((resolve, reject) => {
      const request = get(new URL(path, base), response => {
        let buffer = '';
        const events = [];
        response.setEncoding('utf8');
        response.on('data', chunk => {
          buffer += chunk;
          const frames = buffer.split('\n\n');
          buffer = frames.pop();
          for (const frame of frames) {
            if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
          }
        });
        t.after(() => request.destroy());
        resolve(events);
      });
      request.on('error', reject);
    });
  }
  const alpha = await stream('/boards/0/events');
  const beta = await stream('/boards/1/events');
  async function waitForEvent(events) {
    const deadline = Date.now() + 8000;
    while (!events.length && Date.now() < deadline) await new Promise(resolve => { setTimeout(resolve, 50); });
    assert.ok(events.length, 'expected a live update');
  }
  await writeFile(join(first, 'tickets', 'todo', '1-one.md'), '---\ntitle: Alpha changed\n---\n# Alpha changed\n');
  await waitForEvent(alpha);
  await new Promise(resolve => { setTimeout(resolve, 1200); });
  assert.equal(beta.length, 0, 'editing Alpha must not notify Beta');
  assert.ok(alpha.at(-1).groups.some(group => group.title === 'Alpha effort'));
  assert.ok(alpha.at(-1).groups.every(group => group.title !== 'Beta effort'));
  assert.ok(alpha.at(-1).tickets.some(ticket => ticket.title === 'Alpha changed'));
  assert.ok(alpha.at(-1).tickets.every(ticket => !ticket.title.startsWith('Beta')));
  assert.ok(alpha.at(-1).tickets.some(ticket => ticket.id === '1'));
  assert.ok(alpha.at(-1).warnings.some(warning => warning.reason.includes('alphaOnlyWarning')));
  await writeFile(join(second, '.scratch', 'todo', '1-item.md'), '---\ntitle: Beta changed\n---\n# Beta changed\n');
  const alphaCount = alpha.length;
  await waitForEvent(beta);
  await new Promise(resolve => { setTimeout(resolve, 1200); });
  assert.equal(alpha.length, alphaCount, 'editing Beta must not notify Alpha');
  assert.ok(beta.at(-1).groups.some(group => group.title === 'Beta effort'));
  assert.ok(beta.at(-1).groups.every(group => group.title !== 'Alpha effort'));
  assert.ok(beta.at(-1).tickets.some(ticket => ticket.title === 'Beta changed'));
  assert.ok(beta.at(-1).tickets.every(ticket => !ticket.title.startsWith('Alpha')));
  assert.ok(beta.at(-1).tickets.some(ticket => ticket.id === '1'));
  assert.ok(beta.at(-1).warnings.every(warning => !warning.reason.includes('alphaOnlyWarning')));
});

test('unavailable roots remain visible while the first healthy board opens', async (t) => {
  const dir = await writeRepo(t);
  const healthy = join(dir, 'healthy');
  await checkout(healthy, 'Healthy');
  await writeFile(join(dir, 'not-a-directory'), 'A board root must be a directory.');
  const session = join(dir, 'live.json');
  await writeSession(session, ['missing', 'not-a-directory', 'healthy']);
  const { base } = await launch(t, process.cwd(), ['--config', session]);
  const page = await (await fetch(base)).text();
  assert.match(page, /Healthy ticket/);
  assert.ok(page.indexOf('missing') < page.indexOf('not-a-directory'));
  assert.ok(page.indexOf('not-a-directory') < page.indexOf('Healthy'));
  assert.match(page, /path is not a directory/);
  assert.match(page, /directory not found/);
  assert.equal((await fetch(new URL('/boards/0', base))).status, 404);
  assert.equal((await fetch(new URL('/boards/1', base))).status, 404);
});


test('switcher distinguishes duplicate titles and uses the directory name as fallback', async (t) => {
  const dir = await writeRepo(t);
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  const fallback = join(dir, 'fallback-name');
  await checkout(first, 'Shared');
  await checkout(second, 'Shared');
  await checkout(fallback, 'Temporary');
  const config = JSON.parse(await readFile(join(fallback, 'scratchboard.json'), 'utf8'));
  delete config.title;
  await writeFile(join(fallback, 'scratchboard.json'), JSON.stringify(config));
  const session = join(dir, 'live.json');
  await writeSession(session, [first, second, fallback]);
  const { base } = await launch(t, process.cwd(), ['--config', session]);
  const page = await (await fetch(base)).text();
  assert.ok(page.includes(`>Shared <small>${first}</small></a>`));
  assert.ok(page.includes(`>Shared <small>${second}</small></a>`));
  assert.ok(page.includes(`>fallback-name <small>${fallback}</small></a>`));
});

test('all unavailable boards report each path and reason', async (t) => {
  const dir = await writeRepo(t, { 'not-a-directory': 'A board root must be a directory.' });
  const session = join(dir, 'live.json');
  await writeSession(session, ['missing', 'not-a-directory']);
  const { code, errors } = await runCli(dir, ['--serve', '--no-open', '--config', 'live.json']);
  assert.equal(code, 1);
  assert.match(errors, /no available boards/);
  assert.ok(errors.includes(`${join(dir, 'missing')}: directory not found`));
  assert.ok(errors.includes(`${join(dir, 'not-a-directory')}: path is not a directory`));
});

test('startup warnings include the affected checkout path', async (t) => {
  const dir = await writeRepo(t);
  const root = join(dir, 'board');
  await checkout(root, 'Warnings');
  const configPath = join(root, 'scratchboard.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.unknownSetting = true;
  await writeFile(configPath, JSON.stringify(config));
  const session = join(dir, 'live.json');
  await writeSession(session, [root]);
  const server = await launch(t, dir, ['--config', 'live.json']);
  const deadline = Date.now() + 5000;
  while (!server.errors.includes('unknownSetting') && Date.now() < deadline) {
    await new Promise(resolve => { setTimeout(resolve, 20); });
  }
  assert.ok(server.errors.includes(root));
  assert.ok(server.errors.includes('unknownSetting'));
});

async function assertChildUpdate(t, base, nested) {
  const response = await fetch(new URL('/boards/0/events', base));
  const reader = response.body.getReader();
  const nestedResponse = await fetch(new URL('/boards/1/events', base));
  const nestedReader = nestedResponse.body.getReader();
  t.after(() => reader.cancel());
  t.after(() => nestedReader.cancel());
  await reader.read();
  await nestedReader.read();
  await writeFile(join(nested, 'tickets', 'todo', '1-one.md'), '---\ntitle: Changed nested ticket\n---\n# Changed nested ticket\n');
  const event = reader.read();
  async function readNestedEvent() {
    let frame = '';
    while (!frame.includes('\n\n')) {
      const { value, done } = await nestedReader.read();
      if (done) throw new Error('nested event stream closed');
      frame += new TextDecoder().decode(value);
    }
    return frame;
  }
  let timeout;
  const nestedEvent = await Promise.race([
    readNestedEvent(),
    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('nested board did not receive an update')), 8000); }),
  ]).finally(() => clearTimeout(timeout));
  assert.match(nestedEvent, /Changed nested ticket/);
  const result = await Promise.race([event.then(() => 'event'), new Promise(resolve => { setTimeout(() => resolve('quiet'), 1500); })]);
  assert.equal(result, 'quiet');
}

test('a checkout subdirectory keeps its scan and notifications independent of its parent', async (t) => {
  const dir = await writeRepo(t);
  const parent = join(dir, 'parent');
  const nested = join(parent, `nested-${'x'.repeat(160)}`);
  await checkout(parent, 'Parent $$ board');
  await writeBoard(nested, 'Nested');
  const configPath = join(parent, 'scratchboard.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tickets = '**/*.md';
  await writeFile(configPath, JSON.stringify(config));
  const session = join(dir, 'live.json');
  await writeSession(session, [parent, nested]);
  const { base } = await launch(t, process.cwd(), ['--config', session]);
  const page = await (await fetch(base)).text();
  assert.ok(page.includes('>Parent $$ board <small>'));
  assert.ok(page.indexOf('<div class="frame"><nav aria-label="Live boards"') !== -1);
  assert.match(page, /<nav[^>]*max-height: 30vh[^>]*overflow-y: auto/);
  assert.match(page, /<a[^>]*max-width: 100%[^>]*overflow-wrap: anywhere/);
  assert.ok(page.includes(nested));
  assert.match(page, /Parent \$\$ board ticket/);
  assert.doesNotMatch(page, /Nested ticket/);
  const nestedPage = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(nestedPage, /Nested ticket/);
  await assertChildUpdate(t, base, nested);
});

test('a ticket glob through a directory alias keeps a listed child independent', async (t) => {
  const dir = await writeRepo(t);
  const parent = join(dir, 'parent');
  const nested = join(parent, 'nested');
  await writeBoard(parent, 'Parent');
  await writeBoard(nested, 'Nested');
  await symlink('nested', join(parent, 'alias'), 'dir');
  const configPath = join(parent, 'scratchboard.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tickets = 'alias/tickets/**/*.md';
  await writeFile(configPath, JSON.stringify(config));
  const standalone = JSON.parse(execFileSync(process.execPath, [cli, '--scan', '--config', configPath], { encoding: 'utf8' }));
  assert.deepEqual(standalone.tickets.map(ticket => ticket.title), ['Nested ticket']);

  const session = join(dir, 'live.json');
  await writeSession(session, [parent, nested]);
  const { base } = await launch(t, dir, ['--config', session]);
  const parentPage = await (await fetch(base)).text();
  assert.doesNotMatch(parentPage, /Nested ticket/);
  const nestedPage = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(nestedPage, /Nested ticket/);
  await assertChildUpdate(t, base, nested);
});

test('a context map leaves documents and warnings for a listed child to that board', async (t) => {
  const parent = await writeRepo(t);
  const nested = join(parent, 'nested');
  await writeBoard(parent, 'Parent');
  await writeBoard(nested, 'Nested');
  await symlink('nested', join(parent, 'alias'), 'dir');
  await writeFile(join(nested, 'CONTEXT.md'), '# Nested context heading\n');
  await writeFile(join(parent, 'CONTEXT-MAP.md'), '# Context map\n\n## Contexts\n\n- [Nested board](nested/CONTEXT.md)\n- [Via alias](alias/CONTEXT.md)\n- [Missing through alias](alias/missing/CONTEXT.md)\n');
  const session = join(parent, 'live.json');
  await writeSession(session, [parent, nested]);
  const { base } = await launch(t, parent, ['--config', session]);
  const parentPayload = await loadPayload(base, '/boards/0');
  assert.deepEqual(parentPayload.groups, []);
  assert.ok(parentPayload.warnings.every(warning => !warning.reason.includes('resolves to nothing')));
  const childPayload = await loadPayload(base, '/boards/1');
  assert.deepEqual(childPayload.groups.map(group => group.title), ['Nested context heading']);
});

test('autodetection excludes a listed child of a plain directory', async (t) => {
  const dir = await writeRepo(t);
  const parent = join(dir, 'parent');
  const nested = join(parent, 'nested');
  for (const [root, tracker, count, label] of [[parent, 'tracker', 3, 'Parent'], [nested, '.scratch', 6, 'Child']]) {
    await mkdir(join(root, tracker, 'todo'), { recursive: true });
    for (let id = 1; id <= count; id++) {
      await writeFile(join(root, tracker, 'todo', `${id}-item.md`), `---\ntitle: ${label} ${id}\n---\n# ${label} ${id}\n`);
    }
  }
  const session = join(dir, 'live.json');
  await writeSession(session, [parent, nested]);
  const { base } = await launch(t, process.cwd(), ['--config', session]);
  const parentPage = await (await fetch(new URL('/boards/0', base))).text();
  const nestedPage = await (await fetch(new URL('/boards/1', base))).text();
  for (let id = 1; id <= 3; id++) assert.ok(parentPage.includes(`Parent ${id}`));
  for (let id = 1; id <= 6; id++) assert.ok(nestedPage.includes(`Child ${id}`));
  assert.doesNotMatch(parentPage, /Child [1-6]/);
  assert.doesNotMatch(nestedPage, /Parent [1-3]/);
});


test('a board beside its session config uses autodetection', async (t) => {
  const root = await writeRepo(t, {
    '.scratch/todo/1-one.md': '---\ntitle: Detected one\n---\n# Detected one\n',
    '.scratch/todo/2-two.md': '---\ntitle: Detected two\n---\n# Detected two\n',
    '.scratch/todo/3-three.md': '---\ntitle: Detected three\n---\n# Detected three\n',
  });
  execFileSync('git', ['init', '-q', root]);
  await writeSession(join(root, 'scratchboard.json'), ['.']);
  const { base, errors } = await launch(t, join(root, '.scratch'));
  assert.doesNotMatch(errors, /unknown.*boards/);
  const page = await (await fetch(base)).text();
  assert.match(page, /Detected one/);
  assert.match(page, /Detected two/);
  assert.match(page, /Detected three/);
});

test('full and partial inline settings customize each live board independently', async (t) => {
  const dir = await writeRepo(t);
  const partial = join(dir, 'partial');
  const full = join(dir, 'full');
  await checkout(partial, 'Standalone');
  await checkout(full, 'Other standalone');
  await mkdir(join(partial, '.scratch', 'active'), { recursive: true });
  await mkdir(join(partial, 'tracker'), { recursive: true });
  for (let id = 1; id <= 3; id++) {
    await writeFile(join(partial, '.scratch', 'active', `${id}-decoy.md`), `---\ntitle: Decoy ${id}\n---\n# Decoy ${id}\n`);
    await writeFile(join(partial, 'tracker', `${id}-item.md`), `# Inline ticket ${id}\n\nStatus: active\n`);
  }
  await mkdir(join(full, 'tasks'), { recursive: true });
  await writeFile(join(full, 'tasks', '1-custom.md'), 'Custom parser ticket\n');
  await writeFile(join(full, 'reader.mjs'), `
    export function parse(path, text) {
      return { title: text.trim(), fields: { severity: 'high' } };
    }
  `);
  const session = join(dir, 'live.json');
  const contents = JSON.stringify({ sessionFuture: { enabled: true }, boards: [
    { root: 'partial', entryFuture: { enabled: true }, config: {
      title: 'Inline board',
      tickets: 'tracker/**/*.md',
      format: 'unrecognized',
      inlineOnlyWarning: true,
    } },
    { root: 'full', config: {
      title: 'Parser board',
      tickets: 'tasks/**/*.md',
      parser: './reader.mjs',
      idPattern: '^(\\d+)-',
      lanes: [{ name: 'Custom lane', match: { path: 'tasks/**' } }],
      facets: ['severity'],
    } },
  ] });
  await writeFile(session, contents);

  const { base, errors } = await launch(t, process.cwd(), ['--config', session]);
  const detected = await loadPayload(base, '/');
  assert.equal(detected.title, 'Inline board');
  assert.equal(detected.format, 'key-value-block');
  assert.deepEqual(detected.lanes.map(lane => lane.name), ['All']);
  assert.deepEqual(detected.tickets.map(({ id, title }) => [id, title]).sort(), [
    ['1', 'Inline ticket 1'], ['2', 'Inline ticket 2'], ['3', 'Inline ticket 3'],
  ]);
  assert.ok(errors.includes(partial));
  assert.match(errors, /unknown key "sessionFuture"/);
  assert.ok(detected.warnings.some(warning => warning.path === 'boards[0]' && warning.reason.includes('unknown key "entryFuture"')));
  assert.ok(detected.warnings.every(warning => !warning.reason.includes('sessionFuture')));
  assert.equal(await readFile(session, 'utf8'), contents);
  assert.ok(detected.warnings.some(warning => warning.reason.includes('unknown format "unrecognized"')));
  assert.ok(detected.warnings.some(warning => warning.reason.includes('unknown key "inlineOnlyWarning"')));

  const customized = await loadPayload(base, '/boards/1');
  assert.equal(customized.title, 'Parser board');
  assert.equal(customized.format, 'parser:./reader.mjs');
  assert.deepEqual(customized.lanes.map(lane => lane.name), ['Custom lane']);
  assert.deepEqual(customized.facetConfig, [{ field: 'severity' }]);
  assert.deepEqual(customized.tickets.map(({ id, path, title }) => [id, path, title]), [
    ['1', 'tasks/1-custom.md', 'Custom parser ticket'],
  ]);
  assert.ok(customized.warnings.every(warning => !/entryFuture|inlineOnlyWarning|sessionFuture/.test(warning.reason)));
});

test('a listed root ignores its own scratchboard.json, including for a root-only entry', async (t) => {
  const dir = await writeRepo(t);
  const rootOnly = join(dir, 'root-only');
  const partial = join(dir, 'partial');
  for (const root of [rootOnly, partial]) {
    await mkdir(join(root, '.scratch', 'todo'), { recursive: true });
    for (let id = 1; id <= 3; id++) {
      await writeFile(join(root, '.scratch', 'todo', `${id}-one.md`), `---\ntitle: Detected ${id}\n---\n# Detected ${id}\n`);
    }
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'elsewhere'), { recursive: true });
    await writeFile(join(root, 'elsewhere', '1-other.md'), '---\ntitle: Local config ticket\n---\n# Local config ticket\n');
    await writeFile(join(root, 'scratchboard.json'), JSON.stringify({ title: 'Local title', tickets: 'elsewhere/**/*.md', format: 'yaml-frontmatter', lanes: [{ name: 'Local lane', match: { path: 'elsewhere/**' } }] }));
  }
  const session = join(dir, 'live.json');
  await writeFile(session, JSON.stringify({ boards: [
    { root: 'root-only' },
    { root: 'partial', config: { title: 'Inline title' } },
  ] }));
  const { base } = await launch(t, process.cwd(), ['--config', session]);

  for (const [route, title] of [['/', 'root-only'], ['/boards/1', 'Inline title']]) {
    const payload = await loadPayload(base, route);
    assert.equal(payload.title, title);
    assert.ok(payload.lanes.every(lane => lane.name !== 'Local lane'));
    assert.deepEqual(payload.tickets.map(ticket => ticket.title).sort(), ['Detected 1', 'Detected 2', 'Detected 3'], route);
  }
});
