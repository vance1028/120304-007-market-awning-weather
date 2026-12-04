// 营业办理进程的运行时：按资料协议轮询各终端来件，驱动 SiteDomain，下发动作命令。
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { FeedClient, ProtocolError } from './protocol.mjs';
import { SiteDomain, STREAM_ORDER } from './domain.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class OperationsService {
  /**
   * @param {object} cfg
   * @param {string} cfg.tablePath 物业设备表 inputs.json
   * @param {Record<string,{base:string,stream?:string}>} cfg.feeds 流名 -> 终端地址
   * @param {number} [cfg.pollIntervalMs=150]
   * @param {number|null} [cfg.durationMs] 运行多久后收尾（demo/联调用）；null 为常驻
   * @param {string} [cfg.reportPath]
   * @param {string} [cfg.auditPath]
   * @param {(entry:object)=>void} [cfg.onAudit]
   * @param {(line:string)=>void} [cfg.onLog]
   */
  constructor(cfg) {
    this.cfg = cfg;
    this.domain = null;
    this.clients = new Map();
    this.cursors = new Map();
    this.auditWriteSeq = 0;
    this.stopped = false;
  }

  log(line) { this.cfg.onLog?.(line); }

  async loadTable() {
    const table = JSON.parse(await readFile(this.cfg.tablePath, 'utf-8'));
    this.table = table;
    this.domain = new SiteDomain(table);
    // 资料内历史来件作为基线（仍走同一证据规则），desk 为营业办理自有记录。
    this.domain.seedHistory(table);
    for (const [name, feed] of Object.entries(this.cfg.feeds ?? {})) {
      const stream = feed.stream ?? name;
      this.clients.set(name, { client: new FeedClient(feed.base, { timeoutMs: this.cfg.commandTimeoutMs ?? 4000 }), stream });
      this.cursors.set(name, 0);
    }
  }

  emitAudit(entry) {
    this.cfg.onAudit?.(entry);
    if (this.cfg.auditPath) {
      appendFile(this.cfg.auditPath, JSON.stringify(entry) + '\n').catch(() => { /* 日志失败不影响联调 */ });
    }
  }

  /** 把域内新增审计条目推给回调/JSONL。 */
  flushAudit() {
    const audit = this.domain.audit;
    while (this.auditWriteSeq < audit.length) {
      this.emitAudit(audit[this.auditWriteSeq]);
      this.auditWriteSeq += 1;
    }
  }

  async tick() {
    // 先并发取各流新页；失败的流保持游标并上报链路状态。
    const fetched = {};
    await Promise.all([...this.clients.entries()].map(async ([name, { client, stream }]) => {
      const after = this.cursors.get(name) ?? 0;
      try {
        const { items, cursor } = await client.drain(stream, after, 200);
        fetched[name] = { items, cursor, ok: true };
        if (this.domain.feedLinks[stream]?.up === false) this.domain.setFeedLink(stream, true, '轮询恢复');
        else if (!this.domain.feedLinks[stream]) this.domain.setFeedLink(stream, true, '已连接');
      } catch (error) {
        fetched[name] = { items: [], cursor: after, ok: false, error };
        this.domain.setFeedLink(stream, false, error?.message ?? String(error));
      }
    }));

    // 固定流优先级顺序把整批来件入账（不逐条对账），最后统一 reconcile，
    // 保证同一 at 的多条风况不会被当成残缺时段触发误动作。
    for (const name of STREAM_ORDER) {
      const batch = fetched[name];
      if (!batch) continue;
      for (const item of batch.items) {
        const event = item.event;
        try {
          this.domain.apply(name, event);
        } catch (error) {
          this.domain.log('handle-error', `处理 ${name} 事件 ${event?.id ?? '?'} 时出错：${error?.stack ?? error}`, { stream: name, eventId: event?.id });
        }
      }
      if (batch.ok) this.cursors.set(name, batch.cursor);
    }

    try {
      this.domain.reconcile();
    } catch (error) {
      this.domain.log('reconcile-error', `对账失败：${error?.stack ?? error}`);
    }

    this.flushAudit();
    await this.flushEffects();
    this.flushAudit();
  }

  async flushEffects() {
    const effects = this.domain.effects.splice(0);
    for (const effect of effects) {
      const { packet } = effect;
      // 命令统一发往控制器终端（positions 流所在终端同时承接 /commands）。
      const controller = this.clients.get('positions');
      if (!controller) {
        this.domain.effects.unshift(effect);
        continue;
      }
      try {
        const { wireId } = await controller.client.postCommand(packet.data, { wireId: packet.id });
        this.domain.markWireAck(effect.actionId, wireId);
      } catch (error) {
        // 发送失败：动作台账保留，效果下轮重发；不得因命令失败而假设设备动作。
        this.domain.log('command-send-failed', `动作 ${effect.actionId} 命令发送失败，将重试：${error?.message ?? error}`, { actionId: effect.actionId });
        this.domain.effects.unshift(effect);
        await sleep(Math.min(400, this.cfg.pollIntervalMs ?? 150));
      }
    }
  }

  async run() {
    await this.loadTable();
    if (this.cfg.auditPath) await mkdir(dirname(this.cfg.auditPath), { recursive: true });
    if (this.cfg.reportPath) await mkdir(dirname(this.cfg.reportPath), { recursive: true });
    this.flushAudit();
    this.log(`[ops] 营业办理启动：table=${this.cfg.tablePath}；接入流 ${[...this.clients.keys()].join(', ')}；轮询 ${this.cfg.pollIntervalMs ?? 150}ms${this.cfg.durationMs ? `；运行 ${this.cfg.durationMs}ms` : '；常驻'}`);

    const deadline = this.cfg.durationMs ? Date.now() + this.cfg.durationMs : null;
    while (!this.stopped) {
      await this.tick();
      if (deadline && Date.now() >= deadline) break;
      await sleep(this.cfg.pollIntervalMs ?? 150);
    }
    return this.finish();
  }

  stop() { this.stopped = true; }

  async finish() {
    this.flushAudit();
    const report = {
      mode: 'operations-report',
      tablePath: this.cfg.tablePath,
      feeds: Object.fromEntries([...this.clients.entries()].map(([name, e]) => [name, { stream: e.stream, base: e.client.base, cursor: this.cursors.get(name) }])),
      ...this.domain.snapshot(),
    };
    if (this.cfg.reportPath) await writeFile(this.cfg.reportPath, JSON.stringify(report, null, 2), 'utf-8');
    this.log(`[ops] 营业办理收尾，报告已写入 ${this.cfg.reportPath ?? '(未配置)'}`);
    return report;
  }
}

export { ProtocolError };
