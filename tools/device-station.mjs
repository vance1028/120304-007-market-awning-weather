import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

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
  const value = JSON.parse(Buffer.concat(chunks));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.id !== 'string' || !value.id || !Object.hasOwn(value, 'data')) {
    throw new Error('命令需要 id 与 data');
  }
  return value;
}

export function deviceServer(input, observe) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/events') {
      const stream = url.searchParams.get('stream');
      const rawAfter = url.searchParams.get('after') ?? '0';
      const rawLimit = url.searchParams.get('limit') ?? '50';
      const events = Object.hasOwn(input, stream) && input[stream];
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
        observe(wire);
        json(response, 202, { kind: 'received', id: wire.id });
      } catch (error) {
        json(response, 400, { error: error.message });
      }
      return;
    }
    json(response, 404, { error: '地址不存在' });
  });
}

async function main() {
  const [path, rawPort = '0'] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!path || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('须提供资料文件和有效端口');
  const input = JSON.parse(await readFile(path, 'utf-8'));
  const server = deviceServer(input, wire => console.log(JSON.stringify({ wire })));
  server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

