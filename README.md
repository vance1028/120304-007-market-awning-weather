# 露天展棚的阵风联动与摊位临时安置

使用 Node.js 24 和 npm。设备标识、工况和往来订单均为本地合成资料。

## 现场资料

`canopies` 的 `rail` 标识共用位置，`resolution` 为限位或行程。 `meteo` 的 `covers` 表示代表区域，`peak` 为合成阵风单位，`usable` 为物业核过的可用证据。 `guide` 给阵风活动范围。`positions` 是控制器实报；`desk` 分别记录已营业、可迁移或运营已经安排的意图。

`railGeometry` 给共用交换区，行程同一轨使用相同的合成位置刻度。每个确定行程、限位或 `walkthrough` 仅约束对应棚。`desk` 的室内容量以场馆实际 `admit` 为准，待办仍须看到实物去向。

## 本地设备通讯

合成设备可在不同终端独立运行。同一资料可拆成各自的 JSON 文件，保留所需的来件流。默认监听 127.0.0.1 的临时端口，启动时输出端口 JSON。第二个参数可指定本地端口。

    node tools/device-station.mjs inputs.json
    npm test

从 GET /events 读取来件，以 stream 标明资料顶层的数组名。after 是已读取条数，从 0 开始，limit 为本页最多读多少条。该端点返回 stream、items、next、complete。items 每项有 offset 和原 event。偏移用于重复读取，不是设备动作号或时间。

向 POST /commands 发送 JSON，包含请求 id 和 data。替身把原始来件输出到标准输出，用 HTTP 202 及同一个 id 回复 received。这只是传输收讫；设备实况和动作结果以各业务来件为准。
