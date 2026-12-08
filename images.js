/**
 * 知识库的图片附件处理。
 *
 * 图片有两个身份，必须分清：
 *  - `kb-image://<attachmentId>` 是笔记正文里的**引用占位符**，可以出现在
 *    Markdown 里，也可以直接写进 JSON 存盘；
 *  - `ImageAttachmentRef` 是 DSH 附件服务返回的**真实引用**，只有它能被
 *    模型请求使用。
 *
 * 为什么不直接把 data URL 塞进笔记：一张 200KB 的截图变成 base64 就是
 * 270KB 文本，几条笔记就能把 kb.json 撑到几十 MB，读一次要卡很久。
 * 所以正文只存占位符，bytes 交给附件服务。
 *
 * @module dsh-knowledge-base/images
 */

/** 正文里引用图片的协议前缀。 */
export const IMAGE_SCHEME = 'kb-image://'

/** 支持的图片类型；与 DSH `ImageMediaType` 保持一致。 */
export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** 按扩展名推断 media type。 */
export function mediaTypeOfName(name) {
  const lower = String(name ?? '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return null
}

/**
 * 把 URL 或占位符还原成 attachment id。
 *
 * @param value - `kb-image://<id>` 或裸 id。
 * @returns id；无法解析时返回 null。
 */
export function imageIdFromRef(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const withoutScheme = trimmed.startsWith(IMAGE_SCHEME)
    ? trimmed.slice(IMAGE_SCHEME.length)
    : trimmed
  /* 去掉可能带的查询串与尾斜杠。 */
  const clean = withoutScheme.split(/[?#]/)[0].replace(/\/+$/, '')
  return clean === '' ? null : clean
}

/** 由 attachment id 生成正文占位符。 */
export function imageRefOf(imageId) {
  return `${IMAGE_SCHEME}${imageId}`
}

/**
 * attachment id 的字符集。
 *
 * 真实 id 形如 `sha256:<64 位十六进制>`，**包含冒号**。
 * 早先这里用 `[A-Za-z0-9._-]` 没有冒号，导致 id 被截断成 `sha256`，
 * 于是「正文里已有这张图」永远判不出来、图片路由也查不到。
 */
const IMAGE_ID_CHARS = 'A-Za-z0-9:._-'

/**
 * 找出正文里所有的图片引用。
 *
 * 同时认 Markdown 的 `![](kb-image://id)` 和裸写的 `kb-image://id`，
 * 因为模型编辑正文时两种写法都可能产出。
 *
 * @param content - Markdown 正文。
 * @returns 去重后的 id 列表（按首次出现顺序）。
 */
export function extractImageIds(content) {
  const text = typeof content === 'string' ? content : ''
  const seen = []
  const pattern = new RegExp(`kb-image://([${IMAGE_ID_CHARS}]+)`, 'g')
  for (const match of text.matchAll(pattern)) {
    if (!seen.includes(match[1])) seen.push(match[1])
  }
  return seen
}

/**
 * 把正文里的图片引用改写成可显示的形式。
 *
 * 浏览器不能直接读 `kb-image://`，需要换成 HTTP 路由；
 * 但**存盘时必须保留原始占位符**，所以这个函数只用于渲染。
 *
 * @param content - 原始 Markdown。
 * @param base - 图片路由前缀。
 * @returns 渲染用 Markdown。
 */
export function rewriteImagesForDisplay(content, base = '/knowledge-base?action=image&id=') {
  const text = typeof content === 'string' ? content : ''
  return text.replace(new RegExp(`kb-image://([${IMAGE_ID_CHARS}]+)`, 'g'), (_all, id) => `${base}${encodeURIComponent(id)}`)
}

/**
 * 判断模型是否真的能看图。
 *
 * 这是「不要出现发了图片但 AI 说看得见」的关键：
 * 能力来自适配器声明的 `inputModalities`，不是猜的。
 *
 * @param ctx - Cordis 上下文。
 * @param provider - 提供方路由。
 * @param model - 模型 id。
 * @returns `{ canSeeImages, reason, modalities }`。
 */
/**
 * 判断模型是否真的能看图。
 *
 * 这里有个容易踩的坑：`inputModalities` **不一定反映真实能力**。
 * dsh-llm-pi-ai 的解析顺序是
 *
 *     input: declaredInput(entry.input) ?? base?.input ?? defaultInput
 *
 * 而 `DEFAULT_INPUT` 是 `['text']`。也就是说，配置里没写 `input` 的模型
 * 会被当成「只支持文本」——哪怕它实际支持视觉。实测这台机器 56 个模型
 * 里只有 1 个写了 `input`，若只看声明就会把可用的视觉模型全判死。
 *
 * 因此结论分三档：
 *  - `supported`：明确声明支持 image；
 *  - `unknown`：没声明（可能只是配置省略，也可能真不支持）——
 *    **这种要照常发图**，让适配器在 dispatch 时裁决；
 *  - `unsupported`：明确声明了 input 且不含 image。
 *
 * @param ctx - Cordis 上下文。
 * @param provider - 提供方路由。
 * @param model - 模型 id。
 * @returns `{ verdict, canSeeImages, reason, modalities }`。
 */
export async function detectVision(ctx, provider, model) {
  const llm = ctx.get('llm')
  if (llm === undefined) {
    return { verdict: 'unknown', canSeeImages: false, reason: 'no-llm-service', modalities: [] }
  }
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    return { verdict: 'unknown', canSeeImages: false, reason: 'no-model-route', modalities: [] }
  }

  const classify = (modalities) => {
    if (modalities.length === 0) {
      /*
       * 没声明：既不能断言支持，也不能断言不支持。
       * 归为 unknown —— 调用方应当照常发图，由适配器决定成败。
       */
      return { verdict: 'unknown', canSeeImages: true, reason: 'modalities-undeclared', modalities }
    }
    if (modalities.includes('image')) {
      return { verdict: 'supported', canSeeImages: true, reason: 'declared', modalities }
    }
    return { verdict: 'unsupported', canSeeImages: false, reason: 'declared', modalities }
  }

  /*
   * 优先 resolveModelInfo：它给出适配器对该路由的完整声明。
   * 失败时退到 listModels——两条路都拿不到就归 unknown（照常发图）。
   */
  try {
    if (typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(provider, model)
      return classify(Array.isArray(info?.inputModalities) ? info.inputModalities : [])
    }
  } catch {
    /* 落到目录查询 */
  }

  try {
    if (typeof llm.listModels === 'function') {
      const catalog = await llm.listModels(provider)
      const found = Array.isArray(catalog) ? catalog.find((entry) => entry?.id === model) : undefined
      return classify(Array.isArray(found?.inputModalities) ? found.inputModalities : [])
    }
  } catch {
    /* 全部失败 */
  }

  return { verdict: 'unknown', canSeeImages: true, reason: 'lookup-failed', modalities: [] }
}
