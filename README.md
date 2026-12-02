# 柜内照明回路的分组试亮与现场交还

所有灯带及电流均为合成刻度。ambient 表示环境光变化，观测 type=contact 不受该变化影响。routes 是旧图中待证的两个候选关系。sameLeads 指共用输出，允许亮度档由灯带型号给定。写入确认和光输出是不同事件。 换线更改共同的装配代次。两条独立回路可用同代次的分别试亮确定，收到实际场景亮态时才确认整键交付。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式（`inspect-inputs.mjs`）。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

## 联调工具 commission.mjs

零依赖 Node ESM 工具（Node 22），把 `inputs/case.json` 中的设备试亮记录 `result`、候选连线 `routes`、灯带型号 `lights`、场景 `scenes` 与动作流 `actions` 作为本地项目资料，完成：

- 按**装配代次 mount** 裁决候选连线（换线产生新代次，不同代次记录不混算）；
- 区分独立感光贴 `type=contact` 的真实亮态与 `type=ambient`（尤其 `ambient=changed` 柜门打开光线偏差）；
- 用电流合成刻度（单段 1 档=4、2 档=6，共用输出按段累加）做电气佐证；
- 逐档匹配场景，**不同亮度命令不累加为一次观测**；
- 用同代次单端分别试亮确认**隔离端**，只有隔离成立才判定两套场景可相反操作；
- 判定每个 `面板×场景` 按键在当前连线下能否实现、有无匹配亮态证据、能否签字交还；
- 为“一格亮另一格暗且已证连线做不到”的原场景留下**冲突来源 + 可交付降级选项 + 换线解决路径**，履历永久保留；
- 重放动作流并维护按键履历、试亮窗口与交还安全：已交还且无窗口授权的格子不会被试亮点亮；
- 强制交还门禁：`writeAck`（面板收到写入）≠ 实际亮态，必须再有匹配的 contact 亮态确认且时序正确，才能 `handover`；
- 支持增加柜体/面板/场景、接收反馈、调整单端试亮、查询某键能否交还、JSON 状态持久化与可选本地 HTTP 接口。

### 直接看结论

```sh
node commission.mjs                 # 对内置 inputs/case.json 输出完整 JSON 报告
node commission.mjs --text         # 中文文本报告（裁决/交付板/冲突/安全/下一步）
node commission.mjs status          # 交付板摘要
node commission.mjs key owner read  # 查看某键究竟能否交还（JSON）
node commission.mjs key owner read --text
node commission.mjs help
```

### 安装工现场流程（项目状态保存在 .commission/project.json）

```sh
node commission.mjs replay                      # 重放 case 的 actions，落盘状态并写 .commission/report.json
node commission.mjs handover owner --scene read --at 12   # 门禁不满足时退出码 1 并列出阻塞
node commission.mjs write  owner read --at 10             # 登记按键写入回执（仅面板已收）
node commission.mjs light  owner read --at 11             # 登记现场实际亮态，自动匹配 obs-4
node commission.mjs handover owner --scene read --at 12   # 证据齐备，签字交还
node commission.mjs key owner read             # 复核 delivered=true
```

试亮与安全：

```sh
node commission.mjs window owner 7 9           # 打开 t∈[7,9] 的试亮授权窗口
node commission.mjs trial read --at 8         # 场景试亮规划 + 安全检查 + 登记
node commission.mjs trial --out o1 --level 2 --at 8   # 单端通断/调档试亮
node commission.mjs verify read all study --at 8      # 多场景逐个验证
node commission.mjs trial read --at 6 --strict # 未授权点亮受保护格子时退出码 3
```

扩展项目（增加柜体和面板后仍可继续联调）：

```sh
node commission.mjs add-light C --modes 0,1
node commission.mjs add-panel kitchen --lights C
node commission.mjs add-scene kitchen-on --set C=1
node commission.mjs feedback kitchen --text "业主反馈……" --scene kitchen-on --at 20
node commission.mjs key kitchen kitchen-on
node commission.mjs history owner read
```

所有命令默认输出 JSON；`--input <case.json 或资料目录>` 可换资料，`--state <path>` 可指定项目状态文件。

### 本地 HTTP 联调接口

```sh
node commission.mjs serve --port 8787           # 默认 127.0.0.1:8787，变更自动持久化
curl -s http://127.0.0.1:8787/api/report
curl -s http://127.0.0.1:8787/api/keys/owner/read
curl -s -X POST http://127.0.0.1:8787/api/feedback -H 'content-type: application/json' \
  -d '{"panel":"owner","scene":"read","text":"反馈内容"}'
```

接口：`GET /healthz`、`GET /api/report`、`GET /api/status`、`GET /api/keys/<panel>/<scene>`；
`POST /api/feedback|trial|write|light|handover|window|rewire|add-light|add-panel|add-scene`。
门禁/参数错误返回 HTTP 409 与结构化 `{error,code}`。

### 代码结构

- `commission.mjs`：CLI 入口与库 API 再导出（`loadCase`、`CommissionProject`、`buildReport` 等）。
- `src/analysis.mjs`：证据分级、电流模型、按代次路线裁决、场景可行性/命令规划、观测匹配、隔离确认、冲突与降级构造。
- `src/project.mjs`：项目状态、动作流重放、按键生命周期与交还门禁、试亮安全规划、窗口/履历/反馈、JSON 持久化。
- `src/report.mjs`：交付报告装配与中文文本视图。
- `src/server.mjs`：零依赖本地 HTTP 接口。
- `commission.test.mjs`：24 项规则与 CLI/API 测试；`inspect-inputs.test.mjs` 为资料检查器测试。`npm test` 运行全部 27 项。

## 对 inputs/case.json 的判定结论

| 按键 | 结论 | 依据 |
| --- | --- | --- |
| `owner/all`（L=1,R=1） | **已交付并交还**（t=5 签字） | mount1 已证连线 `together`（o1 共用 L/R）；`writeAck@3`、`lightAck@4` 匹配 `obs-2`（L/R contact=1、电流 8）、`handover@5`。换线后履历保留。 |
| `owner/read`（L=2,R=0） | 旧代次冲突留档；换线后**工程上已可交付**，补写入+亮态后可签字 | mount1 `together` 下 o1 共用 L/R 且单端只有一档，无法一格 2 档一格 0；冲突 `conflict-owner-read@mount1` 记录来源（`obs-1/obs-2` 证据 + 共用返回线 + R 仅 0/1 档）与降级项 `all`、全关。t=8 换线进入 mount2 `separate`，`obs-3`（o2→R，L=0）与 `obs-4`（o1@2→L=2，R=0，电流 6）同代次隔离确认；`try read@8` 与 `lightAck@8` 匹配 `obs-4`，且在窗口 `[7,9]` 内、安全放行。动作流中缺该键的 `writeAck`，故需按上面的现场流程补齐写入与写入后亮态再交还。 |
| `study/study`（X=1） | **可交付**（独立回路，最后 `offer study` 待走完写入/亮态/交还） | `o3→X` 在两条候选图中相同，`obs-5`（contact X=1、电流 4）对两图均成立；`control.independent="study"`。L/R 换线只影响其供电关系，不影响早已证实的 X。 |

关键甄别：

- `obs-1`（t=1，`ambient=changed`）中 R 的 `type=ambient,value=1` 是柜门打开的光线偏差，**不作为 R 亮态证据**；同条记录 L 的 `contact=1` 与电流 8（反推 o1 带 2 段负载）仍支持共用关系。
- mount1 的 `separate` 被 `obs-2`（o1@1 时 R contact=1、电流 8 而非 4）推翻；mount2 的 `together` 被 `obs-3`（o2 本应无 lead 却带动 R、电流 4）与 `obs-4`（o1@2 电流 6 只够 1 段、R contact=0）推翻。
- 试亮安全：`handover owner@5` 后，t=6 且无窗口时任何通电 L/R 的试亮都会被拦截；t=8 的 `try read` 因 `openTrialWindow owner 7 9` 授权而放行，且只通电 L（R 目标 0）。

## 测试

```sh
npm test
```

测试覆盖：证据分级与环境光排除、亮度不合并、按代次路线裁决、场景可行性与型号档位、隔离端确认、冲突来源/降级/解决路径、动作流重放、交还门禁时序、试亮窗口安全与多场景逐个验证、合成最小项目、换线后履历保留、增加柜体面板与反馈持久化、CLI 黑盒流程、HTTP 接口。
