import { SETTINGS, cli, run, test, tracker, writeRepo } from './context.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const titles = (payload) => payload.tickets.map(one => one.title);

async function launch(t, cwd, args) {
  const child = spawn(process.execPath, [cli, '--serve', '--no-open', ...args], { cwd });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  return new Promise((resolve, reject) => {
    closed.then(() => reject(new Error(`server exited: ${errors}`)));
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (match) resolve(match[0]);
    });
  });
}

async function livePayload(base) {
  const page = await (await fetch(base)).text();
  const data = page.match(/<script type="application\/json" id="payload">([^<]+)<\/script>/);
  assert.ok(data, 'missing board payload');
  return JSON.parse(data[1]);
}

for (const [name, entry, layout] of [
  ['an omitted root', {}, ''],
  ['an explicit dot', { root: '.' }, ''],
  ['a relative root elsewhere', { root: '../tracker' }, null],
]) {
  test(`a one-board array with ${name} scans its config directory or named root`, async (t) => {
    const dir = await writeRepo(t, {
      ...(layout === null ? tracker('tracker/', 'Elsewhere') : tracker('', 'Beside')),
      ...(layout === null ? { 'conf/.keep': '' } : {}),
    });
    const configDir = layout === null ? join(dir, 'conf') : dir;
    await writeFile(join(configDir, 'scratchboard.json'),
      JSON.stringify({ boards: [{ ...entry, config: { ...SETTINGS, title: 'Inline' } }] }));
    const { code, out, errors } = run(configDir, ['--scan']);
    assert.equal(code, 0, errors);
    const payload = JSON.parse(out);
    assert.deepEqual(titles(payload), [layout === null ? 'Elsewhere ticket' : 'Beside ticket']);
    assert.equal(payload.title, 'Inline');
  });
}

test('a one-board array accepts an absolute root', async (t) => {
  const tracked = await writeRepo(t, tracker('', 'Absolute'));
  const dir = await writeRepo(t);
  await writeFile(join(dir, 'scratchboard.json'),
    JSON.stringify({ boards: [{ root: tracked, config: SETTINGS }] }));
  const { code, out, errors } = run(dir, ['--scan']);
  assert.equal(code, 0, errors);
  assert.deepEqual(titles(JSON.parse(out)), ['Absolute ticket']);
});

test('scan, export, and live view of a one-board array agree on the board', async (t) => {
  const dir = await writeRepo(t, tracker('', 'Same'));
  await writeFile(join(dir, 'scratchboard.json'),
    JSON.stringify({ boards: [{ config: { ...SETTINGS, title: 'Shared' } }] }));

  const scanned = run(dir, ['--scan']);
  assert.equal(scanned.code, 0, scanned.errors);
  const payload = JSON.parse(scanned.out);

  const exported = run(dir, ['--no-open', '--out', join(dir, 'board.html')]);
  assert.equal(exported.code, 0, exported.errors);
  const html = await readFile(join(dir, 'board.html'), 'utf8');
  assert.match(html, /Same ticket/);
  assert.match(html, /Shared/);

  const base = await launch(t, dir, []);
  const live = await livePayload(base);
  assert.deepEqual(titles(live), titles(payload));
  assert.equal(live.title, payload.title);
  assert.doesNotMatch(await (await fetch(base)).text(), /href="\/boards\//, 'no switcher for one board');
});

test('serving a one-board array gives the plain single-board view and event stream', async (t) => {
  const dir = await writeRepo(t, tracker('', 'Plain'));
  await writeFile(join(dir, 'scratchboard.json'), JSON.stringify({ boards: [{ config: SETTINGS }] }));
  const base = await launch(t, dir, []);
  assert.doesNotMatch(await (await fetch(base)).text(), /Live boards|\/boards\//);
  assert.equal((await fetch(new URL('/boards/0', base))).status, 404);
  assert.equal((await fetch(new URL('/boards/0/events', base))).status, 404);
  const events = await fetch(new URL('/events', base));
  assert.equal(events.status, 200);
  assert.match(events.headers.get('content-type'), /text\/event-stream/);
  await events.body.cancel();
});

test('a root-only one-board entry uses detection for scan', async (t) => {
  const dir = await writeRepo(t, {
    '.scratch/todo/1-one.md': '---\ntitle: Detected\n---\n# Detected\n',
  });
  await writeFile(join(dir, 'scratchboard.json'), JSON.stringify({ boards: [{}] }));
  const { code, out, errors } = run(dir, ['--scan']);
  assert.equal(code, 0, errors);
  assert.deepEqual(titles(JSON.parse(out)), ['Detected']);
});

test('a one-board array ignores the board root\'s own flat config', async (t) => {
  const dir = await writeRepo(t, {
    ...tracker('tracker/', 'Listed'),
    'tracker/scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Local' }),
    'scratchboard.json': JSON.stringify({ boards: [{ root: 'tracker', config: { ...SETTINGS, title: 'Selected' } }] }),
  });
  const { code, out, errors } = run(dir, ['--scan']);
  assert.equal(code, 0, errors);
  assert.equal(JSON.parse(out).title, 'Selected');
});

test('a flat one-board config still serves, scans, and exports', async (t) => {
  const dir = await writeRepo(t, {
    ...tracker('', 'Flat'),
    'scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Flat board' }),
  });
  assert.deepEqual(titles(JSON.parse(run(dir, ['--scan']).out)), ['Flat ticket']);
  assert.equal(run(dir, ['--no-open', '--out', join(dir, 'b.html')]).code, 0);
  assert.match(await readFile(join(dir, 'b.html'), 'utf8'), /Flat ticket/);
  assert.deepEqual(titles(await livePayload(await launch(t, dir, []))), ['Flat ticket']);
});

test('scan and export reject a multi-board array and point to --serve', async (t) => {
  const dir = await writeRepo(t, {
    ...tracker('a/', 'A'),
    ...tracker('b/', 'B'),
  });
  const config = join(dir, 'scratchboard.json');
  const contents = JSON.stringify({ boards: [{ root: 'a', config: SETTINGS }, { root: 'b', config: SETTINGS }] });
  await writeFile(config, contents);
  for (const args of [['--scan'], ['--no-open'], ['--out', 'board.html'], ['--serve', '--scan']]) {
    const { code, out, errors } = run(dir, args);
    assert.equal(code, 1, args.join(' '));
    assert.equal(out, '');
    assert.match(errors, /2 boards/);
    assert.match(errors, /--serve/);
    assert.ok(errors.includes(config));
  }
});

test('a one-board array whose root is missing fails with the path', async (t) => {
  const dir = await writeRepo(t);
  await writeFile(join(dir, 'scratchboard.json'), JSON.stringify({ boards: [{ root: 'gone' }] }));
  for (const args of [['--scan'], ['--serve', '--no-open']]) {
    const { code, errors } = run(dir, args);
    assert.equal(code, 1, args.join(' '));
    assert.match(errors, /directory not found/);
    assert.ok(errors.includes(join(dir, 'gone')));
  }
});

test('a multi-board array requires an explicit root on every entry', async (t) => {
  const dir = await writeRepo(t, tracker('a/', 'A'));
  await writeFile(join(dir, 'scratchboard.json'),
    JSON.stringify({ boards: [{ root: 'a', config: SETTINGS }, { config: SETTINGS }] }));
  const { code, errors } = run(dir, ['--serve', '--no-open']);
  assert.equal(code, 1);
  assert.match(errors, /boards\[1\]\.root must be a non-empty string/);
});
