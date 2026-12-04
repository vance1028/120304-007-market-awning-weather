#!/usr/bin/env node
// 合成设备终端替身（新展会联调）：
// 与 tools/device-station.mjs 实现同一本地消息协议：
//   GET  /events?stream=&after=&limit= -> {stream,items:[{offset,event}],next,complete}
//   POST /commands {id,data}           -> 202 {kind:'received',id}
// 区别：来件按 scenario-script 时间线追加，命令可触发匹配 actionId 的回执，
// 并可在脚本窗口内真实中断 HTTP 连接（模拟旧设备断链）。
import { createServer } from 'node:http';
import { buildRole } from './scenario-script.mjs';

function parseArgs(argv) {
  const args = { port: 0, scale: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    }
  }
  return args;
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function commandBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Error('消息过长');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.id !== 'string' || !value.id || !Object.hasOwn(value, 'data')) {
    throw new Error('命令需要 id 与 data');
  }
  return value;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const role = args.role;
  const port = Number(args.port ?? 0);
  const scale = Number(args.scale ?? 1);
  if (!role) throw new Error('须提供 --role <controller|weather|patrol|office>');
  const plan = buildRole(role, scale);

  // 每个流一个只追加数组；偏移即追加序号，重取保持原报文。
  const input = {};
  const reactionTargets = []; // {stream, reaction}
  for (const [stream, spec] of Object.entries(plan.streams)) {
    input[stream] = [...spec.initial];
    for (const t of spec.timed) {
      setTimeout(() => {
        const events = t.events ?? (t.event ? [t.event] : []);
        for (const event of events) {
          input[stream].push(event);
          console.log(JSON.stringify({ sim: 'release', role, stream, id: event.id, at: event.at ?? null }));
        }
      }, t.at).unref?.();
    }
    for (const reaction of spec.reactions ?? []) reactionTargets.push({ stream, reaction });
  }

  // 断链窗口：窗口内直接销毁连接，客户端表现为真实网络失败。
  const outageSpec = Object.values(plan.streams).map(s => s.outage).find(Boolean);
  const outage = { active: false, ...(outageSpec ?? { start: null, duration: null }) };
  if (outageSpec) {
    setTimeout(() => {
      outage.active = true;
      console.log(JSON.stringify({ sim: 'outage-start', role, windowMs: [outage.start, outage.start + outage.duration] }));
      setTimeout(() => {
        outage.active = false;
        console.log(JSON.stringify({ sim: 'outage-end', role }));
      }, outage.duration).unref?.();
    }, outage.start).unref?.();
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (outage.active) {
      try { request.socket.destroy(); } catch { /* 已关闭 */ }
      return;
    }

    if (request.method === 'GET' && url.pathname === '/events') {
      const stream = url.searchParams.get('stream');
      const rawAfter = url.searchParams.get('after') ?? '0';
      const rawLimit = url.searchParams.get('limit') ?? '50';
      const events = Object.hasOwn(input, stream) ? input[stream] : undefined;
      const after = Number(rawAfter);
      const limit = Number(rawLimit);
      if (!Array.isArray(events) || !/^[0-9]+$/.test(rawAfter) || !/^[0-9]+$/.test(rawLimit) ||
          !Number.isSafeInteger(after) || after > events.length || limit < 1 || limit > 1000) {
        json(response, 400, { error: '无法读取此数据段' });
        return;
      }
      const items = events.slice(after, after + limit).map((event, index) => ({ offset: after + index, event }));
      const next = after + items.length;
      json(response, 200, { stream, items, next, complete: next === events.length });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/commands') {
      try {
        const wire = await commandBody(request);
        console.log(JSON.stringify({ wire })); // 与资料替身一致：原始来件输出到标准输出
        for (const { stream, reaction } of reactionTargets) {
          let matched = false;
          try { matched = Boolean(reaction.match(wire.data ?? {})); } catch { matched = false; }
          if (matched) {
            setTimeout(() => {
              const emitted = reaction.emit(wire) ?? [];
              for (const event of emitted) {
                input[stream].push(event);
                console.log(JSON.stringify({ sim: 'reaction-release', role, stream, id: event.id, actionId: event.actionId ?? null }));
              }
            }, reaction.after).unref?.();
          }
        }
        json(response, 202, { kind: 'received', id: wire.id });
      } catch (error) {
        json(response, 400, { error: error.message });
      }
      return;
    }

    json(response, 404, { error: '地址不存在' });
  });

  server.on('error', error => {
    console.error(JSON.stringify({ sim: 'server-error', role, error: error.message }));
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    // 第一行必须是端口 JSON，供编排器解析。
    console.log(JSON.stringify({ port: server.address().port, role, label: plan.label }));
  });

  const shutdown = () => { try { server.close(() => process.exit(0)); } catch { process.exit(0); } };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
