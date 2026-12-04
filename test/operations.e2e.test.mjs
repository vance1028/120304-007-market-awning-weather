import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startDemo } from '../sim/run-demo.mjs';
import { formatVerification } from '../sim/verify.mjs';

// 真实多进程联调：4 个协议替身 + 营业办理 CLI 分别作为独立进程运行，
// 压缩时间线（x0.3）但保留全部协议往返、断链注入与命令-回执匹配。
test('本地分别运行控制器与营业办理：新风雨下来后仅 r2/c 局部可经营，全约束核验通过', { timeout: 120000 }, async t => {
  const workdir = await mkdtemp(join(tmpdir(), 'awning-e2e-'));
  let keep = false;
  t.after(async () => { if (!keep) await rm(workdir, { recursive: true, force: true }); });

  const result = await startDemo({ scale: 0.3, workdir, live: false });

  if (result.exit.code !== 0) {
    keep = true;
    console.log('CLI 退出异常:', result.exit, '\n', result.cliStderr);
    console.log(' transcript 尾部:\n', result.transcript.slice(-40).join('\n'));
  }
  assert.equal(result.exit.code, 0, `营业办理 CLI 应正常退出（workdir=${workdir}）`);

  if (!result.verification.ok) {
    keep = true;
    console.log(formatVerification(result.verification));
    console.log('报告保留在:', join(workdir, 'report.json'));
  }
  assert.ok(result.verification.ok, `核验应全部通过：\n${formatVerification(result.verification)}`);
  assert.equal(result.verification.total, 31);

  for (const w of result.wireProof) {
    assert.ok(w.logged, `控制器独立进程日志应包含命令 ${w.actionId}`);
  }

  const report = JSON.parse(await readFile(join(workdir, 'report.json'), 'utf-8'));
  assert.deepEqual(report.operableNow.map(c => c.id).sort(), ['c']);
  const ca = report.reservations.find(r => r.id === 'ca');
  assert.equal(ca.status, 'deferred');
  assert.equal(ca.placement.canopyId, 'a');
  const ce = report.reservations.find(r => r.id === 'ce');
  assert.equal(ce.status, 'queued');
  assert.equal(ce.blockedBy.heldBy, 'ca');
  assert.equal(report.indoor.occupancy, 2);
  assert.equal(report.recovery.r1.ready, true);
  assert.equal(report.recovery.r2, undefined);
});
