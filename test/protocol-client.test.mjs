import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { FeedClient, ProtocolError } from '../src/protocol.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const sourcePath = join(repoRoot, 'inputs.json');
const serverPath = join(repoRoot, 'tools', 'device-station.mjs');
const splitPath = join(repoRoot, 'tools', 'split-inputs.mjs');
const input = JSON.parse(await readFile(sourcePath, 'utf-8'));

async function startStation(file = sourcePath) {
  const child = spawn(process.execPath, [serverPath, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const rl = createInterface({ input: child.stdout });
  const exit = once(child, 'exit');
  const { port } = JSON.parse((await Promise.race([
    once(rl, 'line').then(([line]) => line),
    exit.then(() => { throw new Error('替身启动失败'); }),
  ])));
  return { child, rl, exit, client: new FeedClient(`http://127.0.0.1:${port}`) };
}

test('FeedClient 按偏移分页读取资料流，命令获得 202 同 id 收讫', { timeout: 8000 }, async t => {
  const station = await startStation();
  t.after(async () => { station.child.kill(); await station.exit; });

  const page = await station.client.getPage('walkthrough', 0, 1);
  assert.equal(page.items.length, 1);
  assert.deepEqual(page.items[0], { offset: 0, event: input.walkthrough[0] });
  assert.equal(page.next, 1);
  assert.equal(page.complete, false);

  const rest = await station.client.drain('walkthrough', page.next, 1);
  assert.deepEqual(rest.items.map(i => i.event), input.walkthrough.slice(1));
  assert.equal(rest.cursor, input.walkthrough.length);

  const wireLine = once(station.rl, 'line');
  const { wireId } = await station.client.postCommand({ actionId: 'test-act', unit: 'a' }, { wireId: 'wire-test-1' });
  assert.equal(wireId, 'wire-test-1');
  const logged = JSON.parse((await wireLine)[0]);
  assert.deepEqual(logged.wire, { id: 'wire-test-1', data: { actionId: 'test-act', unit: 'a' } });

  await assert.rejects(
    () => station.client.getPage('positions', 100000),
    error => error instanceof ProtocolError && error.status === 400,
  );
});

test('split-inputs 拆分后各终端文件可被资料替身按流读取', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'awning-split-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const split = spawn(process.execPath, [splitPath, sourcePath, dir], { stdio: 'inherit' });
  await once(split, 'exit');

  const patrolFile = join(dir, 'walkthrough.json');
  const patrolDoc = JSON.parse(await readFile(patrolFile, 'utf-8'));
  assert.ok(Array.isArray(patrolDoc.walkthrough) && patrolDoc.walkthrough.length === 2);

  const station = await startStation(patrolFile);
  t.after(async () => { station.child.kill(); await station.exit; });
  const page = await station.client.getPage('walkthrough', 0, 50);
  assert.equal(page.complete, true);
  assert.deepEqual(page.items.map(i => i.event.id), ['walk-1', 'walk-2']);
});
