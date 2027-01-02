# WorkBuddy：不支持（agent-mesh）

更新：2027-01-02

**结论：agent-mesh 不支持 WorkBuddy。**

截至 WorkBuddy 5.13.2（2027-01-02），WorkBuddy 桌面端没有面向外部程序的本地控制接口，WorkBuddy 侧也实测确认第三方无法实现真正的桌面会话桥。因此 agent-mesh 不提供对 WorkBuddy 的支持：既不能控制 WorkBuddy 桌面窗口里的会话，也不能让任务出现在 WorkBuddy 桌面窗口里。

## 为什么做不到

- WorkBuddy 桌面会话服务（`wb:conversations:list/create/get/sendPrompt/cancel/...`）只存在于桌面 daemon 进程内；daemon 与主进程之间是私有 stdio 通道（逐行 JSON），外部进程连不进去，daemon 监听的其他本地端口不是会话 API。
- WBIPC 命名管道只暴露 `wb.entitlement`、`wb.request`、`wb.slidep-telemetry`、`wb.wecom-a2a`，没有会话通道；`wb.request` 只是受限 HTTP 代理。
- 第三方扩展不能声明开机常驻（`resident:true` / `onStartup`），且扩展安装需要官方签名；Electron `app.asar` 完整性校验也阻止修改安装文件注入。
- 之前（0.4.0）曾按“本地桥契约”加入 `workbuddy` / `workbuddy-desktop` 适配器、`agent-mesh-workbuddy-login` 登录助手与桥协议；WorkBuddy 侧据此实现过一版临时桥（`workbuddy-bridge` v0.1.0），但它后端是 WorkBuddy CLI 运行时，不是桌面 daemon——会话不会出现在 WorkBuddy 桌面窗口，不算真正支持 WorkBuddy。该临时桥与 WorkBuddy 的独立网关/自启已被停用删除，agent-mesh 的支持声明已撤回。
- 本仓库不使用 UI 自动化、不直接写 WorkBuddy 数据库/会话文件、不逆向内部管道来“硬做”支持。

## 如果以后要支持

需要 WorkBuddy 官方在其桌面 daemon 内提供一个受认证的本地接口（例如仅监听 127.0.0.1 的随机端口 + 随机 Bearer token 的本地回环桥，映射 `session:list/create/sendMessage/cancel/event` 等会话能力），或官方提供 ACP/HTTP 服务端模式。在官方接口落地前，agent-mesh 不会提供 WorkBuddy 支持。

## 变更记录

- 2027-01-02：由「WorkBuddy 接入（0.4.0）」改为「WorkBuddy：不支持」。依据：WorkBuddy 5.13.2 官方无本地控制接口、第三方桥无法实现真桌面会话（WorkBuddy `workbuddy-desktop-true-bridge-report.md`）；老板 2027-01-02 指示「明确不支持workbuddy」。
