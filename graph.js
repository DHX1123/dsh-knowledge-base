/**
 * 知识提炼与关联计算。
 *
 * 与 index.js 分开的原因：这块是纯函数——输入知识库，输出图和子图，
 * 不碰文件、不碰 ctx。放在独立模块里既好测，也不会再被误插进 apply() 内部。
 *
 * @module dsh-knowledge-base/graph
 */

/** 句末标点。中英文都算。 */
const SENTENCE_END = /[。！？；!?\n]/

/** 高频虚词，参与关联只会制造噪音。 */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'can', 'not', 'are', 'was', 'but', 'you',
  '一个', '这个', '那个', '可以', '如果', '就是', '的是', '不是', '没有', '我们', '他们', '以及', '并且',
  '所以', '因为', '但是', '而且', '或者', '然后', '这样', '那样', '什么', '怎么', '如何', '需要', '进行',
  '使用', '通过', '对于', '关于', '时候', '这些', '那些', '自己', '一下', '一些',
])

/**
 * 从正文里提炼一句简短描述，供图谱节点展示。
 *
 * 目标是「一眼看懂这条知识是什么」，不是摘要整篇。因此取第一句有实质
 * 内容的话，压掉 Markdown 标记，限长并补省略号。
 *
 * @param note - 笔记对象。
 * @returns 精简描述；正文为空时退回标题。
 */
export function deriveSummary(note) {
  const explicit = typeof note?.summary === 'string' ? note.summary.trim() : ''
  if (explicit !== '') return explicit

  const content = typeof note?.content === 'string' ? note.content : ''
  const cleaned = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (cleaned === '') {
    const title = typeof note?.title === 'string' ? note.title.trim() : ''
    return title === '' ? '' : title.slice(0, 60)
  }

  const match = SENTENCE_END.exec(cleaned)
  const first = match === null ? cleaned : cleaned.slice(0, match.index).trim()
  const body = first === '' ? cleaned : first
  return body.length > 60 ? `${body.slice(0, 58)}…` : body
}

/**
 * 从文本里抽出可比对的关键词。
 *
 * 中文用 2~4 字重叠切片近似分词，英文取长度 ≥3 的词。
 * 这不是分词器，只需要「两条知识提到同一个词」这种粗粒度判断。
 *
 * @param text - 任意文本。
 * @returns 关键词集合。
 */
export function extractKeywords(text) {
  const raw = String(text ?? '').toLowerCase()
  const found = new Set()

  for (const word of raw.match(/[a-z][a-z0-9_.+#-]{2,}/g) ?? []) {
    if (STOPWORDS.has(word)) continue
    found.add(word)
  }

  for (const run of raw.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index + size <= run.length; index += 1) {
        const gram = run.slice(index, index + size)
        if (STOPWORDS.has(gram)) continue
        found.add(gram)
      }
    }
  }
  return found
}

/** 沿分类链回溯出路径，供节点显示。 */
function categoryPathOf(categories, categoryId) {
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

/**
 * 计算知识之间的关联。
 *
 * 三条信号：
 *  1. 显式引用 `[[标题]]` —— 确定关联，权重最高；
 *  2. 关键词重叠 —— 按较小集合的覆盖率衡量；
 *  3. 同分类 / 同标签 —— 轻微加权。
 *
 * 每个节点只保留最强的若干条边，避免枢纽节点把图变成一团毛线。
 *
 * @param db - 知识库（notes / categories）。
 * @param options - `minScore` 边阈值，`maxLinksPerNode` 每节点最大连边数。
 * @returns `{ nodes, links }`，可直接给前端画图。
 */
export function buildGraph(db, options = {}) {
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0.12
  const maxLinksPerNode = Number.isFinite(options.maxLinksPerNode) ? options.maxLinksPerNode : 5

  const nodes = db.notes.map((note) => ({
    id: note.id,
    title: note.title === '' ? '(无标题)' : note.title,
    summary: deriveSummary(note),
    categoryId: note.categoryId,
    categoryPath: categoryPathOf(db.categories, note.categoryId),
    tags: note.tags,
    updatedAt: note.updatedAt,
  }))

  const titleIndex = new Map()
  for (const note of db.notes) {
    const key = note.title.trim().toLowerCase()
    if (key !== '') titleIndex.set(key, note.id)
  }

  /* 预计算关键词集合，避免 O(n²) 里反复解析正文。 */
  const keywordSets = new Map()
  for (const note of db.notes) {
    keywordSets.set(note.id, extractKeywords(
      `${note.title} ${note.tags.join(' ')} ${deriveSummary(note)} ${note.content.slice(0, 600)}`,
    ))
  }

  const edges = new Map()
  const addEdge = (from, to, score, kind) => {
    if (from === to) return
    const key = from < to ? `${from}\u0000${to}` : `${to}\u0000${from}`
    const existing = edges.get(key)
    if (existing === undefined || score > existing.score) {
      edges.set(key, { source: from, target: to, score, kind })
    }
  }

  /* 1. 显式引用 */
  for (const note of db.notes) {
    for (const match of note.content.matchAll(/\[\[([^\]\n]{1,120})\]\]/g)) {
      const targetId = titleIndex.get(match[1].trim().toLowerCase())
      if (targetId !== undefined) addEdge(note.id, targetId, 1, 'explicit')
    }
  }

  /* 2 & 3. 关键词重叠 + 同分类/同标签 */
  for (let i = 0; i < db.notes.length; i += 1) {
    for (let j = i + 1; j < db.notes.length; j += 1) {
      const a = db.notes[i]
      const b = db.notes[j]
      const setA = keywordSets.get(a.id)
      const setB = keywordSets.get(b.id)
      if (setA === undefined || setB === undefined) continue

      const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
      let shared = 0
      for (const word of small) if (large.has(word)) shared += 1
      if (shared === 0) continue

      /* 覆盖率：共享词占较小集合的比例越高越相关。 */
      const cover = shared / Math.max(1, small.size)
      if (cover < 0.06) continue
      const sameCategory = a.categoryId !== null && a.categoryId === b.categoryId
      const sameTags = a.tags.some((tag) => b.tags.includes(tag))
      const score = cover * 0.7 + (sameCategory ? 0.18 : 0) + (sameTags ? 0.12 : 0)
      if (score < minScore) continue
      addEdge(a.id, b.id, Number(score.toFixed(4)), sameCategory ? 'category' : 'keyword')
    }
  }

  /* 按强度截断每个节点的连边数。 */
  const perNode = new Map()
  const kept = []
  for (const edge of [...edges.values()].sort((left, right) => right.score - left.score)) {
    const a = perNode.get(edge.source) ?? 0
    const b = perNode.get(edge.target) ?? 0
    if (a >= maxLinksPerNode || b >= maxLinksPerNode) continue
    perNode.set(edge.source, a + 1)
    perNode.set(edge.target, b + 1)
    kept.push(edge)
  }

  return { nodes, links: kept, builtAt: Date.now() }
}

/**
 * 从一个节点集合出发，向外扩展出相关子图。
 *
 * 用于「问答后高亮相关知识」：命中的多个节点若能连通，把它们之间的
 * 路径一起点亮，用户看到的是成串的知识而不是散点。
 *
 * @param graph - `buildGraph` 的结果。
 * @param ids - 种子节点 id。
 * @param options - `maxDepth` 扩展深度。
 * @returns 命中与关联到的节点 id，以及途经的边。
 */
export function relatedSubgraph(graph, ids, options = {}) {
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 1
  const adjacency = new Map()
  for (const node of graph.nodes) adjacency.set(node.id, [])
  for (const link of graph.links) {
    adjacency.get(link.source)?.push(link.target)
    adjacency.get(link.target)?.push(link.source)
  }

  const seeds = new Set(ids.filter((id) => adjacency.has(id)))
  const nodeIds = new Set(seeds)
  const linkKeys = new Set()
  const keyOf = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)

  let frontier = [...seeds]
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const next = []
    for (const id of frontier) {
      for (const other of adjacency.get(id) ?? []) {
        linkKeys.add(keyOf(id, other))
        if (!nodeIds.has(other)) {
          nodeIds.add(other)
          next.push(other)
        }
      }
    }
    frontier = next
    if (frontier.length === 0) break
  }

  return {
    nodeIds: [...nodeIds],
    seedIds: [...seeds],
    links: graph.links.filter((link) => linkKeys.has(keyOf(link.source, link.target))),
  }
}
