# 商贸城临时雨棚 · 阵风联动与摊位安置（Node.js 本地联调）

纯 Node.js（>=24）实现，无第三方依赖。所有设备/风况/回执均为本地合成资料，
物理动作只做合成联调；约束（限风值、室内容量、交换区、行程刻度、设备分辨率）
全部取自随项目提供的 [`inputs.json`](./inputs.json) 物业设备表。

## 一句话结论

用 `npm run demo` 可在本地分别拉起控制器、风速、巡查岗、营业终端四个协议替身和
独立的“营业办理”进程，并用一轮**新风雨来件**验证：

- 新阵雨时段 `front` 可信阵风 `wx2=16 > 限 10`（邻楼挡风、`usable:false` 的主传感器
  `wx1` 低报 5 被排除）→ 共轨 r1 的旧棚 **a**（承在营大陈列 ca）与新棚 **b**（cb）
  按证据收回/迁移；
- `rear` 可信阵风 `wx3=4 ≤ 10` → 无关轨道 **r2 的棚 c**（新商户 cd）全程真实到位、持续营业，
  即“**局部可经营**”；
- r1 收回途中控制器链路真实中断 6 秒：系统不清空任何承接；断链期间巡查岗
  `walk-3` 凭**原动作 id + 单位 a** 匹配，只解除 a；错配的 `walk-4`（看到 b 却挂 a 动作）
  被隔离拒绝；
- cb 经商户确认 + 场馆实际 `admit` 转入室内（cc+cb = 2/2 容量）；递补商户 ce 想抢占
  ca 实际所在的 a 位，被暂缓排队；ca（`canMove:false` 的大陈列）标记 `deferred`，位置归属保留；
- 新风况 at=45 回到限内 + 新风况后的新巡查 `walk-5` 匹配 b 的原收回动作 → r1 `recovery.ready=true`。

核验器 `sim/verify.mjs` 对报告做 **31 项**断言，demo 与 `npm test` 的端到端测试共用。

## 运行

```bash
npm test                 # 18 个测试：资料协议、协议客户端/拆分、13 条域规则、真实多进程 e2e
npm run demo             # 真实节奏完整联调（约 25 秒），终端打印逐笔审计与 31 项核验
npm run demo:fast        # 时间线压缩到 x0.25（约 8 秒），用于快速自查
npm run split -- inputs.json scenario/feeds
                         # 把资料按顶层流拆成 {stream:[...]} 终端文件，供 tools/device-station.mjs 分别启动
```

`npm run demo` 产物在 `.run/`（已 gitignore）：

- `report.json`：完整状态快照（风况、棚态、动作台账、预留、admit、巡查匹配、拒绝回执、检查点、审计）
- `audit.jsonl`：逐笔审计（与 CLI 标准输出同内容）
- `logs/<role>.log`：四个独立终端进程的标准输出（含控制器收到的每条 `{wire}` 原始命令留痕）

也可以手工按资料 README 的方式分别启动静态替身，再让营业办理对接任意协议地址：

```bash
node tools/device-station.mjs inputs.json 4101          # 资料替身（GET /events、POST /commands）
# 或拆分后：node tools/device-station.mjs scenario/feeds/positions.json 4102
node src/cli.mjs --config <config.json>                 # 营业办理（配置见 sim/run-demo.mjs 的生成方式）
```

## 进程与数据流

```
风速终端(meteo流) ─┐
控制器终端(positions流 + /commands) ──► src/operations.mjs（轮询/偏移游标/断链重试/命令重发）
巡查岗终端(walkthrough流) ───────────► src/domain.mjs（证据状态机 + 分配/闸门/恢复）
营业终端(desk新来件 + indoor admit) ───► src/cli.mjs（营业办理进程，打印审计、写 report）
        ▲                                        │
        └──────── POST /commands {id,data.actionId,...} ◄─ 域产生的动作效果
```

- 协议客户端 `src/protocol.mjs` 严格实现资料协议：`GET /events?stream=&after=&limit=`
  返回 `{stream,items:[{offset,event}],next,complete}`；偏移只用于重取。
  `POST /commands` 的 202 `{kind:'received',id}` 只是传输收讫，**任何业务结论都以
  positions/walkthrough 的实物回执为准**。
- `sim/scenario-station.mjs` 与资料自带的 `tools/device-station.mjs` 讲同一协议，
  区别只是按 `sim/scenario-script.mjs` 时间线追加“新风雨来件”、按 `actionId`
  合成控制器回执，并在脚本窗口内真实销毁连接模拟旧设备断链。

## 关键规则到代码的映射

| 现场约束（题面/资料） | 实现位置 |
| --- | --- |
| 只有命令/`ack-*` 不能让未展开的棚承接 | `domain.#applyPosition`：`ack-retract/ack-deploy` 只记收讫；`test/domain.test.mjs` 断言 |
| 旧棚按限位判断、中间未知 | `end-open/end-closed` 才置 `open/closed`；巡查-only 收回把位置置 `unknown` |
| 新棚报行程；共轨两棚保留交换位置 | `planOutdoor`：b 行程能力 `[40,62]`，规划外侧分段 `[60,62]`，`crossesExchange` 拒绝正侵入 `[45,60]` 的方案（分段摆出） |
| 挡风主传感器读数不代表现场；缺段按可信范围 | `assessWeather/assessSectorAt`：仅 `usable===true` 且 `peak` 有限；每区域取自身最新 at 批次；无可信读数 → `unknown` 保守冻结 |
| 已营业大陈列位置受保护、换场只可暂缓、递补不得抢占 | ca(`cover:a,canMove:false`) 提交后风暴中转 `relocating`→收回闭合后 `deferred`；`planOutdoor` 对 `operating/relocating/deferred` 及 `lastHeld` 占位返回 `canopy-held`；ce 排队 |
| 收回途中断链不能把轨道全部空出 | `OperationsService` 抓取失败只置 `feedLinks`，域保留全部 placement/reservation；`controller-link-down` 检查点快照佐证 |
| 一名物业确认只解除他看到的装置，且确认要匹配原动作 | `#applyWalkthrough` 校验 `actionId` 存在且 `event.unit===action.unit`；匹配只清该棚 `motionActionId`；`walk-4` 单位错配进 `rejectedReceipts` |
| 新请求可分段摆出或转有容量的室内点 | 室外分段方案 + 三依据闸门；室内 `guide.indoor.capacity=2`，占用以 `indoor` 流实际 `admit` 汇总（不以请求 units 为准） |
| 下一段预留前要看见三方面依据 | 每次提交写 `bases={localAction,merchant,venue}` 与 `commit-<id>` 检查点；缺一保持 `action-pending/indoor-pending` |
| 恢复营业需新巡查收回结束 + 新风况；断链期确认匹配原动作 | `#evaluateRecovery`：风况全 safe、每个收回动作有物理或匹配巡查证据、且存在 `at >= 新风况at` 的新巡查；r1 在 walk-5(at46) 与风况 at45 后就绪 |
| 局部受限、无关轨道继续营业 | 风暴检查点 `operableNow=['c']`；全程无 c 的收回动作；最终 `operableNow` 仍仅 c；cd 在 c 上保持 `operating` |

## 测试构成

- `test/device-station.test.mjs`：资料自带协议测试（保持原样通过）。
- `test/domain.test.mjs`：13 条纯域规则，直接回放 `inputs.json` 的对照数据。
- `test/protocol-client.test.mjs`：`FeedClient` 对接**未修改的** `tools/device-station.mjs`，
  并验证 `tools/split-inputs.mjs` 拆分文件可被替身按流读取。
- `test/operations.e2e.test.mjs`：经 `sim/run-demo.mjs` 启动全部独立进程跑完整新风雨脚本，
  调用同一个 31 项核验器断言。

修改域逻辑后请至少运行 `npm test`；要看现场逐笔依据运行 `npm run demo`。
