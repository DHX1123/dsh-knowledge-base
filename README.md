<div align="center">

# dsh-knowledge-base

**知识库插件 · 给 [DeepSeek Harness](https://github.com/deepseek-ai) 的本地笔记与检索层**

**简体中文** | [English](README_EN.md)

<img alt="license" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
<img alt="dependencies" src="https://img.shields.io/badge/dependencies-zero-4b6fff?style=flat-square">
<img alt="build step" src="https://img.shields.io/badge/build%20step-none-7da1de?style=flat-square">
<img alt="status" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">

</div>

把散落在会话里的结论沉淀成**可检索、可复用**的知识：分类 + 标签的笔记、
多信号加权的中文友好模糊搜索、知识图谱，以及一个能真正读写知识库的 AI 对话窗口。
数据只有一个 `kb.json`，纯本地、纯明文、可整库导入导出（图片内嵌）。

## 它解决什么问题

DSH 里做过的事很多，留下来的东西很少。会话滚过去，结论就散了。

本插件在侧边栏加一行入口，打开一个**可拖动、可缩放的浮层窗口**，
里面是一套完整的知识库：

- **记录**：分类（可多级）、笔记（标题 / 正文 / 标签）、Markdown 预览；
- **找回**：模糊搜索直接告诉你命中在**哪个分类、哪一行**，而不是只给个标题；
- **关联**：知识图谱把笔记按共现关键词连起来，看得到"这套东西还有哪些相关条目"；
- **复用**：窗口里的 AI 跟随你当前会话的模型，检索库内知识作答，也能把草稿整理成笔记；
- **被复用**：Agent 侧也能调 `knowledge_search` / `knowledge_read` / `knowledge_write`，
  会话里说一句"把这段存进知识库"就真的落盘。

## 功能

| 功能 | 说明 |
|---|---|
| **侧边栏入口** | 注册到 `sidebar.panellist`，DSH 自己绘制这一行（图标 + 标题 + 悬停/选中态） |
| **可拖动窗口** | `shell.overlay` 上的浮层，可拖动、可缩放，不占主工作区 |
| **多级分类** | 树形分类，支持重命名、删除；删除分类时笔记回到「未分类」 |
| **标签** | 每条笔记最多 24 个标签，单个标签限 40 字符 |
| **模糊搜索** | 子串 / 词首前缀 / 子序列 / 中文 bigram 重叠四种信号加权，返回命中位置与上下文片段 |
| **知识图谱** | 力导向布局，节点是笔记、边是关键词共现；支持重新布局、回到中心、点节点跳转 |
| **AI 问答** | 走宿主 `ctx.llm.stream()`，**跟随当前会话模型**，把检索结果作为上下文再作答 |
| **AI 整理成笔记** | 粘贴要点/草稿/链接，AI 产出结构化笔记，可「追加到正文」或「替换正文」 |
| **图片** | 正文存 `kb-image://<id>` 占位符，bytes 交给 DSH 附件服务；支持 png/jpeg/webp/gif |
| **整库导入导出** | 单个 JSON，图片 base64 内嵌；导入可选「覆盖」或「合并」 |
| **Agent 工具** | 7 个 DSH 工具，与会话里的 AI 共享同一份实现 |

## 安装

### 用 dsh CLI 安装（当前可用）

```sh
dsh plugin --profile web add github:DHX1123/dsh-knowledge-base
```

桌面端把 `--profile` 换成实际 profile 名（本机是 `desktop`）。

### 通过插件市场

dshmarket 的安装接口只接受 **awesome-dsh-plugin 精选库内的来源**
（不在库内会直接返回 `plugin is not in the curated registry`）。
本仓库**目前尚未收录**，所以市场里搜不到也装不了，请先用上面的 CLI 方式。
需要向 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提 PR
收录后才能一键安装，spec 为：

```
github:DHX1123/dsh-knowledge-base
```

### 手动安装

把本目录放进 profile 并声明为 bundle：

```jsonc
// <profile>/package.json
{
  "dependencies": {
    "dsh-knowledge-base": "file:./plugins/dsh-knowledge-base"
  },
  "dsh": {
    "profile": {
      "bundles": [ /* … , */ "dsh-knowledge-base" ]
    }
  }
}
```

然后在该 profile 目录下运行 `pnpm install` 同步锁文件。

> ⚠️ **不要只改 `package.json` 而不跑 pnpm**。profile 是 pnpm workspace，
> dshmarket 以 `CI=true`（frozen-lockfile）运行 pnpm；清单与锁文件不一致会让它硬失败，
> 并触发"禁用第三方插件"的恢复流程。优先用插件市场的安装入口，
> 它会把三层（依赖、bundles、patch 行）一次写对。

### 生效

**Host 半身改动必须重启宿主应用**（或触发插件重新 import）；
**浏览器半身 `client.js` 是启动时读取的快照，刷新页面无效**，同样需要重启。

## 数据在哪

```
$DSH_HOME/knowledge-base/kb.json     # 默认 C:\Users\<你>\.dsh\knowledge-base\kb.json
```

纯 JSON，结构是 `{ version, categories, notes, images }`，可直接备份、可整库搬机器。
可用插件配置 `dataFile` 覆盖路径。

**损坏不会静默丢数据**：读不出来的文件会先改名成 `kb.json.corrupt-<时间戳>.bak`
再重建空库。加载时还会做一次清洗——断链的分类挂回根、成环的分类树断环、
超长字段截断、非法 `categoryId` 归到未分类，防止手改文件把前端搞崩。

图片实体不在这份 JSON 里，在 DSH 附件仓库；正文只存 `kb-image://<attachmentId>` 引用。
所以**备份只拷 `kb.json` 会丢图**——要带走图片请用窗口里的「导出全部知识」，
它会把图片 base64 内嵌进单个 JSON。

## 装了之后怎么用

1. 侧边栏「插件」下点「知识库」→ 浮层窗口打开；
2. 左边栏建分类，右边写笔记（Markdown，`Ctrl/Cmd+S` 保存）；
3. 顶部搜索框输入关键词，命中结果会标出分类路径与所在行；
4. 切到「图谱」看笔记之间的关联；
5. 底部输入框直接问知识库里的事，或把草稿粘进去点「整理」。

在任意会话里也可以直接说："把刚才的结论存进知识库，分类到「活动数值」"——
Agent 会调 `knowledge_write` 真正落盘。

## 它是怎么接进去的

**四个客户端注册点**：

```js
sidebar.panellist                 // list, root   —— 入口行
main                              // keyed        —— 接收点击，打开浮层并让主面板归位
shell.overlay                     // list, root   —— 可拖动 / 可缩放窗口
conversation.input.overlay        // session      —— 隐形探针，记录当前会话与主面板
```

**Host 半身**注册一个 prefix 路由 `/knowledge-base`，所有浏览器请求都走它，
并用 `connection.requestRejection(req)` 做同源/凭据栅栏（跨站请求一律 403）。

GET（读）：`list` `search` `ping` `image` `export` `graph` `model`
POST（写）：`import` `image-upload` `chat` `note-save` `note-delete` `category-save` `category-delete`

`?action=list` 和 `?action=ping` 都会回显 `build` 字段（当前 `RUNTIME_BUILD = '25'`）
和 `loadedAt`，用来确认运行中的到底是哪一版代码——排查"我明明改了啊"时先看这个。

**Agent 工具** 7 个，和窗口 AI 共用 `TOOL_SPECS` 一处定义，不会两边行为分叉：

| 工具 | 用途 |
|---|---|
| `knowledge_search` | 模糊搜索，返回分类路径与命中片段 |
| `knowledge_read` | 按 id 读全文，或按 query 读最佳匹配的若干条 |
| `knowledge_write` | 创建 / 更新笔记，可同时建分类 |
| `knowledge_delete` | 删除笔记 |
| `knowledge_categories` | 列出分类树与各分类笔记数 |
| `knowledge_images` | 列出笔记里已内嵌的图片 |
| `knowledge_category_delete` | 删除分类（子分类一并删除，笔记转为未分类） |

零依赖、无构建步骤：`client.js` 走 `window.__ModuleLoader__.load` 交付，
React 从宿主模块表取用；Host 半身只用 `node:fs/promises` / `node:os` / `node:path` / `node:crypto`。

## 关于「AI 说存好了但其实没存」

这是本插件历史上最恶劣的一类 bug，记录在此以免复发：

早期版本窗口里的 AI 只发一次 `llm.stream()` 且**不传 `tools`**，模型手里根本没有
`knowledge_write`，于是"已保存"纯属幻觉。现在：

1. `llm.stream({ tools: toolSchemas() })` 真的把工具声明交给模型；
2. 收到 `tool-call` 就执行 `ops.*`，把结果回灌成下一条 `user` 消息，最多 6 轮（`MAX_STEPS`）；
3. 写库成功时向浏览器发 `saved` 事件，窗口才刷新列表并弹回执；
4. 系统提示明确要求：**不调用工具就不许说"已保存"**。

另有两条已修的相关缺陷，同样的思路——**调用方以为成功了，其实没有**：

- `validateToolArgs` 曾把 `category: null` 当类型错误，导致整条写库被静默拒绝。
  现在 `null` / `undefined` 一律视作"省略该可选参数"，除非 schema 显式声明 `type: 'null'`。
- 用 `tool-call` 的 `id` 聚合调用会合并并发工具调用（增量阶段 `id` 是空字符串）。
  现在改用内容块序号 `index` 聚合，`block-end` 的完整参数优先覆盖增量拼装结果。

## 配置

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `dataFile` | string | `$DSH_HOME/knowledge-base/kb.json` | 知识库落盘路径；留空走默认 |
| `provider` | string | 跟随当前会话 | 指定 AI 用的供应商路由 id |
| `model` | string | 跟随当前会话 | 指定 AI 用的模型 id |
| `maxTokens` | number | `2048` | 单次回答的输出上限 |

`provider` / `model` 不填时**跟随会话**——你在会话里换模型，窗口里的 AI 跟着变，
窗口底部会标出当前用的是哪个模型、来源是"跟随当前会话 / 全局默认 / 插件设置指定"。

## 兼容性

- 需要 dsh 提供 `sidebar.panellist`、`main`、`shell.overlay`、`conversation.input.overlay`
  四个客户端槽位，以及 `webServer` / `connection` 两个 Host 服务。
- 图片能力依赖 `attachments` 服务；该服务缺失时图片接口返回 503，其余功能不受影响。
- `detectVision` 会探测当前模型是否声明了图像输入；不支持看图的模型不会收到图片，
  窗口里会明确提示"当前模型不支持看图，图片不会传给它"，而不是静默丢图。
- AI 生成失败、超时（单步 90 秒，整体另有看门狗）都只影响当次回答，不写库、不留半条笔记。

## 许可

MIT

## 相关

- [dsh-model-quick-picker](https://github.com/DHX1123/dsh-model-quick-picker) — 同作者的双栏模型选择器
