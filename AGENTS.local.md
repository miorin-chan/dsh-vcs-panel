# AGENTS.local

本文件补充 [AGENTS.md](AGENTS.md)，记录 dsh-vcs-panel 的项目约定。
与通用规则冲突时以本文件为准。项目文档入口见 [docs/README.md](docs/README.md)。

## 项目入口

产品设计入口见 [DESIGN.md](DESIGN.md)（包含用户问题、目标体验、边界与可观察成功标准）；路由、数据形状、构建、
图布局、上限与复用来源见 [IMPLEMENTATION.md](IMPLEMENTATION.md)；命令与安装说明见 [README.md](README.md)。
修改产品行为前先阅读产品设计入口。

文档中的命令、参数和示例应与实际脚本一致。

## 结构

- [src/host/index.ts](src/host/index.ts) 是宿主半：注册 `/api/vcs.*` 路由与轮末观察者。
  [src/lib/](src/lib/) 是私有宿主模块（Git/Jujutsu 后端、输出解析、暂存、写入操作、刷新信号），
  逐模块产出 `lib/**/*.js`。
- [src/client/index.tsx](src/client/index.tsx) 是浏览器半入口；`src/client/**/*.ts(x)` 是面板、
  对话框、变更树、diff 与历史视图。
  纯模块编译到 `lib/client/` 供 `node --test` 导入。
  `.tsx` 组件由 `client.js` 承载。
- Git 忽略生成的 `index.js`、`client.js`、`lib/` 和 `scripts/*.mjs`。
  修改源码后用 `npm run build` 更新产物，用 `node scripts/build.mjs --check` 核对运行产物。
- `tsconfig.json`、[scripts/build.mts](scripts/build.mts) 和 [scripts/sync-types.mts](scripts/sync-types.mts)
  源自工作区 `tools/dsh-plugin-ts/` 模板，构建关系见[实现契约](IMPLEMENTATION.md#构建与类型)。
- 类型只以 `import type` 使用，DSH 服务声明集中在 [src/dsh.d.ts](src/dsh.d.ts)；
  客户端半唯一的运行时 `@deepseek-ai/*` 复用是通过 [src/client/primitives.ts](src/client/primitives.ts)
  以 `try/catch` 可选读取宿主模块表提供的 `@deepseek-ai/dsh-client-ui-primitives`（`Button`、`Input`、
  `SegmentedControl`、`Checkbox`、`StateDot`、`languageForPath`、`useCodeHighlighter` 与搜索图标），
  缺失时自动退回到沿用 `--dsw-*` token 的本地实现；宿主半与其余 `@deepseek-ai/*` 包均不产生运行时 import。

## 语言与术语

与用户使用当前对话的语言交流。用户文档以英文为主：`README.md` 为英文，`README.zh.md` 为中文；
`DESIGN.md`、`IMPLEMENTATION.md`、`CHANGELOG.md` 等开发文档沿用中文。
代码标识符使用英文；技术术语保留准确、可检索的写法。
新增界面文案通过本地化资源提供，并同步维护 DSH 支持的全部语言（zh、en、ja、es、fr、de、ru、pt）。

## 复用 DSH 原生界面

- 优先复用 DSH 原生组件、行为、主题 token 和同类界面布局，以减少自写代码和维护成本。
- 当前版本有受支持的运行时入口且性能可接受时，优先通过公开插槽、
  组件工厂或宿主提供的可加载模块动态复用，让宿主提供组件实现。
  只有现有组件和扩展点无法满足需求时，才补足必要的插件实现。
- 静态引入或打包官方代码或资源时，在引用处标注上游包名、版本或提交、源码路径及符号名，便于升级时回看和同步，
  并保留适用的许可证与署名。

## 工作原则

- 常见操作按钮优先使用易识别的图标，仅在图标无法明确表达操作含义时使用可见文字。
- 编写插件时，除非有特殊说明，否则使用 TypeScript。
  复用与目标 DSH 版本匹配的官方类型，在接口、配置和事件中保留类型信息，对未知输入先校验再收窄，并同步维护类型依赖。
- 新实现只使用 DSH 支持的插件 API 和扩展点。
  禁止修改 DSH 源码或安装产物，也禁止用全局猴子补丁或覆写内部实现绕过边界。
  扩展点不足时说明缺口，并将实现限制在插件能力内。
- 从用户目标和相关设计出发，先理解变更需要回答的问题，再选择实现方式。
- 从重复案例中提炼共享规则，让抽象简化后续决策。
  陈述发现时区分观察证据与推断。
- 替换设计时，同步更新调用方并移除被替代的路径。
  兼容层需要明确的兼容需求、适用范围和退出条件。
- 将外部输入尽早归一化为明确的领域结构。
  状态、消息和错误使用稳定字段与明确语义，字符串用于文本本身。
- 优先复用项目已有的领域逻辑与控件。
  保留必要的顺序状态；采用变换、映射或归约时，以清晰度和性能为依据。
- 保留用户编辑，围绕当前任务修改。
  发现实现与愿景有差距时，记录差距并提出方案；产品目标的调整遵循用户授权。

## 命名

名称表达调用方关心的意义：

- 值按其识别的对象或承担的职责命名。
- 同一模块内，一个词保持一个含义；相同语义跨模块沿用相同词汇。
- 区分对象自身的类别与特定使用方赋予的角色。
- 过渡状态按其等待完成的事件命名，使生命周期可读。
- 专业术语及其他外部协议的字段和术语保持原有拼写。

## 验证

迭代时先运行受影响的测试。运行时代码变更完成后执行项目的完整测试与检查；发行时按项目说明打包。
具体命令与验证重点见 `README.md`。`npm run check` 先用 `npm run build:tools` 编译工具，再运行 `node --test`、
`tsc -p tsconfig.json`、`node scripts/build.mjs --check` 和 `node scripts/sync-types.mjs --check`。
`npm run build` 从 `src/` 生成 `index.js`、`client.js` 与 `lib/**/*.js`，打包检查用 `npm pack --dry-run`。
安装、升级与卸载验证使用假 `DSH_HOME` 的 `dsh plugin` 命令，不操作真实 profile。

行为或校验变更同时覆盖有效输入与对应的拒绝、缺失或冲突情形。
断言具体结果及关键状态，将问题复现保留为回归测试。

界面变更通过运行中的 DSH Web 界面验证；可用时优先查看实际页面，检查常用操作、键盘焦点、窗口尺寸和状态恢复。
报告中明确区分夹具测试与实机观察，并说明实际执行的检查。
实机环境用 [scripts/fixture.mts](scripts/fixture.mts) 生成夹具仓库，
用工作区的 `tools/dsh-web-dev.mts` 在一次性 profile 中启动 DSH Web，步骤见 `TODO.md`“新会话从这里开始”；
写操作前确认面板打开的是夹具仓库。

验证操作保持范围明确；交互检查结束后恢复临时状态和测试视口。
开发源码、profile 的 `link:` 安装副本与运行中的应用分开管理，具体职责以 `README.md` 为准。

## 文档职责

每条长期规则拥有一个明确的归属位置，其他文档通过简短引用连接。
移动或合并内容时，同步更新链接、示例和相关说明，删除重复段落。

[DESIGN.md](DESIGN.md) 是产品设计入口，描述为谁解决什么问题、目标体验、边界与可观察的成功标准；
成功标准只描述预期目标，不标记为已实现或已通过。
[IMPLEMENTATION.md](IMPLEMENTATION.md) 描述路由、数据形状、构建、算法、上限与复用来源；
[TODO.md](TODO.md) 与任务记录保存实现状态、待办、排期与调试记录，每项任务写明范围与完成标准；
收尾时将已确认的产品决定写回产品设计入口，并在任务记录中留链接。
[README.md](README.md) 与 [README.zh.md](README.zh.md) 是面向用户的安装与使用说明。
第三方版权与许可声明由 `NOTICE` 承载。

使用说明描述可用操作，版本日志记录实现变化，测试记录保存观察与证据。
临时记录中的长期价值应整理到对应文档，再清理临时内容。

## 文档写作

- 先交代动机与问题，再引入概念和机制；说明每个机制回答什么问题。
- 每段集中回答一个问题，通过理由、机制、证据或结果展开。
  问题改变时另起一段。
- 独立事项使用列表，并列维度使用表格；段落之间保留必要的推理衔接。
- 使用具体主语、直接动词和明确操作。
  压缩文字时保留连接技术事实的解释。
- 用语专业简练，优先正向陈述目标与选择。
  摒弃预设质疑、反复自证和无关免责；使用“不是”等否定表达前，确认它确实澄清了关键区别。
- 纯文字修订保持技术含义、示例和既定术语一致。
  完成后通读全文，检查概念引入顺序、论证推进和重复内容。
- Markdown 按语义分段，换行尊重句子与短语边界，保留代码块和结构。
- 插件详情页要整体短、每项一眼能懂。
  只展示用户当下需要知道或操作的内容，细节按需展开。

## 版本管理

大版本的升级时机由用户决定。助手可以提出升级建议及理由，经用户明确同意后再调整主版本号。
常规迭代沿用当前大版本。

## 提交信息

执行提交时使用 `prefix: lowercase description`，单行、英文、末尾无句号，直接说明变更。

| 前缀 | 用途 |
| --- | --- |
| `feat` | 新的用户可见能力 |
| `incr` | 修复、打磨、调优或小幅功能改进 |
| `sisy` | 行为保持一致的机械修改或内部重构 |
| `vibe` | 探索性或原型工作 |
| `repo` | 仓库维护、依赖、迁移或目录整理 |
| `docs` | 文档与注释修改 |
| `test` | 独立的测试修改 |

## 骨架与 Markdown

- 保持插件可以独立安装、启用与停用，并保持 npm 公开发布所需的包结构。
  保留 `src/`、`scripts/`、`tsconfig.json` 与现有的 `test/`。
- `npm run check` 一次运行测试、类型检查、产物新鲜度与类型包版本钉住。
- 在工作区根目录运行 `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-vcs-panel` 检查骨架。
- 重排修改过的英文 Markdown 时，在项目根目录运行 `docs/scripts/reflow md <path>`。
  命令需要 Python 3.11 或更新版本。
- 在项目根运行 `prek install`，之后提交时会自动重排暂存的 Markdown。
- 在 DSH 沙箱内提交时，用 `PREK_HOME="${TMPDIR:?}/prek-dsh" git commit -m "<commit message>"`，
  让 reflow 钩子照常运行，并把 `prek` 的缓存和日志写到可写的临时目录。
