import { test } from './context.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

async function checkout(root, title) {
  await mkdir(join(root, 'tickets', 'todo'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'tickets', 'todo', '1-one.md'), `---\ntitle: ${title} ticket\n---\n# ${title} ticket\n`);
  await writeFile(join(root, 'scratchboard.json'), JSON.stringify({ title, tickets: 'tickets/**/*.md', format: 'yaml-frontmatter', lanes: [{name:'Todo', match:{path:'tickets/todo/**'}}] }));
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
