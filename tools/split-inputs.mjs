#!/usr/bin/env node
// 把随项目提供的资料 JSON 按顶层数组流拆成各自的终端文件：
//   node tools/split-inputs.mjs inputs.json scenario/feeds
// 每个顶层数组写成 <name>.json（如 positions.json / walkthrough.json / meteo.json / desk.json），
// 可分别用 `node tools/device-station.mjs <file> <port>` 在不同终端独立运行。
// 非数组的约束段（guide）原样写入 table.json 供营业办理读取。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, basename } from 'node:path';

const [inputArg, outArg] = process.argv.slice(2);
if (!inputArg || !outArg) {
  console.error('用法: node tools/split-inputs.mjs <inputs.json> <out-dir>');
  process.exit(2);
}
const input = JSON.parse(await readFile(inputArg, 'utf-8'));
await mkdir(outArg, { recursive: true });

const written = [];
for (const [key, value] of Object.entries(input)) {
  if (Array.isArray(value)) {
    // 写成 { "<stream>": [...] }，可直接被 device-station.mjs 以 ?stream=<key> 提供。
    const file = join(outArg, `${key}.json`);
    await writeFile(file, JSON.stringify({ [key]: value }, null, 2) + '\n', 'utf-8');
    written.push(`${key}.json（{${key}}，${value.length} 条）`);
  }
}
const table = {
  canopies: input.canopies,
  guide: input.guide,
  railGeometry: input.railGeometry,
};
await writeFile(join(outArg, 'table.json'), JSON.stringify(table, null, 2) + '\n', 'utf-8');
written.push('table.json (约束段: canopies/guide/railGeometry)');
console.log(`已拆分 ${basename(inputArg)} -> ${outArg}:`);
for (const w of written) console.log(`  - ${w}`);
