// 营业办理的核心域逻辑（纯 Node，无外部依赖）。
// 所有安全结论只来自实物证据：
//   - 旧棚(limits)：只有 end-open / end-closed 限位事件能确定端点；ack-* 只是控制收讫。
//   - 新棚(stroke)：带 actionId 关联的 stroke 行程报告才证明到达指定分段。
//   - 巡查岗(walkthrough)：确认只解除其 event.unit 这一个装置，且必须匹配原动作。
//   - 风况：只用物业核过(usable=true)的读数；同一时段无可信读数按未知/保守处理。
// 一批来件先整体 apply，再统一 reconcile，避免同一 at 批次被逐条评估成残缺风况。
import { randomUUID } from 'node:crypto';

export const EPS = 1e-9;

export function intervalsOverlapPositive(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) return false;
  return Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > EPS;
}

/** 候选分段是否侵入共用交换区（边界相接不算侵入）。 */
export function crossesExchange(segment, exchange) {
  if (!Array.isArray(exchange) || exchange.length !== 2 || exchange[0] === exchange[1]) return false;
  return intervalsOverlapPositive(segment, exchange);
}

/**
 * 评估某一时段(at 批次)某区域的代表性阵风。
 * 主传感器被邻楼挡风时 usable=false 的低读数不得代表现场；
 * 该时段没有任何可信读数 -> unknown，按资料 guide 的可信范围保守办。
 */
export function assessSectorAt(events, sector, limit) {
  const readings = events.filter(e => Array.isArray(e.covers) && e.covers.includes(sector));
  const credible = readings.filter(e => e.usable === true && Number.isFinite(e.peak));
  if (credible.length === 0) {
    return { sector, status: 'unknown', representative: null, limit, sources: [], reason: 'no-credible-reading' };
  }
  const representative = Math.max(...credible.map(e => e.peak));
  const sources = credible.filter(e => e.peak === representative).map(e => e.id);
  return {
    sector,
    status: representative > limit ? 'exceed' : 'safe',
    representative,
    limit,
    sources,
    used: credible.map(e => e.id),
    excluded: readings.filter(e => !credible.includes(e)).map(e => ({ id: e.id, peak: e.peak ?? null, usable: e.usable })),
  };
}

/**
 * 评估当前风况：每个区域独立取“覆盖该区域的最新 at 批次”。
 * 这样某段只有 front 缺数时不会把 rear 的最新可信读数也抹成 unknown；
 * 某区域自身最新时段无可信读数（如 wx2 缺测且 wx1 被挡风标记不可信）-> unknown。
 */
export function assessWeather(meteoEvents, guide) {
  if (!Array.isArray(meteoEvents) || meteoEvents.length === 0) return { at: null, sectors: {} };
  const globalAt = Math.max(...meteoEvents.map(e => Number(e.at) || 0));
  const sectors = {};
  for (const [sector, cfg] of Object.entries(guide)) {
    if (sector === 'indoor') continue;
    const covering = meteoEvents.filter(e => Array.isArray(e.covers) && e.covers.includes(sector));
    if (covering.length === 0) {
      sectors[sector] = { sector, status: 'unknown', representative: null, limit: cfg.limit, sources: [], reason: 'no-data' };
      continue;
    }
    const sectorAt = Math.max(...covering.map(e => Number(e.at) || 0));
    sectors[sector] = assessSectorAt(covering.filter(e => Number(e.at) === sectorAt), sector, cfg.limit);
    sectors[sector].segmentAt = sectorAt;
  }
  return { at: globalAt, sectors };
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

export const STREAM_ORDER = ['meteo', 'positions', 'walkthrough', 'desk', 'indoor'];

const PROTECTED_STATUSES = ['operating', 'relocating', 'deferred'];

export class SiteDomain {
  constructor(table, options = {}) {
    this.table = table;
    this.policy = { unknownHoldsOutdoor: true, ...options.policy };
    this.canopies = new Map();
    for (const c of table.canopies ?? []) {
      this.canopies.set(c.id, {
        ...c,
        position: null,            // 'open' | 'closed' | 'retracted' | 'unknown' | null
        heldSegment: null,         // 当前实物承接分段（stroke 为 [lo,hi]，限位为符号端点）
        travelSpan: null,          // 行程能力报告（如 z2 的 [40,62]）
        evidence: [],              // 已采纳的实物证据事件 id
        motionActionId: null,      // 该棚当前在途动作
        patrolStop: null,          // 最近一次针对该棚的巡查停稳确认
        linkUp: true,
      });
    }
    this.geometry = new Map((table.railGeometry ?? []).map(g => [g.rail, g]));
    this.guide = table.guide ?? {};

    this.meteo = [];
    this.weather = { at: null, sectors: {} };
    this._lastWeatherLogKey = '';
    this.weatherEpisodes = [];
    this.activeRestriction = null;

    this.actions = new Map();
    this.reservations = new Map();
    this.indoorAdmits = [];
    this.patrolMatches = [];
    this.rejectedReceipts = [];
    this.audit = [];
    this.effects = [];
    this.checkpoints = [];
    this.feedLinks = {};
    this._events = { meteo: [], positions: [], walkthrough: [], desk: [], indoor: [] };
    this._recoveryLogged = {};
    this.seq = 0;
    this.seeding = false;
  }

  // ---------- 审计 / 效果 ----------
  log(code, message, extra = {}) {
    const entry = { seq: ++this.seq, ts: new Date().toISOString(), code, message, ...deepClone(extra) };
    this.audit.push(entry);
    return entry;
  }

  checkpoint(name, payload) {
    const cp = { name, seq: this.seq, at: this.weather.at, ts: new Date().toISOString(), ...deepClone(payload) };
    this.checkpoints.push(cp);
    this.log('checkpoint', `检查点 ${name}`, { checkpoint: name });
    return cp;
  }

  registerEventStore(/* stream, events */) {
    // 域内 apply 已自行保留来件日志，证据回放直接读 this._events。
  }

  issueAction({ actionId, unit, direction, segment = null, requestId = null, reason }) {
    if (this.actions.has(actionId)) return this.actions.get(actionId);
    const canopy = this.canopies.get(unit);
    const action = {
      actionId, unit, rail: canopy?.rail ?? null, direction, segment, requestId, reason,
      status: 'issued', wireId: null, wireAckedAt: null,
      controllerReceipts: [], patrolReceipts: [], physical: null, patrolRetractEnd: null,
      createdAtSeq: this.seq,
    };
    this.actions.set(actionId, action);
    if (canopy) canopy.motionActionId = actionId;
    this.effects.push({
      kind: 'command', actionId,
      packet: { id: `wire-${actionId}-${randomUUID().slice(0, 8)}`,
        data: { actionId, unit, direction, ...(segment ? { segment } : {}), requestId, reason, issuedBy: 'operations' } },
    });
    this.log('action-issued', `下发${direction === 'deploy' ? '展开' : '收回'}动作 ${actionId}（棚 ${unit}${segment ? ` 分段 ${JSON.stringify(segment)}` : ''}）`,
      { actionId, unit, direction, segment, requestId, reason });
    return action;
  }

  markWireAck(actionId, wireId) {
    const action = this.actions.get(actionId);
    if (!action) return;
    action.wireId = wireId;
    action.wireAckedAt = new Date().toISOString();
    if (action.status === 'issued') action.status = 'wire-acked';
    this.log('wire-acked', `控制器传输收讫 ${wireId} <- 动作 ${actionId}（仅传输收讫，不代表到位）`, { actionId, wireId });
  }

  setFeedLink(stream, up, detail) {
    const prev = this.feedLinks[stream]?.up ?? true;
    this.feedLinks[stream] = { up, detail: detail ?? null, at: new Date().toISOString() };
    if (prev === up) return;
    this.log(up ? 'feed-link-up' : 'feed-link-down',
      up ? `来件链路恢复：${stream}` : `来件链路丢失：${stream}（${detail ?? '连接失败'}）；保留全部既有承接与预留，不清空轨道`,
      { stream, up, detail });
    if (!up && stream === 'positions') {
      this.checkpoint('controller-link-down', { controllerLinkUp: false, placements: this.currentPlacements(), reservations: this.reservationSnapshot() });
    }
    if (up && stream === 'positions') this.checkpoint('controller-link-restored', { controllerLinkUp: true });
  }

  /** 启动时把随项目提供的资料来件作为历史基线灌入（同一套证据规则）。 */
  seedHistory(table) {
    this.seeding = true;
    for (const e of table.meteo ?? []) this.apply('meteo', e);
    for (const e of table.positions ?? []) this.apply('positions', e);
    for (const e of table.walkthrough ?? []) this.apply('walkthrough', e);
    this.seeding = false;
    for (const e of table.desk ?? []) this.apply('desk', e);
    this.reconcile();
    this.log('history-seeded',
      `已装载物业设备表与历史来件：棚 ${[...this.canopies.keys()].join('/')}；基线风况 ${Object.entries(this.weather.sectors).map(([s, w]) => `${s}=${w.status}${w.representative == null ? '' : '(' + w.representative + ')'}`).join('，')}`,
      { weather: deepClone(this.weather.sectors) });
  }

  // ---------- 来件入口：apply 只入账，handle 额外对账（单条/测试用） ----------
  apply(stream, event) {
    if (!event || typeof event !== 'object') return;
    if (Array.isArray(this._events[stream])) this._events[stream].push(event);
    switch (stream) {
      case 'meteo': this.meteo.push(event); break;
      case 'positions': this.#applyPosition(event); break;
      case 'walkthrough': this.#applyWalkthrough(event); break;
      case 'desk': this.#applyDesk(event); break;
      case 'indoor': this.#applyIndoor(event); break;
      default: this.log('unknown-stream', `未接入的流 ${stream}`, { stream, eventId: event.id });
    }
  }

  handle(stream, event) {
    this.apply(stream, event);
    this.reconcile();
  }

  /** 整批来件入账后统一重估风况（按最新 at 完整批次）。 */
  refreshWeather() {
    const before = this.weather;
    this.weather = assessWeather(this.meteo, this.guide);
    const key = `${this.weather.at}|${Object.values(this.weather.sectors).map(w => `${w.status}:${w.representative}`).join(',')}`;
    if (key !== this._lastWeatherLogKey) {
      this._lastWeatherLogKey = key;
      const changes = Object.entries(this.weather.sectors).map(([sector, cur]) => {
        const prev = before.sectors[sector];
        return { sector, ...cur, changed: !prev || prev.status !== cur.status || prev.representative !== cur.representative };
      });
      this.log('weather-assessed',
        `新风况时段 at=${this.weather.at}：` +
        Object.entries(this.weather.sectors).map(([s, w]) =>
          `${s}=${w.status}${w.representative == null ? '' : `(峰值${w.representative}/限${w.limit}${w.sources.length ? ' 可信来源' + w.sources.join('+') : ''})`}`).join('；'),
        { at: this.weather.at, sectors: deepClone(this.weather.sectors), changes });
    }

    const exceedSectors = Object.entries(this.weather.sectors).filter(([, w]) => w.status === 'exceed').map(([s]) => s);
    if (exceedSectors.length > 0 && !this.seeding) {
      const id = `weather-ep-${this.weather.at}`;
      if (!this.activeRestriction || this.activeRestriction.id !== id) {
        this.activeRestriction = { id, at: this.weather.at, exceed: exceedSectors };
        this.weatherEpisodes.push(this.activeRestriction);
        this.checkpoint('storm-assessed', {
          at: this.weather.at,
          weather: deepClone(this.weather.sectors),
          stormSectors: exceedSectors,
          operableNow: this.operableCanopies().map(c => c.id),
          placementsNow: this.currentPlacements(),
        });
      }
    }
  }

  sectorWeather(sector) {
    return this.weather.sectors[sector] ?? { status: 'unknown', representative: null, limit: this.guide[sector]?.limit ?? null, reason: 'no-data' };
  }

  canopyWeatherOk(canopy) { return this.sectorWeather(canopy.sector).status === 'safe'; }

  // ---------- 控制器位置回执 ----------
  #applyPosition(e) {
    const canopy = this.canopies.get(e.unit);
    if (!canopy) return this.#reject('positions', e, `unknown-unit:${e.unit}`);
    canopy.evidence.push(e.id);

    if (e.kind === 'link-restored' || e.kind === 'link-down') {
      canopy.linkUp = e.kind === 'link-restored';
      this.log('controller-link-status', `棚 ${e.unit} 控制器链路状态：${e.kind}（${e.id}）`, { eventId: e.id, unit: e.unit });
      return;
    }

    const action = e.actionId ? this.actions.get(e.actionId) : null;
    if (e.actionId && !action) return this.#reject('positions', e, `unmatched-action:${e.actionId}`);
    if (action && action.unit !== e.unit) {
      return this.#reject('positions', e, `unit-mismatch: action=${action.actionId} belongs to ${action.unit}, event unit=${e.unit}`);
    }
    if (action) action.controllerReceipts.push(e);

    switch (e.kind) {
      case 'ack-retract':
      case 'ack-deploy':
        this.log('controller-ack', `棚 ${e.unit} 控制器 ${e.kind}（${e.id}）：仅收讫，位置仍需限位/行程证据`, { eventId: e.id, actionId: e.actionId ?? null });
        if (action && action.status === 'issued') action.status = 'wire-acked';
        break;
      case 'end-open':
        canopy.position = 'open';
        canopy.heldSegment = 'open-limit';
        canopy.motionActionId = null;
        this.log('limit-open', `旧棚 ${e.unit} 限位开关报 opened（${e.id}）：确认真实到达打开端点`, { eventId: e.id, actionId: e.actionId ?? null });
        if (action) this.#completePhysical(action, e, 'open');
        break;
      case 'end-closed':
        canopy.position = 'closed';
        canopy.heldSegment = 'closed-limit';
        canopy.motionActionId = null;
        this.log('limit-closed', `旧棚 ${e.unit} 限位开关报 closed（${e.id}）：确认真实到达收回端点`, { eventId: e.id, actionId: e.actionId ?? null });
        if (action) this.#completePhysical(action, e, 'closed');
        break;
      case 'stroke': {
        if (Array.isArray(e.span)) canopy.travelSpan = e.span;
        if (action) {
          const phase = e.phase ?? (action.direction === 'retract' ? 'retracted' : 'deployed');
          canopy.heldSegment = e.span ?? null;
          canopy.position = phase === 'retracted' ? 'retracted' : 'open';
          canopy.motionActionId = null;
          this.log('stroke-report', `新棚 ${e.unit} 行程报告 ${JSON.stringify(e.span)}（${e.id}，关联 ${action.actionId}，阶段 ${phase}）`,
            { eventId: e.id, actionId: action.actionId, span: e.span, phase });
          this.#completePhysical(action, e, phase === 'retracted' ? 'retracted' : 'open');
        } else {
          this.log('stroke-capability', `新棚 ${e.unit} 行程范围报告 ${JSON.stringify(e.span)}（${e.id}）：登记能力刻度，不作当前到位结论`, { eventId: e.id, span: e.span });
        }
        break;
      }
      default:
        this.log('position-unknown-kind', `棚 ${e.unit} 未识别位置来件类型 ${e.kind}（${e.id}），原样留痕`, { eventId: e.id, kind: e.kind });
    }
  }

  #completePhysical(action, event, result) {
    action.physical = { eventId: event.id, at: event.at, result, span: event.span ?? null };
    this.#refreshActionStatus(action);
  }

  #refreshActionStatus(action) {
    const hasPhysical = !!action.physical;
    const hasPatrol = action.patrolReceipts.length > 0;
    if (hasPhysical || hasPatrol) action.status = hasPhysical && hasPatrol ? 'complete' : (hasPhysical ? 'physical-confirmed' : 'patrol-confirmed');
  }

  #reject(stream, event, reason) {
    this.rejectedReceipts.push({ stream, event: { ...event }, reason });
    this.log('receipt-rejected', `回执被拒绝匹配（${event.id ?? '?'} @${stream}）：${reason}；不改变任何装置状态`, { eventId: event.id, reason, stream });
  }

  // ---------- 巡查岗回执（单位作用域 + 原动作匹配） ----------
  #applyWalkthrough(e) {
    const canopy = this.canopies.get(e.unit);
    if (!canopy) return this.#reject('walkthrough', e, `unknown-unit:${e.unit}`);
    const action = e.actionId ? this.actions.get(e.actionId) : null;
    if (e.actionId && !action) return this.#reject('walkthrough', e, `unmatched-action:${e.actionId}`);
    if (action && action.unit !== e.unit) {
      return this.#reject('walkthrough', e, `unit-mismatch: 巡查看到 ${e.unit}，但原动作 ${action.actionId} 属于 ${action.unit}`);
    }

    const record = { eventId: e.id, kind: e.kind, unit: e.unit, rail: e.rail ?? canopy.rail, at: e.at, actionId: e.actionId ?? null, seenBy: e.seenBy ?? null, note: e.note ?? null };
    this.patrolMatches.push(record);
    canopy.patrolStop = record; // 一名物业人员的确认只能解除他看到的那个装置
    if (canopy.motionActionId && (!action || canopy.motionActionId === action.actionId)) canopy.motionActionId = null;
    if (action) {
      action.patrolReceipts.push(record);
      if (action.direction === 'retract') {
        action.patrolRetractEnd = record;
        // 巡查停稳不是限位证据：无控制器实物回执时，旧棚真实端点记为未知，不得算作可用位。
        if (!action.physical && canopy.position === 'open') {
          canopy.position = 'unknown';
          canopy.heldSegment = null;
          this.log('patrol-position-unknown', `棚 ${e.unit} 收回仅有巡查停稳确认（${e.id}）而无限位/行程回执；位置记未知，不再算作真实到达可用位`, { eventId: e.id, actionId: action.actionId });
        }
      }
      this.#refreshActionStatus(action);
    }
    this.log('patrol-confirmed',
      `巡查岗 ${e.seenBy ?? '?'} 确认装置 ${e.unit} ${e.kind === 'parked' || e.kind === 'retract-complete' ? '已收回停稳' : '实物停稳'}（${e.id}）` +
      (action ? `，匹配原动作 ${action.actionId}（仅解除 ${e.unit}）` : '，登记现场状态'), record);
  }

  // ---------- 营业 desk 意图 ----------
  #applyDesk(e) {
    if (e.kind === 'move-confirmed') {
      const r = this.reservations.get(e.requestId);
      if (!r) return this.#reject('desk', e, `unknown-request:${e.requestId}`);
      r.confirmations.push({ id: e.id, at: e.at, destination: e.destination ?? r.plan?.type ?? null, by: e.by ?? null });
      this.log('merchant-confirmed', `商户 ${e.by ?? e.requestId} 已确认移动${e.destination ? `至 ${e.destination}` : ''}（${e.id}）`,
        { requestId: e.requestId, destination: e.destination ?? null, eventId: e.id });
      return;
    }
    if (this.reservations.has(e.id)) {
      this.log('desk-duplicate', `desk 条目 ${e.id} 已存在，忽略重复来件`);
      return;
    }
    const r = {
      id: e.id, stall: e.stall ?? null, kind: e.kind,
      requestedCover: e.cover ?? null, units: Number(e.units) || 1,
      canMove: e.canMove ?? e.kind === 'request',
      note: e.note ?? null,
      status: 'registered',
      phase: e.cover ? 'outdoor' : (e.kind === 'pending-indoors' ? 'indoor' : null),
      plan: null, placement: null, lastHeld: null,
      confirmations: [], bases: null, pendingBases: null,
      indoorAdmit: null, blockedBy: null, history: [], createdAtSeq: this.seq,
    };
    this.reservations.set(e.id, r);
    this.log('desk-intake', `营业来件登记：${e.id}（${e.kind}，摊位 ${r.stall ?? '?'}${e.cover ? `，棚 ${e.cover}` : ''}，${r.units} 单元，可迁移=${r.canMove}）`,
      { requestId: e.id, kind: e.kind, stall: r.stall, cover: r.requestedCover, canMove: r.canMove });
  }

  // ---------- 室内实际 admit ----------
  #applyIndoor(e) {
    if (e.kind !== 'admit') {
      this.log('indoor-event', `室内流未识别事件 ${e.kind}（${e.id}）`, { eventId: e.id });
      return;
    }
    this.indoorAdmits.push(e);
    const r = e.requestId ? this.reservations.get(e.requestId) : null;
    this.log('indoor-admit', `室内避雨点实际 admit：摊位 ${e.stall ?? '?'} / 请求 ${e.requestId ?? '?'}，${e.units ?? 1} 单元（${e.id}）；容量以实际 admit 计`,
      { eventId: e.id, requestId: e.requestId, units: Number(e.units) || 1, occupancy: this.indoorOccupancy() });
    if (r) r.indoorAdmit = { eventId: e.id, units: Number(e.units) || 1, at: e.at };
  }

  indoorCapacity() { return this.guide.indoor?.capacity ?? 0; }
  indoorOccupancy() { return this.indoorAdmits.reduce((sum, e) => sum + (Number(e.units) || 1), 0); }

  // ---------- 对账主流程 ----------
  reconcile() {
    this.refreshWeather();
    this.#enforceWeather();
    for (const r of this.reservations.values()) this.#advanceReservation(r);
    this.#finalizeProtectedRelocations();
    this.#evaluateRecovery();
  }

  /** 风况受限：对“已有真实打开证据”的棚下发收回；命令/ack 不算证据。 */
  #enforceWeather() {
    for (const [sector, w] of Object.entries(this.weather.sectors)) {
      const restricted = w.status === 'exceed' || (w.status === 'unknown' && this.policy.unknownHoldsOutdoor);
      if (!restricted) continue;
      for (const c of this.canopies.values()) {
        if (c.sector !== sector || c.position !== 'open') continue;
        const actionId = `act-retract-${c.id}-${this.weather.at}`;
        if (this.actions.has(actionId)) continue;
        // 同一棚已有未闭合的收回动作时，延续时段（如缺测段）不得再签发第二个动作，
        // 否则断链期间匹配原动作的巡查确认无法闭合全部台账。
        const outstanding = [...this.actions.values()].some(a =>
          a.unit === c.id && a.direction === 'retract' && a.status !== 'complete');
        if (outstanding) continue;
        const heldBy = [...this.reservations.values()].filter(r => r.placement?.canopyId === c.id && PROTECTED_STATUSES.includes(r.status));
        this.issueAction({
          actionId, unit: c.id, direction: 'retract',
          reason: `风况 ${sector}=${w.status}${w.representative == null ? '' : `(峰值${w.representative}>限${w.limit})`}，安全收回${heldBy.length ? `（在营/迁移承接：${heldBy.map(r => r.id).join(',')}）` : ''}`,
        });
      }
    }
  }

  /** 轨段规划：共用交换区必须为共轨对棚保留；新棚可分段摆出到外侧分段。 */
  planOutdoor(canopyId, request) {
    const canopy = this.canopies.get(canopyId);
    if (!canopy) return { ok: false, reason: 'unknown-canopy' };
    const weather = this.sectorWeather(canopy.sector);
    if (weather.status !== 'safe') return { ok: false, reason: `weather-${weather.status}`, weather };
    // 该棚正被在营/迁移/暂缓的实际陈列占据（含断链保留的 lastHeld）：递补不得抢占。
    for (const o of this.reservations.values()) {
      if (o.id === request.id) continue;
      const heldHere = (o.placement?.canopyId === canopyId && PROTECTED_STATUSES.includes(o.status)) || o.lastHeld?.canopyId === canopyId;
      if (heldHere) return { ok: false, reason: 'canopy-held', heldBy: o.id, segment: o.placement?.segment ?? o.lastHeld?.segment };
    }
    const geo = this.geometry.get(canopy.rail);
    const exchange = geo?.exchange ?? [];
    if (canopy.resolution === 'limits') {
      return { ok: true, type: 'outdoor', canopyId, rail: canopy.rail, segment: 'open-limit', exchange, staged: false };
    }
    const span = canopy.travelSpan ?? (this.table.positions ?? []).find(p => p.unit === canopyId && p.kind === 'stroke')?.span ?? null;
    if (!span) return { ok: false, reason: 'no-stroke-range' };
    const exLo = Array.isArray(exchange) && exchange.length === 2 ? exchange[0] : span[0];
    const exHi = Array.isArray(exchange) && exchange.length === 2 ? exchange[1] : span[1];
    // 高侧外段：以交换区上界为界，边界相接（零长度重叠）不算侵入，取 [exHi, spanHi]。
    const high = [Math.max(span[0], exHi), span[1]];
    const low = [span[0], Math.min(span[1], exLo - 1)];
    const segment = (high[1] - high[0] >= 1 ? high : low).map(n => Math.round(n * 100) / 100);
    if (crossesExchange(segment, exchange)) return { ok: false, reason: 'exchange-reserved', exchange, span };
    return { ok: true, type: 'outdoor', canopyId, rail: canopy.rail, segment, exchange, span, staged: true };
  }

  #merchantBasis(r, destination) {
    if (r.kind === 'operating') return { ok: true, detail: 'desk 记录已营业（商户已在展示，陈列位置受保护）' };
    if (r.kind === 'pending-indoors') return { ok: true, detail: 'desk 已记录运营安排（pending-indoors），以实际 admit 为去向' };
    // 确认入账时会按当时 plan.type 盖 destination 戳；裸确认(destination=null)同样有效。
    const conf = r.confirmations.filter(c => c.destination == null || c.destination === destination);
    if (conf.length) return { ok: true, detail: `商户确认 ${conf.at(-1).id}`, evidenceIds: conf.map(c => c.id) };
    return { ok: false, detail: destination === 'indoor' ? '等待商户确认换到室内' : '等待商户确认移动/接受分段' };
  }

  #actionBasis(r) {
    if (r.plan?.type === 'outdoor') {
      const action = r.plan.actionId ? this.actions.get(r.plan.actionId) : null;
      if (action?.physical) return { ok: true, detail: `控制器实物回执 ${action.physical.eventId}`, evidenceIds: [action.physical.eventId], actionId: action.actionId };
      const canopy = this.canopies.get(r.plan.canopyId);
      const ev = (canopy?.evidence ?? []).map(id => this._events.positions?.find(e => e.id === id)).find(e =>
        e && (e.kind === 'end-open' || (e.kind === 'stroke' && Array.isArray(e.span) && JSON.stringify(e.span) === JSON.stringify(r.plan.segment))));
      if (ev) return { ok: true, detail: `实物到位证据 ${ev.id}`, evidenceIds: [ev.id] };
      return { ok: false, detail: action ? `动作 ${r.plan.actionId} 已下发，尚无到位回执（命令/收讫不算）` : '尚无实物到位证据' };
    }
    if (r.plan?.type === 'indoor') {
      if (r.indoorAdmit) return { ok: true, detail: `场馆实际 admit ${r.indoorAdmit.eventId}（实物到达室内点）`, evidenceIds: [r.indoorAdmit.eventId] };
      return { ok: false, detail: '等待室内点实际 admit（实物去向）' };
    }
    return { ok: false, detail: '无方案' };
  }

  #venueBasis(r) {
    if (r.plan?.type === 'outdoor') {
      const canopy = this.canopies.get(r.plan.canopyId);
      const w = this.sectorWeather(canopy.sector);
      if (w.status !== 'safe') return { ok: false, detail: `区域 ${canopy.sector} 风况 ${w.status}（峰值 ${w.representative ?? '?'}，限 ${w.limit}）` };
      const conflict = [...this.reservations.values()].some(o => o.id !== r.id &&
        ((o.placement?.canopyId === r.plan.canopyId && PROTECTED_STATUSES.includes(o.status)) || o.lastHeld?.canopyId === r.plan.canopyId));
      if (conflict) return { ok: false, detail: `棚 ${r.plan.canopyId} 已被在营/迁移陈列实际占据` };
      const ex = r.plan.exchange ?? this.geometry.get(canopy.rail)?.exchange ?? [];
      if (crossesExchange(r.plan.segment, ex)) return { ok: false, detail: '分段侵入共用交换区' };
      return { ok: true, detail: `${canopy.sector} 风况 safe；轨 ${canopy.rail} 分段 ${JSON.stringify(r.plan.segment)} 可用，交换区已为共轨对棚保留` };
    }
    if (r.plan?.type === 'indoor') {
      const cap = this.indoorCapacity();
      const occ = this.indoorOccupancy();
      const units = r.units ?? 1;
      const selfUnits = r.indoorAdmit ? (Number(this.indoorAdmits.find(e => e.id === r.indoorAdmit.eventId)?.units) || units) : 0;
      const others = occ - selfUnits;
      if (others + units <= cap) return { ok: true, detail: `室内容量 ${others + units}/${cap}（实际 admit 合计 ${occ}）` };
      return { ok: false, detail: `室内容量不足：其他实际 admit ${others} + 本请求 ${units} > ${cap}` };
    }
    return { ok: false, detail: '无目的地方案' };
  }

  #advanceReservation(r) {
    if (r.status === 'queued' || r.status === 'deferred' || r.status === 'closed-safe') return;

    // 风暴中：已在室外承接的商户转入迁移，保留 lastHeld（断链也不清空）。
    if (r.placement?.type === 'outdoor' && r.plan?.type === 'outdoor' && r.status === 'operating') {
      const canopy = this.canopies.get(r.placement.canopyId);
      const w = this.sectorWeather(canopy.sector);
      if (w.status !== 'safe') {
        r.lastHeld = { ...deepClone(r.placement), reason: `weather-${w.status}` };
        r.status = 'relocating';
        r.history.push({ seq: this.seq, from: 'operating', to: 'relocating', reason: `风况 ${w.status}` });
        this.log('reservation-relocating', `预留 ${r.id}（摊位 ${r.stall}）因 ${canopy.sector} 风况 ${w.status} 转入迁移；保留实际承接 ${r.placement.canopyId}@${JSON.stringify(r.placement.segment)} 于 lastHeld，收回途中即使断链也不把轨道全部空出`,
          { requestId: r.id, lastHeld: r.lastHeld });
        if (r.canMove && r.kind !== 'operating') {
          r.phase = 'indoor';
          r.plan = { type: 'indoor' };
          this.log('offer-indoor', `可迁移请求 ${r.id} 改提室内避雨点：需商户确认移动 + 场馆实际 admit + 容量`, { requestId: r.id });
        } else {
          // canMove=false 的大陈列：中途换场只可暂缓，不强制迁移，位置继续受保护。
          this.log('display-protected', `在营陈列 ${r.id}（摊位 ${r.stall}）规模大/不可迁移（canMove=false）；其中途换场只可暂缓，其实际所在棚段继续保留，递补不得抢占`, { requestId: r.id });
        }
      }
    }

    // 尚无方案：按意图分配
    if (!r.plan) {
      if (r.kind === 'pending-indoors' || (r.phase === 'indoor' && !r.requestedCover)) {
        r.plan = { type: 'indoor' };
        r.status = 'indoor-pending';
        this.log('plan-indoor', `请求 ${r.id}（摊位 ${r.stall}，${r.units} 单元）方案：室内避雨点（容量以实际 admit 为准）`, { requestId: r.id });
      } else if (r.requestedCover) {
        const plan = this.planOutdoor(r.requestedCover, r);
        if (plan.ok) {
          r.plan = { type: 'outdoor', canopyId: plan.canopyId, rail: plan.rail, segment: plan.segment, exchange: plan.exchange, staged: plan.staged };
          r.status = 'action-pending';
          if (r.kind === 'operating') {
            // 既有营业：不重发展开命令，只凭实物证据核验当前承接。
            this.log('verify-operating', `在营记录 ${r.id}（摊位 ${r.stall}）核验棚 ${plan.canopyId} 当前真实位置与分段 ${JSON.stringify(plan.segment)}`, { requestId: r.id });
          } else {
            r.plan.actionId = `act-deploy-${plan.canopyId}-${r.id}`;
            this.issueAction({ actionId: r.plan.actionId, unit: plan.canopyId, direction: 'deploy', segment: plan.segment, requestId: r.id,
              reason: `新展会预留 ${r.id}（摊位 ${r.stall}）${plan.staged ? '分段摆出并保留交换区' : '旧棚展开到开放端点'}` });
            this.log('plan-outdoor', `请求 ${r.id} 方案：棚 ${plan.canopyId}/轨 ${plan.rail}/可用分段 ${JSON.stringify(plan.segment)}${plan.staged ? `（分段摆出；交换区 ${JSON.stringify(plan.exchange)} 保留给共轨对棚）` : ''}`, { requestId: r.id, plan: r.plan });
          }
        } else if (plan.reason === 'canopy-held') {
          r.status = 'queued';
          r.blockedBy = { canopyId: r.requestedCover, heldBy: plan.heldBy, segment: plan.segment };
          this.log('reservation-deferred', `请求 ${r.id} 想要棚 ${r.requestedCover}，但该棚由 ${plan.heldBy} 的实际陈列承接（${JSON.stringify(plan.segment)}）；在营大陈列不可中途换场，递补暂缓，不抢占其实际位置`,
            { requestId: r.id, blockedBy: r.blockedBy });
          this.checkpoint('waitlist-blocked', { requestId: r.id, blockedBy: plan.heldBy, canopy: r.requestedCover, segment: plan.segment });
        } else if (plan.reason.startsWith('weather-')) {
          // 同一等待原因不重复刷审计；状态转换时记录一次。
          if (r.status !== 'waiting-weather' || r.waitReason !== plan.reason) {
            r.status = 'waiting-weather';
            r.waitReason = plan.reason;
            this.log('waiting-weather', `请求 ${r.id} 指定棚 ${r.requestedCover} 暂不可展开：${plan.reason}；保留室外意图，按新可信风况再分配（不凭后台命令提前承接）`, { requestId: r.id, reason: plan.reason });
          }
        } else {
          r.status = 'queued';
          r.blockedBy = { reason: plan.reason };
          this.log('reservation-queued', `请求 ${r.id} 暂无可分配分段：${plan.reason}`, { requestId: r.id, reason: plan.reason });
        }
      } else if (r.canMove) {
        r.plan = { type: 'indoor' };
        r.status = 'indoor-pending';
        this.log('offer-indoor', `请求 ${r.id} 无指定棚位，改提室内点`, { requestId: r.id });
      } else {
        r.status = 'queued';
      }
    }

    // 风况恢复后，新请求的 waiting-weather 室外意图重试分配（在营记录不走此分支）。
    if (r.status === 'waiting-weather' && r.requestedCover && r.kind !== 'operating') {
      const plan = this.planOutdoor(r.requestedCover, r);
      if (plan.ok) {
        r.plan = { type: 'outdoor', canopyId: plan.canopyId, rail: plan.rail, segment: plan.segment, exchange: plan.exchange, staged: plan.staged };
        r.status = 'action-pending';
        r.plan.actionId = `act-deploy-${plan.canopyId}-${r.id}`;
        this.issueAction({ actionId: r.plan.actionId, unit: plan.canopyId, direction: 'deploy', segment: plan.segment, requestId: r.id, reason: `风况恢复后为 ${r.id} 分段摆出` });
        this.log('plan-outdoor-retry', `新风况允许，请求 ${r.id} 重新分配棚 ${plan.canopyId} 分段 ${JSON.stringify(plan.segment)}`, { requestId: r.id, plan: r.plan });
      } else if (plan.reason === 'canopy-held') {
        r.status = 'queued';
        r.blockedBy = { canopyId: r.requestedCover, heldBy: plan.heldBy, segment: plan.segment };
        this.log('reservation-deferred', `请求 ${r.id} 风况恢复后仍因 ${plan.heldBy} 实际占位而暂缓，不抢占`, { requestId: r.id, blockedBy: r.blockedBy });
        this.checkpoint('waitlist-blocked', { requestId: r.id, blockedBy: plan.heldBy, canopy: r.requestedCover });
      }
    }

    // 三方面依据齐备 -> 提交
    if (r.plan && ['action-pending', 'indoor-pending', 'relocating'].includes(r.status)) {
      const destination = r.plan.type; // 'outdoor' | 'indoor'
      const localAction = this.#actionBasis(r);
      const merchant = this.#merchantBasis(r, destination);
      const venue = this.#venueBasis(r);
      const bases = { localAction, merchant, venue, evaluatedAt: this.seq };
      if (localAction.ok && merchant.ok && venue.ok) {
        r.bases = bases;
        if (r.plan.type === 'outdoor') {
          r.placement = { type: 'outdoor', canopyId: r.plan.canopyId, rail: r.plan.rail, segment: r.plan.segment, actionId: r.plan.actionId ?? null, sinceSeq: this.seq };
          r.status = 'operating';
          r.phase = 'outdoor';
        } else {
          r.placement = { type: 'indoor', capacity: this.indoorCapacity(), occupancy: this.indoorOccupancy(), admitEventId: r.indoorAdmit?.eventId ?? null, sinceSeq: this.seq };
          r.status = 'indoor-admitted';
          r.phase = 'indoor';
        }
        r.history.push({ seq: this.seq, to: r.status, bases: deepClone(bases) });
        this.log('reservation-committed',
          `★ 预留提交 ${r.id}（摊位 ${r.stall}）-> ${r.placement.type === 'outdoor' ? `棚 ${r.placement.canopyId} / 分段 ${JSON.stringify(r.placement.segment)}` : `室内点（实际占用 ${r.placement.occupancy}/${r.placement.capacity}）`}；三方面依据齐备 —— 本地动作：${localAction.detail}；商户确认：${merchant.detail}；新馆/轨位：${venue.detail}`,
          { requestId: r.id, phase: r.phase, placement: deepClone(r.placement), bases: deepClone(bases) });
        this.checkpoint(`commit-${r.id}`, { requestId: r.id, phase: r.phase, status: r.status, placement: deepClone(r.placement), bases: deepClone(bases) });
      } else {
        r.pendingBases = bases;
      }
    }
  }

  /** 不可迁移的在营大陈列：其棚的收回已有闭合证据后，换场正式暂缓（保留实际位置归属）。 */
  #finalizeProtectedRelocations() {
    for (const r of this.reservations.values()) {
      if (r.status !== 'relocating' || r.canMove || r.kind === 'request') continue;
      const canopyId = r.placement?.canopyId ?? r.lastHeld?.canopyId;
      const retract = [...this.actions.values()].filter(a => a.direction === 'retract' && a.unit === canopyId).at(-1);
      const done = retract && (retract.physical || retract.patrolReceipts.length > 0);
      if (done) {
        r.status = 'deferred';
        r.history.push({ seq: this.seq, to: 'deferred', reason: '在营大陈列不可中途换场；收回已闭合，换场暂缓，位置归属保留' });
        this.log('display-deferred', `在营陈列 ${r.id}（摊位 ${r.stall}，棚 ${canopyId}）的安全收回已闭合；因其陈列过大不可中途换场，换场请求暂缓，${canopyId} 的实际承接归属继续保留，递补不得占用`, { requestId: r.id, canopyId, actionId: retract.actionId });
        this.checkpoint('protected-display-deferred', { requestId: r.id, stall: r.stall, canopyId, segment: r.lastHeld?.segment ?? r.placement?.segment, actionId: retract.actionId });
      }
    }
  }

  #evaluateRecovery() {
    const sectors = Object.keys(this.weather.sectors);
    const allSafe = sectors.length > 0 && sectors.every(s => this.sectorWeather(s).status === 'safe');
    const retractActions = [...this.actions.values()].filter(a => a.direction === 'retract');
    const byRail = new Map();
    for (const a of retractActions) {
      const rail = a.rail ?? this.canopies.get(a.unit)?.rail;
      if (!byRail.has(rail)) byRail.set(rail, []);
      byRail.get(rail).push(a);
    }
    const recovery = {};
    for (const [rail, actions] of byRail) {
      const allDone = actions.every(a => a.physical || a.patrolReceipts.length > 0);
      const safeAt = Number(this.weather.at) || 0;
      // 恢复营业要求“新风况”之后到达的、匹配原收回动作的新巡查确认。
      const newPatrolEnd = actions.some(a => a.patrolReceipts.some(p => Number(p.at) >= safeAt));
      const ready = allSafe && allDone && newPatrolEnd;
      recovery[rail] = {
        rail, ready, allRetractActionsDone: allDone, allSafeWeather: allSafe, newPatrolRetractEnd: newPatrolEnd, weatherAt: this.weather.at,
        actions: actions.map(a => ({ actionId: a.actionId, unit: a.unit, status: a.status, physical: a.physical?.eventId ?? null, patrol: a.patrolReceipts.map(p => p.eventId) })),
      };
      if (ready && !this._recoveryLogged[rail]) {
        this._recoveryLogged[rail] = true;
        this.log('recovery-ready', `安全恢复：轨 ${rail} 新风况 at=${this.weather.at} 全部 safe，收回动作均有实物/匹配巡查证据，且有新风况后的新巡查收回结束确认；该轨可恢复营业`, deepClone(recovery[rail]));
        this.checkpoint('recovery-ready', { rail, recovery: deepClone(recovery[rail]) });
      }
    }
    this.recovery = recovery;
  }

  // ---------- 快照 ----------
  currentPlacements() {
    return [...this.reservations.values()].filter(r => r.placement || r.lastHeld)
      .map(r => ({ requestId: r.id, stall: r.stall, status: r.status, placement: r.placement ? deepClone(r.placement) : null, lastHeld: r.lastHeld ? deepClone(r.lastHeld) : null }));
  }

  reservationSnapshot() {
    return [...this.reservations.values()].map(r => ({
      id: r.id, stall: r.stall, kind: r.kind, status: r.status, canMove: r.canMove,
      requestedCover: r.requestedCover, phase: r.phase, plan: r.plan ? deepClone(r.plan) : null,
      placement: r.placement ? deepClone(r.placement) : null, lastHeld: r.lastHeld ? deepClone(r.lastHeld) : null,
      bases: r.bases ? deepClone(r.bases) : null, pendingBases: r.pendingBases ? deepClone(r.pendingBases) : null,
      blockedBy: r.blockedBy ? deepClone(r.blockedBy) : null, indoorAdmit: r.indoorAdmit ? deepClone(r.indoorAdmit) : null,
      confirmations: deepClone(r.confirmations),
    }));
  }

  operableCanopies() {
    return [...this.canopies.values()]
      .filter(c => c.position === 'open' && this.canopyWeatherOk(c))
      .map(c => ({ id: c.id, rail: c.rail, sector: c.sector, resolution: c.resolution, segment: c.heldSegment }));
  }

  activeOperating() {
    return [...this.reservations.values()].filter(r => r.status === 'operating' || r.status === 'indoor-admitted');
  }

  snapshot() {
    return {
      generatedAt: new Date().toISOString(),
      weather: deepClone(this.weather),
      weatherEpisodes: deepClone(this.weatherEpisodes),
      canopies: [...this.canopies.values()].map(c => ({
        id: c.id, rail: c.rail, sector: c.sector, resolution: c.resolution,
        position: c.position, heldSegment: c.heldSegment, travelSpan: c.travelSpan,
        motionActionId: c.motionActionId, patrolStop: c.patrolStop ? deepClone(c.patrolStop) : null, linkUp: c.linkUp,
        evidence: [...c.evidence],
      })),
      actions: [...this.actions.values()].map(a => deepClone(a)),
      reservations: this.reservationSnapshot(),
      indoor: { capacity: this.indoorCapacity(), occupancy: this.indoorOccupancy(), admits: deepClone(this.indoorAdmits) },
      patrolMatches: deepClone(this.patrolMatches),
      rejectedReceipts: deepClone(this.rejectedReceipts),
      feedLinks: deepClone(this.feedLinks),
      recovery: deepClone(this.recovery ?? {}),
      checkpoints: deepClone(this.checkpoints),
      audit: deepClone(this.audit),
      operableNow: this.operableCanopies(),
      activeOperating: this.activeOperating().map(r => ({ id: r.id, stall: r.stall, status: r.status, placement: r.placement })),
    };
  }
}
