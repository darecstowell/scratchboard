import { test } from './context.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { get } from 'node:http';

async function checkout(root, title) {
  await mkdir(join(root, 'tickets', 'todo'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'tickets', 'todo', '1-one.md'), `---\ntitle: ${title} ticket\n---\n# ${title} ticket\n`);
  await writeFile(join(root, 'scratchboard.json'), JSON.stringify({ title, tickets: 'tickets/**/*.md', format: 'yaml-frontmatter', idPattern: '^(\\d+)-', lanes: [{name:'Todo', match:{path:'tickets/todo/**'}}] }));
}

test('one live server switches between ordered checkout boards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-multi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  await checkout(first, 'Alpha');
  await checkout(second, 'Beta');
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify(['first', second]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list], { cwd: process.cwd() });
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const page = await (await fetch(base)).text();
  assert.match(page, /Alpha ticket/);
  assert.doesNotMatch(page, /Beta ticket/);
  assert.ok(page.indexOf('Alpha') < page.indexOf('Beta'));
  const other = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(other, /Beta ticket/);
  assert.doesNotMatch(other, /Alpha ticket/);
});

test('a malformed repository list reports a launch error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-invalid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const list = join(dir, 'boards.json');
  await writeFile(list, '{invalid');
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(error, /cannot read repository list/);
  assert.ok(error.includes(list));
});


test('edits reach only the event stream for their checkout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-streams-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify([first, second]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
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

test('unavailable checkouts remain visible while the first healthy board opens', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-unavailable-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const healthy = join(dir, 'healthy');
  await checkout(healthy, 'Healthy');
  await mkdir(join(healthy, 'nested'));
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify(['missing', 'healthy/nested', 'healthy']));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error(`server exited: ${errors}`); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const page = await (await fetch(base)).text();
  assert.match(page, /Healthy ticket/);
  assert.ok(page.indexOf('missing') < page.indexOf('nested'));
  assert.ok(page.indexOf('nested') < page.indexOf('Healthy'));
  assert.match(page, /path is not a checkout root/);
  assert.match(page, /checkout not found/);
  assert.equal((await fetch(new URL('/boards/0', base))).status, 404);
});


test('switcher distinguishes duplicate titles and uses the checkout name as fallback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-titles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = join(dir, 'first');
  const second = join(dir, 'second');
  const fallback = join(dir, 'fallback-name');
  await checkout(first, 'Shared');
  await checkout(second, 'Shared');
  await checkout(fallback, 'Temporary');
  const config = JSON.parse(await readFile(join(fallback, 'scratchboard.json'), 'utf8'));
  delete config.title;
  await writeFile(join(fallback, 'scratchboard.json'), JSON.stringify(config));
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify([first, second, fallback]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const page = await (await fetch(base)).text();
  assert.ok(page.includes(`>Shared <small>${first}</small></a>`));
  assert.ok(page.includes(`>Shared <small>${second}</small></a>`));
  assert.ok(page.includes(`>fallback-name <small>${fallback}</small></a>`));
});

test('all unavailable checkouts report each path and reason', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-none-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify(['missing-one', 'missing-two']));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.ok(errors.includes(join(dir, 'missing-one')));
  assert.ok(errors.includes(join(dir, 'missing-two')));
  assert.match(errors, /checkout not found/);
});

test('startup warnings include the affected checkout path', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-warning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'board');
  await checkout(root, 'Warnings');
  const configPath = join(root, 'scratchboard.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.unknownSetting = true;
  await writeFile(configPath, JSON.stringify(config));
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify([root]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const deadline = Date.now() + 5000;
  while (!errors.includes('unknownSetting') && child.exitCode === null && Date.now() < deadline) {
    await new Promise(resolve => { setTimeout(resolve, 20); });
  }
  assert.ok(errors.includes(root));
  assert.ok(errors.includes('unknownSetting'));
});

test('nested Git checkouts keep scans and live notifications independent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-nested-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, 'parent');
  const nested = join(parent, `nested-${'x'.repeat(160)}`);
  await checkout(parent, 'Parent $$ board');
  await checkout(nested, 'Nested');
  const configPath = join(parent, 'scratchboard.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tickets = '**/*.md';
  await writeFile(configPath, JSON.stringify(config));
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify([parent, nested]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error(`server exited: ${errors}`); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const page = await (await fetch(base)).text();
  assert.ok(page.includes('>Parent $$ board <small>'));
  assert.ok(page.indexOf('<div class="frame"><nav aria-label="Repository boards"') !== -1);
  assert.match(page, /<nav[^>]*max-height: 30vh[^>]*overflow-y: auto/);
  assert.match(page, /<a[^>]*max-width: 100%[^>]*overflow-wrap: anywhere/);
  assert.ok(page.includes(nested));
  assert.match(page, /Parent \$\$ board ticket/);
  assert.doesNotMatch(page, /Nested ticket/);
  const nestedPage = await (await fetch(new URL('/boards/1', base))).text();
  assert.match(nestedPage, /Nested ticket/);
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
});

test('autodetection respects nested checkout boundaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-nested-detect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, 'parent');
  const nested = join(parent, 'nested');
  for (const [root, tracker, count, label] of [[parent, 'tracker', 3, 'Parent'], [nested, '.scratch', 6, 'Child']]) {
    await mkdir(join(root, tracker, 'todo'), { recursive: true });
    execFileSync('git', ['init', '-q', root]);
    for (let id = 1; id <= count; id++) {
      await writeFile(join(root, tracker, 'todo', `${id}-item.md`), `---\ntitle: ${label} ${id}\n---\n# ${label} ${id}\n`);
    }
  }
  const list = join(dir, 'boards.json');
  await writeFile(list, JSON.stringify([parent, nested]));
  const child = spawn(process.execPath, ['bin/cli.mjs', '--serve', '--no-open', '--repositories', list]);
  t.after(() => child.kill());
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  while (!/http:\/\/127\.0\.0\.1:\d+\//.test(output)) {
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error(`server exited: ${errors}`); })]);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const parentPage = await (await fetch(new URL('/boards/0', base))).text();
  const nestedPage = await (await fetch(new URL('/boards/1', base))).text();
  for (let id = 1; id <= 3; id++) assert.ok(parentPage.includes(`Parent ${id}`));
  for (let id = 1; id <= 6; id++) assert.ok(nestedPage.includes(`Child ${id}`));
  assert.doesNotMatch(parentPage, /Child [1-6]/);
  assert.doesNotMatch(nestedPage, /Parent [1-3]/);
});
