/**
 * dsh-knowledge-base — Host half.
 *
 * 一个"高级文档"式知识库：
 * - 分类（可多级）＋ 笔记（标题 / 正文 / 标签），持久化到 $DSH_HOME/knowledge-base/kb.json；
 * - 模糊搜索：子串、词首前缀、子序列、中文 bigram 重叠多种信号加权，返回命中位置（分类路径、行号）；
 * - AI 对话：直接走宿主 `ctx.llm.stream()`，跟随当前会话实际使用的模型，
 *   把检索到的知识作为上下文，流式回答；同一通道也能起草新笔记；
 * - 面向智能体的工具：knowledge_search / knowledge_read / knowledge_write。
 *
 * 所有浏览器入口都走 `/knowledge-base`（prefix 路由）并用 `connection` 的
 * 同源/凭据栅栏挡住跨站请求。
 *
 * @module dsh-knowledge-base
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildGraph, deriveSummary, extractKeywords, relatedSubgraph } from './graph.js'
import { exportArchive, validateArchive, decodeArchiveImages } from './transfer.js'
import {
  IMAGE_MEDIA_TYPES,
  IMAGE_SCHEME,
  detectVision,
  extractImageIds,
  imageIdFromRef,
  imageRefOf,
  mediaTypeOfName,
  rewriteImagesForDisplay,
} from './images.js'

export { buildGraph, deriveSummary, extractKeywords, relatedSubgraph }
export { detectVision, extractImageIds, imageRefOf, rewriteImagesForDisplay }
export { imageIdFromRef, mediaTypeOfName, IMAGE_SCHEME }
export { exportArchive, validateArchive, decodeArchiveImages, EXPORT_FORMAT, EXPORT_VERSION } from './transfer.js'

export const PLUGIN_NAME = 'knowledge-base'
export const inject = ['webServer', 'connection']

/**
 * 运行时版本标记。`/knowledge-base?action=ping` 会回显它，
 * 用来确认当前进程里加载的究竟是哪一版代码。每次改动 Host 代码都要 +1。
 */
export const RUNTIME_BUILD = '25'

/** 当前进程里这份 Host 模块的加载时刻，便于区分「热重载过」和「还是旧模块」。 */
const LOADED_AT = Date.now()

/* ────────────────────────── 存储 ────────────────────────── */

const EMPTY_DB = () => ({ version: 1, categories: [], notes: [], images: [] })

/** `$DSH_HOME/knowledge-base/kb.json`，可用 config.dataFile 覆盖。 */
export function resolveDataFile(config = {}) {
  const explicit = typeof config.dataFile === 'string' ? config.dataFile.trim() : ''
  if (explicit !== '') return explicit
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'knowledge-base', 'kb.json')
}

/** 只保留可渲染的纯数据，防止外部 JSON 污染内存模型。 */
function sanitizeDb(raw) {
  const db = EMPTY_DB()
  if (raw === null || typeof raw !== 'object') return db
  const now = Date.now()
  const seenCategory = new Set()
  for (const entry of Array.isArray(raw.categories) ? raw.categories : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : randomUUID()
    if (seenCategory.has(id)) continue
    seenCategory.add(id)
    db.categories.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim().slice(0, 120) : '未命名分类',
      parentId: typeof entry.parentId === 'string' && entry.parentId !== '' ? entry.parentId : null,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : now,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : now,
    })
  }
  const ids = new Set(db.categories.map((category) => category.id))
  for (const category of db.categories) {
    if (category.parentId !== null && !ids.has(category.parentId)) category.parentId = null
  }
  /* 断环：手改文件可能写出 A→B→A，客户端分类树从根遍历，环成员会整体消失。 */
  const byId = new Map(db.categories.map((category) => [category.id, category]))
  for (const category of db.categories) {
    const seen = new Set([category.id])
    let cursor = category.parentId
    while (cursor !== null && cursor !== undefined) {
      if (seen.has(cursor)) {
        category.parentId = null
        break
      }
      seen.add(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
    }
  }
  const seenNote = new Set()
  for (const entry of Array.isArray(raw.notes) ? raw.notes : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : randomUUID()
    if (seenNote.has(id)) continue
    seenNote.add(id)
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '').map((tag) => tag.trim().slice(0, 40)).slice(0, 24)
      : []
    db.notes.push({
      id,
      title: typeof entry.title === 'string' ? entry.title.slice(0, 200) : '',
      content: typeof entry.content === 'string' ? entry.content : '',
      /* 图谱节点上显示的精简提炼；空则由 deriveSummary 现算。 */
      summary: typeof entry.summary === 'string' ? entry.summary.slice(0, 300) : '',
      categoryId: typeof entry.categoryId === 'string' && ids.has(entry.categoryId) ? entry.categoryId : null,
      tags,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : now,
      updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : now,
    })
  }
  /*
   * 图片索引：存完整附件引用。
   *
   * 为什么必须存：`readImage` 会逐字段比对 mediaType/bytes/width/height，
   * 只凭 id 拼一个假引用必然被判 ATTACHMENT_CORRUPT。之前图片预览是破图、
   * 发送时静默丢失，根因都在这里——引用没地方可取。
   */
  const seenImage = new Set()
  for (const entry of Array.isArray(raw.images) ? raw.images : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.attachmentId === 'string' ? entry.attachmentId : ''
    if (id === '' || seenImage.has(id)) continue
    if (!Number.isSafeInteger(entry.bytes) || !Number.isSafeInteger(entry.width) || !Number.isSafeInteger(entry.height)) continue
    if (!IMAGE_MEDIA_TYPES.has(entry.mediaType)) continue
    seenImage.add(id)
    db.images.push({
      attachmentId: id,
      mediaType: entry.mediaType,
      bytes: entry.bytes,
      width: entry.width,
      height: entry.height,
      ...(typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name.slice(0, 200) } : {}),
    })
  }
  return db
}

/** 单文件 KB：一次读、串行写、临时文件 + rename 落盘。 */
export class KnowledgeStore {
  constructor(file) {
    this.file = file
    this.db = EMPTY_DB()
    this.loaded = false
    this.loading = null
    this.loadError = null
    this.queue = Promise.resolve()
  }

  /**
   * 读取库；损坏时保留原件而不是静默清空。
   * 一个实例上的并发 load 共享同一个 promise，避免出现两份 db 各自被改写。
   */
  load() {
    if (this.loaded) return Promise.resolve(this.db)
    if (this.loading !== null) return this.loading
    this.loading = (async () => {
      try {
        const text = await readFile(this.file, 'utf8')
        this.db = sanitizeDb(JSON.parse(text))
        this.loadError = null
      } catch (error) {
        this.loadError = error
        this.db = EMPTY_DB()
        if (error?.code !== 'ENOENT') {
          /* 不是「文件还不存在」，而是真的读坏/解析失败：先留一份备份再当空库用。 */
          const backup = `${this.file}.corrupt-${Date.now()}.bak`
          try {
            await rename(this.file, backup)
            this.backupPath = backup
          } catch {
            /* 备份失败也不能让插件起不来 */
          }
        }
      } finally {
        this.loaded = true
        this.loading = null
      }
      return this.db
    })()
    return this.loading
  }

  /** 串行化的读改写；mutate 返回 false 表示放弃落盘。 */
  async update(mutate) {
    const run = this.queue.then(async () => {
      await this.load()
      const result = await mutate(this.db)
      if (result === false) return this.db
      const text = `${JSON.stringify(this.db, null, 2)}\n`
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, this.file)
      return this.db
    })
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}

/* ────────────────────────── 模糊搜索 ────────────────────────── */

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

function lower(value) {
  return String(value ?? '').toLowerCase()
}

/** 子序列命中率：字符都出现且越紧凑分越高（拼写不全时的兜底）。 */
export function subsequenceScore(haystack, needle) {
  if (needle.length === 0) return 0
  let cursor = 0
  let first = -1
  let last = -1
  let gaps = 0
  for (let index = 0; index < needle.length; index += 1) {
    const found = haystack.indexOf(needle[index], cursor)
    if (found < 0) return 0
    if (first < 0) first = found
    if (last >= 0) gaps += found - last - 1
    last = found
    cursor = found + 1
  }
  const span = last - first + 1
  const density = needle.length / Math.max(1, span)
  return Math.max(0.15, 0.45 + 0.35 * density - Math.min(0.25, gaps / Math.max(2, needle.length * 2)))
}

/** 中文等无空格文本的 bigram 覆盖率。 */
export function bigramOverlap(haystack, needle) {
  if (needle.length < 2) return 0
  const grams = new Set()
  for (let index = 0; index < needle.length - 1; index += 1) grams.add(needle.slice(index, index + 2))
  let hit = 0
  for (const gram of grams) if (haystack.includes(gram)) hit += 1
  return hit / grams.size
}

/** 词首前缀命中：`rx` 不该命中，但 `perf` 应当命中 `performance`。 */
function wordPrefixScore(haystack, token) {
  if (token.length < 2) return 0
  let best = 0
  for (const word of haystack.split(/[^\p{L}\p{N}_+.#-]+/u)) {
    if (word.length === 0 || word.length > 64) continue
    if (!word.startsWith(token)) continue
    best = Math.max(best, 0.55 + 0.4 * (token.length / word.length))
  }
  return best
}

/** 单个字段对查询词的得分；少命中一个词用 sqrt 覆盖率削弱，而不是直接判零。 */
export function fieldScore(text, tokens) {
  const haystack = lower(text)
  if (haystack === '' || tokens.length === 0) return 0
  let total = 0
  let matched = 0
  for (const token of tokens) {
    const direct = haystack.indexOf(token)
    let score = direct >= 0 ? 1 - Math.min(0.45, direct / Math.max(60, haystack.length * 2)) : 0
    if (score === 0) score = wordPrefixScore(haystack, token)
    if (score === 0) score = subsequenceScore(haystack, token) * 0.7
    if (CJK.test(token)) score += bigramOverlap(haystack, token) * 0.28
    if (score <= 0) continue
    total += Math.min(1.35, score)
    matched += 1
  }
  if (matched === 0) return 0
  return (total / matched) * Math.sqrt(matched / tokens.length)
}

/** 查询切词：保留原串整体，再补空格/标点切分与中文片段。 */
/**
 * 把查询切成可用于匹配的 token。
 *
 * 中文没有空格，整句当 token 会导致「删除所有知识」永远匹配不到
 * 「算术基础」这类笔记——库里明明有内容，检索却返回空，模型就回答
 * 「知识库里没有笔记」。所以这里必须做真正的切分：
 *
 *  - 按标点与空白切段；
 *  - 中文段额外产出 2 字与 3 字的连续片段（bigram/trigram），
 *    近似中文分词；短词能提高召回，长词能提高精度，两者都留着；
 *  - 英文/代码标识符按 ≥2 字保留；
 *  - 过滤虚词片段，避免「所有的」「有哪些」这类噪音。
 *
 * @param query - 用户输入或搜索词。
 * @returns 去重后的 token 列表（最多 24 个）。
 */
export function tokenize(query) {
  const raw = lower(query).trim()
  if (raw === '') return []

  const tokens = new Set()

  /* 1. 按标点、空白切段。 */
  for (const part of raw.split(/[\s,，、;；/|:：!?！？()（）\[\]"'“”‘’]+/)) {
    const piece = part.trim()
    if (piece === '') continue
    if (piece.length >= 2) tokens.add(piece)

    /* 2. 中文片段：产出 2 字与 3 字滑窗。 */
    for (const run of piece.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (run.length <= 4) {
        /* 短词本身就是最小的语义单位，直接用。 */
        tokens.add(run)
        continue
      }
      for (const size of [2, 3]) {
        for (let index = 0; index + size <= run.length; index += 1) {
          const gram = run.slice(index, index + size)
          if (STOP_GRAMS.has(gram)) continue
          tokens.add(gram)
        }
      }
    }

    /* 3. 英文与标识符。 */
    for (const word of piece.match(/[a-z0-9][a-z0-9_.+-]*/g) ?? []) {
      if (word.length >= 2) tokens.add(word)
    }
  }

  /*
   * 原始整串也保留：用户复制一个完整标题来搜时，
   * 整串匹配的得分应该高于零散片段。
   */
  if (raw.length >= 2) tokens.add(raw)

  return Array.from(tokens).slice(0, 24)
}

/** 高频虚词片段，参与匹配只会把无关笔记拉进来。 */
const STOP_GRAMS = new Set([
  '所有', '有的', '哪些', '什么', '怎么', '如何', '这个', '那个', '这些', '那些',
  '删除', '移除', '清空', '请问', '帮我', '一下', '可以', '是否', '没有', '是不',
  '我们', '你们', '他们', '现在', '然后', '所以', '因为', '但是', '而且',
])

/** 把 `categoryId` 挂到 `parentId` 下面会不会形成环（含自己是自己父级）。 */
export function createsCycle(categories, categoryId, parentId) {
  if (parentId === null || parentId === undefined) return false
  if (parentId === categoryId) return true
  const byId = new Map(categories.map((category) => [category.id, category]))
  const seen = new Set([categoryId])
  let cursor = parentId
  while (cursor !== null && cursor !== undefined) {
    if (seen.has(cursor)) return true
    seen.add(cursor)
    cursor = byId.get(cursor)?.parentId ?? null
  }
  return false
}

function categoryPath(categories, categoryId) {
  const byId = new Map(categories.map((category) => [category.id, category]))
  const parts = []
  let cursor = categoryId
  let guard = 0
  while (cursor !== null && cursor !== undefined && byId.has(cursor) && guard < 16) {
    const category = byId.get(cursor)
    parts.unshift(category.name)
    cursor = category.parentId
    guard += 1
  }
  return parts
}

/** 命中处的摘要 + 行号，用于"定位这条知识在什么地方"。 */
function snippetOf(note, tokens) {
  const text = note.content
  const lines = text.split(/\r?\n/)
  const hits = []
  let snippet = ''
  let line = 1
  const haystack = lower(text)
  outer: for (const token of tokens) {
    let from = 0
    while (from <= haystack.length) {
      const at = haystack.indexOf(token, from)
      if (at < 0) continue outer
      const before = haystack.slice(0, at)
      const lineNumber = before.split('\n').length
      hits.push({ line: lineNumber, text: lines[lineNumber - 1]?.trim().slice(0, 160) ?? '' })
      if (snippet === '') {
        const start = Math.max(0, at - 40)
        const end = Math.min(text.length, at + token.length + 60)
        snippet = `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`
        line = lineNumber
      }
      from = at + Math.max(1, token.length)
      if (hits.length >= 3) break outer
    }
  }
  if (snippet === '') snippet = text.replace(/\s+/g, ' ').slice(0, 110)
  return { snippet, line, hits: hits.slice(0, 3) }
}

/** 对一个库做模糊搜索，返回按分数排序的命中。 */
export function searchNotes(db, query, options = {}) {
  const tokens = tokenize(query)
  if (tokens.length === 0) return []
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(100, options.limit)) : 30
  const categoryFilter = typeof options.categoryId === 'string' ? options.categoryId : null
  const scope = categoryFilter === null ? null : collectCategoryScope(db.categories, categoryFilter)
  const results = []
  for (const note of db.notes) {
    if (scope !== null && !(note.categoryId !== null && scope.has(note.categoryId))) continue
    const path = categoryPath(db.categories, note.categoryId)
    const titleScore = fieldScore(note.title, tokens)
    const tagScore = fieldScore(note.tags.join(' '), tokens)
    const pathScore = fieldScore(path.join(' / '), tokens)
    const bodyScore = fieldScore(note.content, tokens)
    const score = titleScore * 2.4 + tagScore * 1.5 + pathScore * 0.7 + bodyScore
    if (score <= 0) continue
    const located = snippetOf(note, tokens)
    results.push({
      id: note.id,
      title: note.title === '' ? '(无标题)' : note.title,
      categoryId: note.categoryId,
      categoryPath: path,
      tags: note.tags,
      updatedAt: note.updatedAt,
      score: Number(score.toFixed(4)),
      snippet: located.snippet,
      line: located.line,
      hits: located.hits,
    })
  }
  results.sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt)
  return results.slice(0, limit)
}

function collectCategoryScope(categories, rootId) {
  const children = new Map()
  for (const category of categories) {
    const key = category.parentId ?? null
    if (!children.has(key)) children.set(key, [])
    children.get(key).push(category.id)
  }
  const scope = new Set()
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()
    if (scope.has(id)) continue
    scope.add(id)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return scope
}

/* ────────────────────────── 模型路由 ────────────────────────── */

/**
 * 读某个会话当前实际在用的 provider/model。
 *
 * 会话的模型选择落在它自己的 `request/header` 事件里（`EpochHeader.config`），
 * 也就是用户在输入框左下角切的那个选择。它**不是**全局默认模型，也不会写回。
 * 会话还没发过任何消息时 `requestHeader()` 返回 undefined —— 那是正常的，
 * 调用方静默回退到全局默认。
 *
 * @param ctx - Host 上下文。
 * @param sessionId - 目标会话；缺省或会话不在内存里都返回 undefined。
 * @returns `{ provider, model }`，读不到时 undefined。
 */
export function sessionModel(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const sessions = ctx.get('sessions')
    if (sessions === undefined) return undefined
    const session = sessions.get(sessionId)
    if (session === undefined || session === null) return undefined
    const config = session.requestHeader?.()?.config
    if (config === undefined || config === null) return undefined
    const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
    const model = typeof config.model === 'string' ? config.model.trim() : ''
    if (provider === '' || model === '') return undefined
    return { provider, model }
  } catch {
    /* 会话正在关闭、服务缺失等：一律当作"读不到" */
    return undefined
  }
}

/**
 * 解析一次对话要用的 provider/model。
 * 顺序：config 显式配置 → **当前会话实际使用的模型** → 全局默认 → 第一个可用路由。
 * @param ctx - Host 上下文。
 * @param config - 插件配置。
 * @param sessionId - 发起这次对话的会话（浏览器端传入）。
 */
async function resolveTarget(ctx, config, sessionId) {
  const configuredProvider = typeof config?.provider === 'string' ? config.provider.trim() : ''
  const configuredModel = typeof config?.model === 'string' ? config.model.trim() : ''
  if (configuredProvider !== '' && configuredModel !== '') {
    return { provider: configuredProvider, model: configuredModel, source: 'config' }
  }
  /* 跟随会话：用户在哪个会话里打开知识库，就用那个会话的模型。 */
  const fromSession = sessionModel(ctx, sessionId)
  if (fromSession !== undefined) {
    return { provider: fromSession.provider, model: fromSession.model, source: 'session' }
  }
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      if (selection.provider !== '' && selection.model !== '') {
        return { provider: selection.provider, model: selection.model, source: 'default' }
      }
    }
  } catch {
    /* 没有默认模型服务就继续往下找 */
  }
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return undefined
  }
  for (const provider of providers) {
    try {
      const models = await llm.listModels(provider.id)
      const first = (models ?? []).find((model) => typeof model?.id === 'string' && model.id !== '')
      if (first !== undefined) return { provider: provider.id, model: first.id, source: 'auto' }
    } catch {
      /* 试下一个路由 */
    }
  }
  return undefined
}

/* ────────────────────────── 提示词 ────────────────────────── */

/*
 * 提示词风格说明：这里是「知识整理员」的岗位说明书，不是聊天机器人的性格设定。
 * 目标是让模型少说话、说实话、把活干完。因此：
 * - 不放加粗警告块（模型会把它们当戏剧性指令，回话反而更夸张）；
 * - 篇幅用硬性句数约束，而不是「请简洁」这种软要求；
 * - 「不要做什么」永远比「要做什么」更省 token，也更有效。
 */
const CHAT_SYSTEM = [
  '你是这个知识库的资料整理员。工作是把用户的信息整理成可检索的条目，并依据库中已有内容作答。',
  '',
  '【回答方式】',
  '- 直接给内容。不寒暄、不铺垫、不复述问题、不解释自己在做什么。',
  '- 默认不超过三句话或三个要点。用户要求详细时才展开。',
  '- 不表达观点、猜测、建议或情绪。不写「我觉得」「也许可以」「希望对你有帮助」。',
  '- 结束即结束。不追加总结段、不追加提问、不追加后续邀请。',
  '',
  '【依据】',
  '- 引用库中条目时，用【标题】标出来源。',
  '- <知识库总览> 列出库里实际有哪些笔记；<知识库检索结果> 只表示这次关键词命中了什么。',
  '- 检索结果为空不等于库是空的。库里有笔记时，绝不要说「没有任何笔记」或「知识库为空」。',
  '- 需要更多上下文就调用 knowledge_search 或 knowledge_read，不要凭检索片段猜。',
  '- 库中没有相关记录时，直接说「库中没有相关记录」。不要用常识补答，不要推测。',
  '- 不虚构条目、链接、日期、数字。',
  '',
  '【图片】',
  '- 只有消息里真的附了图片，你才能描述图片内容。',
  '- 如果提示说「图片没有传给你」，就直接回答你无法查看图片。不要猜画面、不要描述你没收到的内容、不要说「我可以看到」。',
  '- 不要因为正文里出现 kb-image:// 就声称自己看过图——那只是占位符。',
  '- 把图片放进笔记时写 `![](kb-image://<id>)`，放在该图片对应的步骤或说明下面一行。没有明确对应关系时，放在相关小节末尾，不要堆在文首或文末。',
  '',
  '【写入】',
  '- 用户要求记录、保存、整理入库时，调用 knowledge_write。',
  '- 没有成功调用就不要说已保存。失败时只说明失败原因，不要道歉，不要解释工具机制。',
  '- 标题为名词短语，正文用 Markdown 要点，保留原文专有名词与数字，不添加原文没有的内容。',
  '- **新建还是更新**：用户给的是新主题就新建（不传 id）；只有明确说「补充、继续、更新这一条」时才传 id 更新。',
  '- 不要为了「补一张图」而覆盖整篇正文：更新时也要把原有内容完整写回，不能只留新加的部分。',
  '- 一次操作结束后，如实说明是新建了哪一条、还是更新了哪一条。',
  '',
  '【删除】',
  '- 用户明确要求删除某条知识时，先 knowledge_search 拿到准确 id，再调用 knowledge_delete。',
  '- 删除分类用 knowledge_category_delete，但要先用 knowledge_categories 查 id。',
  '- 删除父分类会连同子分类一起删掉，其中的笔记会移到「未分类」。执行前如实告诉用户影响范围。',
  '- 删除不可撤销。指代不明时先问是哪一条，不要猜。',
].join('\n')

const DRAFT_SYSTEM = [
  '把用户要点整理成一条 Markdown 笔记。只输出笔记，不输出任何说明。',
  '',
  '格式：',
  '第一行：`# 标题`（名词短语）',
  '正文：小标题或列表，保留原有专有名词、数字、代码。',
  '',
  '要求：',
  '- 不加原文没有的内容，不做推论。',
  '- 不写开场白、结束语、总结段。',
  '- 不做评价，不表达观点。',
].join('\n')

/** 把检索结果压成模型可读的上下文，控制 token。 */
/**
 * 库里有什么：笔记总数、分类数与全部标题。
 *
 * 目的只有一个——让模型永远能区分「库是空的」和「这次搜索没命中」。
 * 只放标题不放正文，几十条笔记也就几百 token。
 *
 * @param db - 知识库。
 * @param maxTitles - 标题最多列多少个，其余折叠成计数。
 * @returns 纯文本总览；库为空时返回空串。
 */
function buildInventory(db, maxTitles = 60) {
  const total = db.notes.length
  const categoryCount = db.categories.length
  if (total === 0) return ''
  const lines = [`共 ${total} 条笔记，${categoryCount} 个分类。`]
  const sorted = [...db.notes].sort((a, b) => b.updatedAt - a.updatedAt)
  for (const note of sorted.slice(0, maxTitles)) {
    const path = categoryPath(db.categories, note.categoryId).join(' / ')
    const title = note.title === '' ? '(无标题)' : note.title
    lines.push(path === '' ? `- ${title}` : `- ${title}  [${path}]`)
  }
  if (total > maxTitles) lines.push(`- …另有 ${total - maxTitles} 条`)
  return lines.join('\n')
}


function buildKnowledgeContext(hits, db, maxChars = 6000) {
  if (hits.length === 0) return { text: '', used: [] }
  const byId = new Map(db.notes.map((note) => [note.id, note]))
  const chunks = []
  const used = []
  let budget = maxChars
  for (const hit of hits.slice(0, 8)) {
    const note = byId.get(hit.id)
    if (note === undefined) continue
    const path = hit.categoryPath.length > 0 ? hit.categoryPath.join(' / ') : '未分类'
    const header = `【${note.title === '' ? '(无标题)' : note.title}】分类：${path}${note.tags.length > 0 ? `｜标签：${note.tags.join('、')}` : ''}`
    const body = note.content.trim().slice(0, Math.max(200, budget - header.length))
    if (body === '') {
      chunks.push(`${header}\n（空内容）`)
      used.push({ id: note.id, title: note.title, categoryPath: hit.categoryPath, score: hit.score })
      budget -= header.length + 10
      continue
    }
    chunks.push(`${header}\n${body}`)
    used.push({ id: note.id, title: note.title, categoryPath: hit.categoryPath, score: hit.score })
    budget -= header.length + body.length + 8
    if (budget <= 200) break
  }
  return { text: chunks.join('\n\n---\n\n'), used }
}

/* ────────────────────────── 校验 ────────────────────────── */

/** 最小 JSON Schema 校验器：只覆盖本插件声明的形状（required/type/additionalProperties/enum）。 */
export function validateToolArgs(schema, args, path = 'arguments') {
  const violations = []
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const check = (node, value, where) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node.oneOf)) {
      const matches = node.oneOf.some((branch) => validateToolArgs(branch, value, where).length === 0)
      if (!matches) violations.push(`${where} 不匹配任何允许的形状`)
      return
    }
    /*
     * 模型经常用 `null` 表示「这个可选参数我不要」，工具语义里这也是合法的。
     * 除非 schema 明确声明了 null 类型，否则把 null 当作省略处理，
     * 而不是报类型错——否则整条调用会静默失败。
     */
    if (value === null || value === undefined) {
      if (node.type !== 'null' && !(Array.isArray(node.enum) && node.enum.includes(null))) return
    }
    switch (node.type) {
      case 'object': {
        if (!isRecord(value)) {
          violations.push(`${where} 必须是对象`)
          return
        }
        const properties = isRecord(node.properties) ? node.properties : {}
        for (const key of Array.isArray(node.required) ? node.required : []) {
          if (!Object.hasOwn(value, key)) violations.push(`${where}.${key} 是必填的`)
        }
        for (const [key, child] of Object.entries(value)) {
          if (Object.hasOwn(properties, key)) check(properties[key], child, `${where}.${key}`)
          else if (node.additionalProperties === false) violations.push(`${where}.${key} 不是可接受的参数`)
        }
        return
      }
      case 'array':
        if (!Array.isArray(value)) {
          violations.push(`${where} 必须是数组`)
          return
        }
        if (node.items !== undefined) value.forEach((entry, index) => check(node.items, entry, `${where}[${index}]`))
        return
      case 'string':
        if (typeof value !== 'string') {
          violations.push(`${where} 必须是字符串`)
          return
        }
        break
      case 'integer':
        if (!Number.isSafeInteger(value)) {
          violations.push(`${where} 必须是整数`)
          return
        }
        break
      case 'number':
        if (!Number.isFinite(value)) {
          violations.push(`${where} 必须是数字`)
          return
        }
        break
      case 'boolean':
        if (typeof value !== 'boolean') violations.push(`${where} 必须是布尔值`)
        return
      case 'null':
        return
      default:
        return
    }
    if (Array.isArray(node.enum) && !node.enum.includes(value)) violations.push(`${where} 必须是 ${node.enum.join(' / ')} 之一`)
  }
  check(schema, args, path)
  return violations
}

/* ────────────────────────── HTTP ────────────────────────── */

async function readJsonBody(req, limitBytes = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limitBytes) {
      const error = new Error('请求体过大')
      error.code = 'too-large'
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() === '' ? {} : JSON.parse(text)
}

/** 把导入校验的错误码翻成用户能看懂的话。 */
function archiveErrorMessage(code) {
  switch (code) {
    case 'not-an-object': return '文件内容不是有效的 JSON 对象。'
    case 'wrong-format': return '这不是知识库导出的文件。'
    case 'bad-version': return '文件版本信息损坏。'
    case 'newer-version': return '该文件来自更新版本的知识库插件，请先升级插件。'
    case 'no-notes': return '文件里没有笔记列表。'
    case 'no-categories': return '文件里没有分类列表。'
    case 'bad-images': return '图片数据格式不正确。'
    default: return '文件格式无法识别。'
  }
}

function replyJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function noteView(note, categories) {
  return { ...note, categoryPath: categoryPath(categories, note.categoryId) }
}

/* ────────────────────────── 插件入口 ────────────────────────── */

export function apply(ctx, config = {}) {
  const store = new KnowledgeStore(resolveDataFile(config))
  const warn = (message) => {
    try {
      ctx.get('logger')?.warn?.(`knowledge-base: ${message}`)
    } catch {
      /* 日志失败不能拖垮插件 */
    }
  }

  /** 知识库真相：加载后返回一份可直接发给浏览器的快照。 */
  const snapshot = async () => {
    const db = await store.load()
    return {
      ok: true,
      categories: db.categories,
      notes: db.notes.map((note) => noteView(note, db.categories)),
    }
  }

  const saveNote = async (input) => {
    const now = Date.now()
    let saved
    await store.update((db) => {
      const id = typeof input?.id === 'string' && input.id !== '' ? input.id : null
      const existing = id === null ? undefined : db.notes.find((note) => note.id === id)
      /*
       * `categoryId: null` 是「移到未分类」的显式意图，和「没提供这个字段」不同：
       * 前者要清空，后者要保留原值。用 hasOwn 区分，否则移回未分类永远无效。
       */
      const hasCategory = input !== null && typeof input === 'object' && Object.hasOwn(input, 'categoryId')
      const requested = hasCategory ? input.categoryId : undefined
      const categoryId = requested === null || requested === ''
        ? null
        : (typeof requested === 'string' && db.categories.some((c) => c.id === requested)
            ? requested
            : (existing?.categoryId ?? null))
      const tags = Array.isArray(input?.tags)
        ? input.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '').map((tag) => tag.trim().slice(0, 40)).slice(0, 24)
        : (existing?.tags ?? [])
      if (existing === undefined) {
        const note = {
          id: id ?? randomUUID(),
          title: typeof input?.title === 'string' ? input.title.slice(0, 200) : '',
          content: typeof input?.content === 'string' ? input.content : '',
          summary: typeof input?.summary === 'string' ? input.summary.trim().slice(0, 300) : '',
          categoryId,
          tags,
          createdAt: now,
          updatedAt: now,
        }
        if (note.title.trim() === '' && note.content.trim() === '') return false
        /* 没给摘要就现算一条，保证图谱节点总有可用文字。 */
        if (note.summary === '') note.summary = deriveSummary(note)
        db.notes.push(note)
        saved = note
        return true
      }
      if (typeof input?.title === 'string') existing.title = input.title.slice(0, 200)
      if (typeof input?.content === 'string') existing.content = input.content
      if (typeof input?.summary === 'string') {
        existing.summary = input.summary.trim().slice(0, 300)
      } else if (typeof input?.content === 'string') {
        /* 正文变了但没给新摘要：重算，避免旧摘要和新内容对不上。 */
        existing.summary = deriveSummary({ ...existing, summary: '' })
      }
      existing.categoryId = categoryId
      existing.tags = tags
      existing.updatedAt = now
      saved = existing
      return true
    })
    return saved
  }

  const deleteNote = async (id) => {
    let removed = false
    await store.update((db) => {
      const index = db.notes.findIndex((note) => note.id === id)
      if (index < 0) return false
      db.notes.splice(index, 1)
      removed = true
      return true
    })
    return removed
  }

  const saveCategory = async (input) => {
    const now = Date.now()
    let saved
    let rejected = null
    await store.update((db) => {
      const id = typeof input?.id === 'string' && input.id !== '' ? input.id : null
      const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 120) : ''
      if (name === '') {
        rejected = 'empty-name'
        return false
      }
      const existing = id === null ? undefined : db.categories.find((category) => category.id === id)
      const parentId = typeof input?.parentId === 'string' && db.categories.some((category) => category.id === input.parentId)
        ? input.parentId
        : null
      if (existing === undefined) {
        const category = { id: id ?? randomUUID(), name, parentId, createdAt: now, updatedAt: now }
        db.categories.push(category)
        saved = category
        return true
      }
      /* 先检查环：自己变自己的父级也算环，会让整条链从分类树里消失。 */
      if (parentId !== null && createsCycle(db.categories, existing.id, parentId)) {
        rejected = 'cycle'
        return false
      }
      existing.name = name
      existing.parentId = parentId
      existing.updatedAt = now
      saved = existing
      return true
    })
    if (rejected !== null) {
      const error = new Error(rejected === 'cycle' ? '分类不能挂到自己的子分类下面' : '分类名不能为空')
      error.code = rejected
      throw error
    }
    return saved
  }

  const deleteCategory = async (id) => {
    let removed = 0
    await store.update((db) => {
      const scope = collectCategoryScope(db.categories, id)
      const before = db.categories.length
      db.categories = db.categories.filter((category) => !scope.has(category.id))
      removed = before - db.categories.length
      if (removed === 0) return false
      for (const note of db.notes) {
        if (note.categoryId !== null && scope.has(note.categoryId)) note.categoryId = null
      }
      return true
    })
    return removed
  }

  /* ── 共享操作层 ────────────────────────────────────────────────
   * 三个操作同时供两条通道使用：Agent 的 knowledge_* 工具，和知识库窗口里的
   * AI 工具循环。实现只写一份，避免两边行为分叉。
   * 每个操作返回纯 JSON，失败时抛出带原因的错误。
   */

  /**
   * 按名字或 id 找分类，找不到就建一个。
   *
   * 支持用 `/` 表示层级（`工作/项目`）：逐段查找或建立，父级自动落地。
   * 之前的实现把整串当字面名字，结果建出一个叫「工作/项目」的平级分类。
   */
  const ensureCategory = async (label) => {
    const needle = typeof label === 'string' ? label.trim() : ''
    if (needle === '') return undefined
    const db = await store.load()

    /* 先按 id 或完整名字精确匹配（兼容旧的扁平分类名）。 */
    const exact = db.categories.find((category) => category.id === needle)
      ?? db.categories.find((category) => category.name.toLowerCase() === needle.toLowerCase())
    if (exact !== undefined) return exact.id

    const segments = needle.split('/').map((part) => part.trim()).filter((part) => part !== '')
    if (segments.length === 0) return undefined

    let parentId = null
    let currentId = null
    for (const segment of segments) {
      const db2 = await store.load()
      const sibling = db2.categories.find((category) => (
        (category.parentId ?? null) === parentId
        && category.name.toLowerCase() === segment.toLowerCase()
      ))
      if (sibling !== undefined) {
        currentId = sibling.id
      } else {
        const created = await saveCategory({ name: segment, parentId })
        if (created === undefined) return currentId ?? undefined
        currentId = created.id
      }
      parentId = currentId
    }
    return currentId ?? undefined
  }

  const ops = {
    async search(args) {
      const db = await store.load()
      const query = typeof args?.query === 'string' ? args.query : ''
      const categoryId = await (async () => {
        if (typeof args?.category !== 'string' || args.category.trim() === '') return undefined
        const needle = args.category.trim().toLowerCase()
        const found = db.categories.find((category) => category.id === args.category)
          ?? db.categories.find((category) => category.name.toLowerCase() === needle)
        if (found !== undefined) return found.id
        return db.categories.find((category) => category.name.toLowerCase().includes(needle))?.id
      })()
      const limit = Number.isSafeInteger(args?.limit) ? args.limit : 10
      const hits = searchNotes(db, query, { limit, categoryId })
      return {
        count: hits.length,
        items: hits.map((hit) => ({
          id: hit.id,
          title: hit.title,
          category: hit.categoryPath.length > 0 ? hit.categoryPath.join(' / ') : '未分类',
          line: hit.line,
          snippet: hit.snippet,
        })),
      }
    },

    async read(args) {
      const db = await store.load()
      const picked = []
      if (typeof args?.id === 'string' && args.id !== '') {
        const note = db.notes.find((candidate) => candidate.id === args.id)
        if (note !== undefined) picked.push(note)
      }
      if (picked.length === 0 && typeof args?.query === 'string' && args.query.trim() !== '') {
        const limit = Number.isSafeInteger(args?.limit) ? Math.max(1, Math.min(10, args.limit)) : 3
        const hits = searchNotes(db, args.query, { limit })
        const byId = new Map(db.notes.map((note) => [note.id, note]))
        for (const hit of hits) {
          const note = byId.get(hit.id)
          if (note !== undefined) picked.push(note)
        }
      }
      return {
        count: picked.length,
        notes: picked.map((note) => ({
          id: note.id,
          title: note.title === '' ? '(无标题)' : note.title,
          category: categoryPath(db.categories, note.categoryId).join(' / ') || '未分类',
          tags: note.tags.join(', '),
          content: note.content,
        })),
      }
    },

    async write(args) {
      const db = await store.load()
      /* null 与「没传」等价：都表示不指定分类，交给默认逻辑。 */
      const categoryId = await ensureCategory(args?.category ?? undefined)
      const existed = typeof args?.id === 'string' && db.notes.some((note) => note.id === args.id)
      const noteInput = {
        id: args?.id,
        title: typeof args?.title === 'string' ? args.title : '',
        content: typeof args?.content === 'string' ? args.content : '',
        tags: Array.isArray(args?.tags) ? args.tags : [],
      }
      /* 只有真的解析出分类时才显式传 categoryId，否则保留原有归属。 */
      if (categoryId !== undefined) noteInput.categoryId = categoryId
      const saved = await saveNote(noteInput)
      if (saved === undefined) throw new Error('笔记标题与正文不能都为空')
      const fresh = await store.load()
      /*
       * 图片核对：正文引用的 id 必须真实存在，否则就是模型编的。
       * 缺图的提醒放在返回值里，让模型下一轮能自己补上——
       * 用户看到的「存好了但图没进去」正是因为没有这一步。
       */
      const referenced = extractImageIds(saved.content)
      const knownIds = new Set(fresh.images.map((image) => image.attachmentId))
      const unknownImages = referenced.filter((id) => !knownIds.has(id))
      const expected = Array.isArray(args?.expectedImages) ? args.expectedImages.filter((id) => typeof id === 'string') : []
      const missingImages = expected.filter((id) => !referenced.includes(id))
      return {
        id: saved.id,
        title: saved.title === '' ? '(无标题)' : saved.title,
        category: categoryPath(fresh.categories, saved.categoryId).join(' / ') || '未分类',
        created: !existed,
        imageCount: referenced.length,
        ...(unknownImages.length > 0 ? { unknownImages } : {}),
        ...(missingImages.length > 0 ? { missingImages } : {}),
      }
    },

    /**
     * 删除笔记。必须带 id；不接受按标题模糊删除——
     * 删错是不可逆的，宁可让调用方先 search 拿到准确 id。
     */
    async remove(args) {
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id === '') throw new Error('删除需要提供笔记 id（先用 knowledge_search 查到）')
      const db = await store.load()
      const target = db.notes.find((note) => note.id === id)
      if (target === undefined) throw new Error(`没有 id 为 ${id} 的笔记`)
      const removed = await deleteNote(id)
      if (!removed) throw new Error(`删除失败：${id}`)
      return {
        id,
        title: target.title === '' ? '(无标题)' : target.title,
        deleted: true,
      }
    },

    /** 列出全部分类（含 id、路径、笔记数），供调用方拿到 id 再操作。 */
    /**
     * 列出笔记里引用的图片。
     *
     * 改写某篇正文前先看清它已经有哪些图，避免模型把已有插图写得重复或丢掉。
     */
    async images(args) {
      const db = await store.load()
      const only = typeof args?.id === 'string' ? args.id.trim() : ''
      const items = []
      for (const note of db.notes) {
        if (only !== '' && note.id !== only) continue
        for (const id of extractImageIds(note.content)) {
          items.push({ id, noteId: note.id, noteTitle: note.title, ref: imageRefOf(id) })
        }
      }
      return { count: items.length, items }
    },

    async categories() {
      const db = await store.load()
      const rows = []
      const walk = (parentId, depth) => {
        const list = db.categories
          .filter((category) => (category.parentId ?? null) === parentId)
          .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
        for (const category of list) {
          const scope = collectCategoryScope(db.categories, category.id)
          const noteCount = db.notes.filter((note) => note.categoryId !== null && scope.has(note.categoryId)).length
          rows.push({
            id: category.id,
            name: category.name,
            path: categoryPath(db.categories, category.id).join(' / '),
            noteCount,
            depth,
          })
          walk(category.id, depth + 1)
        }
      }
      walk(null, 0)
      return {
        count: rows.length,
        items: rows.map((row) => ({ id: row.id, name: row.name, path: row.path, noteCount: row.noteCount })),
      }
    },

    /**
     * 删除分类。
     *
     * 语义要特别注意：删父分类会**连同所有子分类**一起删掉，
     * 那些分类下的笔记不会消失，而是被移到「未分类」。
     * 因此这里必须把影响范围如实报回去，让调用方知道发生了什么。
     */
    async removeCategory(args) {
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id === '') throw new Error('删除分类需要提供分类 id（先用 knowledge_categories 查到）')
      const db = await store.load()
      const target = db.categories.find((category) => category.id === id)
      if (target === undefined) throw new Error(`没有 id 为 ${id} 的分类`)

      /* 先算出影响范围，删完就没法算了。 */
      const scope = collectCategoryScope(db.categories, id)
      const affectedCategories = db.categories.filter((category) => scope.has(category.id)).length
      const affectedNotes = db.notes.filter((note) => note.categoryId !== null && scope.has(note.categoryId)).length
      const path = categoryPath(db.categories, id).join(' / ')

      const removed = await deleteCategory(id)
      if (removed === 0) throw new Error(`删除失败：${id}`)

      return {
        id,
        name: target.name,
        path,
        removedCategories: affectedCategories,
        movedNotes: affectedNotes,
        deleted: true,
      }
    },
  }

  /**
   * 工具定义：同一份 schema 供给两条通道。
   * Agent 侧注册成 DSH 工具；窗口侧作为 `llm.stream({ tools })` 的声明。
   */
  const TOOL_SPECS = [
    {
      name: 'knowledge_search',
      description: 'Search the user\'s personal knowledge base with fuzzy matching; returns matching notes with category path, line numbers, and a snippet.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Free-text query; Chinese and English both work, partial words are fine.' },
          category: { type: 'string', description: 'Optional category name or id to restrict the search to that subtree.' },
          limit: { type: 'integer', description: 'Maximum hits, default 10, max 50.' },
        },
        required: ['query'],
      },
      async execute(args) {
        const value = await ops.search(args)
        return {
          value,
          text: value.count === 0
            ? 'No matching note in the knowledge base.'
            : value.items.map((item) => `${item.title}  [${item.category}]  line ${item.line}\n  ${item.snippet}`).join('\n'),
        }
      },
    },
    {
      name: 'knowledge_read',
      description: 'Read the full text of notes by id, or read the top hits for a query. Use after knowledge_search when the snippet is not enough.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Exact note id from knowledge_search.' },
          query: { type: 'string', description: 'Instead of an id, read the best-matching notes for this query.' },
          limit: { type: 'integer', description: 'How many query-matched notes to read, default 3.' },
        },
      },
      async execute(args) {
        const value = await ops.read(args)
        return {
          value,
          text: value.count === 0
            ? 'No note found.'
            : value.notes.map((note) => `# ${note.title}\n[${note.category}]${note.tags === '' ? '' : ` tags: ${note.tags}`}\n\n${note.content}`).join('\n\n---\n\n'),
        }
      },
    },
    {
      name: 'knowledge_write',
      description: 'Create or update a note in the knowledge base. Required to persist anything the user asks to remember, save, or organize. When the user supplied images, place every one of them in the body as `![](kb-image://<id>)` at the step it illustrates, and list their ids in expectedImages so missing ones are reported back.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Existing note id to update; omit to create a new note.' },
          title: { type: 'string', description: 'Note title.' },
          content: { type: 'string', description: 'Markdown body. Reference each uploaded image as `![](kb-image://<id>)` directly under the step or paragraph it belongs to.' },
          category: { type: 'string', description: 'Category name (created when missing) or exact category id. Omit or pass null for "no category".' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
          expectedImages: {
            type: 'array',
            items: { type: 'string' },
            description: 'Ids of every image the user supplied. The tool reports back any that are missing from the body, so you can fix them on the next call.',
          },
        },
        required: ['title', 'content'],
      },
      async execute(args) {
        const value = await ops.write(args)
        /*
         * 把缺图/错图如实写进工具结果。
         * 模型看得到这段文字，下一轮就能补写引用，
         * 而不是让用户发现「存好了但图没进去」。
         */
        const notes = []
        if (value.imageCount > 0) notes.push(`${value.imageCount} image reference(s) in body.`)
        if (Array.isArray(value.missingImages) && value.missingImages.length > 0) {
          notes.push(`WARNING: ${value.missingImages.length} provided image(s) were not placed in the body: ${value.missingImages.join(', ')}. Add \`![](kb-image://<id>)\` for each at the relevant step, then call knowledge_write again.`)
        }
        if (Array.isArray(value.unknownImages) && value.unknownImages.length > 0) {
          notes.push(`WARNING: these image ids are not in the knowledge base and will render broken: ${value.unknownImages.join(', ')}.`)
        }
        return {
          value,
          text: `${value.created ? 'Created' : 'Updated'} note "${value.title}" in ${value.category}.${notes.length === 0 ? '' : ` ${notes.join(' ')}`}`,
        }
      },
    },
    {
      name: 'knowledge_delete',
      description: 'Delete one note by id. Deleting is irreversible: search first to confirm the exact id, and only call it when the user clearly asked to remove that note.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Exact note id (from knowledge_search). Deleting is irreversible.' },
        },
        required: ['id'],
      },
      async execute(args) {
        const value = await ops.remove(args)
        return {
          value,
          text: `Deleted note "${value.title}".`,
        }
      },
    },
    {
      name: 'knowledge_categories',
      description: 'List every category with its id, full path, and note count (including notes in subcategories). Use it to look up a category id before renaming or deleting one.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      async execute(args) {
        const value = await ops.categories(args)
        return {
          value,
          text: value.count === 0
            ? 'No categories yet.'
            : value.items.map((item) => `${item.path}  (id: ${item.id}, ${item.noteCount} notes)`).join('\n'),
        }
      },
    },
    {
      name: 'knowledge_images',
      description: 'List images already embedded in notes (found via kb-image:// references). Use it to see what illustrations a note already has before rewriting its body.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Note id. Omit to list images across the whole knowledge base.' },
        },
      },
      async execute(args) {
        const value = await ops.images(args)
        return {
          value,
          text: value.count === 0
            ? 'No images found.'
            : value.items.map((item) => `${item.id}${item.noteTitle === '' ? '' : `  in "${item.noteTitle}"`}`).join('\n'),
        }
      },
    },
    {
      name: 'knowledge_category_delete',
      description: 'Delete a category by id. Deleting a parent removes all its subcategories too; their notes are NOT deleted but move to Uncategorized. Report the affected counts to the user. Never call this without the user clearly asking to delete that category.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Exact category id (from knowledge_categories).' },
        },
        required: ['id'],
      },
      async execute(args) {
        const value = await ops.removeCategory(args)
        const extra = value.removedCategories > 1
          ? ` (and ${value.removedCategories - 1} subcategor${value.removedCategories - 1 === 1 ? 'y' : 'ies'})`
          : ''
        return {
          value,
          text: `Deleted category "${value.path}"${extra}. ${value.movedNotes} note(s) moved to Uncategorized.`,
        }
      },
    },
  ]

  /** 供 `llm.stream({ tools })` 使用的工具声明（纯 schema，无执行体）。 */
  const toolSchemas = () => TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
  }))

  /** 执行一次工具调用；未知工具名报错而不是静默成功。 */
  const runTool = async (name, args) => {
    const spec = TOOL_SPECS.find((candidate) => candidate.name === name)
    if (spec === undefined) throw new Error(`未知工具 ${name}`)
    const violations = validateToolArgs(spec.parameters, args ?? {})
    if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
    return spec.execute(args ?? {})
  }

  /** 一次 grounded 对话；写 NDJSON 行，便于浏览器逐行解析。 */
  const streamChat = async (req, res, payload) => {
    const llm = ctx.get('llm')
    if (llm === undefined) {
      replyJson(res, 503, { ok: false, error: 'no-llm', message: '当前组合没有 llm 服务，无法使用 AI 对话。' })
      return
    }
    const target = await resolveTarget(ctx, config, payload?.sessionId)
    if (target === undefined) {
      replyJson(res, 503, { ok: false, error: 'no-model', message: '没有可用的模型路由，请先在设置里配置模型。' })
      return
    }
    const db = await store.load()
    const mode = payload?.mode === 'draft' ? 'draft' : 'chat'
    const question = typeof payload?.question === 'string' ? payload.question.trim() : ''
    const noteId = typeof payload?.noteId === 'string' ? payload.noteId : ''
    const focusNote = db.notes.find((note) => note.id === noteId)
    const hits = payload?.useKb === false
      ? []
      : searchNotes(db, question === '' ? (focusNote?.title ?? '') : question, { limit: 8 })
    const grounded = buildKnowledgeContext(hits, db)
    /*
     * 库的总览：无论检索是否命中都要给模型。
     *
     * 没有这段，检索落空时模型会回答「知识库里没有笔记」——即使库里有几十条。
     * 用户看到的是「明明有笔记，AI 却说没有」，是这套系统最误导人的地方。
     * 总览让模型始终知道「库是空的」和「这次没搜到」是两回事。
     */
    const inventory = buildInventory(db)

    /*
     * 只发 user 角色消息。`llm.stream()` 的临时消息只允许 `role: 'user'`；
     * 手写 assistant 会在 `forAdapter()` 读 `message.source.replayState` 时抛错。
     * 所以历史对话一律折叠进 user 文本，而不是伪造模型消息。
     */
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    })
    const write = (value) => {
      if (res.writableEnded) return
      try {
        res.write(`${JSON.stringify(value)}\n`)
      } catch {
        /* 客户端已断开 */
      }
    }

    /*
     * 视觉能力探测：向适配器查真实声明，不猜。
     *
     * 这是「发了图片但 AI 说看得见」的根治点：能力来自适配器的
     * `inputModalities`，看得见才附图片，看不见就把这件事明确告诉模型，
     * 让它对用户说实话，而不是凭想象描述图片内容。
     */
    const vision = await detectVision(ctx, target.provider, target.model)
    /*
     * 待发送的图片。优先用前端回传的**完整 ref**：
     * 附件服务的 readImage 会逐字段比对 mediaType/bytes/width/height，
     * 只给 id 拼一个假 ref 必然被判 ATTACHMENT_CORRUPT ——
     * 这正是「图片没发出去」的直接原因。
     */
    const pendingImages = []
    const seenImageIds = new Set()
    const pushImage = (id, ref) => {
      if (id === null || seenImageIds.has(id)) return
      seenImageIds.add(id)
      pendingImages.push({ id, ref: typeof ref === 'object' && ref !== null ? ref : null })
    }
    for (const entry of Array.isArray(payload?.images) ? payload.images : []) {
      if (entry === null || typeof entry !== 'object') continue
      const id = imageIdFromRef(entry.id ?? entry.ref)
      pushImage(id, entry.ref)
    }
    /* 兼容旧调用：只给 id 的列表，ref 稍后从磁盘补齐。 */
    for (const raw of Array.isArray(payload?.imageIds) ? payload.imageIds : []) {
      pushImage(imageIdFromRef(raw), null)
    }
    if (focusNote !== undefined) {
      for (const id of extractImageIds(focusNote.content)) pushImage(id, null)
    }
    const pendingImageIds = pendingImages.map((entry) => entry.id)
    /* 图片读取失败的原因要记下来：这是「图片没发出去」最可能的地方。 */
    const imageFailures = []
    const attachedImages = []
    if (vision.canSeeImages && pendingImages.length > 0) {
      const attachments = ctx.get('attachments')
      if (attachments === undefined) {
        imageFailures.push('no-attachments-service')
      } else {
        /* 一次最多附 4 张：再多会挤掉文本上下文。 */
        for (const image of pendingImages.slice(0, 4)) {
          /*
           * 前端没给 ref（旧格式/刷新后）时，从库里索引补齐。
           * 引用必须完整，否则 readImage 判 corrupt、图片静默丢失。
           */
          const known = image.ref ?? db.images.find((entry) => entry.attachmentId === image.id) ?? null
          if (known === null) {
            imageFailures.push(`${image.id}: no-reference`)
            continue
          }
          try {
            const stored = await attachments.readImage(known)
            attachedImages.push({ id: image.id, ref: stored.ref, name: stored.ref.name ?? '' })
          } catch (error) {
            imageFailures.push(`${image.id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
    if (pendingImages.length > 0) {
      write({
        type: 'vision',
        canSeeImages: vision.canSeeImages,
        verdict: vision.verdict,
        reason: vision.reason,
        modalities: vision.modalities,
        imageCount: pendingImages.length,
        attachedCount: attachedImages.length,
        /* 前端/日志用得上：为什么某张图没附上。 */
        failures: imageFailures,
      })
    }

    const messages = []
    const transcript = []
    for (const turn of Array.isArray(payload?.history) ? payload.history.slice(-8) : []) {
      if (turn === null || typeof turn !== 'object') continue
      const text = typeof turn.content === 'string' ? turn.content.trim().slice(0, 4000) : ''
      if (text === '') continue
      transcript.push(`${turn.role === 'assistant' ? '助手' : '用户'}：${text}`)
    }
    if (mode === 'draft') {
      const parts = []
      if (focusNote !== undefined) {
        parts.push(`【当前笔记标题】${focusNote.title}\n【当前笔记正文】\n${focusNote.content.slice(0, 12000)}`)
      }
      if (payload?.categoryId !== undefined && payload.categoryId !== null) {
        const path = categoryPath(db.categories, String(payload.categoryId))
        if (path.length > 0) parts.push(`【目标分类】${path.join(' / ')}`)
      }
      if (grounded.text !== '') parts.push(`【可参考的既有笔记】\n${grounded.text}`)
      if (transcript.length > 0) parts.push(`【此前的对话】\n${transcript.join('\n')}`)
      parts.push(`【用户要点】\n${question}`)
      messages.push({ role: 'user', content: [{ type: 'text', text: parts.join('\n\n') }] })
    } else {
      const parts = []
      /*
       * 先给库的总览，再给本次检索结果。
       *
       * 顺序有讲究：总览在前，模型先知道「库里有 N 条」，
       * 再看到检索结果为空时就不会得出「库是空的」这个错误结论。
       */
      if (inventory !== '') {
        parts.push(`<知识库总览>\n${inventory}\n</知识库总览>`)
      }
      if (grounded.text !== '') {
        /* 用标签化分隔，不用寒暄式引导句：引导句会被模型顺口复述出来。 */
        parts.push(`<知识库检索结果>\n${grounded.text}\n</知识库检索结果>`)
      } else if (inventory !== '') {
        /*
         * 检索为空但库里有内容：必须说清楚，否则模型会说「库里没有笔记」。
         * 这句是给模型的，不是给用户的，所以放在标签里。
         */
        parts.push('<知识库检索结果>\n本次关键词没有匹配到具体条目。库里仍有上面总览列出的笔记；如需全文请用 knowledge_search 检索，或直接回答用户这是一个操作类请求。\n</知识库检索结果>')
      }
      if (transcript.length > 0) parts.push(`【此前的对话】\n${transcript.join('\n')}`)
      /*
       * 图片：能看见就真附上，看不见就明说。
       *
       * 「看不见就明说」比「能看见」更重要——模型若不知道图片没传过去，
       * 会凭空描述图片内容，用户还以为它真读到了。
       */
      if (attachedImages.length > 0) {
        /*
         * 必须把 id 明确列出来。
         *
         * 只说「有 N 张图片」时，模型往往把内容整理完就交差，
         * 正文里一个图都没有——用户看到的是「存好了，但图没进去」。
         * 给出准确 id + 明确指令，它才知道该写什么进正文。
         */
        parts.push([
          `【用户提供了 ${attachedImages.length} 张图片，已附在本条消息里】`,
          attachedImages.map((image, index) => (
            `  第 ${index + 1} 张 → id: ${image.id}${image.name === '' ? '' : `（${image.name}）`}`
          )).join('\n'),
          '',
          '**如果用户要求把内容写成笔记，正文里必须为每张图片插入引用**，格式：',
          '`![](kb-image://<id>)`',
          '把引用放在该图片所对应的步骤、条目或段落**紧下方**，不要集中堆在文首或文末。',
          '如果你无法判断某张图对应哪一段，就放在相关小节末尾，并在下面用一句话说明它是哪张图。',
          '不要遗漏任何一张图片。',
          '',
          '如果你实际看不到画面，就直接说明看不到，不要猜测图片内容。',
        ].join('\n'))
      } else if (pendingImageIds.length > 0) {
        parts.push([
          `【用户提供了 ${pendingImageIds.length} 张图片，但没能在发送前读取到它们，图片没有传给你】`,
          '请如实告诉用户你无法查看这些图片，不要猜测或描述图片内容。',
        ].join('\n'))
      }
      parts.push(question)
      {
        const content = [{ type: 'text', text: parts.join('\n\n') }]
        for (const image of attachedImages) {
          content.push({ type: 'image', attachment: image.ref })
        }
        messages.push({ role: 'user', content })
      }
    }

    write({ type: 'meta', provider: target.provider, model: target.model, source: target.source })
    /*
     * sources 事件同时承担「图谱高亮」的职责：
     * - items 是本次回答直接依据的条目（命中节点）；
     * - related 是沿关联路径扩展到的一跳邻居（点亮的路径）；
     * 前端据此在图谱上把命中的节点与路径高亮出来，像说明书一样逐条对应。
     */
    {
      const graph = buildGraph(db)
      const seedIds = grounded.used.map((item) => item.id)
      const sub = relatedSubgraph(graph, seedIds, { maxDepth: 1 })
      const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
      write({
        type: 'sources',
        items: grounded.used.map((item) => ({
          id: item.id,
          title: item.title === '' ? '(无标题)' : item.title,
          categoryPath: item.categoryPath,
          score: item.score,
          summary: nodeById.get(item.id)?.summary ?? '',
        })),
        /* 命中节点连同其一跳关联，供图谱整体点亮。 */
        highlight: {
          seedIds,
          nodeIds: sub.nodeIds,
          links: sub.links.map((link) => ({ source: link.source, target: link.target, kind: link.kind })),
        },
      })
    }

    /*
     * 断流检测挂 res 不挂 req：`req.on('close')` 在请求体读完时就触发，
     * 挂在上面等于每次对话一开始就把自己的流 abort 掉。
     */
    const controller = new AbortController()
    const abort = () => {
      if (!res.writableFinished) controller.abort()
    }
    res.on('close', abort)

    /*
     * 看门狗：独立于任何内部 abort 链路。模型卡在永不 resolve 的 await 上时，
     * 上层循环无法脱身，客户端就会永远显示「思考中」。到点直接写 error + done
     * 并结束响应，保证界面一定能拿到结果。
     */
    let collected = ''
    const WATCHDOG_MS = 150_000
    const watchdog = setTimeout(() => {
      if (res.writableEnded) return
      write({ type: 'error', message: '模型长时间没有响应，已自动结束。请检查网关连接，或在会话里换一个模型后重试。' })
      write({ type: 'done', text: collected })
      try {
        controller.abort()
      } catch {
        /* 忽略 */
      }
      try {
        if (!res.writableEnded) res.end()
      } catch {
        /* 忽略 */
      }
    }, WATCHDOG_MS)

    try {
      /*
       * 工具循环：模型没有工具就只能口头说「已保存」——纯幻觉。
       * 把三件工具交给它，收到 tool-call 就真的执行，把结果回灌，直到它不再调用。
       */
      const MAX_STEPS = 6
      /* 单轮上限：覆盖一次工具轮之间模型无响应的情况。 */
      const STEP_TIMEOUT_MS = 90_000
      let workingMessages = messages
      let toolRounds = 0
      /* 最近一次写库/删库的结果，用于模型没写文字时补回执。 */
      let lastSavedNote = null
      let lastDeletedNote = null
      let finished = null
      let timedOut = false

      for (let step = 0; step < MAX_STEPS; step += 1) {
        const stepController = new AbortController()
        const relayAbort = () => stepController.abort()
        controller.signal.addEventListener('abort', relayAbort, { once: true })
        timedOut = false
        const stepTimer = setTimeout(() => {
          timedOut = true
          stepController.abort()
        }, STEP_TIMEOUT_MS)

        let stepText = ''
        const calls = []
        const partial = new Map()
        finished = null

        try {
          const stream = llm.stream({
            provider: target.provider,
            model: target.model,
            system: mode === 'draft' ? DRAFT_SYSTEM : CHAT_SYSTEM,
            messages: workingMessages,
            tools: toolSchemas(),
            maxTokens: Number.isFinite(config.maxTokens) ? config.maxTokens : 2048,
            ...(mode === 'draft' || step > 0 ? { temperature: 0.4 } : {}),
            signal: stepController.signal,
          })

          /* 与 deadline 竞争：模型卡住时 deadline 先赢，循环立刻结束。 */
          const deadline = new Promise((resolve) => {
            stepController.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
          })

          const iterator = stream[Symbol.asyncIterator]()
          for (;;) {
            const raced = await Promise.race([iterator.next(), deadline])
            if (raced === 'aborted') {
              try {
                if (typeof iterator.return === 'function') await iterator.return()
              } catch {
                /* 清理失败不是业务故障 */
              }
              break
            }
            if (raced.done === true) break
            const chunk = raced.value
            if (chunk?.type === 'text-delta') {
              stepText += chunk.text
              collected += chunk.text
              write({ type: 'delta', text: chunk.text })
            } else if (chunk?.type === 'block-start' && chunk.blockType === 'tool-call') {
              if (!partial.has(chunk.index)) partial.set(chunk.index, { id: '', name: '', arguments: '' })
            } else if (chunk?.type === 'tool-call-delta') {
              /*
               * 按 index 聚合，不能按 id：真实适配器在 `toolcall_start` 之前发出的
               * delta 里 id 是空字符串，用它当键会把多个调用合并成一个。
               */
              const entry = partial.get(chunk.index) ?? { id: '', name: '', arguments: '' }
              if (typeof chunk.id === 'string' && chunk.id !== '') entry.id = chunk.id
              if (typeof chunk.name === 'string' && chunk.name !== '') entry.name = chunk.name
              entry.arguments += typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
              partial.set(chunk.index, entry)
            } else if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call') {
              /* block-end 带最终完整参数，覆盖增量拼装结果。 */
              partial.set(chunk.index, {
                id: typeof chunk.block.id === 'string' ? chunk.block.id : '',
                name: typeof chunk.block.name === 'string' ? chunk.block.name : '',
                arguments: typeof chunk.block.arguments === 'string' ? chunk.block.arguments : '',
              })
            } else if (chunk?.type === 'finish') {
              finished = chunk.reason
            }
          }
        } catch (stepError) {
          if (!controller.signal.aborted && !timedOut) {
            write({ type: 'error', message: stepError instanceof Error ? stepError.message : String(stepError) })
          }
        } finally {
          clearTimeout(stepTimer)
          controller.signal.removeEventListener('abort', relayAbort)
        }

        for (const entry of partial.values()) {
          if (entry.name !== '') calls.push(entry)
        }

        /*
         * 超时：这一轮什么都没拿到，直接结束并报错。
         * 不走下面的 calls 分支，否则会因 calls 为空而静默退出，
         * 用户只看到「思考中」变成空白。
         */
        if (timedOut) {
          if (!controller.signal.aborted) {
            write({
              type: 'error',
              message: `模型 ${Math.round(STEP_TIMEOUT_MS / 1000)} 秒内没有响应，已中断。请检查网关连接，或在会话里换一个模型。`,
            })
          }
          break
        }

        /* 模型没要求调工具就是终点了。 */
        if (calls.length === 0) break
        if (finished?.kind === 'aborted' || finished?.kind === 'error') break

        toolRounds += 1
        /*
         * 把这一轮的助手输出与工具结果折成 user 文本继续问下一轮。
         * 不能伪造 assistant/tool 消息：`forAdapter()` 会读
         * `message.source.replayState`，手写消息直接崩。
         */
        const transcriptParts = []
        if (stepText.trim() !== '') transcriptParts.push(`你的上一条回复：\n${stepText.trim()}`)
        const results = []
        for (const call of calls) {
          let payloadValue
          let ok = true
          try {
            const parsed = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
            const outcome = await runTool(call.name, parsed)
            payloadValue = outcome.value
            results.push({ name: call.name, ok: true, value: payloadValue })
            /* 工具真的动了库就告诉浏览器，让它刷新列表。 */
            if (call.name === 'knowledge_write') {
              lastSavedNote = {
                title: payloadValue.title,
                category: payloadValue.category === '未分类' ? '' : payloadValue.category,
              }
              write({ type: 'saved', note: payloadValue })
            } else if (call.name === 'knowledge_delete') {
              lastDeletedNote = { title: payloadValue.title }
              write({ type: 'deleted', note: payloadValue })
            } else if (call.name === 'knowledge_category_delete') {
              /* 分类删除会连带移动笔记的归属，客户端必须重新拉一次列表。 */
              write({ type: 'deleted', note: { title: payloadValue.path, category: true } })
            }
          } catch (error) {
            ok = false
            payloadValue = { error: error instanceof Error ? error.message : String(error) }
            results.push({ name: call.name, ok, value: payloadValue })
          }
        }
        transcriptParts.push(results.map((result) => (
          `工具 ${result.name} 执行${result.ok ? '成功' : '失败'}，结果：\n${JSON.stringify(result.value)}`
        )).join('\n\n'))
        workingMessages = [...workingMessages, {
          role: 'user',
          content: [{ type: 'text', text: transcriptParts.join('\n\n') }],
        }]
      }

      if (toolRounds > 0) {
        write({ type: 'tools', rounds: toolRounds })
      }
      /*
       * 模型只调工具、没写任何文字时，界面上会出现一个空气泡
       * （截图里就是这种情况：用户以为「没有回复」）。
       * 用工具结果补一句可见的回执，让用户知道事情真的做完了。
       */
      if (collected.trim() === '' && toolRounds > 0) {
        const done = []
        if (lastSavedNote !== null) done.push(`已保存【${lastSavedNote.title}】${lastSavedNote.category === '' ? '' : `（${lastSavedNote.category}）`}`)
        if (lastDeletedNote !== null) done.push(`已删除【${lastDeletedNote.title}】`)
        const fallback = done.length > 0 ? done.join('；') : '操作已完成。'
        collected = fallback
        write({ type: 'delta', text: fallback })
      }
      const reason = finished
      if (reason?.kind === 'error') {
        write({ type: 'error', message: reason.failure?.message ?? '模型调用失败' })
      } else if (reason?.kind === 'aborted' && !controller.signal.aborted) {
        write({ type: 'error', message: reason.failure?.message ?? '模型调用中断' })
      }
      write({ type: 'done', text: collected })
    } catch (error) {
      if (!controller.signal.aborted) {
        warn(`chat failed: ${error instanceof Error ? error.message : String(error)}`)
        write({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      clearTimeout(watchdog)
      res.off?.('close', abort)
      if (!res.writableEnded) res.end()
    }
  }

  /* ── 智能体工具：让 DSH 的 Agent 直接查库、写库 ── */

  /* 工具调用卡片的展示元数据。查表代替嵌套三元：加工具不必再改这里。 */
  const CALL_TITLES = {
    knowledge_search: 'Search knowledge base',
    knowledge_read: 'Read knowledge note',
    knowledge_write: 'Save knowledge note',
    knowledge_delete: 'Delete knowledge note',
    knowledge_categories: 'List categories',
    knowledge_category_delete: 'Delete category',
  }
  const CALL_KINDS = {
    knowledge_search: 'search',
    knowledge_read: 'read',
  }

  const tools = ctx.get('tools')
  if (tools !== undefined) {
    for (const spec of TOOL_SPECS) {
      /*
       * 展示文本从执行结果里带出来，但**不并进返回值**：
       * 工具结果是模型可见的 JSON，混入 __text 会污染数据。
       * 用一次执行内的闭包槽位传递，render 时按结果对象取。
       */
      const lastText = new WeakMap()
      const definition = {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{
            type: 'text',
            text: (value !== null && typeof value === 'object' ? lastText.get(value) : undefined)
              ?? JSON.stringify(value),
          }],
        },
        /* 执行前按 schema 校验：工具执行体拿到的是原始参数，没有 defineTool 包装时
         * 没有任何校验，`query: 123` 会静默返回「0 条」，让模型以为库里没有这条知识。 */
        async execute(args) {
          const violations = validateToolArgs(spec.parameters, args ?? {})
          if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
          const outcome = await spec.execute(args ?? {})
          if (outcome.value !== null && typeof outcome.value === 'object') {
            lastText.set(outcome.value, outcome.text)
          }
          return outcome.value
        },
        presentCall: (args) => ({
          card: 'generic',
          title: CALL_TITLES[spec.name] ?? 'Knowledge base',
          kind: CALL_KINDS[spec.name] ?? 'edit',
          rawInput: args,
        }),
      }
      try {
        ctx.effect(() => tools.register(definition))
      } catch (error) {
        warn(`register ${spec.name} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /* ── 浏览器入口 ── */

  /* ── 浏览器入口 ── */

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/knowledge-base',
    handler: async (req, res) => {
      if (ctx.connection.requestRejection(req) !== undefined) {
        replyJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      let url
      try {
        url = new URL(req.url ?? '/', 'http://dsh.internal')
      } catch {
        replyJson(res, 400, { ok: false, error: 'bad-url' })
        return
      }
      const action = url.searchParams.get('action') ?? 'list'
      try {
        if (req.method === 'GET') {
          if (action === 'list') {
            replyJson(res, 200, { ...(await snapshot()), build: RUNTIME_BUILD, loadedAt: LOADED_AT })
            return
          }
          if (action === 'search') {
            const db = await store.load()
            const query = url.searchParams.get('q') ?? ''
            const categoryId = url.searchParams.get('category')
            const limit = Number(url.searchParams.get('limit') ?? '30')
            replyJson(res, 200, {
              ok: true,
              query,
              items: searchNotes(db, query, {
                limit: Number.isFinite(limit) ? limit : 30,
                ...(categoryId === null || categoryId === '' ? {} : { categoryId }),
              }),
            })
            return
          }
          if (action === 'ping') {
            replyJson(res, 200, { ok: true, version: 1, build: RUNTIME_BUILD, loadedAt: LOADED_AT })
            return
          }
          if (action === 'image') {
            /*
             * 读图片：正文里存的是 `kb-image://<id>`，浏览器不能直接读，
             * 由这里转成真实 bytes 返回。只通过附件服务按 id 取，
             * 不接受任何路径参数，避免变成任意文件读取。
             */
            const attachments = ctx.get('attachments')
            if (attachments === undefined) {
              res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('no attachments service')
              return
            }
            const id = imageIdFromRef(url.searchParams.get('id') ?? '')
            if (id === null) {
              res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('bad image id')
              return
            }
            try {
              /*
               * 从库里的索引取完整引用。readImage 逐字段比对，
               * 自造引用会被判 corrupt —— 这就是之前预览破图的原因。
               */
              const db = await store.load()
              const known = db.images.find((entry) => entry.attachmentId === id)
              if (known === undefined) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
                res.end('image not indexed')
                return
              }
              const stored = await attachments.readImage(known)
              res.writeHead(200, {
                'content-type': stored.ref.mediaType,
                'content-length': String(stored.data.byteLength),
                'cache-control': 'public, max-age=86400',
              })
              res.end(Buffer.from(stored.data))
            } catch {
              res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('image not found')
            }
            return
          }
          if (action === 'export') {
            /*
             * 导出一整份归档（含内嵌图片）。
             *
             * 直接返回可下载的 JSON：接口本身就是文件内容，
             * 前端拿到后触发下载，不需要额外的临时文件。
             */
            const db = await store.load()
            const attachments = ctx.get('attachments')
            const archive = await exportArchive(db, async (id) => {
              /*
               * 查询顺序很重要：先从库里的索引取完整引用，
               * 再交给附件服务读——readImage 会逐字段比对，
               * 自造 ref 会被判 corrupt、图片就内嵌不进去。
               */
              const known = db.images.find((entry) => entry.attachmentId === id)
              if (known === undefined || attachments === undefined) return null
              try {
                const stored = await attachments.readImage(known)
                return {
                  data: stored.data,
                  mediaType: stored.ref.mediaType,
                  name: stored.ref.name ?? '',
                }
              } catch {
                return null
              }
            })
            const stamp = new Date().toISOString().slice(0, 10)
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="knowledge-base-${stamp}.json"`,
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify(archive, null, 2))
            return
          }
          if (action === 'graph') {
            /*
             * 知识图谱：节点是笔记，边是关联。
             * 前端只负责布局与绘制，关联逻辑全在 Host 算好。
             */
            const db = await store.load()
            replyJson(res, 200, { ok: true, ...buildGraph(db) })
            return
          }
          if (action === 'model') {
            /* 让窗口能显示"这次会用哪个模型"，并说明来源。 */
            const sessionId = url.searchParams.get('sessionId') ?? ''
            const resolved = await resolveTarget(ctx, config, sessionId)
            replyJson(res, 200, {
              ok: true,
              provider: resolved?.provider ?? null,
              model: resolved?.model ?? null,
              source: resolved?.source ?? null,
              sessionId: sessionId === '' ? null : sessionId,
            })
            return
          }
          replyJson(res, 404, { ok: false, error: 'unknown-action' })
          return
        }
        if (req.method !== 'POST') {
          replyJson(res, 405, { ok: false, error: 'method' })
          return
        }
        /*
         * 导入要接收整份归档（含内嵌图片），默认 1 MB 不够。
         * 这里放到 64 MB：真实库几十 MB 也撑得住，同时仍拦住异常巨大的请求。
         */
        const body = await readJsonBody(req, 64 * 1024 * 1024)
        if (action === 'import') {
          /*
           * 导入归档。
           *
           * 三步分开做，任何一步失败都能给出具体原因：
           *  1. 结构校验（格式/版本/字段）
           *  2. 图片重新落盘（拿新 id，避免与现有库冲突）
           *  3. 分类与笔记入库（分类按名字复用，笔记默认追加）
           */
          const mode = body?.mode === 'replace' ? 'replace' : 'merge'
          const checked = validateArchive(body?.archive ?? body)
          if (!checked.ok) {
            replyJson(res, 400, { ok: false, error: checked.error, message: archiveErrorMessage(checked.error) })
            return
          }
          const archive = checked.archive
          const attachments = ctx.get('attachments')
          if (Array.isArray(archive.images) && archive.images.length > 0 && attachments === undefined) {
            replyJson(res, 503, { ok: false, error: 'no-attachments', message: '当前组合没有 attachments 服务，无法还原图片。' })
            return
          }

          const decoded = decodeArchiveImages(archive)
          /* 旧 id → 新 id。图片实体重新落盘后 id 会变（内容寻址，同图同 id）。 */
          const idMap = new Map()
          for (const [oldId, payload] of decoded.byId) {
            try {
              const ref = await attachments.saveImage({
                data: new Uint8Array(payload.data),
                mediaType: payload.mediaType,
                name: payload.name,
              })
              idMap.set(oldId, ref.attachmentId)
              /* 新引用也要进索引，否则之后读不出来。 */
              await store.update((db) => {
                if (db.images.some((entry) => entry.attachmentId === ref.attachmentId)) return false
                db.images.push({
                  attachmentId: ref.attachmentId,
                  mediaType: ref.mediaType,
                  bytes: ref.bytes,
                  width: ref.width,
                  height: ref.height,
                  ...(ref.name === undefined || ref.name === '' ? {} : { name: ref.name }),
                })
                return true
              })
            } catch {
              /* 单张失败不阻断整体，最后统计缺失。 */
            }
          }

          const stats = { categories: 0, notes: 0, images: idMap.size, missingImages: decoded.missing.length }
          const categoryMap = new Map()

          await store.update((db) => {
            if (mode === 'replace') {
              db.notes.length = 0
              db.categories.length = 0
              stats.categories = 0
            }
            /*
             * 分类：按「同父级下同名」复用，而不是按 id。
             * 导出的 id 在目标库里可能已被占用，按名字合并更符合直觉。
             */
            const order = Array.isArray(archive.categories) ? archive.categories : []
            /* 先建立 id 集合，parentId 可能在后面才出现，两轮处理。 */
            const byName = (name, parentId) => db.categories.find(
              (category) => (category.parentId ?? null) === parentId
                && category.name.toLowerCase() === name.toLowerCase(),
            )
            const pending = [...order]
            let guard = 0
            while (pending.length > 0 && guard < order.length * 4 + 16) {
              guard += 1
              for (let i = pending.length - 1; i >= 0; i -= 1) {
                const source = pending[i]
                const parentSourceId = source?.parentId ?? null
                /* 父级还没建就等下一轮。 */
                if (parentSourceId !== null && !categoryMap.has(parentSourceId) && order.some((c) => c?.id === parentSourceId)) continue
                const parentId = parentSourceId === null ? null : (categoryMap.get(parentSourceId) ?? null)
                const name = typeof source?.name === 'string' ? source.name.trim() : ''
                if (name === '') { pending.splice(i, 1); continue }
                const existing = byName(name, parentId)
                if (existing !== undefined) {
                  categoryMap.set(source.id, existing.id)
                } else {
                  const created = {
                    id: randomUUID(),
                    name: name.slice(0, 120),
                    parentId,
                    createdAt: Number.isFinite(source?.createdAt) ? source.createdAt : Date.now(),
                    updatedAt: Date.now(),
                  }
                  db.categories.push(created)
                  categoryMap.set(source.id, created.id)
                  stats.categories += 1
                }
                pending.splice(i, 1)
              }
            }

            /* 笔记：默认追加；同 id 已存在则更新（重复导入不会产生副本）。 */
            const now = Date.now()
            for (const source of Array.isArray(archive.notes) ? archive.notes : []) {
              if (source === null || typeof source !== 'object') continue
              /* 把内嵌占位换回真实引用。 */
              let content = typeof source.content === 'string' ? source.content : ''
              content = content.replace(
                /kb-image-pending:\/\/([A-Za-z0-9:._-]+)/g,
                (_all, oldId) => (idMap.has(oldId) ? imageRefOf(idMap.get(oldId)) : ''),
              )
              const title = typeof source.title === 'string' ? source.title.slice(0, 200) : ''
              if (title.trim() === '' && content.trim() === '') continue
              const mappedCategoryId = source.categoryId === null || source.categoryId === undefined
                ? null
                : (categoryMap.get(source.categoryId) ?? null)

              const target = typeof source.id === 'string'
                ? db.notes.find((note) => note.id === source.id)
                : undefined
              if (target !== undefined) {
                target.title = title
                target.content = content
                target.summary = typeof source.summary === 'string' ? source.summary.slice(0, 300) : target.summary
                target.categoryId = mappedCategoryId
                target.tags = Array.isArray(source.tags) ? source.tags.filter((t) => typeof t === 'string') : target.tags
                target.updatedAt = now
                stats.notes += 1
              } else {
                db.notes.push({
                  id: typeof source.id === 'string' && source.id !== '' ? source.id : randomUUID(),
                  title,
                  content,
                  summary: typeof source.summary === 'string' ? source.summary.slice(0, 300) : '',
                  categoryId: mappedCategoryId,
                  tags: Array.isArray(source.tags) ? source.tags.filter((tag) => typeof tag === 'string').slice(0, 24) : [],
                  createdAt: Number.isFinite(source.createdAt) ? source.createdAt : now,
                  updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : now,
                })
                stats.notes += 1
              }
            }
            return true
          })

          const fresh = await store.load()
          replyJson(res, 200, {
            ok: true,
            mode,
            stats,
            counts: { notes: fresh.notes.length, categories: fresh.categories.length },
          })
          return
        }        if (action === 'image-upload') {
          /*
           * 上传图片：前端发 base64 + 文件名，交给 DSH 附件服务落盘，
           * 只把 attachmentId 返回给前端。笔记正文里存 `kb-image://<id>`，
           * 不存 bytes —— 否则 kb.json 会被 base64 撑到几十 MB。
           */
          const attachments = ctx.get('attachments')
          if (attachments === undefined) {
            replyJson(res, 503, { ok: false, error: 'no-attachments', message: '当前组合没有 attachments 服务，无法保存图片。' })
            return
          }
          const data = typeof body?.data === 'string' ? body.data : ''
          if (data === '') {
            replyJson(res, 400, { ok: false, error: 'empty-image' })
            return
          }
          const name = typeof body?.name === 'string' ? body.name : ''
          const declared = typeof body?.mediaType === 'string' ? body.mediaType : ''
          const mediaType = IMAGE_MEDIA_TYPES.has(declared) ? declared : mediaTypeOfName(name)
          if (mediaType === null) {
            replyJson(res, 400, { ok: false, error: 'unsupported-type', message: '只支持 PNG / JPEG / WebP / GIF。' })
            return
          }
          try {
            const bytes = Buffer.from(data, 'base64')
            const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType, name })
            /*
             * 把完整引用落进库里：之后读图只能靠它，
             * 因为 readImage 要求字段全部吻合。
             */
            await store.update((db) => {
              if (db.images.some((entry) => entry.attachmentId === ref.attachmentId)) return false
              db.images.push({
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...(ref.name === undefined || ref.name === '' ? {} : { name: ref.name }),
              })
              return true
            })
            replyJson(res, 200, {
              ok: true,
              id: ref.attachmentId,
              ref: imageRefOf(ref.attachmentId),
              /*
               * 完整附件引用：前端必须原样保存，发送时回传。
               * readImage 会逐字段比对，少一个字段就会被判 corrupt。
               */
              attachment: {
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...(ref.name === undefined ? {} : { name: ref.name }),
              },
              width: ref.width,
              height: ref.height,
              bytes: ref.bytes,
              name: ref.name ?? name,
            })
          } catch (error) {
            /* 附件服务会做真实解码与尺寸校验，如实回传，不要假装成功。 */
            replyJson(res, 400, {
              ok: false,
              error: 'image-rejected',
              message: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }
        if (action === 'chat' || action === 'draft') {
          await streamChat(req, res, { ...body, mode: action })
          return
        }
        if (action === 'note-save') {
          const saved = await saveNote(body?.note ?? body)
          if (saved === undefined) {
            replyJson(res, 400, { ok: false, error: 'empty-note' })
            return
          }
          const db = await store.load()
          replyJson(res, 200, { ok: true, note: noteView(saved, db.categories) })
          return
        }
        if (action === 'note-delete') {
          const removed = await deleteNote(String(body?.id ?? ''))
          replyJson(res, removed ? 200 : 404, { ok: removed })
          return
        }
        if (action === 'category-save') {
          let saved
          try {
            saved = await saveCategory(body?.category ?? body)
          } catch (error) {
            const code = error?.code === 'cycle' ? 'cycle' : 'empty-name'
            replyJson(res, 400, { ok: false, error: code, message: error instanceof Error ? error.message : String(error) })
            return
          }
          if (saved === undefined) {
            replyJson(res, 400, { ok: false, error: 'empty-name' })
            return
          }
          replyJson(res, 200, { ok: true, category: saved })
          return
        }
        if (action === 'category-delete') {
          const removed = await deleteCategory(String(body?.id ?? ''))
          replyJson(res, removed > 0 ? 200 : 404, { ok: removed > 0, removed })
          return
        }
        replyJson(res, 404, { ok: false, error: 'unknown-action' })
      } catch (error) {
        /* 请求体问题是调用方的错（400），不是服务端故障（500）。 */
        const isBodyProblem = error?.code === 'too-large' || error instanceof SyntaxError
        if (!res.writableEnded) {
          if (isBodyProblem) {
            replyJson(res, 400, {
              ok: false,
              error: error?.code === 'too-large' ? 'body-too-large' : 'bad-json',
              message: error instanceof Error ? error.message : String(error),
            })
            return
          }
          warn(`route ${action} failed: ${error instanceof Error ? error.message : String(error)}`)
          replyJson(res, 500, { ok: false, error: 'internal', message: error instanceof Error ? error.message : String(error) })
        }
      }
    },
  }))
}


























