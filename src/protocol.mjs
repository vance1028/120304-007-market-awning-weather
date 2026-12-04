// 资料内的本地消息协议客户端：
//   GET  /events?stream=<顶层数组名>&after=<偏移>&limit=<页长>
//        -> { stream, items:[{offset,event}], next, complete }
//   POST /commands  { id, data } -> 202 { kind:'received', id }（仅传输收讫）
// 偏移只用于重复读取，不是设备动作号或时间。
import { randomUUID } from 'node:crypto';

export class ProtocolError extends Error {
  constructor(message, { status, cause } = {}) {
    super(message, { cause });
    this.name = 'ProtocolError';
    this.status = status;
  }
}

export class FeedClient {
  /**
   * @param {string} base 例如 http://127.0.0.1:41234
   * @param {{fetch?: typeof fetch, timeoutMs?: number}} [opts]
   */
  constructor(base, opts = {}) {
    this.base = base.replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 4000;
  }

  url(path, params) {
    const u = new URL(path, this.base);
    for (const [k, v] of Object.entries(params ?? {})) u.searchParams.set(k, String(v));
    return u;
  }

  async getPage(stream, after, limit = 200) {
    const url = this.url('/events', { stream, after, limit });
    let res;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (cause) {
      throw new ProtocolError(`读取 ${stream} 来件失败: ${cause?.message ?? cause}`, { cause });
    }
    if (res.status !== 200) {
      let detail = '';
      try { detail = (await res.json()).error ?? ''; } catch { /* ignore */ }
      throw new ProtocolError(`读取 ${stream} 被拒 HTTP ${res.status} ${detail}`, { status: res.status });
    }
    return res.json();
  }

  /** 从 after 开始把当前可读的页全部取完；返回按偏移有序的 item 列表与新游标。 */
  async drain(stream, after, limit = 200, maxPages = 100) {
    const items = [];
    let cursor = after;
    for (let page = 0; page < maxPages; page += 1) {
      const body = await this.getPage(stream, cursor, limit);
      if (!Array.isArray(body.items)) throw new ProtocolError(`${stream} 响应缺少 items`);
      for (const item of body.items) items.push(item);
      cursor = body.next;
      if (body.complete) break;
    }
    return { items, cursor };
  }

  /**
   * 下发命令。wireId 是传输层消息 id（服务端原样回同一个 id）；
   * 业务动作关联用 data.actionId（由营业办理生成并贯穿回执）。
   */
  async postCommand(data, { wireId = `wire-${randomUUID()}` } = {}) {
    const packet = { id: wireId, data };
    let res;
    try {
      res = await this.fetchImpl(this.url('/commands'), {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(packet),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new ProtocolError(`命令 ${data?.actionId ?? wireId} 发送失败: ${cause?.message ?? cause}`, { cause });
    }
    const body = await res.json().catch(() => null);
    if (res.status !== 202 || body?.kind !== 'received' || body.id !== wireId) {
      throw new ProtocolError(`命令 ${data?.actionId ?? wireId} 未获收讫 HTTP ${res.status}`);
    }
    return { wireId, ack: body };
  }
}
