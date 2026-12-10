import { test } from './context.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { get } from 'node:http';
import { rm } from 'node:fs/promises';

async function checkout(root, title) {
  await mkdir(join(root, 'tickets', 'todo'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'tickets', 'todo', '1-one.md'), `---\ntitle: ${title} ticket\n---\n# ${title} ticket\n`);
  await writeFile(join(root, 'scratchboard.json'), JSON.stringify({ title, tickets: 'tickets/**/*.md', format: 'yaml-frontmatter', idPattern: '^(\\d+)-', lanes: [{name:'Todo', match:{path:'tickets/todo/**'}}] }));
}

test('one live server switches between ordered checkout boards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-multi-'));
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

test('a malformed repository list reports a launch error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-invalid-'));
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
  await mkdir(join(second, 'tickets', 'todo'), { recursive: true });
  execFileSync('git', ['init', '-q', second]);
  for (let id = 1; id <= 3; id++) {
    await writeFile(join(second, 'tickets', 'todo', `${id}-item.md`), `---\ntitle: Beta ${id}\n---\n# Beta ${id}\n`);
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
    while (!events.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(events.length, 'expected a live update');
  }
  await writeFile(join(first, 'tickets', 'todo', '1-one.md'), '---\ntitle: Alpha changed\n---\n# Alpha changed\n');
  await waitForEvent(alpha);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(beta.length, 0, 'editing Alpha must not notify Beta');
  assert.ok(alpha.at(-1).tickets.some(ticket => ticket.title === 'Alpha changed'));
  assert.ok(alpha.at(-1).tickets.every(ticket => !ticket.title.startsWith('Beta')));
  assert.ok(alpha.at(-1).tickets.some(ticket => ticket.id === '1'));
  assert.ok(alpha.at(-1).warnings.some(warning => warning.reason.includes('alphaOnlyWarning')));
  await writeFile(join(second, 'tickets', 'todo', '1-item.md'), '---\ntitle: Beta changed\n---\n# Beta changed\n');
  const alphaCount = alpha.length;
  await waitForEvent(beta);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(alpha.length, alphaCount, 'editing Beta must not notify Alpha');
  assert.ok(beta.at(-1).tickets.some(ticket => ticket.title === 'Beta changed'));
  assert.ok(beta.at(-1).tickets.every(ticket => !ticket.title.startsWith('Alpha')));
  assert.ok(beta.at(-1).tickets.some(ticket => ticket.id === '1'));
  assert.ok(beta.at(-1).warnings.every(warning => !warning.reason.includes('alphaOnlyWarning')));
});

test('unavailable checkouts remain visible while the first healthy board opens', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scratchboard-unavailable-'));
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
