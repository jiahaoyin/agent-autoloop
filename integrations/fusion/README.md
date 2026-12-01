# Fusion 工单桥接

在 Fusion 服务同一账户下安装 Node.js 24 及支持 `headless --session-id`、`--approval-policy` 和 stdin 的 DSH。保留 Autoloop 仓库或完整发布目录，在 Fusion 设好 `FUSION_AUTOLOOP_ROOT`，可在启动服务的 PATH 中提供 `dsh`。需要指定本机自定义启动程序时，使用绝对路径 `FUSION_DSH_PROGRAM`。桥接入口直接使用 Node.js 运行。

```text
node integrations/fusion/bridge.ts probe
node integrations/fusion/bridge.ts run
```

`probe` 在 stdout 输出一个 JSON 对象，包含 `protocol: 1`、`version`、`available`、`dsh_available`、`models` 和 `message`。`available` 表示不依赖模型的执行环境巡检可用。`dsh_available` 表示 DSH 启动参数和本机配置可用。模型出现在列表中只代表配置可识别，实际连接还取决于凭据和提供方。`default` 优先使用 DSH Web 配置中满足导入条件的默认自定义模型，其他情况下采用 headless 自带的默认模型。显式值为 `provider/model`，模型名本身可以含斜杠。

`run` 在 stdin 接收一个 UTF-8 JSON 对象。请求最多 2 MiB。

```json
{
  "protocol": 1,
  "id": "demo",
  "revision": 1,
  "template": "inspection",
  "model": "default",
  "instructions": "检查本机执行环境",
  "materials": "",
  "workspace": "D:/Fusion/dispatch-workspaces/demo/work",
  "history": []
}
```

Fusion 创建并校验专用目录 `<id>/work`，同时管理工单身份、权限和并发。同一工单使用同一工作目录和模板。`revision` 是单调递增正整数，可跳号。`history` 为从旧到新的 `{role,text,at}` 列表。收到用户回答后，在新的派发请求中提交 `answer`，同时带回上一轮的 `session_id`。对于保留完整历史的调用端，也可通过附加新的 `role: "user"` 记录传入回答。桥接将答复登记到 Autoloop 的原问题，并把回答派给同一 DSH 会话。

stdout 每行一个 JSON 帧。`started` 含 `run_id` 及已知的 `session_id`。DSH 发出会话身份后，桥转发 `session` 帧。最后一帧为 `result`，含 `state`、`text`、`run_id` 和已知的 `session_id`。`state` 可为 `succeeded`、`waiting`、`failed`。请求拒绝或查询到同 revision 的既有结果时可以直接返回 `result`。执行结果由该帧判断，进程退出码用于识别桥本身异常。

## 模板与本机模型

| 模板 | 执行范围 |
| --- | --- |
| `inspection` | 实际执行本机 Node 版本探测，读取工作区构建标记和常用脚本声明。证据写进 Autoloop 回执。 |
| `website-preview` | DSH 在工单工作区编辑本地静态入口和相对路径资源。交付前核对工作区根目录的 `index.html` 或 `dist/index.html` 有正文。模板采用 `batch-company-website-generator` 的文档映射、响应式、可访问性和过渡检查规则。 |
| `android-plan` | DSH 以 `read-only` 检查本地工程材料和包配置，按 `ios-androidization` 的相关规则整理执行及验收计划。 |

官网和安卓模板在本机核对对应 Skill 的名称、来源指纹和适用章节，并给 DSH 限定范围的执行约定。 可由管理员设置 `FUSION_WEBSITE_SKILL_FILE` 或 `FUSION_ANDROID_SKILL_FILE` 指向已安装 Skill，其他默认位置见 `template-rules.ts`。官网预览只允许本工单目录内的文件工具。安卓仅开放读取和检索。模型工具的文件检查会解析物理路径。Shell、网页、插件、MCP、出图、仓库推送、发布、打包和目录清理均不属于这两个模板的动作。

桥读取 DSH 自己的组合配置，并返回可用的模型 ID。显式选择 Web 独有的自定义 provider 模型时，桥把该模型和原服务地址、认证引用写入本工单的 DSH overlay。仅当 Web 已启用同一 DSH 凭据和授权插件且配置一致时，桥在本轮启用这些插件。含自定义请求头或地址内联凭据的 Web 路由无法移植。原配置、凭据文件和授权记录由 DSH 管理。凭据或模型不可用时，桥返回分类后的诊断文字。

## 执行记录与验证

每张工单在 `work` 的同级目录 `private` 保存桥执行日志和 Autoloop 的 `hub.db`、规则及 master key。工单经过规则、事件、领单、启动和回执，等待人的问题由 Autoloop 持久化。工单 revision 重放使用已保存结果。桥运行中断后，下一次调用记录未交付轮次并结束其派单。正在运行的任务由 Fusion 掌握进程和取消，桥同时识别 `SIGINT`、`SIGTERM` 并终止 DSH 子进程树。

```text
node --disable-warning=ExperimentalWarning --test integrations/fusion/bridge.test.ts
```

隔离测试使用临时工单目录、真实 Autoloop 数据库和本地 DSH 替身，不访问模型端点。
