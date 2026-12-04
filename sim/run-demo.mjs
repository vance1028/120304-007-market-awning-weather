#!/usr/bin/env node
// 本地联调编排：分别启动控制器/风速/巡查岗/营业终端四个协议替身，
// 再以独立进程启动营业办理（src/cli.mjs），用新风雨时间线验证“局部可经营”。
//   npm run demo                 # 真实节奏（约 25 秒）
//   SIM_TIME_SCALE=0.25 npm run demo   # 压缩节奏（测试/快速自查）
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyReport, formatVerification } from './verify.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

const ROLE_STREAMS = {
  controller: ['positions'],
  weather: ['meteo'],
  patrol: ['walkthrough'],
  office: ['desk', 'indoor'],
};

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* noop */ }
    }, timeoutMs);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

async function spawnStation(role, scale, workdir, { live }) {
  const logPath = join(workdir, 'logs', `${role}.log`);
  await mkdir(dirname(logPath), { recursive: true });
  const child = spawn(NODE, [join(repoRoot, 'sim', 'scenario-station.mjs'), '--role', role, '--scale', String(scale), '--port', '0'], {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  const rl = createInterface({ input: child.stdout });
  let port = null;
  rl.on('line', (line) => {
    lines.push(line);
    void appendFile(logPath, line + '\n').catch(() => {});
    if (live) process.stdout.write(`[${role}] ${line}\n`);
    if (port === null) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.port) port = parsed.port;
      } catch { /* 首行之外的 JSON 才是日志；端口行一定是首行 */ }
    }
  });
  child.stderr.on('data', chunk => {
    const text = chunk.toString();
    lines.push(`[stderr] ${text}`);
    void appendFile(logPath, `[stderr] ${text}`).catch(() => {});
    if (live) process.stderr.write(`[${role}:stderr] ${text}`);
  });
  child.on('exit', (code) => lines.push(`[exit code=${code}]`));

  const deadline = Date.now() + 10000;
  while (port === null && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`终端 ${role} 启动失败`);
    await new Promise(r => setTimeout(r, 30));
  }
  if (!port) throw new Error(`终端 ${role} 未输出端口`);
  return { role, port, child, lines, logPath, streams: ROLE_STREAMS[role] };
}

export async function startDemo(options = {}) {
  const scale = options.scale ?? Number(process.env.SIM_TIME_SCALE || 1);
  const workdir = options.workdir ?? join(repoRoot, '.run');
  const live = options.live ?? false;
  await mkdir(workdir, { recursive: true });

  if (live) console.log(`\n=== 商贸城雨棚联动 · 新展会本地联调（时间缩放 x${scale}）===`);
  // 四个终端并行启动，压缩时间线时避免串行启动造成的时钟偏移。
  const stations = await Promise.all(
    Object.keys(ROLE_STREAMS).map(role => spawnStation(role, scale, workdir, { live })),
  );
  const portByRole = Object.fromEntries(stations.map(s => [s.role, s.port]));
  if (live) console.log(`[orchestrator] 终端端口：${JSON.stringify(portByRole)}`);

  const pollIntervalMs = Math.max(30, Math.round(150 * scale));
  const durationMs = Math.max(4000, Math.round(22000 * scale));
  const feeds = {};
  feeds.positions = { base: `http://127.0.0.1:${portByRole.controller}` };
  feeds.meteo = { base: `http://127.0.0.1:${portByRole.weather}` };
  feeds.walkthrough = { base: `http://127.0.0.1:${portByRole.patrol}` };
  feeds.desk = { base: `http://127.0.0.1:${portByRole.office}` };
  feeds.indoor = { base: `http://127.0.0.1:${portByRole.office}` };

  const config = {
    tablePath: join(repoRoot, 'inputs.json'),
    reportPath: join(workdir, 'report.json'),
    auditPath: join(workdir, 'audit.jsonl'),
    pollIntervalMs,
    durationMs,
    feeds,
  };
  const configPath = join(workdir, 'ops-config.json');
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');

  const transcript = [];
  const cli = spawn(NODE, [join(repoRoot, 'src', 'cli.mjs'), '--config', configPath], {
    cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const cliRl = createInterface({ input: cli.stdout });
  cliRl.on('line', (line) => {
    transcript.push(line);
    if (live) process.stdout.write(line + '\n');
  });
  let cliStderr = '';
  cli.stderr.on('data', chunk => {
    cliStderr += chunk.toString();
    if (live) process.stderr.write(chunk);
  });

  const exit = await waitForExit(cli, durationMs + 20000);
  for (const s of stations) {
    try { s.child.kill('SIGTERM'); } catch { /* noop */ }
  }
  await Promise.all(stations.map(s => waitForExit(s.child, 5000)));

  let report = null;
  if (existsSync(config.reportPath)) {
    report = JSON.parse(await readFile(config.reportPath, 'utf-8'));
  }
  const verification = report ? verifyReport(report) : { ok: false, checks: [{ name: '报告生成', ok: false, detail: cliStderr || `CLI exit=${exit.code}` }], passed: 0, total: 1 };

  // 控制器进程标准输出中的 wire 留痕，证明命令确实发到了独立运行的控制器替身。
  const controllerLog = stations.find(s => s.role === 'controller').lines.join('\n');
  const wireProof = ['act-deploy-b-cb', 'act-deploy-c-cd', 'act-retract-a-30', 'act-retract-b-30']
    .map(id => ({ actionId: id, logged: controllerLog.includes(id) }));

  return { scale, workdir, configPath, exit, report, verification, transcript, cliStderr, wireProof, stationLogs: Object.fromEntries(stations.map(s => [s.role, s.logPath])) };
}

async function main() {
  const result = await startDemo({ live: true });
  console.log('\n=== 核验（三方面依据 / 证据门槛 / 交换区 / 断链匹配 / 容量 / 恢复）===');
  console.log(formatVerification(result.verification));
  console.log('\n=== 控制器替身 wire 留痕（独立进程 stdout）===');
  for (const w of result.wireProof) console.log(`${w.logged ? 'FOUND' : 'MISS '}  ${w.actionId}`);
  console.log(`\n产物目录：${result.workdir}`);
  console.log(`报告：${join(result.workdir, 'report.json')}`);
  console.log(`审计：${join(result.workdir, 'audit.jsonl')}`);
  console.log(`终端日志：${JSON.stringify(result.stationLogs, null, 2)}`);
  const wireOk = result.wireProof.every(w => w.logged);
  if (!result.verification.ok || !wireOk || result.exit.code !== 0) {
    console.error(`\nDEMO FAILED: cli exit=${result.exit.code} signal=${result.exit.signal} wireOk=${wireOk}`);
    if (result.cliStderr) console.error(result.cliStderr);
    process.exit(1);
  }
  console.log('\nDEMO OK：新风雨下来后仅 r2/c 局部可经营，r1 经匹配确认安全收回并具备恢复依据。');
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main().catch(error => { console.error(error); process.exit(1); });
