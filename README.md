# 铁锈工坊 · 电脑版（Rust Assistant Desktop）

<p align="center">
  <a href="https://github.com/deepsleepcat/rust-assistant-desktop/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/deepsleepcat/rust-assistant-desktop?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=c0392b"></a>
  <img alt="运行平台" src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E5%B9%B3%E5%8F%B0-Windows%2010%2F11-0078d4">
  <a href="LICENSE"><img alt="许可证" src="https://img.shields.io/badge/license-MITNC%201.1-red"></a>
</p>

**铁锈工坊**是用来制作和修改《铁锈战争》模组的 Windows 桌面工具。你可以像填表一样改单位属性，在图片上调整炮塔位置，再把模组放进游戏里试一试。

[第一部分：下载和使用](#user-guide) · [第二部分：开发和扩展](#developer-guide)

<a id="user-guide"></a>

## 第一部分｜下载和使用

第一次做模组？有一台 **Windows 10 或 11 的 64 位电脑**就可以开始。本地编辑可以离线使用，不需要注册账号，也不用安装编程工具。

### 下载安装

**[下载最新电脑版](https://github.com/deepsleepcat/rust-assistant-desktop/releases/latest)** · 打开页面后，在附件列表（Assets）里选一个 `.exe` 文件。文件名中的 `*` 代表版本号。

| 你想怎么用 | 选这个文件 | 下载后怎么做 |
| --- | --- | --- |
| 平时在这台电脑上用，推荐 | `rust-assistant-desktop-setup-*.exe` | 双击安装，以后从开始菜单打开，支持应用内更新 |
| 先试一试，或不想安装 | `rust-assistant-desktop-*-portable.exe` | 双击运行便携版 |

如果下载到的是 `Source code` 压缩包，那是给开发者看的源码。回到下载页，选择上表中的文件即可。

<p align="center">
  <img src="assets/mascot.png" alt="铁锈工坊看板娘" width="380" />
</p>

### 第一次动手：给坦克多加一点生命值

先用示例模组练习，或者复制一份自己的模组。这样即使改错了，也能随时回到原版。

1. **打开模组。** 在「工作区」导入练习用的模组。如果电脑上已经安装《铁锈战争》，也可以导入官方单位示例。
2. **找到坦克。** 展开左侧文件夹，打开坦克的单位文件。它的名字通常以 `.ini` 结尾，里面记录着生命值、造价、移动速度等属性。
3. **切换到表单。** 在编辑器上方找到「表单模式」。如果工具栏里没看到，展开「更多」。
4. **只改一个数字。** 在「核心」里找到「生命值」，记下原值，再把它改大一些，例如从 `500` 改成 `800`。点「保存」。表单会把改动同步到单位文件里。
5. **检查并试玩。** 运行单位检查，先处理报错。打包时勾选「打包后部署到游戏并启动（一键验证）」。如果提示覆盖同名模组，先确认目标是练习副本。
6. **看看结果。** 在游戏里启用刚打包的模组，开始一局，造出这辆坦克，看看满血时的生命值是否变成了新数字。

想知道表单帮你改了哪里？切回「代码模式」，找到 `maxHp`，它后面的数字就是你刚填的生命值。

### 界面预览

**工作区** · 在左侧浏览模组文件，在右侧对照中文字段提示编辑 INI 代码。

![工作区中的模组文件树与带中文提示的 INI 编辑器](assets/screenshots/workspace.png)

| 单位表单 · 修改属性并同步到代码 | 炮塔编辑器 · 在单位贴图上查看炮塔位置 |
| :---: | :---: |
| ![阿帕奇武装直升机的造价、生命值和质量等属性](assets/screenshots/unit-form.png) | ![直升机贴图上的炮塔编号和武器名称](assets/screenshots/turret-editor.png) |

**游戏内语音顾问** · 按需开启敌情、受击、生产等提醒，查看正在播放和排队中的播报。

![游戏内辅助面板的六类语音提醒开关与播报队列](assets/screenshots/voice-advisor.png)

### 想做什么，去哪里找

| 我想…… | 可以这样做 |
| --- | --- |
| 从零做一个单位 | 新建模组和单位，或从「单位库」找一个相似的官方单位作参考。常用配置可以另存为模板，下次直接套用。 |
| 看懂陌生的英文属性 | 打开「代码表」，边改边查中文解释。遇到旧教程里的字段名，也可以试着用旧名搜索。 |
| 找到文件或常用操作 | 按 `Ctrl + K` 搜索文件与命令。要一次改多处名称，可以用项目内查找替换。 |
| 找出缺失的图片或音效 | 打开「模组关系图」，跟着连线查看单位引用的图片、音效、弹体和炮塔，点击跳回对应位置。 |
| 看单位和地图的效果 | 用炮塔编辑器定位武器，用地图预览缩放、拖动查看地图。安装并授权引擎扩展包后，还能在草地、沙地、海面等背景下查看单位。 |
| 让旧模组适配新版本 | 在「版本差异对比」里选两个游戏版本，查看新增、废弃和替代字段，导出需要修改的清单。 |
| 保留改动历史 | 本地 Git 面板可以记录一版改动、对比前后差异、找回旧文件。多人一起做同一个模组时，可以用「云仓库」管理团队版本。 |
| 把模组交给朋友试玩 | 打包为 `.rwmod` 文件，把这个模组包发给对方。只想导出文件时，不用勾选启动游戏。 |
| 调整工作区 | 拖动面板分隔条，收起暂时不用的侧栏。在设置里切换浅色、深色或跟随系统，调整背景、鼠标特效和快捷键。 |

### 哪些功能需要额外准备

- **游戏试玩与语音提醒**：需要本机安装《铁锈战争》。启动前确认工坊识别到了游戏目录。进入游戏后，可在辅助面板单独开关发现敌人、己方受击、建筑完工、单位生产、己方损失和敌方摧毁提醒。
- **引擎实时预览**：需要单独安装并授权引擎扩展包（DLC），电脑版安装包不含它。只想改属性，直接使用单位表单即可。
- **团队云仓库**：需要联网和云仓库账号。服务器暂时连不上时，选择「离线使用」继续编辑本地项目。
- **AI 助手**：在「设置」里的 AI 页面保存自己的 New API 密钥，检查连接后选择模型。密钥用于访问模型服务，和云仓库账号分开。助手提出文件修改时，可以先看改动，再决定接受或拒绝。

### 常见问题

**为什么没有「表单模式」？** 先确认打开的是单位文件。地图、图片和普通文本没有单位表单。遇到表单里没有的属性，可以切回代码模式，用代码表查找。

**为什么改完进游戏还是旧数值？** 先检查有没有保存，再确认打包的是刚才编辑的项目、游戏启用的是刚部署的版本。如果保留了同名副本，尤其要核对这一点。

**怎么更新？** 安装版可以在应用内检查更新。便携版可以从上方下载页获取新版。代码表等参考资料可以用知识包更新器单独更新。

**还有问题？** 加入 QQ 群 **1104148783**，交流模组制作、反馈问题或查看更新通知。反馈时附上工坊版本、操作步骤和报错截图，记得遮住账号、密钥等私人信息。

**想在手机上做模组？** 前往[铁锈工坊手机版](https://github.com/deepsleepcat/rust-assistant-phone)。手机版支持单位表单、编辑检查和模组打包；云仓库和引擎实时渲染目前仅电脑版提供。

---

<a id="developer-guide"></a>

## 第二部分｜开发和扩展

这里是 Windows 桌面客户端仓库。要改工坊本身，从源码运行开始；只想为模组添加检查规则，可以直接跳到[自定义检查规则](#custom-rules)。

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="powered by dsh" src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white"></a>
  <a href="https://github.com/openai/codex"><img alt="built with Codex" src="https://img.shields.io/badge/built_with-Codex-412991?style=flat-square"></a>
  <a href="https://www.anthropic.com/claude-code"><img alt="built with Claude Code" src="https://img.shields.io/badge/built_with-Claude_Code-D97757?style=flat-square"></a>
  <img alt="built with ZCode" src="https://img.shields.io/badge/built_with-ZCode-111111?style=flat-square">
  <a href="https://www.trae.com.cn/"><img alt="built with Trae" src="https://img.shields.io/badge/built_with-Trae-000000?style=flat-square&logo=trae&logoColor=white"></a>
  <a href="https://qoder.com/"><img alt="built with Qoder" src="https://img.shields.io/badge/built_with-Qoder-237F95?style=flat-square"></a>
</p>

### 从源码运行

准备 Windows 10/11 x64、Node.js 20+ 和 npm。在仓库根目录安装依赖，再启动桌面开发模式：

```bash
npm install
npm run dev
```

桌面模式会编译 Electron 主进程并启动前端开发服务。需要验证真实文件读写、系统凭据、游戏启动或引擎进程时，用这个模式。

只调界面时，可以单独运行 `npm run dev:web`，按终端提示打开浏览器（通常是 `http://localhost:5173`）。浏览器使用模拟数据，适合检查布局和交互。

### 技术栈与目录结构

桌面外壳使用 Electron 43，界面使用 React 19、TypeScript 6、Vite 8 和 Zustand 5，编辑器基于 CodeMirror 6，测试使用 Vitest 4。

```text
electron/                主进程：窗口、跨进程通信、凭据、云仓库、游戏与 DLC 会话
src/features/            编辑器、工作区、对话、设置等界面功能
src/stores/              工作区状态与操作
src/services/            服务适配与浏览器模拟桥接
src/types/               共享类型与桌面桥接接口
integration/agent/       游戏内 Java 辅助面板、编队与播报队列
integration/rust-voice/  Rust 语音客户端
public/agents/           随客户端分发的游戏组件与语音资源
public/                  运行时数据、字体与图标
assets/                  项目图片、界面截图与参考素材
scripts/                 开发、构建与数据处理脚本
tests/                   桌面端测试
build/                   应用图标与构建期资源
examples/                引擎 DLC 示例
.github/workflows/       自动构建与发布流程
```

### 按功能找代码

- **单位表单与代码编辑**：从 [EditorArea](src/features/editor/EditorArea.tsx) 看模式切换，从 [unitFormFields](src/features/editor/unitForm/unitFormFields.ts) 看字段定义，从 [unitFormSync](src/features/editor/unitForm/unitFormSync.ts) 看表单与 INI 的同步。上半部分的生命值示例对应 `[core]` 下的 `maxHp`。
- **编辑器与参考数据**：编辑器提供节大纲、折叠、格式化、实时诊断和图片预览，补全支持 `@type`、`@customType` 与 `${变量}`。代码表维护旧名映射，例如 `turretlimitingAngle` → `limitingAngle`。知识包更新支持增量下载、SHA-256 校验、回滚和离线回退。
- **地图**：TMX 导出保留图层、对象和图块集，可用 Tiled 打开。正交有限地图预览支持内嵌图片、外部 TSX、多图块集与翻转标记；缺失资源时局部降级，超大地图可用总览。
- **版本管理**：本地 Git 面板处理暂存、提交、分支与行内差异。全屏 Git 中心提供历史、冲突选择和单文件回滚。团队云仓库使用独立服务。
- **游戏集成**：从 [打包对话框](src/features/modTools/modals/PackModal.tsx) 和 [游戏主进程接口](electron/gameIpc.ts) 跟踪一键验证。部署目标是游戏的 `mods/units`。语音客户端负责合并密集事件并同步播放队列，游戏内面板负责展示和控制。

### 云仓库与 AI 联调

云仓库后端独立部署、源码闭源。桌面仓库包含客户端和接口适配层。只开发本地编辑器时，可以离线运行。

| 配置项 | 作用 |
| --- | --- |
| `OHMYTX_COMMUNITY_ORIGIN` | 显式指定社区服务地址，优先级最高。本地联调使用 `http://localhost:3000`。 |
| `VITE_COMMUNITY_ENDPOINT` | 未显式指定上述地址时读取。生产构建仅设置这一项不足以启用本地服务。 |
| `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY` | 配置主进程社区请求代理与直连例外。 |

地址校验见 [communityOrigin.ts](electron/communityOrigin.ts)。如果本地后端已经在 3000 端口运行，可在 PowerShell 中启动客户端：

```powershell
$env:OHMYTX_COMMUNITY_ORIGIN = 'http://localhost:3000'
npm run dev
```

AI 的 [New API 接入层](electron/communityAi.ts) 使用生产服务的 `/v1`，切换本地云仓库不会同步切换模型地址。模型列表来自 `/v1/models`，对话请求走 `/v1/chat/completions`。内置 oh-my-pi 助手支持语言服务导航，写文件前展示逐行差异并请求审批；拒绝或超时后该请求失效。

### 检查、构建与打包

在仓库根目录按需执行以下命令：

| 命令 | 用途 |
| --- | --- |
| `npm run check` | 顺序执行类型检查、ESLint 和单元测试 |
| `npm run typecheck` / `npm run lint` / `npm test` | 分别定位类型、风格或测试问题 |
| `npm run check:desktop-boundary` | 检查桌面打包边界 |
| `npm run build` | 构建渲染进程和主进程，输出到 `dist/`、`dist-electron/` |
| `npm start` | 重新构建并启动生产模式客户端 |
| `npm run pack:dir` | 生成未封装的应用目录，方便检查包内文件 |
| `npm run pack` | 用 electron-builder 生成 Windows NSIS 安装版和便携版，输出到 `release/` |

正式发布流程见 [release.yml](.github/workflows/release.yml)，由 `v*` 标签触发。上述检查针对桌面工程；手机端的 Tauri、Rust 和 Android 构建说明见[手机端仓库](https://github.com/deepsleepcat/rust-assistant-phone)。

### 声明式插件与安全边界

- **插件**：从「设置 → 插件」导入插件目录。`manifest.json` 可声明翻译、字段别名、枚举解释、检查规则和渲染适配。插件和项目规则只接受声明式数据，不执行脚本。
- **文件与进程**：项目文件操作校验路径，拒绝越界访问。引擎 DLC 独立分发，子进程随会话结束回收。
- **凭据**：云仓库会话和 New API 密钥由主进程通过系统安全存储加密保存。设置页查询配置状态，不回显已保存的密钥。

<a id="custom-rules"></a>

### 自定义检查规则

在**模组项目根目录**创建 `rules/*.json`。例如把下面的内容保存为 `rules/health.json`，就能检查前面改过的生命值。范围 `1` 到 `10000` 是这个示例自定的项目规范。填 `800` 会通过，填 `12000` 会产生警告。

```json
{
  "formatVersion": 1,
  "name": "我的规则集",
  "rules": [
    {
      "id": "maxHp-range",
      "title": "血量范围",
      "description": "maxHp 必须在 1~10000",
      "section": "core",
      "key": "maxHp",
      "severity": "warning",
      "check": { "type": "numeric-range", "min": 1, "max": 10000 }
    }
  ]
}
```

- `id`：1-64 位字母/数字/下划线/连字符，集内唯一；`title` 必填；`section`/`key` 省略 = 任意节/任意键（支持中文键名与中文节名）
- `severity`：`error` / `warning` / `info`，默认 `warning`
- `check.type` 一览：
  - `numeric-range`：数值区间 `{ min?, max? }`（至少一侧；非数字值跳过）
  - `required-key`：节内必须存在该键（需 `section` + `key`）
  - `forbidden-value`：值不得等于 `values` 任一（大小写不敏感）
  - `enum-value`：值必须是 `values` 之一（大小写不敏感）
  - `regex-match`：值必须完整匹配 `pattern`

这条规则只检查已有的数字值。如果还要求每个 `[core]` 都写明 `maxHp`，可另加一条 `required-key` 规则。

规则会用于编辑器诊断和质量报告。可以先试运行，再保存到 `rules/ai-rules.json`，也可以在「设置 → 编辑器」逐条开关。遇到重复 ID、无效区间或正则表达式编译失败时，在设置页查看错误；其他有效规则文件仍可加载。

### 许可证

[MIT + No Capture License（MITNC-1.1）](LICENSE)。该许可证允许查看源码，但不属于 OSI 认可的开源许可证。第 2 条根据 AI 模型的训练方式、研究限制和访问条件界定排除对象。第三方代码、数据和资源仍以各自附带的许可证或授权为准。

[返回下载和使用](#user-guide) · [返回开发和扩展](#developer-guide)
