import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourcePath = fileURLToPath(new URL('../inputs.json', import.meta.url));
const serverPath = fileURLToPath(new URL('../tools/device-station.mjs', import.meta.url));
const input = JSON.parse(await readFile(sourcePath, 'utf-8'));
const stream = "positions";

test('来件能表达现场的对照关系', () => {
  assert.ok(input.canopies.some(x=>input.canopies.some(y=>x.id!==y.id&&x.rail===y.rail))); assert.ok(input.meteo.some(x=>!x.usable&&input.meteo.some(y=>y.usable&&y.covers[0]===x.covers[0]&&x.peak!==y.peak)));
  assert.ok(input.positions.some(x=>x.kind==='stroke'&&input.railGeometry.some(y=>y.exchange.length&&x.span[0]<=y.exchange[0]&&x.span[1]>=y.exchange[1])));
});

test('设备独立启动，按同一偏移重取时保持原报文', { timeout: 8000 }, async t => {
  const child = spawn(process.execPath, [serverPath, sourcePath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exit;
  });
  const output = createInterface({ input: child.stdout });
  const { port } = JSON.parse((await Promise.race([
    once(output, 'line').then(([line]) => line),
    exit.then(() => { throw new Error('替身启动失败'); }),
  ])));
  const root = 'http://127.0.0.1:' + port;
  const endpoint = '/events?stream=' + encodeURIComponent(stream);
  const get = async (after, limit) => {
    const response = await fetch(root + endpoint + '&after=' + after + '&limit=' + limit,
      { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    return response.json();
  };

  const page = await get(0, 1);
  assert.deepEqual(page.items, [{ offset: 0, event: input[stream][0] }]);
  assert.equal(page.complete, false);
  assert.deepEqual(await get(0, 1), page);
  const tail = await get(page.next, 1000);
  assert.deepEqual(tail.items.map(item => item.event), input[stream].slice(1));
  assert.equal(tail.next, input[stream].length);
  assert.equal(tail.complete, true);

  const packet = { id: 'wire-12', data: { station: 'demo' } };
  const wireLog = once(output, 'line');
  const submitted = await fetch(root + '/commands', {
    method: 'POST',
    body: JSON.stringify(packet),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(submitted.status, 202);
  assert.deepEqual(await submitted.json(), { kind: 'received', id: packet.id });
  assert.deepEqual(JSON.parse((await wireLog)[0]), { wire: packet });

  const outOfRange = await fetch(root + endpoint + '&after=100000', { signal: AbortSignal.timeout(3000) });
  assert.equal(outOfRange.status, 400);
  await outOfRange.arrayBuffer();
});

