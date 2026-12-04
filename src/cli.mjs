#!/usr/bin/env node
// 营业办理进程：node src/cli.mjs --config <config.json>
// 配置包含物业设备表路径、各终端协议地址、轮询节奏与运行时长。
import { readFile } from 'node:fs/promises';
import { OperationsService } from './operations.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    } else args._.push(a);
  }
  return args;
}

function formatEntry(e) {
  const t = e.ts ? new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  const tag = {
    'reservation-committed': '★提交',
    'reservation-deferred': ' 暂缓',
    'reservation-relocating': ' 迁移',
    'recovery-ready': '✔恢复',
    'patrol-confirmed': '巡查',
    'receipt-rejected': '拒绝',
    'feed-link-down': '断链',
    'feed-link-up': '复链',
    'weather-assessed': '风况',
    'action-issued': '命令',
    'limit-open': '限位',
    'limit-closed': '限位',
    'stroke-report': '行程',
    'indoor-admit': 'admit',
    'merchant-confirmed': '商户',
    'checkpoint': '检查点',
  }[e.code] ?? e.code;
  return `[${t}] ${tag.padEnd(6)} ${e.message}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config) {
    console.error('用法: node src/cli.mjs --config <config.json>');
    process.exit(2);
  }
  const cfg = JSON.parse(await readFile(args.config, 'utf-8'));
  const service = new OperationsService({
    ...cfg,
    onAudit: entry => console.log(formatEntry(entry)),
    onLog: line => console.log(line),
  });

  const shutdown = async (signal) => {
    console.log(`[ops] 收到 ${signal}，收尾并写报告...`);
    service.stop();
    try { await service.finish(); } catch (error) { console.error('[ops] 收尾失败:', error.message); }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const report = await service.run();
  console.log(`[ops] 最终可经营棚位: ${report.operableNow.map(c => `${c.id}(${c.rail}/${c.sector})`).join(', ') || '无'}`);
  console.log(`[ops] 报告 JSON: ${cfg.reportPath ?? '(未配置)'}`);
}

main().catch(error => {
  console.error('[ops] 致命错误:', error?.stack ?? error);
  process.exitCode = 1;
});
