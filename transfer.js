/**
 * 知识库导入 / 导出。
 *
 * 为什么不是「导出 kb.json」：正文里存的是 `kb-image://sha256:...` 引用，
 * 图片实体在 DSH 附件仓库里。只带走 kb.json 的话，换台机器打开全是破图。
 * 所以导出必须把图片**内嵌**（base64），导入时再重新落盘拿新 id。
 *
 * 为什么不打包成 zip：实测这个库 24 条笔记 + 19 张图 ≈ 0.57 MB，
 * base64 后不到 0.8 MB，单个 JSON 文件更好传、更好看、也不引入依赖。
 * 真的涨到几十 MB 再考虑换 zip。
 *
 * @module dsh-knowledge-base/transfer
 */

/** 导出格式版本。导入时按它判断兼容性。 */
export const EXPORT_FORMAT = 'dsh-knowledge-base'
export const EXPORT_VERSION = 1

/** 单张图片内嵌上限，防止异常文件把归档撑爆。 */
const MAX_EMBED_BYTES = 8 * 1024 * 1024

/**
 * 把一篇笔记正文里的图片引用替换成内嵌数据。
 *
 * @param content - 原始 Markdown。
 * @param loader - `(id) => Promise<{ data, mediaType, name } | null>`。
 * @returns `{ content, images }`，images 是本次内嵌的图片清单。
 */
async function embedImages(content, loader) {
  const ids = []
  const pattern = /kb-image:\/\/([A-Za-z0-9:._-]+)/g
  for (const match of content.matchAll(pattern)) {
    if (!ids.includes(match[1])) ids.push(match[1])
  }

  const embedded = []
  let text = content
  for (const id of ids) {
    const loaded = await loader(id)
    if (loaded === null) continue
    /* 超过上限的图不内嵌，但把引用保留在正文里，导入方会如实报告缺失。 */
    if (loaded.data.byteLength > MAX_EMBED_BYTES) continue
    const base64 = Buffer.from(loaded.data).toString('base64')
    embedded.push({
      id,
      mediaType: loaded.mediaType,
      name: loaded.name ?? '',
      base64,
    })
    /*
     * 换成占位标记，避免 base64 直接塞进正文导致
     * 1) 正文不可读 2) 同一张图被多处引用时体积翻倍。
     * 导入时会替换回来。
     */
    text = text.split(`kb-image://${id}`).join(`kb-image-pending://${id}`)
  }
  return { content: text, images: embedded }
}

/**
 * 导出一份完整归档。
 *
 * @param db - 知识库。
 * @param loader - 按 id 读取图片字节。
 * @param options - `title` 归档备注。
 * @returns 可直接 `JSON.stringify` 的对象。
 */
export async function exportArchive(db, loader, options = {}) {
  const notes = []
  /* 同一个 id 只内嵌一次，多篇笔记引用同一张图时共用。 */
  const sharedImages = new Map()

  for (const note of db.notes) {
    const { content, images } = await embedImages(note.content, loader)
    for (const image of images) {
      if (!sharedImages.has(image.id)) sharedImages.set(image.id, image)
    }
    notes.push({
      id: note.id,
      title: note.title,
      content,
      summary: note.summary ?? '',
      categoryId: note.categoryId,
      tags: note.tags,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    })
  }

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    ...(typeof options.title === 'string' && options.title !== '' ? { title: options.title } : {}),
    counts: {
      notes: db.notes.length,
      categories: db.categories.length,
      images: sharedImages.size,
    },
    categories: db.categories.map((category) => ({
      id: category.id,
      name: category.name,
      parentId: category.parentId ?? null,
      createdAt: category.createdAt,
      updatedAt: category.updatedAt,
    })),
    notes,
    /**
     * 图片以 id 为键集中存放。
     * 导入时按需要重建；正文里的 `kb-image-pending://` 会被换回真实引用。
     */
    images: [...sharedImages.values()],
  }
}

/**
 * 校验归档结构。
 *
 * 只做结构校验，不做数据清洗——清洗交给 store 的 sanitize。
 * 目标是「宁可明确拒绝，也不要导入半份数据」。
 *
 * @param raw - 解析后的 JSON。
 * @returns `{ ok, error?, archive? }`。
 */
export function validateArchive(raw) {
  if (raw === null || typeof raw !== 'object') return { ok: false, error: 'not-an-object' }
  if (raw.format !== EXPORT_FORMAT) return { ok: false, error: 'wrong-format' }
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) return { ok: false, error: 'bad-version' }
  if (raw.version > EXPORT_VERSION) return { ok: false, error: 'newer-version' }
  if (!Array.isArray(raw.notes)) return { ok: false, error: 'no-notes' }
  if (!Array.isArray(raw.categories)) return { ok: false, error: 'no-categories' }
  if (raw.images !== undefined && !Array.isArray(raw.images)) return { ok: false, error: 'bad-images' }
  return { ok: true, archive: raw }
}

/**
 * 把归档里的图片还原成可写库的形式。
 *
 * @param archive - 已校验的归档。
 * @returns `{ byId: Map<id, {data, mediaType, name}>, missing: string[] }`。
 */
export function decodeArchiveImages(archive) {
  const byId = new Map()
  const missing = []
  for (const entry of Array.isArray(archive?.images) ? archive.images : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.id !== 'string' || entry.id === '') continue
    if (typeof entry.base64 !== 'string' || entry.base64 === '') continue
    try {
      const data = Buffer.from(entry.base64, 'base64')
      if (data.byteLength === 0) continue
      byId.set(entry.id, {
        data,
        mediaType: typeof entry.mediaType === 'string' ? entry.mediaType : 'image/png',
        name: typeof entry.name === 'string' ? entry.name : '',
      })
    } catch {
      /* 单张解码失败不影响整体，计入缺失。 */
    }
  }
  /* 正文里引用了但归档里没有的，记下来如实报告。 */
  const referenced = new Set()
  for (const note of Array.isArray(archive?.notes) ? archive.notes : []) {
    const text = typeof note?.content === 'string' ? note.content : ''
    for (const match of text.matchAll(/kb-image-pending:\/\/([A-Za-z0-9:._-]+)/g)) {
      referenced.add(match[1])
    }
  }
  for (const id of referenced) {
    if (!byId.has(id)) missing.push(id)
  }
  return { byId, missing }
}
