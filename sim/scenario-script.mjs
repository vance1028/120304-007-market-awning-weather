// 新一场展会的合成联调脚本（“新风雨来件” + 控制器/巡查岗回执）。
// 所有时间为基础毫秒；scenario-station 按 --scale 等比压缩（自动化测试用）。
// 约束数值（限风 10、室内容量 2、交换区 [45,60]、b 行程 [40,62]）全部来自 inputs.json。
//
// 现场对照（严格按 inputs.json 的 desk/canopies）：
//   ca(c23, 已营业, canMove=false) -> 旧棚 a（r1/front/限位）：不可迁移的大陈列，位置受保护
//   cb(c25, 请求,   canMove=true)  -> 新棚 b（r1/front/行程）：可分段摆出或转室内
//   cc(c31, pending-indoors, 1)    -> 室内避雨点（容量 2，以实际 admit 为准）
//   cd(c27, 新请求, cover=c)       -> r2/rear 旧棚 c：无关轨道，风暴中仍可营业
//   ce(c24, 递补,   cover=a, 后期) -> 想接 ca 所在的 a 位：必须被暂缓，不得抢占
export const ACTION_IDS = {
  deployB: 'act-deploy-b-cb',
  deployC: 'act-deploy-c-cd',
  retractA: 'act-retract-a-30', // 风暴时段 at=30 由营业办理按同一规则生成
  retractB: 'act-retract-b-30',
};

// ---- 控制器终端（positions 流 + /commands）----
const controllerStreams = {
  positions: {
    initial: [],
    timed: [
      // ca 已在 a 下展示：新展会时段旧棚 a 的限位打开回执（系统只凭此核验承接）
      { at: 1800, event: { id: 'p-a-open-ca', unit: 'a', boot: 'old', at: 21, kind: 'end-open' } },
      { at: 16000, event: { id: 'p-a-link-back', unit: 'a', boot: 'old', at: 34, kind: 'link-restored' } },
    ],
    reactions: [
      {
        match: data => data.actionId === ACTION_IDS.deployB, after: 350,
        emit: () => [{ id: 'p-b-open-cb', unit: 'b', boot: 'b1', at: 22, kind: 'stroke', span: [60, 62], actionId: ACTION_IDS.deployB, phase: 'deployed' }],
      },
      {
        match: data => data.actionId === ACTION_IDS.deployC, after: 350,
        emit: () => [{ id: 'p-c-open-cd', unit: 'c', boot: 'old', at: 22, kind: 'end-open', actionId: ACTION_IDS.deployC }],
      },
      // a 的收回：旧设备在断链窗口内不产生控制器到位回执；由巡查 walk-3 匹配原动作。
      {
        match: data => data.actionId === ACTION_IDS.retractB, after: 300,
        emit: () => [{ id: 'p-b-retract-1', unit: 'b', boot: 'b1', at: 31, kind: 'stroke', span: [40, 42], actionId: ACTION_IDS.retractB, phase: 'retracted' }],
      },
    ],
    outage: { start: 9000, duration: 6000 }, // 控制器链路真实中断窗口（HTTP 连接被重置）
  },
};

// ---- 风速终端（meteo 流）----
const weatherStreams = {
  meteo: {
    initial: [],
    timed: [
      // 开场新时段：可信传感器 wx2=7 在限内；被邻楼挡风的 wx1 仍报低值但 usable=false
      { at: 1200, events: [
        { id: 'wx1', covers: ['front'], peak: 4, usable: false, at: 20 },
        { id: 'wx2', covers: ['front'], peak: 7, usable: true, at: 20 },
        { id: 'wx3', covers: ['rear'], peak: 2, usable: true, at: 20 },
      ] },
      // 新阵雨：front 可信阵风 16 超限（wx1 挡风低报 5 不可信）；rear 仍 4 安全
      { at: 7000, events: [
        { id: 'wx1', covers: ['front'], peak: 5, usable: false, at: 30 },
        { id: 'wx2', covers: ['front'], peak: 16, usable: true, at: 30 },
        { id: 'wx3', covers: ['rear'], peak: 4, usable: true, at: 30 },
      ] },
      // 某段缺数据：wx2 无读数，front 只剩不可信 wx1 -> 按可信范围保守处理
      { at: 11000, events: [
        { id: 'wx2', covers: ['front'], peak: null, usable: true, at: 34, gap: true },
        { id: 'wx1', covers: ['front'], peak: 8, usable: false, at: 34 },
      ] },
      // 恢复新风况：front 回到限内
      { at: 18000, events: [
        { id: 'wx1', covers: ['front'], peak: 6, usable: false, at: 45 },
        { id: 'wx2', covers: ['front'], peak: 6, usable: true, at: 45 },
        { id: 'wx3', covers: ['rear'], peak: 3, usable: true, at: 45 },
      ] },
    ],
  },
};

// ---- 巡查岗终端（walkthrough 流）----
const patrolStreams = {
  walkthrough: {
    initial: [],
    timed: [
      // 旧设备 a 断链期间，巡查岗确认 a 停稳；必须匹配原收回动作，且只解除 a
      { at: 10500, event: { id: 'walk-3', kind: 'stopped', unit: 'a', rail: 'r1', at: 33, actionId: ACTION_IDS.retractA, seenBy: 'guard-7', note: '控制器断链期间现场确认旧棚a实物停稳（a下为ca的大陈列）' } },
      // 同一巡查员看到的是 b，却挂 a 的动作 -> 单位不匹配，必须拒绝
      { at: 11500, event: { id: 'walk-4', kind: 'parked', unit: 'b', rail: 'r1', at: 33.5, actionId: ACTION_IDS.retractA, seenBy: 'guard-7', note: '所见装置为b' } },
      // 新风况之后的新巡查：确认 b 收回结束，匹配 b 的原收回动作
      { at: 19000, event: { id: 'walk-5', kind: 'retract-complete', unit: 'b', rail: 'r1', at: 46, actionId: ACTION_IDS.retractB, seenBy: 'guard-8', note: '新风况后巡查确认b收回结束' } },
    ],
  },
};

// ---- 营业办业务终端（desk 新来件 + indoor 实际 admit）----
const officeStreams = {
  desk: {
    initial: [],
    timed: [
      // 新展会引入 r2 无关轨道的商户 cd（c 棚），开场风况安全时完成预留
      { at: 1400, event: { id: 'cd', kind: 'request', stall: 'c27', cover: 'c', canMove: true, at: 20.5 } },
      { at: 3000, event: { id: 'desk-cd-ok', kind: 'move-confirmed', requestId: 'cd', by: 'merchant-c27', at: 22.5 } },
      // cb 确认接受 b 的分段摆出方案
      { at: 4500, event: { id: 'desk-cb-ok', kind: 'move-confirmed', requestId: 'cb', by: 'merchant-c25', at: 23 } },
      // 风暴后 cb 确认换到室内
      { at: 13500, event: { id: 'desk-cb-indoor-ok', kind: 'move-confirmed', requestId: 'cb', destination: 'indoor', by: 'merchant-c25', at: 35 } },
      // 递补商户 ce 后期想要 ca 实际所在的 a 位 -> 必须被暂缓排队
      { at: 16000, event: { id: 'ce', kind: 'request', stall: 'c24', cover: 'a', canMove: true, at: 37, note: '递补商户，希望承接a棚（ca现位）' } },
    ],
  },
  indoor: {
    initial: [],
    timed: [
      { at: 2600, event: { id: 'adm-cc', kind: 'admit', requestId: 'cc', stall: 'c31', units: 1, at: 21 } },
      { at: 15000, event: { id: 'adm-cb', kind: 'admit', requestId: 'cb', stall: 'c25', units: 1, at: 36 } },
    ],
  },
};

export const ROLES = {
  controller: { streams: controllerStreams, label: '控制器替身(positions)' },
  weather: { streams: weatherStreams, label: '风速终端(meteo)' },
  patrol: { streams: patrolStreams, label: '巡查岗(walkthrough)' },
  office: { streams: officeStreams, label: '营业办终端(desk/indoor)' },
};

/** 生成按 scale 压缩后的运行计划（深拷贝，避免多次启动互相污染）。 */
export function buildRole(role, scale = 1) {
  const def = ROLES[role];
  if (!def) throw new Error(`未知角色 ${role}`);
  const streams = {};
  for (const [name, spec] of Object.entries(def.streams)) {
    streams[name] = {
      initial: structuredClone(spec.initial ?? []),
      timed: (spec.timed ?? []).map(t => ({ at: Math.round(t.at * scale), event: t.event ? structuredClone(t.event) : null, events: t.events ? structuredClone(t.events) : null })),
      reactions: (spec.reactions ?? []).map(r => ({ match: r.match, after: Math.round(r.after * scale), emit: r.emit })),
      outage: spec.outage ? { start: Math.round(spec.outage.start * scale), duration: Math.round(spec.outage.duration * scale) } : null,
    };
  }
  return { role, label: def.label, streams, scale };
}
