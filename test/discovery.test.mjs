import { SETTINGS, run, test, tracker, writeRepo } from './context.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bakeToFile } from '../src/bake.mjs';

const three = (prefix, title) => Object.fromEntries([1, 2, 3].map(n => [
  `${prefix}tickets/todo/${n}-t.md`, `---\ntitle: ${title} ${n}\n---\n# ${title} ${n}\n`,
]));
const group = (out) => titles(out).sort();
const expected = (title) => [1, 2, 3].map(n => `${title} ${n}`);

const titles = (out) => JSON.parse(out).tickets.map(one => one.title);
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('an explicit --config from another directory wins over the starting directory', async (t) => {
  const dir = await writeRepo(t, {
    ...tracker('a/', 'A'),
    ...tracker('b/', 'B'),
    'a/scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Chosen' }),
    'b/scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Local' }),
  });
  const { code, out, errors } = run(join(dir, 'b'), ['--scan', '--config', '../a/scratchboard.json']);
  assert.equal(code, 0, errors);
  assert.deepEqual(titles(out), ['A ticket']);
});

test('the starting directory config is found, and a conflicting parent config is ignored', async (t) => {
  const dir = await writeRepo(t, {
    ...tracker('child/', 'Child'),
    'scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Parent', tickets: 'nothing/**/*.md' }),
    'child/scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Child board' }),
  });
  const { code, out, errors } = run(join(dir, 'child'), ['--scan']);
  assert.equal(code, 0, errors);
  assert.equal(JSON.parse(out).title, 'Child board');
});

test('a parent config is ignored when the starting directory has none', async (t) => {
  const dir = await writeRepo(t, {
    ...three('child/', 'Child'),
    'scratchboard.json': JSON.stringify({ ...SETTINGS, title: 'Parent', tickets: 'nothing/**/*.md' }),
  }, { dirs: ['child/.git'] });
  const { code, out, errors } = run(join(dir, 'child'), ['--scan']);
  assert.equal(code, 0, errors);
  const payload = JSON.parse(out);
  assert.notEqual(payload.title, 'Parent');
  assert.deepEqual(group(out), expected('Child'));
});

test('zero-config detection still finds a parent Git root and a plain directory', async (t) => {
  const dir = await writeRepo(t, {
    ...three('', 'Rooted'),
    'plain/.scratch/todo/1-p.md': '---\ntitle: Plain\n---\n# Plain\n',
  }, { dirs: ['.git', 'tickets/todo/deep'] });
  assert.deepEqual(group(run(join(dir, 'tickets', 'todo', 'deep'), ['--scan']).out), expected('Rooted'));
  const plain = await writeRepo(t, { '.scratch/todo/1-p.md': '---\ntitle: Plain\n---\n# Plain\n' });
  assert.deepEqual(titles(run(plain, ['--scan']).out), ['Plain']);
});

test('init in a plain directory writes a one-board array without a root', async (t) => {
  const dir = await writeRepo(t, three('', 'Plain'));
  const result = run(dir, ['init', '--yes']);
  assert.equal(result.code, 0, result.errors);
  const saved = await read(join(dir, 'scratchboard.json'));
  assert.deepEqual(Object.keys(saved), ['boards']);
  assert.equal(saved.boards.length, 1);
  assert.equal(saved.boards[0].root, undefined);
  assert.equal(saved.boards[0].config.tickets, 'tickets/todo/**/*.md');
  assert.deepEqual(group(run(dir, ['--scan']).out), expected('Plain'));
});

test('init in a subdirectory saves there with a relative root and never touches the parent config', async (t) => {
  const parentConfig = JSON.stringify({ ...SETTINGS, title: 'Parent' });
  const dir = await writeRepo(t, {
    ...three('', 'Original'),
    'scratchboard.json': parentConfig,
    'sub/deeper/.keep': '',
  }, { dirs: ['.git'] });
  const start = join(dir, 'sub', 'deeper');
  const result = run(start, ['init', '--yes']);
  assert.equal(result.code, 0, result.errors);
  assert.equal(await readFile(join(dir, 'scratchboard.json'), 'utf8'), parentConfig);
  const saved = await read(join(start, 'scratchboard.json'));
  assert.equal(saved.boards[0].root, '../..');
  const relaunch = run(start, ['--scan']);
  assert.equal(relaunch.code, 0, relaunch.errors);
  assert.deepEqual(group(relaunch.out), expected('Original'));
});

test('the first-run save writes the same one-board array in the starting directory', async (t) => {
  const dir = await writeRepo(t, {
    ...three('', 'First'),
    'sub/.keep': '',
  }, { dirs: ['.git'] });
  const start = join(dir, 'sub');
  const first = run(start, ['--scan']);
  assert.equal(first.code, 0, first.errors);
  const out = join(dir, 'board.html');
  const { resolveBoard } = await import('../src/board.mjs');
  const previous = process.cwd();
  process.chdir(start);
  let resolved;
  try { resolved = await resolveBoard({}); } finally { process.chdir(previous); }
  const { scan } = await import('../src/scan.mjs');
  const payload = await scan({ root: resolved.root, config: resolved.config, warnings: [], version: 'x' });
  await bakeToFile({
    payload, options: { out, open: false }, report: resolved.report, root: resolved.root,
    configPath: resolved.configPath, startDir: resolved.startDir, print: () => {}, prompt: async () => 'y',
  });
  const saved = await read(join(start, 'scratchboard.json'));
  assert.equal(saved.boards[0].root, '..');
  assert.equal(saved.boards[0].config.tickets, 'tickets/todo/**/*.md');
  assert.deepEqual(group(run(start, ['--scan']).out), expected('First'));
});

test('init keeps a flat config flat, with its unknown settings', async (t) => {
  const flat = { ...SETTINGS, title: 'Kept', futureKey: { later: true } };
  const dir = await writeRepo(t, { ...three('', 'Flat'), 'scratchboard.json': JSON.stringify(flat) });
  const result = run(dir, ['init', '--yes']);
  assert.equal(result.code, 0, result.errors);
  const saved = await read(join(dir, 'scratchboard.json'));
  assert.equal(saved.boards, undefined);
  assert.equal(saved.title, 'Kept');
  assert.deepEqual(saved.futureKey, { later: true });
});

test('init updates a one-entry array in place, keeping its root and unknown settings', async (t) => {
  const dir = await writeRepo(t, {
    ...three('tracker/', 'Listed'),
    'conf/.keep': '',
    'conf/scratchboard.json': JSON.stringify({
      topLevel: 1,
      boards: [{ root: '../tracker', entryKey: 'x', config: { title: 'Kept', futureKey: [1] } }],
    }),
  });
  const result = run(join(dir, 'conf'), ['init', '--yes']);
  assert.equal(result.code, 0, result.errors);
  const saved = await read(join(dir, 'conf', 'scratchboard.json'));
  assert.equal(saved.topLevel, 1);
  assert.equal(saved.boards.length, 1);
  assert.equal(saved.boards[0].root, '../tracker');
  assert.equal(saved.boards[0].entryKey, 'x');
  assert.equal(saved.boards[0].config.title, 'Kept');
  assert.deepEqual(saved.boards[0].config.futureKey, [1]);
  assert.equal(saved.boards[0].config.tickets, 'tickets/todo/**/*.md');
  assert.deepEqual(group(run(join(dir, 'conf'), ['--scan']).out), expected('Listed'));
});

test('init rejects a multi-board file before writing anything', async (t) => {
  const contents = JSON.stringify({ boards: [{ root: 'a' }, { root: 'b' }] });
  const dir = await writeRepo(t, { ...tracker('a/', 'A'), ...tracker('b/', 'B'), 'scratchboard.json': contents });
  const result = run(dir, ['init', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.errors, /2 boards/);
  assert.equal(await readFile(join(dir, 'scratchboard.json'), 'utf8'), contents);
});

test('a config that appears during the first-run prompt is left untouched with a clear message', async (t) => {
  const dir = await writeRepo(t, three('', 'Race'), { dirs: ['.git'] });
  const { resolveBoard } = await import('../src/board.mjs');
  const { scan } = await import('../src/scan.mjs');
  const previous = process.cwd();
  process.chdir(dir);
  let resolved;
  try { resolved = await resolveBoard({}); } finally { process.chdir(previous); }
  const payload = await scan({ root: resolved.root, config: resolved.config, warnings: [], version: 'x' });
  const lines = [];
  const theirs = JSON.stringify({ ...SETTINGS, title: 'Theirs' });
  await bakeToFile({
    payload, options: { out: join(dir, 'board.html'), open: false }, report: resolved.report,
    root: resolved.root, configPath: null, startDir: dir, print: text => lines.push(text),
    prompt: async () => { await writeFile(join(dir, 'scratchboard.json'), theirs); return 'y'; },
  });
  assert.equal(await readFile(join(dir, 'scratchboard.json'), 'utf8'), theirs);
  assert.match(lines.join(''), /scratchboard\.json already exists/);
});
