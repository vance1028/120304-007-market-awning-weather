import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  SiteDomain, assessWeather, assessSectorAt, crossesExchange,
} from '../src/domain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const input = JSON.parse(await readFile(join(here, '..', 'inputs.json'), 'utf-8'));

function freshDomain() {
  const domain = new SiteDomain(input);
  domain.registerEventStore('positions', input.positions);
  domain.registerEventStore('walkthrough', input.walkthrough);
  domain.registerEventStore('meteo', input.meteo);
  domain.registerEventStore('desk', input.desk);
  domain.registerEventStore('indoor', []);
  return domain;
}

test('风况可信度：挡风主传感器的不可信低读数被排除，采用另一处可信阵风', () => {
  const w = assessWeather(input.meteo, input.guide);
  assert.equal(w.at, 9);
  assert.equal(w.sectors.front.status, 'exceed');
  assert.equal(w.sectors.front.representative, 15);
  assert.deepEqual(w.sectors.front.sources, ['wx2']);
  assert.deepEqual(w.sectors.front.used, ['wx2']);
  assert.ok(w.sectors.front.excluded.some(e => e.id === 'wx1' && e.usable === false));
  assert.equal(w.sectors.rear.status, 'safe');
  assert.equal(w.sectors.rear.representative, 3);
});

test('限界是严格大于：峰值等于 limit 仍为 safe', () => {
  const events = [{ id: 'wx', covers: ['front'], peak: 10, usable: true, at: 1 }];
  assert.equal(assessSectorAt(events, 'front', 10).status, 'safe');
  events[0].peak = 10.01;
  assert.equal(assessSectorAt(events, 'front', 10).status, 'exceed');
});

test('某段缺数据：区域独立取最新批次，front 缺测不连累 rear', () => {
  const events = [
    { id: 'wx3', covers: ['rear'], peak: 4, usable: true, at: 30 },
    { id: 'wx2', covers: ['front'], peak: null, usable: true, at: 34, gap: true },
    { id: 'wx1', covers: ['front'], peak: 8, usable: false, at: 34 },
  ];
  const w = assessWeather(events, input.guide);
  assert.equal(w.sectors.front.status, 'unknown');
  assert.equal(w.sectors.front.segmentAt, 34);
  assert.equal(w.sectors.rear.status, 'safe');
  assert.equal(w.sectors.rear.representative, 4);
  assert.equal(w.sectors.rear.segmentAt, 30);
});

test('旧棚只认限位：ack-retract 不改位置，end-closed 才确认收回', () => {
  const d = freshDomain();
  d.handle('positions', input.positions[0]); // z1 ack-retract a@9
  assert.equal(d.canopies.get('a').position, null);
  d.handle('positions', input.positions[2]); // z3 end-closed a@12
  assert.equal(d.canopies.get('a').position, 'closed');
  assert.equal(d.canopies.get('a').heldSegment, 'closed-limit');
});

test('命令收讫(ack-deploy)不能让旧棚变成打开；end-open 才行', () => {
  const d = freshDomain();
  const action = d.issueAction({ actionId: 'act-t', unit: 'a', direction: 'deploy' });
  d.handle('positions', { id: 'e-ack', unit: 'a', kind: 'ack-deploy', actionId: action.actionId });
  assert.equal(d.canopies.get('a').position, null);
  assert.notEqual(action.status, 'complete');
  d.handle('positions', { id: 'e-open', unit: 'a', kind: 'end-open', actionId: action.actionId, at: 1 });
  assert.equal(d.canopies.get('a').position, 'open');
  assert.equal(action.physical.eventId, 'e-open');
});

test('新棚无关联的 stroke 只登记行程能力；关联动作的 stroke 才证明到位分段', () => {
  const d = freshDomain();
  d.handle('positions', input.positions[1]); // z2 stroke [40,62] 无 actionId
  assert.deepEqual(d.canopies.get('b').travelSpan, [40, 62]);
  assert.equal(d.canopies.get('b').position, null);

  const action = d.issueAction({ actionId: 'act-b', unit: 'b', direction: 'deploy', segment: [60, 62] });
  d.handle('positions', { id: 's1', unit: 'b', kind: 'stroke', span: [60, 62], actionId: 'act-b', phase: 'deployed' });
  assert.equal(d.canopies.get('b').position, 'open');
  assert.deepEqual(d.canopies.get('b').heldSegment, [60, 62]);
  assert.equal(action.physical.eventId, 's1');
});

test('共轨交换区：b 的外侧分段 [60,62] 不侵入 [45,60]，而 [45,62] 侵入', () => {
  assert.equal(crossesExchange([60, 62], [45, 60]), false); // 边界相接
  assert.equal(crossesExchange([45, 62], [45, 60]), true);
  const d = freshDomain();
  d.handle('positions', input.positions[1]); // 建立 b 的行程能力
  d.handle('meteo', { id: 'w', covers: ['front'], peak: 7, usable: true, at: 20 });
  d.handle('meteo', { id: 'w3', covers: ['rear'], peak: 2, usable: true, at: 20 });
  const cb = { id: 'cb' };
  const plan = d.planOutdoor('b', cb);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.segment, [60, 62]);
  assert.equal(plan.staged, true);
});

test('在营棚位被保护：ca 占 a 后，递补 ce 分配 a 得到 canopy-held 并排队', () => {
  const d = freshDomain();
  // 安全风况 + a 的打开限位 + ca 营业记录 -> ca 提交
  d.handle('meteo', { id: 'w20f', covers: ['front'], peak: 7, usable: true, at: 20 });
  d.handle('meteo', { id: 'w20r', covers: ['rear'], peak: 2, usable: true, at: 20 });
  d.handle('positions', { id: 'p-a', unit: 'a', kind: 'end-open', at: 21 });
  d.handle('desk', input.desk[0]); // ca operating cover a canMove false
  const ca = d.reservations.get('ca');
  assert.equal(ca.status, 'operating');
  assert.equal(ca.placement.canopyId, 'a');

  d.handle('desk', { id: 'ce', kind: 'request', stall: 'c24', cover: 'a', canMove: true });
  const ce = d.reservations.get('ce');
  assert.equal(ce.status, 'queued');
  assert.equal(ce.blockedBy.heldBy, 'ca');
  assert.equal(ce.placement, null);
});

test('三方面依据：cb 需实物回执 + 商户确认才提交；缺一时保持 action-pending', () => {
  const d = freshDomain();
  d.handle('meteo', { id: 'wf', covers: ['front'], peak: 7, usable: true, at: 20 });
  d.handle('meteo', { id: 'wr', covers: ['rear'], peak: 2, usable: true, at: 20 });
  d.handle('positions', input.positions[1]); // b 行程能力
  d.handle('desk', input.desk[1]); // cb request b
  let cb = d.reservations.get('cb');
  assert.equal(cb.status, 'action-pending');
  assert.ok(cb.plan.actionId);
  // 只有命令、没有回执、没有商户确认
  assert.equal(cb.bases ?? cb.pendingBases.localAction.ok, false);

  d.handle('positions', { id: 'p-b', unit: 'b', kind: 'stroke', span: [60, 62], actionId: cb.plan.actionId, phase: 'deployed' });
  cb = d.reservations.get('cb');
  assert.equal(cb.status, 'action-pending'); // 商户未确认
  assert.equal(cb.pendingBases.merchant.ok, false);

  d.handle('desk', { id: 'conf', kind: 'move-confirmed', requestId: 'cb', by: 'm1' });
  cb = d.reservations.get('cb');
  assert.equal(cb.status, 'operating');
  assert.deepEqual(cb.placement.segment, [60, 62]);
  assert.ok(cb.bases.localAction.ok && cb.bases.merchant.ok && cb.bases.venue.ok);
});

test('室内容量以实际 admit 为准：2 单元满员后第三个请求 venue 失败', () => {
  const d = freshDomain();
  d.guide.indoor.capacity = 2;
  d.handle('desk', input.desk[2]); // cc pending-indoors units1
  d.handle('indoor', { id: 'a1', kind: 'admit', requestId: 'cc', units: 1, at: 1 });
  assert.equal(d.indoorOccupancy(), 1);
  assert.equal(d.reservations.get('cc').status, 'indoor-admitted');

  d.handle('desk', { id: 'cb2', kind: 'request', stall: 'c25', canMove: true });
  d.handle('desk', { id: 'cb2-ok', kind: 'move-confirmed', requestId: 'cb2', by: 'm2' });
  d.handle('indoor', { id: 'a2', kind: 'admit', requestId: 'cb2', units: 1, at: 2 });
  assert.equal(d.indoorOccupancy(), 2);
  assert.equal(d.reservations.get('cb2').status, 'indoor-admitted');

  d.handle('desk', { id: 'cx', kind: 'request', stall: 'c99', canMove: true });
  const cx = d.reservations.get('cx');
  // 无 cover -> 直接室内方案；容量不足，依据不齐，不能提交
  assert.equal(cx.status, 'indoor-pending');
  assert.equal(cx.pendingBases.venue.ok, false);
});

test('巡查确认严格按单位+原动作匹配；错配/未知动作被隔离，且只解除看到的装置', () => {
  const d = freshDomain();
  d.handle('positions', { id: 'p-a-open', unit: 'a', kind: 'end-open', at: 1 });
  const actA = d.issueAction({ actionId: 'act-retract-a', unit: 'a', direction: 'retract' });
  const actB = d.issueAction({ actionId: 'act-retract-b', unit: 'b', direction: 'retract' });
  d.canopies.get('a').motionActionId = actA.actionId;
  d.canopies.get('b').motionActionId = actB.actionId;

  // 断链期间针对 a 的匹配确认
  d.handle('walkthrough', { id: 'w3', kind: 'stopped', unit: 'a', actionId: 'act-retract-a', seenBy: 'g7', at: 33 });
  assert.equal(d.actions.get('act-retract-a').patrolReceipts.length, 1);
  assert.equal(d.canopies.get('a').motionActionId, null); // 只解除 a
  assert.equal(d.canopies.get('b').motionActionId, 'act-retract-b'); // b 的锁仍在
  assert.equal(d.canopies.get('a').position, 'unknown'); // 无控制器物理回执 -> 位置不臆断

  // 看到 b 却挂 a 的动作 -> 拒绝
  d.handle('walkthrough', { id: 'w4', kind: 'parked', unit: 'b', actionId: 'act-retract-a', seenBy: 'g7', at: 34 });
  assert.ok(d.rejectedReceipts.some(x => x.event.id === 'w4' && /unit-mismatch/.test(x.reason)));
  assert.equal(d.actions.get('act-retract-a').patrolReceipts.length, 1); // 没有被错误追加
  assert.equal(d.canopies.get('b').motionActionId, 'act-retract-b');

  // 未知 actionId -> 隔离
  d.handle('walkthrough', { id: 'wX', kind: 'parked', unit: 'b', actionId: 'act-ghost', at: 35 });
  assert.ok(d.rejectedReceipts.some(x => x.event.id === 'wX' && /unmatched-action/.test(x.reason)));
});

test('链路丢失不清空承接；恢复后状态仍在', () => {
  const d = freshDomain();
  d.handle('meteo', { id: 'wf', covers: ['front'], peak: 7, usable: true, at: 20 });
  d.handle('meteo', { id: 'wr', covers: ['rear'], peak: 2, usable: true, at: 20 });
  d.handle('positions', { id: 'p-c', unit: 'c', kind: 'end-open', at: 21 });
  d.handle('desk', { id: 'cd', kind: 'request', stall: 'c27', cover: 'c', canMove: true });
  d.handle('positions', { id: 'p-c2', unit: 'c', kind: 'end-open', actionId: d.reservations.get('cd').plan.actionId, at: 22 });
  d.handle('desk', { id: 'ok', kind: 'move-confirmed', requestId: 'cd' });
  assert.equal(d.reservations.get('cd').status, 'operating');

  d.setFeedLink('positions', false, 'fetch failed');
  const downCp = d.checkpoints.at(-1);
  assert.equal(downCp.name, 'controller-link-down');
  assert.ok(downCp.placements.some(p => p.requestId === 'cd' && p.placement.canopyId === 'c'));
  assert.equal(d.reservations.get('cd').status, 'operating'); // 未被清空

  d.setFeedLink('positions', true, '轮询恢复');
  assert.equal(d.feedLinks.positions.up, true);
});

test('风暴触发收回只针对可信超限区域中已真实打开的棚；rear 安全的 c 不被收回', () => {
  const d = freshDomain();
  // 开场安全风况 + 行程能力
  d.handle('meteo', { id: 'f0', covers: ['front'], peak: 7, usable: true, at: 20 });
  d.handle('meteo', { id: 'r0', covers: ['rear'], peak: 2, usable: true, at: 20 });
  d.handle('positions', input.positions[1]); // z2 b 行程 [40,62]
  // 营业意图先入账：ca->a(在营)、cb->b(请求)、cd->c(请求)
  d.handle('desk', input.desk[0]);
  d.handle('desk', input.desk[1]);
  d.handle('desk', { id: 'cd', kind: 'request', stall: 'c27', cover: 'c', canMove: true });
  // 实物到位证据
  d.handle('positions', { id: 'p-a', unit: 'a', kind: 'end-open', at: 21 });
  d.handle('positions', { id: 'p-b', unit: 'b', kind: 'stroke', span: [60, 62], actionId: d.reservations.get('cb').plan.actionId, phase: 'deployed', at: 22 });
  d.handle('positions', { id: 'p-c', unit: 'c', kind: 'end-open', actionId: d.reservations.get('cd').plan.actionId, at: 22 });
  d.handle('desk', { id: 'okcd', kind: 'move-confirmed', requestId: 'cd' });
  assert.equal(d.reservations.get('cd').status, 'operating');
  assert.equal(d.canopies.get('a').position, 'open');
  assert.equal(d.canopies.get('b').position, 'open');
  assert.equal(d.canopies.get('c').position, 'open');

  // 新风暴：front 16 超限（不可信 wx1 低报），rear 4 安全（三条同批次整体对账）
  d.apply('meteo', { id: 'wx1s', covers: ['front'], peak: 5, usable: false, at: 30 });
  d.apply('meteo', { id: 'wx2s', covers: ['front'], peak: 16, usable: true, at: 30 });
  d.apply('meteo', { id: 'wx3s', covers: ['rear'], peak: 4, usable: true, at: 30 });
  d.reconcile();

  const retractUnits = [...d.actions.values()].filter(a => a.direction === 'retract').map(a => a.unit).sort();
  assert.deepEqual(retractUnits, ['a', 'b']);
  assert.ok(![...d.actions.values()].some(a => a.unit === 'c' && a.direction === 'retract'));
  assert.deepEqual(d.operableCanopies().map(c => c.id), ['c']);
});
