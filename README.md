# pi-herdr-subagents

给 Herdr 中的 Pi 加上子任务状态同步和只读观察窗口。主会话结束本轮、后台子任务仍在执行时，Herdr 继续显示 `working`。扩展不创建子任务，不更改调度方式，也不要求主会话调用 `bg_wait`。

面向 Windows，开发环境为 Herdr 0.9.0、Pi 1.10.0、pi-subagents 0.90.0、Node.js 26.12。需要 `node` 和 `pi` 在 Herdr 新分屏的 PATH 中可用，Node.js 版本须满足 Pi 的要求（此版本为 22.19+）。不需要 `npm install`。未验证 macOS、Linux 或远程会话。

## 先试分屏，不替换现有集成

在 **Herdr 里的新终端** 用 PowerShell 切到此包根目录，运行：

```powershell
$pkg = (Get-Location).Path
pi -e "$pkg"
```

在 Pi 里输入 `/herdr-subagents`。如果全局扩展目录里有 `herdr-agent-state.ts` 或 `.js`，本包会提示并停用自己的状态上报，保留分屏功能。**此时原来的提前完成提示仍可能出现。** 退出这个 Pi 即结束试用。`-e` 不会把本包加入长期配置。

## 启用完整功能

`herdr:pi` 只能有一个状态上报者。先等所有子任务结束，再退出其他 Pi 会话；下列操作会改变用户级配置。不要在有工作流运行时 `/reload`。使用非默认目录、自己修改过官方文件或装过其他状态扩展时，请先备份并核对，勿直接卸载。自动检测仅覆盖当前 Pi 配置目录 `extensions/herdr-agent-state.{ts,js}`，**不检测**其他位置、别名或第三方包；即使文件被过滤掉但仍在原位，也会保守地关闭上报。

在包根目录下的 PowerShell 先注册并确认本地包。Pi 直接使用该目录，安装后请勿移动它。

```powershell
$pkg = (Get-Location).Path
pi install "$pkg"
pi list
herdr integration status
```

确认 `pi list` 有这个包且没有其他第三方状态上报者。若使用的是 Herdr 自带的 Pi 集成，**仅在决定切换后**执行：

```powershell
herdr integration uninstall pi
herdr integration status
```

如果卸载失败，停止切换；不要手工删除原文件。若原本就没有官方集成，跳过卸载。重新在 Herdr 中启动 `pi`，输入 `/herdr-subagents`，应看到 `working`、`blocked` 或 `idle`，而不是“状态上报关闭”。

### 更新已安装的本地包

更新源码后，等主代理、压缩和后台任务都结束，再在每个已打开的 Pi 窗口执行一次 `/reload`。无需重装本包或重启 Herdr。Windows 上从官方 v8 集成切换后，若 Pi 显示 `Working` 而 Herdr 一直显示 `idle`，也可这样恢复。下一轮对话时检查 Herdr 的状态灯，空闲时灯不亮是正常的。

重载时，本包会核对 Herdr 已绑定的会话 ID 或文件路径，沿用与当前 Pi 匹配的标识。若提示会话不匹配，本包不会覆盖其他会话的状态；请先核对所在窗口和会话。若只是读取窗口失败，恢复连接后可执行 `/herdr-subagents sync`。

### 手动验收

1. 在 Pi 里明确让主代理并行启动两个有实际工作量的只读后台子任务，要求它先交还控制权，等收到结果后再汇总。正常分屏不抢输入焦点。请注意实际模型调用会产生用量。
2. 主代理这一轮结束后，检查 Herdr 仍显示 `working`。第一个子任务结束后只回收对应分屏，另一个仍能更新；最后一个结束且主代理完成汇总后，才应显示 `idle` 或 `done`。
3. 通过 `/subagents-fleet` 对照任务。手动关闭一个观察窗口不应终止对应子任务。用户交互弹窗优先显示 `blocked`。

### 回退

等运行中的工作结束并退出 Pi。在包根目录执行以下命令；如之前使用其他源，按 `pi list` 给出的实际源移除。若仅使用 `-e` 试用，无需移除。

```powershell
pi remove "$pkg"
pi list
```

确认已移除本包，且之前确实卸载过官方集成，才运行 `herdr integration install pi`。然后重启 Pi。不要将两个上报者同时启用。

## 设置

在启动 Pi 前设置环境变量，改动需重启该 Pi。示例：`$env:PI_HERDR_MAX_PANES = '0'` 关闭观察分屏，保留状态同步和原生窗口核对；`Remove-Item Env:PI_HERDR_MAX_PANES` 恢复默认。分屏数量限制不影响实际子任务并发。

| 环境变量 | 默认 | 说明 |
| --- | ---: | --- |
| `PI_HERDR_STATUS` | 1 | 0 禁用状态上报；1 在未检测到官方集成时启用 |
| `PI_HERDR_MAX_PANES` | 2 | 0–6；0 关闭分屏。释放名额后按快照顺序补入仍在运行的任务 |
| `PI_HERDR_KEEP_FAILED` | 0 | 1 保留 `failed`、`partial`、`rejected` 窗口直到手动清理或会话结束；占用名额 |
| `PI_HERDR_CLOSE_MS` | 1200 | 0–60000；任务结束后保留窗口的毫秒数，不含关闭确认时间 |
| `PI_HERDR_IDLE_MS` | 1500 | 0–30000；最后一个忙碌信号释放后延迟上报空闲，减少主会话重新唤醒时的误报 |

- `/herdr-subagents [status]`：查看本包的状态、忙碌信号数和窗口用量。`busy` 是持有的信号数，不等于子代理数，也不是 Herdr 服务器的回执。
- `/herdr-subagents sync`：重新上报当前状态并读取最新异步任务快照。不会重启或停止子任务。
- `/herdr-subagents clear`：回收保留的失败窗口，不清除任务或历史记录。

## Windows 原生子 Tab：接管、追加与交还

由父 Pi 通过原生 Subagent 显式选择本机 Herdr 执行。**父、子 Pi 都要加载本扩展和支持 `pi-subagents:herdr-control:v1` 的原生版本**；只给父 Pi 传 `-e` 不保证子 Pi 会加载。接管功能此前单独验证的组合为 Herdr TUI 0.9.5（协议 22）、Pi 1.10.0、`pi-subagents` 提交 `71396b3bb585702dd5ad5874960bd3223c721557`，不能仅凭包版本号判断支持。未启用原生 Tab 的任务仍按原方式观察。

1. **查看**：切到子 Tab 不会接管。父 Pi 执行 `/herdr-subagents status`，按需查看原生端确认属于当前父会话的接管与交还记录。按 `runId / requestId` **同时**核对任务和轮次；Pane、标签、焦点和 `herdrTab` 都不是操作凭据。
2. **接管**：在子 Pi 输入 `/herdr-subagents takeover`，或直接提交追加指令。用户仍可输入。新输入使旧结果失效，原生端撤销尚未投递的自动指导；失焦、旧通知、`sync`、`clear` 或重载都不等于交还。其他任务独立运行。
3. **交还**：处理完草稿并等子 Pi 完成本轮后，在子 Pi 输入 `/herdr-subagents handback`。宿主复查本地会话、活动、队列和草稿，由原生端核实父子归属、终端、最新请求、队列、结果及交付条件。只有本次显式交还收到同一任务和轮次的 `automatic` 确认才解除保护。

若首轮仍在执行，父 Pi 的原工具调用返回最新轮次的结果；若原结果已交付，追加结果通过原生通知送达。未追加输入的交还和重复交还不重复投递。**交还不是验收，`settled` 也不授权关窗。** 本扩展不会向原生 Tab 发键或关闭它，`clear` 仅回收本包保留的失败观察分屏。

若仍忙或有队列、草稿，处理后再明确交还。原生接口缺失、身份或轮次不符、交付结果不明时保留现场，回原父会话核对，不重发不确定的请求。接管时子 Pi 请求上报 `blocked`，Herdr 确认后会拒绝 `agent.prompt`；状态上报关闭、延迟或失败时不能依赖这一层拦截。旧原生版本只有宿主本地保护，不保证撤销已排队输入或正确交付新结果。

## 机制和边界

- 观察分屏仅在 Herdr 的 Pi 根 TUI 生效，跳过 RPC、print、JSON 和被标记为子进程的运行器。`ui_prompt_*` / `herdr:blocked` 优先，其次是主代理活动、上下文压缩或 `herdr:busy`，最后才是空闲。压缩成功、取消或失败时只释放压缩信号，不影响仍在运行的任务。状态依赖 pi-subagents 成对发送信号；防抖时间不是主代理一定会再醒来的保证。此包不拦截其他扩展或系统自己的通知。
- 异步进度通过 `subagents:rpc:v1:request` 的只读 `status` 和任务变化事件更新，前台单任务通过 `task:subagent:lifecycle` 和工具进度事件更新。不为排队任务或工作流协调器额外开窗。只显示可用的名称、工具、计数、时间和最近进度，不等于完整转录；详情用 `/subagents-fleet`。
- 当原生 pi-subagents 在前台生命周期、`subagent:async-started` 或 RPC v1 任务快照中报告 `herdrTab` 正在启动（`launching`）或已附着（`attached`）时，不为同一运行另开观察分屏。重载后通过异步快照重新识别。未报告原生 Tab 的任务仍按原规则观察。
- 在 Windows Herdr 0.9.5（协议 22）中，即使设为 `PI_HERDR_MAX_PANES=0`，父 Pi 发现原生 Tab 后仍会订阅窗口事件。受管子 Pi 只处理自己的状态和交互，不发起父端 `status` 查询、不订阅父端窗口事件，也不开观察分屏。订阅确认、相关窗口变化或 `/herdr-subagents sync` 会触发只读核对：先读原生 `status`，再对照 `session.snapshot` 中父子窗口的 Workspace、Tab、Pane、终端及 Pi 会话。断线时尝试重订阅；若握手失败或重连后再次中断，等待新的任务更新或手动 `sync`，不会轮询。
- 服务标记变化、快照失效或身份冲突时提示“待核对”，不重派任务、不为该运行补开分屏。`herdrTab` 只提供显示去重和位置线索；首次看到窗口不能证明其中的进程属于原运行。窗口事件和状态不代表任务结果，也不授权输入或关闭原生 Tab。运行、子会话、请求轮次和未处理结果由原生 pi-subagents 核实。
- 观察器使用本机命名管道或 Unix socket，不上传数据。不会把任务原文、工具参数或会话文件作为命令传入。但名称和进度来自子任务，可能含敏感内容，分享屏幕前请留意。和其他 Pi 扩展一样，仅在信任的本机环境运行。
- 只向本包新建并再次确认身份的分屏发送固定启动命令。窗口自己核对 pane、terminal、tab、workspace 和进程后才申请关闭。Herdr 0.9.0 在 Windows 上可能仅报告外层 Shell，此时还需要本次生成的可见随机标记，并再次核对 Shell 和窗口。检查失败、窗口被移动或被其他 Agent 接管时，宁可保留窗口也不强关。若启动失败请检查新分屏的 `node --version`，必要时手动关闭空窗口。
- 窗口放大、空间不足、进度接口不可用时可能无法分屏；状态同步与分屏相互独立。退出、重载、切换会话时通知观察器退出；子任务的存续由 pi-subagents 自身决定。

## 测试

`npm test` 使用 Node 内置测试器，不要求运行 Herdr 或调用模型。重连回归使用本地模拟服务及合成的 Pi 事件和快照。`test/interaction.test.js` 通过 Pi 命令、输入事件及模拟的原生控制应答覆盖父子观察范围、输入与回执交错、身份变化、重复交还和结果不明，需 Windows 和支持 `module.registerHooks` 的 Node。这些测试不代替真实委派或断线恢复验收。

在隔离 Windows 环境验证接管时，从父 Pi 分别发起两次独立原生委派：一次在首轮执行中追加，另一次在首次交付后追加。确认交还前新结果不送达，交还后父方只收到一次与最新标识匹配的答案。再试只查看、只接管不追加、重复交还，以及接管期间让另一个任务交付；核对焦点和窗口留存，不按终端文本判断任务成功。

`checks/herdr.js` 是可选的 Windows 集成测试，需在 Herdr 终端的包根目录执行。以下为 Pi 1.10.0 默认托管安装路径，其他安装需调整。测试会创建唯一命名的临时 Herdr 会话和隔离 Pi 目录，启动离线 Pi TUI，结束后清理自己创建的会话；不修改用户配置。仅测试代码依赖指定版本的内部模块路径。

```powershell
$env:PI_HOST_DIR = "$HOME\.pi\agent\install\releases\1.10.0\node_modules\@earendil-works\pi-coding-agent"
$env:PI_CHILD_DIR = "$HOME\.pi\agent\npm\node_modules\pi-subagents"
node checks/herdr.js
```

测试进程用真实 Pi 加载器、pi-subagents 状态和 RPC 模块驱动本包；主会话事件和子任务数据为模拟输入。真实 Herdr 服务、终端识别、分屏、观察器、焦点和自动回收参与验证。测试还会复现 Herdr 0.9.0 从 ID 切换到路径后状态停在空闲的问题，通过读取实际窗口状态验证重载恢复、原路径绑定保留及压缩结束后的状态。它不调用模型，不能替代真实委派、通知弹窗和桌面观感验收。
