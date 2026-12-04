// 对营业办理报告做“现场可经营结果”的独立核验；demo 编排与自动化测试共用。
import { crossesExchange } from '../src/domain.mjs';

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function findCheckpoint(report, name) {
  const list = (report.checkpoints ?? []).filter(c => c.name === name);
  return list.at(-1) ?? null;
}

function findCommit(report, id, phase) {
  const list = (report.checkpoints ?? []).filter(c => c.name === `commit-${id}` && (!phase || c.phase === phase));
  return list.at(-1) ?? findCheckpoint(report, `commit-${id}`);
}

export function verifyReport(report) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const r = id => (report.reservations ?? []).find(x => x.id === id) ?? null;
  const action = id => (report.actions ?? []).find(a => a.actionId === id) ?? null;
  const auditSeqOf = (id) => (report.audit ?? []).find(a => JSON.stringify(a).includes(id))?.seq ?? -1;

  // 1. 新风雨：可信度融合（挡风主传感器的低读数必须被排除）
  const storm = findCheckpoint(report, 'storm-assessed');
  add('风暴时段 front 判 exceed：采用可信 wx2=16/限10，排除 usable=false 的 wx1',
    storm?.weather?.front?.status === 'exceed' &&
    storm.weather.front.representative === 16 &&
    storm.weather.front.sources?.includes('wx2') &&
    !storm.weather.front.used?.includes('wx1'),
    JSON.stringify(storm?.weather?.front));
  add('风暴时段 rear 保持 safe（wx3=4），无关轨道 r2 不受影响',
    storm?.weather?.rear?.status === 'safe' && storm.weather.rear.representative === 4,
    JSON.stringify(storm?.weather?.rear));
  add('风暴当下“真实到达可用位置”的棚只有 c（r2/rear）',
    deepEqual(storm?.operableNow ?? [], ['c']), JSON.stringify(storm?.operableNow));

  // 2. 缺数据时段按可信范围保守处理（at=34 完整批次）
  const gap = (report.audit ?? []).filter(e => e.code === 'weather-assessed' && e.at === 34).at(-1);
  add('at=34 某段 front 无可信读数 -> unknown 并维持保守冻结',
    gap?.sectors?.front?.status === 'unknown', JSON.stringify(gap?.sectors?.front));

  // 3. 开场预留凭三方面依据提交，且与资料 desk 对照一致
  const caCommit = findCommit(report, 'ca', 'outdoor');
  const cbCommit = findCommit(report, 'cb', 'outdoor');
  const cdCommit = findCommit(report, 'cd', 'outdoor');
  const cc = r('cc');
  add('ca（c23 已营业/canMove=false）凭 p-a-open-ca 限位证据提交到旧棚 a',
    caCommit?.requestId === 'ca' && caCommit.placement?.canopyId === 'a' &&
    caCommit.bases?.localAction?.evidenceIds?.includes('p-a-open-ca') === true &&
    caCommit.bases.localAction.ok && caCommit.bases.merchant.ok && caCommit.bases.venue.ok,
    JSON.stringify(caCommit?.placement) + ' ' + JSON.stringify(caCommit?.bases?.localAction));
  add('cb 首次提交为棚 b 的分段方案且三依据齐备（之后因风暴转室内）',
    cbCommit?.requestId === 'cb' && cbCommit.placement?.canopyId === 'b' &&
    cbCommit.bases?.localAction?.evidenceIds?.includes('p-b-open-cb') === true &&
    cbCommit.bases.localAction.ok && cbCommit.bases.merchant.ok && cbCommit.bases.venue.ok,
    JSON.stringify(cbCommit?.placement));
  add('cd（c27）凭 p-c-open-cd 提交到 r2 棚 c，成为无关轨道的在营商户',
    cdCommit?.requestId === 'cd' && cdCommit.placement?.canopyId === 'c' &&
    cdCommit.bases?.localAction?.evidenceIds?.includes('p-c-open-cd') === true &&
    cdCommit.bases.localAction.ok && cdCommit.bases.merchant.ok && cdCommit.bases.venue.ok,
    JSON.stringify(cdCommit?.placement));
  add('cc（c31 pending-indoors）凭实际 admit 提交室内点，三依据齐备',
    cc?.status === 'indoor-admitted' && cc.bases?.localAction?.evidenceIds?.includes('adm-cc') === true &&
    cc.bases.localAction.ok && cc.bases.merchant.ok && cc.bases.venue.ok,
    `status=${cc?.status}`);

  // 4. 证据先于承诺
  add('cb 提交 seq 不早于 b 到位回执 p-b-open-cb',
    cbCommit && auditSeqOf('p-b-open-cb') >= 0 && cbCommit.seq >= auditSeqOf('p-b-open-cb'),
    `commitSeq=${cbCommit?.seq} evidenceSeq=${auditSeqOf('p-b-open-cb')}`);
  add('cd 提交 seq 不早于 c 到位回执 p-c-open-cd',
    cdCommit && auditSeqOf('p-c-open-cd') >= 0 && cdCommit.seq >= auditSeqOf('p-c-open-cd'),
    `commitSeq=${cdCommit?.seq} evidenceSeq=${auditSeqOf('p-c-open-cd')}`);

  // 5. 共轨交换区保留 + 分段摆出
  add('cb 室外分段 [60,62] 不正侵入 r1 交换区 [45,60]（边界相接允许）',
    deepEqual(cbCommit?.placement?.segment, [60, 62]) && crossesExchange(cbCommit.placement.segment, [45, 60]) === false,
    JSON.stringify(cbCommit?.placement?.segment));

  // 6. 在营大陈列 ca/a 的位置全程受保护；r2/c 从未被收回
  const ca = r('ca');
  add('ca 最终为 deferred（大陈列不可中途换场，只可暂缓），归属仍是 a@open-limit',
    ca?.status === 'deferred' && ca.placement?.canopyId === 'a' && ca.placement?.segment === 'open-limit' &&
    ca.lastHeld?.canopyId === 'a',
    JSON.stringify({ status: ca?.status, placement: ca?.placement, lastHeld: ca?.lastHeld }));
  add('从未对 r2/c 下发收回命令——局部受限时邻一条无关轨道继续营业',
    !(report.actions ?? []).some(a => a.unit === 'c' && a.direction === 'retract'),
    (report.actions ?? []).filter(a => a.unit === 'c').map(a => `${a.actionId}:${a.direction}`).join(','));
  add('系统未对 ca 的棚 a 擅自下发展开命令（在营核验只消费实物回执）',
    !(report.actions ?? []).some(a => a.unit === 'a' && a.direction === 'deploy'),
    (report.actions ?? []).filter(a => a.unit === 'a').map(a => `${a.actionId}:${a.direction}`).join(','));

  // 7. 断链韧性
  const down = findCheckpoint(report, 'controller-link-down');
  const downPlacements = down?.placements ?? [];
  add('控制器断链检查点保留全部承接（≥4：ca->a、cb->b[60,62]、cd->c、cc->室内），未把轨道全部空出',
    down && downPlacements.length >= 4 &&
    downPlacements.some(p => p.requestId === 'ca' && p.placement?.canopyId === 'a') &&
    downPlacements.some(p => p.requestId === 'cb' && p.placement?.canopyId === 'b' && deepEqual(p.placement?.segment, [60, 62])) &&
    downPlacements.some(p => p.requestId === 'cd' && p.placement?.canopyId === 'c'),
    `placements=${downPlacements.map(p => `${p.requestId}:${p.placement?.canopyId ?? p.lastHeld?.canopyId}@${JSON.stringify(p.placement?.segment ?? p.lastHeld?.segment)}`).join(' | ')}`);
  add('控制器链路最终恢复为 up', report.feedLinks?.positions?.up === true, JSON.stringify(report.feedLinks?.positions));

  // 8. 巡查回执单位作用域 + 原动作匹配 + 错配拒绝
  const w3 = (report.patrolMatches ?? []).find(p => p.eventId === 'walk-3');
  const w5 = (report.patrolMatches ?? []).find(p => p.eventId === 'walk-5');
  add('walk-3（断链期间）匹配原动作 act-retract-a-30 且单位仅为 a',
    w3?.actionId === 'act-retract-a-30' && w3.unit === 'a' && w3.seenBy === 'guard-7', JSON.stringify(w3));
  add('walk-5（新风况后）匹配 b 的原收回动作 act-retract-b-30',
    w5?.actionId === 'act-retract-b-30' && w5.unit === 'b', JSON.stringify(w5));
  const w4Reject = (report.rejectedReceipts ?? []).find(x => x.event?.id === 'walk-4');
  add('walk-4 因“看到 b 却挂 a 动作”单位不匹配被隔离拒绝，不解除任何装置',
    w4Reject && /unit-mismatch/.test(w4Reject.reason), w4Reject?.reason);
  const actA = action('act-retract-a-30');
  const actB = action('act-retract-b-30');
  add('a 的收回以断链期间巡查 walk-3 为匹配旁证（无控制器物理回执），动作台账闭合且 a 位置记未知',
    actA?.patrolReceipts?.some(p => p.eventId === 'walk-3') && !actA.physical &&
    ['patrol-confirmed', 'complete'].includes(actA.status) &&
    report.canopies?.find(c => c.id === 'a')?.position === 'unknown',
    JSON.stringify({ status: actA?.status, physical: actA?.physical, aPos: report.canopies?.find(c => c.id === 'a')?.position }));
  add('b 的收回同时有行程回执 p-b-retract-1 与新巡查 walk-5，动作 complete',
    actB?.physical?.eventId === 'p-b-retract-1' && actB?.patrolReceipts?.some(p => p.eventId === 'walk-5') && actB.status === 'complete',
    JSON.stringify({ status: actB?.status, physical: actB?.physical?.eventId, patrol: actB?.patrolReceipts?.map(p => p.eventId) }));

  // 9. 室内容量以实际 admit 为准；递补 ce 不得抢占 ca 的 a 位
  add('室内实际 admit 为 cc(c31,1)+cb(c25,1)=2，等于物业表容量 2',
    report.indoor?.capacity === 2 && report.indoor?.occupancy === 2 &&
    (report.indoor.admits ?? []).map(a => `${a.requestId}:${a.units}`).sort().join(',') === 'cb:1,cc:1',
    JSON.stringify(report.indoor));
  const cbFinal = r('cb');
  add('cb 最终凭 desk-cb-indoor-ok + adm-cb 提交室内（三依据齐备）',
    cbFinal?.status === 'indoor-admitted' && cbFinal.bases?.localAction?.evidenceIds?.includes('adm-cb') &&
    cbFinal.confirmations?.some(c => c.destination === 'indoor'), JSON.stringify({ status: cbFinal?.status }));
  const ce = r('ce');
  add('递补商户 ce（c24 指定 a）被暂缓排队：无 placement，blockedBy.heldBy=ca，未抢占 a 实际位置',
    ce?.status === 'queued' && !ce.placement && ce.blockedBy?.heldBy === 'ca',
    JSON.stringify({ status: ce?.status, blockedBy: ce?.blockedBy }));

  // 10. 安全恢复：新风况 + 新巡查收回结束 + 全部收回动作闭合
  const recR1 = report.recovery?.r1;
  add('r1 安全恢复就绪（新风况 at=45 全 safe、收回动作闭合、新风况后新巡查确认）',
    recR1?.ready === true && recR1.allSafeWeather === true && recR1.allRetractActionsDone === true && recR1.newPatrolRetractEnd === true,
    JSON.stringify(recR1));
  add('r2 无收回动作，故不出现在恢复台账（持续可经营）', !report.recovery?.r2, Object.keys(report.recovery ?? {}).join(','));

  // 11. 命令确经协议下发并获 202 收讫
  for (const id of ['act-deploy-b-cb', 'act-deploy-c-cd', 'act-retract-a-30', 'act-retract-b-30']) {
    add(`命令 ${id} 已通过 POST /commands 下发并记录 wire 收讫 id`, Boolean(action(id)?.wireId), action(id)?.wireId ?? '缺失');
  }

  // 12. 最终快照：真实可经营棚只有 c（a 仅巡查旁证记未知，b 已收回）
  add('报告最终 operableNow 仅 c —— 新风雨下局部可经营结论',
    deepEqual((report.operableNow ?? []).map(c => c.id).sort(), ['c']), JSON.stringify(report.operableNow));

  const ok = checks.every(c => c.ok);
  return { ok, checks, passed: checks.filter(c => c.ok).length, total: checks.length };
}

export function formatVerification(result) {
  const lines = [];
  for (const c of result.checks) lines.push(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  -> ${c.detail}`}`);
  lines.push(`\n核验结果：${result.passed}/${result.total} 通过 —— ${result.ok ? '局部可经营结论成立' : '存在未满足约束'}`);
  return lines.join('\n');
}
