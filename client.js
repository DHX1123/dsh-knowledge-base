/*!
 * dsh-knowledge-base — 浏览器半身。
 *
 * 三个注册点：
 *  - `sidebar.panellist`（list, root）：入口行。DSH 自己画这一行（图标 + 标题 +
 *    悬停/选中/rail 态），行 id 同时是 `main` 槽位的 key；
 *  - `main`（keyed）：接收那一行的点击，立刻打开浮层并把主面板切回原处；
 *  - `shell.overlay`（list, root）：可拖动 / 可缩放的知识库窗口；
 *  - `conversation.input.overlay`（session）：隐形探针，记录当前会话与主面板。
 *
 * 数据与 AI 全部走 Host 半身的 `/knowledge-base` 路由。
 */
window.__ModuleLoader__.load({
  id: 'dsh-knowledge-base',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useRef, useEffect, useLayoutEffect, useCallback, useSyncExternalStore, useMemo } = React

    /* ── 极简可订阅 store ────────────────────────────────────────── */

    function shallowStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        get: () => value,
        set(next) {
          if (Object.is(next, value)) return
          value = next
          for (const listener of listeners) {
            try {
              listener()
            } catch (error) {
              console.error('[knowledge-base] listener failed', error)
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    const openStore = shallowStore(false)
    const langStore = shallowStore('zh')
    const toggleWindow = () => openStore.set(!openStore.get())

    /** 主面板入口。id 必须与 `main` 的 key 一致，DSH 才会把两者接到一起。 */
    const PANEL_ID = 'knowledge-base'
    const panelStore = shallowStore({ active: null, last: null })
    /* 插件上下文由 apply() 写入；服务一律「用时再解析」，绝不在 apply 期缓存。 */
    const pluginCtx = { current: null }

    /**
     * 解析面板导航服务（ctx.layout / selectPanel）。
     *
     * 早期实现在 apply() 里 `ctx.get('layout')` 取一次并缓存：只要本插件比
     * ui-layout 先 apply（bundle 顺序、immediately 加载、宿主版本不同都可能），
     * 拿到的就是 null，并且此后永远是 null。后果是主面板停在入口 key 上再也
     * 切不回去 —— 中间栏只剩一块空面板，关掉窗口也回不到原画面。现在每次用
     * 的时候现取，拿不到就如实返回 null。
     */
    function resolveLayout() {
      const ctx = pluginCtx.current
      if (ctx === null || ctx === undefined) return null
      try {
        /* 没在 inject 里声明 layout 时，属性取值会抛错，忽略即可。 */
        const direct = ctx.layout
        if (direct !== null && direct !== undefined && typeof direct.selectPanel === 'function') return direct
      } catch {
        /* 忽略 */
      }
      try {
        const viaGet = ctx.get('layout')
        if (viaGet !== null && viaGet !== undefined && typeof viaGet.selectPanel === 'function') return viaGet
      } catch {
        /* 忽略 */
      }
      return null
    }

    const isRealPanelId = (id) => typeof id === 'string' && id !== '' && id !== PANEL_ID

    /**
     * 切主面板：任何失败都不能把用户留在空白面板上。
     *
     * `layout.selectPanel(id)` 在 id 未注册时会抛错；`null` 表示「回到会话」。
     * 所以目标不对就退回 null，仍然失败也只记日志 —— 绝不向上抛。
     */
    function selectPanelSafe(target) {
      const layout = resolveLayout()
      if (layout === null) return false
      const wanted = isRealPanelId(target) ? target : null
      try {
        layout.selectPanel(wanted)
        return true
      } catch (error) {
        console.warn('[knowledge-base] selectPanel failed:', wanted, error)
      }
      if (wanted !== null) {
        try {
          layout.selectPanel(null)
          return true
        } catch (error) {
          console.warn('[knowledge-base] selectPanel fallback failed:', error)
        }
      }
      return false
    }

    function trackPanel(activePanelId) {
      if (typeof activePanelId !== 'string' || activePanelId === '') return
      const state = panelStore.get()
      if (state.active === activePanelId) return
      panelStore.set({
        active: activePanelId,
        /* 停在知识库面板上时不要覆盖 last，否则切回目标就丢了。 */
        last: activePanelId === PANEL_ID ? state.last : activePanelId,
      })
    }

    /**
     * 关闭窗口。
     *
     * 关闭时必须把主面板从入口 key 上挪开：否则中间栏会一直停在「知识库入口
     * 载体」上（一块空面板），而且下次点入口不会重新挂载、窗口再也打不开。
     */
    function closeWindow() {
      openStore.set(false)
      const state = panelStore.get()
      if (state.active !== PANEL_ID) return
      selectPanelSafe(state.last)
    }

    /** 当前会话：让知识库的 AI 跟随用户在会话里选的模型。 */
    const sessionStore = shallowStore(null)
    const setActiveSession = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (sessionStore.get() === sessionId) return
      sessionStore.set(sessionId)
    }

    function useLang() {
      return useSyncExternalStore(langStore.subscribe, langStore.get, langStore.get)
    }

    /* ── 文案 ────────────────────────────────────────────────────── */

    const DICT = {
      zh: {
        title: '知识库',
        open: '知识库',
        all: '全部知识',
        uncategorized: '未分类',
        searchPlaceholder: '搜索知识（支持模糊匹配）',
        categories: '分类',
        notes: '笔记',
        newNote: '新建笔记',
        newCategory: '新建分类',
        save: '保存',
        saved: '已保存',
        unsaved: '未保存',
        delete: '删除',
        confirmDeleteNote: '删除这条笔记？',
        confirmDeleteCategory: '删除该分类？其中的笔记会移到「未分类」。',
        confirmDiscard: '当前笔记有未保存的修改，仍要离开吗？',
        emptyTitle: '无标题',
        emptyList: '这里还没有笔记',
        emptyEditor: '选择左侧的一条笔记，或新建一条开始记录',
        titlePlaceholder: '标题',
        tagsPlaceholder: '标签，用逗号分隔',
        contentPlaceholder: '开始记录…（支持 Markdown）',
        location: '位置',
        results: '搜索结果',
        noResults: '没有匹配的知识，换个说法或只输入关键词试试',
        line: '第',
        lineTail: '行',
        ai: 'AI 对话',
        aiHint: '基于知识库内容回答，也能把你给的要点整理成笔记',
        askPlaceholder: '问知识库里的任何事…（Enter 发送，Shift+Enter 换行）',
        send: '发送',
        stop: '停止',
        thinking: '思考中…',
        quoteNote: '带入当前笔记',
        sources: '参考条目',
        organize: '整理成笔记',
        organizePlaceholder: '把要点、草稿或链接粘进来，AI 整理成一条笔记…',
        organizeRun: '整理',
        appendToBody: '追加到正文',
        replaceBody: '替换正文',
        discard: '丢弃',
        close: '关闭',
        loading: '加载中…',
        error: '出错了',
        retry: '重试',
        savedAt: '更新于',
        markdownTip: 'Ctrl/Cmd+S 保存',
        aiEmpty: '试试问：「这个知识库里都记了些什么？」',
        notesUnit: '条笔记',
        modelUnknown: '未配置模型',
        modelUnknownHint: '还没有可用的模型路由，请先在设置里配置，或先在会话里发一句话让它选定模型。',
        modelFollowSession: '跟随当前会话',
        modelFromDefault: '全局默认',
        modelFromConfig: '插件设置指定',
        modelSwitchHint: '在会话里切换模型，这里会跟着变',
        graph: '图谱',
        graphEmpty: '还没有知识，先记录几条再来看看它们之间的关联',
        graphSeed: '本次回答依据',
        graphRelated: '关联知识',
        graphRefresh: '重新布局',
        graphResetPan: '回到中心',
        newSession: '新会话',
        viewInGraph: '在图谱中查看',
        addImage: '添加图片',
        uploading: '上传中…',
        removeImage: '移除图片',
        imageUnsupported: '不支持的图片格式',
        imageUploadFailed: '图片上传失败',
        visionUnsupported: '当前模型不支持看图，图片不会传给它',
        visionFailed: '图片没能送达模型',
        togglePreview: '预览',
        editMode: '编辑',
        previewMode: '预览',
        previewEmpty: '正文为空，没有可预览的内容',
        deleted: '已删除',
        categoryDeleted: '已删除分类',
        exportTitle: '导出全部知识',
        exportDone: '已导出 {n} 条笔记、{m} 张图片',
        exportFailed: '导出失败',
        importTitle: '导入知识',
        importAskReplace: '确定要【覆盖】现有知识库吗？\n\n选「确定」= 清空现有笔记后导入\n选「取消」= 合并到现有知识库（推荐）',
        importDone: '已导入 {n} 条笔记、{c} 个分类、{m} 张图片',
        importMissing: '{k} 张图片缺失',
        importFailed: '导入失败',
        importBadJson: '文件不是有效的 JSON',
        visionUndeclared: '该模型未声明图像能力',
        visionNoImage: '未声明图像输入',
        closeSession: '关闭会话',
        viewNotes: '笔记',
        viewGraph: '图谱',
        highlighted: '已高亮',
      },
      en: {
        title: 'Knowledge Base',
        open: 'Knowledge base',
        all: 'All knowledge',
        uncategorized: 'Uncategorized',
        searchPlaceholder: 'Search knowledge (fuzzy)',
        categories: 'Categories',
        notes: 'Notes',
        newNote: 'New note',
        newCategory: 'New category',
        save: 'Save',
        saved: 'Saved',
        unsaved: 'Unsaved',
        delete: 'Delete',
        confirmDeleteNote: 'Delete this note?',
        confirmDeleteCategory: 'Delete this category? Its notes move to Uncategorized.',
        confirmDiscard: 'This note has unsaved changes. Leave anyway?',
        emptyTitle: 'Untitled',
        emptyList: 'No notes here yet',
        emptyEditor: 'Pick a note on the left, or create one to start writing',
        titlePlaceholder: 'Title',
        tagsPlaceholder: 'Tags, comma separated',
        contentPlaceholder: 'Start writing… (Markdown supported)',
        location: 'Location',
        results: 'Search results',
        noResults: 'No matching knowledge — try fewer or different words',
        line: 'line',
        lineTail: '',
        ai: 'AI chat',
        aiHint: 'Answers grounded in this knowledge base, and drafts notes for you',
        askPlaceholder: 'Ask anything about your knowledge… (Enter to send, Shift+Enter for a newline)',
        send: 'Send',
        stop: 'Stop',
        thinking: 'Thinking…',
        quoteNote: 'Include current note',
        sources: 'Sources',
        organize: 'Draft a note',
        organizePlaceholder: 'Paste points, a draft, or links — AI turns them into a note…',
        organizeRun: 'Draft',
        appendToBody: 'Append to body',
        replaceBody: 'Replace body',
        discard: 'Discard',
        close: 'Close',
        loading: 'Loading…',
        error: 'Something went wrong',
        retry: 'Retry',
        savedAt: 'Updated',
        markdownTip: 'Ctrl/Cmd+S to save',
        aiEmpty: 'Try asking: “What is in this knowledge base?”',
        notesUnit: 'notes',
        modelUnknown: 'No model',
        modelUnknownHint: 'No usable model route yet — configure one in Settings, or send one message in a session so it picks a model.',
        modelFollowSession: 'follows this session',
        modelFromDefault: 'global default',
        modelFromConfig: 'set by plugin config',
        modelSwitchHint: 'Switch models in the session and this follows',
        graph: 'Graph',
        graphEmpty: 'No knowledge yet — record a few notes to see how they connect',
        graphSeed: 'Cited in this answer',
        graphRelated: 'Related',
        graphRefresh: 'Re-layout',
        graphResetPan: 'Center',
        newSession: 'New chat',
        viewInGraph: 'View in graph',
        addImage: 'Add image',
        uploading: 'Uploading…',
        removeImage: 'Remove image',
        imageUnsupported: 'Unsupported image type',
        imageUploadFailed: 'Image upload failed',
        visionUnsupported: 'This model cannot see images; they will not be sent',
        visionFailed: 'Image was not delivered to the model',
        togglePreview: 'Preview',
        editMode: 'Edit',
        previewMode: 'Preview',
        previewEmpty: 'Nothing to preview',
        deleted: 'Deleted',
        categoryDeleted: 'Category deleted',
        exportTitle: 'Export all knowledge',
        exportDone: 'Exported {n} notes and {m} images',
        exportFailed: 'Export failed',
        importTitle: 'Import knowledge',
        importAskReplace: 'Replace the entire knowledge base?\n\nOK = clear existing notes first\nCancel = merge into the current library (recommended)',
        importDone: 'Imported {n} notes, {c} categories, {m} images',
        importMissing: '{k} images missing',
        importFailed: 'Import failed',
        importBadJson: 'File is not valid JSON',
        visionUndeclared: 'model declares no image support',
        visionNoImage: 'no image input declared',
        closeSession: 'Close chat',
        viewNotes: 'Notes',
        viewGraph: 'Graph',
        highlighted: 'highlighted',
      },
    }

    function makeT(lang) {
      return (key) => (DICT[lang] ?? DICT.zh)[key] ?? DICT.zh[key] ?? key
    }

    function classNames(...values) {
      return values.filter(Boolean).join(' ')
    }

    /**
     * 把任意值安全地读成字符串。
     *
     * 列表里的笔记可能来自两处：`/list` 的完整快照，或工具写库后推送的
     * 精简对象（只有 id/title/category/created）。后者缺 `content`/`tags`，
     * 直接 `.trim()` 会抛错并把整个窗口卸载。所有展示字段都走这里。
     */
    function asText(value) {
      return typeof value === 'string' ? value : ''
    }

    /** 安全读标签数组。 */
    function asTags(value) {
      return Array.isArray(value) ? value.filter((tag) => typeof tag === 'string') : []
    }

    function formatTime(value, lang) {
      if (!Number.isFinite(value)) return ''
      try {
        return new Date(value).toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return ''
      }
    }

    /* ── Host 路由客户端 ──────────────────────────────────────────── */

    async function api(action, options = {}) {
      const url = new URL('/knowledge-base', window.location.origin)
      url.searchParams.set('action', action)
      for (const [key, value] of Object.entries(options.params ?? {})) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
      }
      const init = { method: options.method ?? 'GET', credentials: 'include' }
      if (options.body !== undefined) {
        init.method = 'POST'
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(options.body)
      }
      if (options.signal !== undefined) init.signal = options.signal
      const response = await fetch(url.toString(), init)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload === null || payload.ok === false) {
        throw new Error(payload?.message || payload?.error || `HTTP ${response.status}`)
      }
      return payload
    }

    /** 逐行读取 NDJSON：meta / sources / delta / done / error。 */
    async function streamAi(action, body, onEvent, signal) {
      const response = await fetch(`/knowledge-base?action=${encodeURIComponent(action)}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) {
        let detail = ''
        try {
          const parsed = await response.json()
          detail = parsed?.message || parsed?.error || ''
        } catch {
          /* 非 JSON 错误体 */
        }
        throw new Error(detail || `HTTP ${response.status}`)
      }
      if (response.body === null) throw new Error('this browser cannot stream responses')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        let index = buffer.indexOf('\n')
        while (index >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line !== '') {
            try {
              onEvent(JSON.parse(line))
            } catch (error) {
              console.warn('[knowledge-base] bad stream line', error)
            }
          }
          index = buffer.indexOf('\n')
        }
      }
      const tail = buffer.trim()
      if (tail !== '') {
        try {
          onEvent(JSON.parse(tail))
        } catch {
          /* 尾部残行忽略 */
        }
      }
    }

    /* ── 图标 ─────────────────────────────────────────────────────── */

    function makeIcon(paths, size) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size ?? 16,
        height: size ?? 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    const BOOK_PATHS = [
      'M4 5.5A1.5 1.5 0 0 1 5.5 4H9a2.5 2.5 0 0 1 2.5 2.5v13A2 2 0 0 0 9.5 17.5H4z',
      'M20 5.5A1.5 1.5 0 0 0 18.5 4H15a2.5 2.5 0 0 0-2.5 2.5v13A2 2 0 0 1 14.5 17.5H20z',
      'M6.6 7.6h3.2M6.6 10.4h3.2M14.2 7.6h3.2M14.2 10.4h3.2',
    ]

    const IconBook = (props) => makeIcon(BOOK_PATHS, props?.size)
    const IconSearch = (props) => makeIcon(['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'm20 20-3.6-3.6'], props?.size)
    const IconPlus = (props) => makeIcon(['M12 5v14', 'M5 12h14'], props?.size)
    const IconClose = (props) => makeIcon(['M6 6l12 12', 'M18 6 6 18'], props?.size)
    const IconTrash = (props) => makeIcon(['M4 7h16', 'M9 7V5h6v2', 'M6 7l1 13h10l1-13'], props?.size)
    const IconSpark = (props) => makeIcon([
      'M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4',
      'm5.6 5.6 2.8 2.8', 'm15.6 15.6 2.8 2.8', 'm18.4 5.6-2.8 2.8', 'm8.4 15.6-2.8 2.8',
    ], props?.size)
    const IconChevron = (props) => makeIcon(['m9 6 6 6-6 6'], props?.size)
    const IconFolder = (props) => makeIcon(['M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z'], props?.size)
    /* 下载：向下的箭头落进托盘。 */
    const IconDownload = (props) => makeIcon([
      'M12 4v10', 'm8 11 4 4 4-4', 'M5 18.5h14',
    ], props?.size)
    /* 上传：箭头从托盘升起。 */
    const IconUpload = (props) => makeIcon([
      'M12 20V10', 'm8 13 4-4 4 4', 'M5 5.5h14',
    ], props?.size)

    /* ── 错误边界：渲染异常只让本插件退场 ─────────────────────────── */

    /** 错误边界：一个渲染异常只让本组件退场，不拖垮整个 Harness UI。 */
    class Guard extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.error('[knowledge-base] render failed:', error)
      }

      /*
       * 崩溃后自动恢复。
       *
       * 之前的写法是 `failed` 一旦为 true 就永久返回 null —— 窗口炸一次就
       * 再也不出现，而面板入口那边又因为「已经停在入口上」不再触发挂载，
       * 两者叠加成死锁。现在订阅 store：只要有新的打开请求，就清掉 failed
       * 重新渲染一次，让用户永远有机会把窗口叫回来。
       */
      componentDidMount() {
        this.unsubscribe = openStore.subscribe(() => {
          if (this.state.failed) this.setState({ failed: false })
        })
      }

      componentWillUnmount() {
        this.unsubscribe?.()
      }

      render() {
        if (this.state.failed) {
          /*
           * 崩溃时不要返回 null（那会让使用者以为窗口"消失"且失去所有抓手），
           * 给一个可见的小提示条，说明可以按快捷键重开。
           */
          return h('div', { className: 'dshkb-crash' },
            '知识库渲染出错，已降级。按 Ctrl/Cmd+Shift+K 重新打开。')
        }
        return this.props.children ?? null
      }
    }

    /* ── 分类树工具 ───────────────────────────────────────────────── */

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

    function childrenMap(categories) {
      const children = new Map()
      for (const category of categories) {
        const key = category.parentId ?? null
        if (!children.has(key)) children.set(key, [])
        children.get(key).push(category)
      }
      return children
    }

    function flattenTree(categories) {
      const children = childrenMap(categories)
      const rows = []
      const walk = (parentId, depth) => {
        const list = (children.get(parentId) ?? []).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'))
        for (const category of list) {
          rows.push({ category, depth })
          walk(category.id, depth + 1)
        }
      }
      walk(null, 0)
      return rows
    }

    function descendantIds(categories, rootId) {
      const children = childrenMap(categories)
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

    /* ── 侧边栏面板行 ─────────────────────────────────────────────── */

    /**
     * `sidebar.panellist` 的图标位。DSH 只取这一格再画成它自己的行
     * （悬停、选中、rail 态都由它负责），所以这里只返回一个 svg。
     */
    function PanelGlyph(props) {
      const size = Number.isFinite(props?.size) ? props.size : 16
      /* 图标位拿不到面板状态时也能顺手记一次；拿不到就算了。 */
      const usePanelInfo = props?.usePanelInfo
      if (typeof usePanelInfo === 'function') {
        try {
          trackPanel(usePanelInfo((info) => info.activePanelId))
        } catch {
          /* 不同版本的 hook 形状可能不同 */
        }
      }
      return makeIcon(BOOK_PATHS, size)
    }

    /**
     * `main` 槽位的同名 key：DSH 点了面板行就切到这里，于是这里打开浮层，
     * 再把主面板切回进入前的那个 —— 用户看到的就是「点了一下按钮，窗口弹出来」。
     *
     * 渲染期绝对不许写外部 store / 调 layout：
     * 这个入口是 `main` 槽位的占用者，渲染期调 `layout.selectPanel()` 会让宿主
     * AppFrame 的 `usePanelInfo` 在同一次 render 里重入，新版 DSH 上直接炸成
     * 一片空白（关掉窗口也回不来）。改成 useLayoutEffect：提交后、绘制前执行，
     * 用户看不到中间那一帧，也不会重入渲染。
     */
    function PanelLauncher() {
      const [stuck, setStuck] = useState(false)

      useLayoutEffect(() => {
        /* 挂载 = 用户点了入口：开窗。 */
        openStore.set(true)
        const state = panelStore.get()
        if (state.active !== PANEL_ID || state.last === PANEL_ID) {
          panelStore.set({
            active: PANEL_ID,
            last: state.last === PANEL_ID ? null : state.last,
          })
        }
        /* 立刻离开这个载体面板，回到用户原来待的地方（null = 会话）。 */
        setStuck(!selectPanelSafe(panelStore.get().last))
      }, [])

      /*
       * 正常情况下这一帧就被切走、根本看不见。万一面板切换失败，这里给一个
       * 能点的出口 —— 绝不再用一块透明底把界面变成空白。
       */
      return h('div', { className: 'dshkb-launcher' },
        h('div', { className: 'dshkb-launcher-card' },
          h('div', { className: 'dshkb-launcher-title' }, '知识库'),
          h('div', { className: 'dshkb-launcher-hint' },
            stuck
              ? '窗口已打开，但主面板没能自动切回会话。可点下面按钮返回。'
              : '正在打开知识库窗口…'),
          h('div', { className: 'dshkb-launcher-row' },
            h('button', {
              type: 'button',
              className: 'dshkb-primary',
              onClick: () => { setStuck(!selectPanelSafe(null)) },
            }, '返回对话'),
            h('button', {
              type: 'button',
              className: 'dshkb-ghost',
              onClick: () => { toggleWindow() },
            }, '显示 / 隐藏窗口'),
          ),
        ),
      )
    }

    /* ── 隐形探针 ─────────────────────────────────────────────────── */

    /** 记录所在会话（AI 跟随其模型）与当前主面板（入口点完切回原处）。 */
    function SessionProbe(props) {
      const sessionId = props?.sessionId
      if (typeof sessionId === 'string' && sessionId !== '') {
        // 渲染期写入是安全的：store 只在值真正变化时通知。
        setActiveSession(sessionId)
      }
      const usePanelInfo = props?.usePanelInfo
      if (typeof usePanelInfo === 'function') {
        try {
          trackPanel(usePanelInfo((info) => info.activePanelId))
        } catch {
          /* 忽略 */
        }
      }
      return null
    }

    /* ── 窗口位置 ─────────────────────────────────────────────────── */

    const POSITION_KEY = 'dsh.knowledge-base.window'
    /** 会话与聊天历史的持久化键。 */
    const SESSIONS_KEY = 'dsh.knowledge-base.sessions'
    /** 只保留最近若干个会话，避免 localStorage 无限膨胀。 */
    const MAX_SESSIONS = 12

    const EMPTY_SESSION = () => ({ id: 'main', title: '', messages: [] })

    /**
     * 读取持久化的会话。
     *
     * 任何异常都退回一个空白会话：localStorage 里的旧格式、被截断的 JSON、
     * 或者别的插件写坏了 key，都不该让知识库打不开。
     */
    function readSessionState() {
      try {
        const raw = window.localStorage.getItem(SESSIONS_KEY)
        if (raw === null || raw === '') return { sessions: [EMPTY_SESSION()], activeSessionId: 'main' }
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return { sessions: [EMPTY_SESSION()], activeSessionId: 'main' }
        const list = Array.isArray(parsed.sessions) ? parsed.sessions : []
        const sessions = []
        for (const entry of list) {
          if (entry === null || typeof entry !== 'object') continue
          if (typeof entry.id !== 'string' || entry.id === '') continue
          const messages = Array.isArray(entry.messages)
            /* 裁剪每条消息的字段，旧数据或异常数据不至于把渲染搞崩。 */
            ? entry.messages
              .filter((m) => m !== null && typeof m === 'object' && typeof m.id === 'string')
              .map((m) => ({
                id: m.id,
                role: m.role === 'user' ? 'user' : 'assistant',
                content: typeof m.content === 'string' ? m.content : '',
                /* streaming 是临时状态，重载后一律视为已完成。 */
                streaming: false,
                images: Array.isArray(m.images)
                  ? m.images.filter((i) => i !== null && typeof i === 'object' && typeof i.id === 'string')
                    .map((i) => ({ id: i.id, name: typeof i.name === 'string' ? i.name : '' }))
                  : [],
              }))
            : []
          sessions.push({ id: entry.id, title: typeof entry.title === 'string' ? entry.title : '', messages })
        }
        if (sessions.length === 0) return { sessions: [EMPTY_SESSION()], activeSessionId: 'main' }
        const active = typeof parsed.activeSessionId === 'string'
          && sessions.some((session) => session.id === parsed.activeSessionId)
          ? parsed.activeSessionId
          : sessions[0].id
        return { sessions: sessions.slice(-MAX_SESSIONS), activeSessionId: active }
      } catch {
        return { sessions: [EMPTY_SESSION()], activeSessionId: 'main' }
      }
    }

    function readSessions() {
      return readSessionState().sessions
    }

    /** 写回持久化；配额超限时静默放弃，不打断对话。 */
    function persistSessions(sessions, activeSessionId) {
      try {
        window.localStorage.setItem(SESSIONS_KEY, JSON.stringify({
          activeSessionId,
          sessions: sessions.slice(-MAX_SESSIONS).map((session) => ({
            id: session.id,
            title: session.title,
            /* 每会话只留最近 40 条，长对话不至于把存储撑爆。 */
            messages: session.messages.slice(-40).map((message) => ({
              id: message.id,
              role: message.role,
              content: typeof message.content === 'string' ? message.content.slice(0, 8000) : '',
              images: Array.isArray(message.images) ? message.images : [],
            })),
          })),
        }))
      } catch {
        /* 配额满或隐私模式：放弃持久化，不影响当前会话。 */
      }
    }

    function clampFrame(frame) {
      const width = Math.max(560, Math.min(frame.width, Math.max(560, window.innerWidth - 24)))
      const height = Math.max(380, Math.min(frame.height, Math.max(380, window.innerHeight - 24)))
      const x = Math.max(-width + 160, Math.min(frame.x, window.innerWidth - 120))
      const y = Math.max(0, Math.min(frame.y, window.innerHeight - 48))
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
    }

    function defaultFrame() {
      const width = Math.min(1040, Math.max(640, window.innerWidth - 140))
      const height = Math.min(700, Math.max(440, window.innerHeight - 150))
      return clampFrame({
        x: Math.round((window.innerWidth - width) / 2) - 30,
        y: Math.round((window.innerHeight - height) / 2) - 16,
        width,
        height,
      })
    }

    function readFrame() {
      try {
        const raw = window.localStorage.getItem(POSITION_KEY)
        if (raw === null) return defaultFrame()
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return defaultFrame()
        const fallback = defaultFrame()
        return clampFrame({
          x: Number.isFinite(parsed.x) ? parsed.x : fallback.x,
          y: Number.isFinite(parsed.y) ? parsed.y : fallback.y,
          width: Number.isFinite(parsed.width) ? parsed.width : fallback.width,
          height: Number.isFinite(parsed.height) ? parsed.height : fallback.height,
        })
      } catch {
        return defaultFrame()
      }
    }

    function writeFrame(frame) {
      try {
        window.localStorage.setItem(POSITION_KEY, JSON.stringify(frame))
      } catch {
        /* 隐私模式忽略 */
      }
    }

    /* ── 分类列 ───────────────────────────────────────────────────── */

    function CategoriesPane(props) {
      const { t, categories, notes, selectedCategory, onSelect, onAddCategory, onDeleteCategory, onNewNote } = props
      const rows = flattenTree(categories)
      const countOf = (categoryId) => {
        const scope = descendantIds(categories, categoryId)
        return notes.filter((note) => note.categoryId !== null && scope.has(note.categoryId)).length
      }
      const items = [
        h('button', {
          key: '__all__',
          type: 'button',
          className: classNames('dshkb-row', selectedCategory === null && 'dshkb-row-active'),
          onClick: () => onSelect(null),
        },
        h(IconBook, { size: 13 }),
        h('span', { className: 'dshkb-row-label' }, t('all')),
        h('span', { className: 'dshkb-count' }, String(notes.length)),
        ),
      ]
      for (const row of rows) {
        const category = row.category
        items.push(h('div', {
          key: category.id,
          className: classNames('dshkb-row', 'dshkb-row-group', selectedCategory === category.id && 'dshkb-row-active'),
          style: { paddingLeft: `${8 + row.depth * 12}px` },
          onClick: () => onSelect(category.id),
          role: 'button',
          tabIndex: 0,
          title: categoryPathOf(categories, category.id).join(' / '),
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') onSelect(category.id)
          },
        },
        h(IconFolder, { size: 13 }),
        h('span', { className: 'dshkb-row-label' }, category.name),
        h('span', { className: 'dshkb-count' }, String(countOf(category.id))),
        h('span', { className: 'dshkb-row-tools' },
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn dshkb-mini',
            title: t('newNote'),
            onClick: (event) => {
              event.stopPropagation()
              onNewNote(category.id)
            },
          }, h(IconPlus, { size: 12 })),
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn dshkb-mini',
            title: t('newCategory'),
            onClick: (event) => {
              event.stopPropagation()
              onAddCategory(category.id)
            },
          }, h(IconChevron, { size: 12 })),
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn dshkb-mini',
            title: t('delete'),
            onClick: (event) => {
              event.stopPropagation()
              onDeleteCategory(category)
            },
          }, h(IconTrash, { size: 12 })),
        ),
        ))
      }
      if (rows.length === 0) {
        items.push(h('p', { key: '__hint__', className: 'dshkb-empty' }, t('newCategory')))
      }
      return h('aside', { className: 'dshkb-col dshkb-categories' },
        h('div', { className: 'dshkb-col-head' },
          h('span', null, t('categories')),
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn',
            title: t('newCategory'),
            onClick: () => onAddCategory(selectedCategory),
          }, h(IconPlus, { size: 13 })),
        ),
        h('div', { className: 'dshkb-list' }, items),
      )
    }

    /* ── 笔记列 / 搜索结果 ─────────────────────────────────────────── */

    function NotesPane(props) {
      const { t, lang, notes, results, searching, activeNoteId, onSelect, onJump, onNew } = props
      const rows = []
      if (results === null) {
        for (const note of notes) {
          rows.push(h('button', {
            key: note.id,
            type: 'button',
            className: classNames('dshkb-note-row', activeNoteId === note.id && 'dshkb-note-active'),
            onClick: () => onSelect(note),
          },
          /*
           * 所有字段都做类型兜底：任何一个字段缺失都不能让整行渲染抛错。
           * 一个抛错会顺着错误边界把整个窗口卸载掉，而窗口一旦消失，
           * 面板入口就会进入「点了也没反应」的死状态。
           */
          h('span', { className: 'dshkb-note-title' }, asText(note.title).trim() === '' ? t('emptyTitle') : asText(note.title)),
          h('span', { className: 'dshkb-note-meta' },
            h('span', null, formatTime(note.updatedAt, lang)),
            asText(note.content).trim() === '' ? null : h('span', { className: 'dshkb-ellipsis' }, asText(note.content).trim().replace(/\s+/g, ' ').slice(0, 36)),
          ),
          ))
        }
        if (rows.length === 0) rows.push(h('p', { key: '__empty__', className: 'dshkb-empty' }, t('emptyList')))
      } else if (searching) {
        rows.push(h('p', { key: '__searching__', className: 'dshkb-empty' }, t('loading')))
      } else if (results.length === 0) {
        rows.push(h('p', { key: '__none__', className: 'dshkb-empty' }, t('noResults')))
      } else {
        for (const hit of results) {
          const path = hit.categoryPath.length > 0 ? hit.categoryPath.join(' / ') : t('uncategorized')
          rows.push(h('button', {
            key: hit.id,
            type: 'button',
            className: classNames('dshkb-note-row', 'dshkb-hit', activeNoteId === hit.id && 'dshkb-note-active'),
            onClick: () => onJump(hit.id, hit.line),
            title: `${t('location')}: ${path}`,
          },
          h('span', { className: 'dshkb-note-title' }, hit.title),
          h('span', { className: 'dshkb-hit-loc' }, `${path} · ${t('line')} ${hit.line} ${t('lineTail')}`.trim()),
          h('span', { className: 'dshkb-hit-snippet' }, hit.snippet),
          ))
        }
      }
      return h('section', { className: 'dshkb-col dshkb-notes' },
        h('div', { className: 'dshkb-col-head' },
          h('span', null, results === null ? t('notes') : t('results')),
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn',
            title: t('newNote'),
            onClick: onNew,
          }, h(IconPlus, { size: 13 })),
        ),
        h('div', { className: 'dshkb-list' }, rows),
      )
    }

    /* ── 编辑器 ───────────────────────────────────────────────────── */

    function EditorPane(props) {
      const { t, lang, draft, categories, dirty, contentRef, onChange, onSave, onDelete, onOpenImage } = props
      /*
       * 编辑 / 预览切换。
       *
       * 之前正文是纯 textarea，`![](kb-image://…)` 只显示成原始 Markdown，
       * 插图等于不存在。现在有预览模式，正文里的图片能真正渲染出来。
       */
      const [preview, setPreview] = useState(false)
      if (draft === null) {
        return h('section', { className: 'dshkb-col dshkb-editor' },
          h('div', { className: 'dshkb-empty dshkb-empty-tall' }, t('emptyEditor')),
        )
      }
      const rows = flattenTree(categories)
      const path = draft.categoryId === null ? t('uncategorized') : categoryPathOf(categories, draft.categoryId).join(' / ')
      return h('section', { className: 'dshkb-col dshkb-editor' },
        h('div', { className: 'dshkb-editor-head' },
          h('input', {
            className: 'dshkb-title-input',
            value: draft.title,
            placeholder: t('titlePlaceholder'),
            onChange: (event) => onChange({ title: event.target.value }),
          }),
          h('button', {
            type: 'button',
            className: classNames('dshkb-primary', dirty && 'dshkb-primary-on'),
            onClick: onSave,
            title: t('markdownTip'),
          }, t('save')),
        ),
        h('div', { className: 'dshkb-editor-meta' },
          h('select', {
            className: 'dshkb-select',
            value: draft.categoryId ?? '',
            'aria-label': t('categories'),
            onChange: (event) => onChange({ categoryId: event.target.value === '' ? null : event.target.value }),
          },
          h('option', { value: '' }, t('uncategorized')),
          rows.map((row) => h('option', { key: row.category.id, value: row.category.id }, `${'　'.repeat(row.depth)}${row.category.name}`)),
          ),
          h('input', {
            className: 'dshkb-tags-input',
            value: draft.tags,
            placeholder: t('tagsPlaceholder'),
            onChange: (event) => onChange({ tags: event.target.value }),
          }),
          h('span', { className: 'dshkb-editor-status' }, dirty ? t('unsaved') : t('saved')),
          h('button', {
            type: 'button',
            className: classNames('dshkb-tab-btn', preview && 'dshkb-tab-active'),
            onClick: () => setPreview((current) => !current),
            title: t('togglePreview'),
          }, preview ? t('editMode') : t('previewMode')),
          h('button', {
            type: 'button',
            className: 'dshkb-icon-btn',
            title: t('delete'),
            onClick: onDelete,
          }, h(IconTrash, { size: 14 })),
        ),
        preview
          ? h('div', { className: 'dshkb-md' },
            renderMarkdown(draft.content, onOpenImage)
              ?? h('p', { className: 'dshkb-empty' }, t('previewEmpty')))
          : h('textarea', {
            ref: contentRef,
            className: 'dshkb-content',
            value: draft.content,
            placeholder: t('contentPlaceholder'),
            spellCheck: false,
            onChange: (event) => onChange({ content: event.target.value }),
            onKeyDown: (event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault()
                onSave()
              }
            },
          }),
        h('div', { className: 'dshkb-editor-foot' },
          h('span', null, path),
          h('span', null, formatTime(draft.updatedAt, lang)),
        ),
      )
    }

    /* ── AI 面板：直接复用 DSH 的模型对话 ─────────────────────────── */

    function AiPanel(props) {
      const { t, lang, draft, onApply, onFlash, onSaved, onDeleted, onHighlight, onOpenGraph, onOpenImage } = props
      const sessionId = useSyncExternalStore(sessionStore.subscribe, sessionStore.get, sessionStore.get)
      const [mode, setMode] = useState('chat')
      /*
       * 多会话：每个会话有独立的消息列表，上下文互不污染。
       *
       * 之前只有一份 messages，问第二个不相关的问题时上一轮的问答会被当作
       * 历史一起发过去，模型容易被带偏。现在按会话隔离，切换即换上下文。
       */
      /*
       * 多会话要跨「关闭窗口」存活。
       *
       * 之前存在 useState 里，窗口一关组件就卸载，重新打开时全部重置成
       * 一个空白会话——用户看到的就是「聊天记录每次都没了」。
       * 现在读写 localStorage：关掉 Harness 再开也还在。
       */
      const [sessions, setSessions] = useState(readSessions)
      const [activeSessionId, setActiveSessionId] = useState(() => {
        const stored = readSessionState()
        return stored.activeSessionId ?? 'main'
      })
      const messages = useMemo(() => (
        sessions.find((session) => session.id === activeSessionId)?.messages ?? []
      ), [sessions, activeSessionId])
      /* 任何会话变化都写回存储：关窗、刷新、重启都不会丢历史。 */
      useEffect(() => {
        persistSessions(sessions, activeSessionId)
      }, [sessions, activeSessionId])

      /**
       * 更新当前会话的消息。
       *
       * 接受函数形式以匹配 setMessages 的既有调用点，
       * 但只作用于当前会话，不碰其它会话的历史。
       */
      const setMessages = useCallback((updater) => {
        setSessions((current) => current.map((session) => {
          if (session.id !== activeSessionId) return session
          const next = typeof updater === 'function' ? updater(session.messages) : updater
          /* 首条用户消息自动作为会话标题，省得用户自己命名。 */
          const title = session.title === '' && Array.isArray(next)
            ? (next.find((message) => message.role === 'user')?.content ?? '').trim().slice(0, 18)
            : session.title
          return { ...session, messages: next, title }
        }))
      }, [activeSessionId])

      /** 新建一个空白会话并切过去。 */
      const newSession = useCallback(() => {
        const id = `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        setSessions((current) => current.concat([{ id, title: '', messages: [] }]))
        setActiveSessionId(id)
      }, [])

      /** 关闭一个会话；关掉最后一个时保留一个空白会话。 */
      const closeSession = useCallback((id) => {
        setSessions((current) => {
          const next = current.filter((session) => session.id !== id)
          if (next.length === 0) return [{ id: 'main', title: '', messages: [] }]
          if (id === activeSessionId) setActiveSessionId(next[next.length - 1].id)
          return next
        })
      }, [activeSessionId])
      const [input, setInput] = useState('')
      const [busy, setBusy] = useState(false)
      const [quoting, setQuoting] = useState(true)
      const [sources, setSources] = useState([])
      /*
       * 待发送的图片：{ id, ref, name, width, height }。
       * 只在当前会话有效，发送后清空。
       */
      const [pendingImages, setPendingImages] = useState([])
      const [uploading, setUploading] = useState(false)
      /* 模型能否看图：来自 Host 的 vision 事件，不猜。 */
      const [vision, setVision] = useState(null)
        const [dragOver, setDragOver] = useState(false)
        /* 大图预览：点缩略图时打开。 */
        const [previewing, setPreviewing] = useState(null)
      const [drafted, setDrafted] = useState('')
      const [drafting, setDrafting] = useState(false)
      const [modelInfo, setModelInfo] = useState(null)
      const abortRef = useRef(null)
      const scrollRef = useRef(null)

      /* 显示"这次会用哪个模型"：会话一换就重新问一次。 */
      useEffect(() => {
        let alive = true
        api('model', { params: { sessionId: sessionId ?? '' } })
          .then((payload) => {
            if (alive) setModelInfo(payload)
          })
          .catch(() => {
            if (alive) setModelInfo(null)
          })
        return () => {
          alive = false
        }
      }, [sessionId])

      useEffect(() => {
        const node = scrollRef.current
        if (node !== null) node.scrollTop = node.scrollHeight
      }, [messages, busy])

      useEffect(() => () => {
        try {
          abortRef.current?.abort()
        } catch {
          /* 已结束 */
        }
      }, [])

      const history = useMemo(() => messages
        .filter((message) => message.content.trim() !== '' && message.streaming !== true)
        .slice(-8)
        .map((message) => ({ role: message.role, content: message.content })), [messages])

      /**
       * 上传一张图片到 Host 附件服务。
       *
       * 只把 attachmentId 带回来，bytes 留在服务端；正文与请求里都只出现
       * `kb-image://<id>`。这样 kb.json 不会被 base64 撑大。
       */
      const uploadImage = useCallback(async (file) => {
        if (file === undefined || file === null) return null
        /* 先在本地挡一道，省得白传一个大文件。 */
        if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type ?? '')) {
          onFlash?.(`${t('imageUnsupported')}：${file.name ?? ''}`)
          return null
        }
        setUploading(true)
        try {
          const data = await new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => {
              const result = String(reader.result ?? '')
              /* 去掉 "data:image/png;base64," 前缀，只留 base64 本体。 */
              const comma = result.indexOf(',')
              resolve(comma >= 0 ? result.slice(comma + 1) : result)
            }
            reader.onerror = () => reject(new Error('read failed'))
            reader.readAsDataURL(file)
          })
          const payload = await api('image-upload', {
            method: 'POST',
            body: { data, name: file.name ?? '', mediaType: file.type ?? '' },
          })
          return {
            id: payload.id,
            /* 正文占位符（kb-image://id），用于写进笔记。 */
            ref: payload.ref,
            /* 完整附件引用，发送时必须原样回传。 */
            attachment: payload.attachment,
            name: payload.name ?? file.name ?? '',
            width: payload.width ?? 0, height: payload.height ?? 0,
          }
        } catch (failure) {
          onFlash?.(`${t('imageUploadFailed')}：${failure instanceof Error ? failure.message : String(failure)}`)
          return null
        } finally {
          setUploading(false)
        }
      }, [api, onFlash, t])

      /** 批量接收文件（拖拽或选择）。 */
      const acceptFiles = useCallback(async (fileList) => {
        const files = Array.from(fileList ?? []).filter((file) => (file?.type ?? '').startsWith('image/'))
        if (files.length === 0) return
        const added = []
        for (const file of files.slice(0, 6)) {
          const uploaded = await uploadImage(file)
          if (uploaded !== null) added.push(uploaded)
        }
        if (added.length > 0) setPendingImages((current) => current.concat(added))
      }, [uploadImage])

      const stop = useCallback(() => {
        try {
          abortRef.current?.abort()
        } catch {
          /* 忽略 */
        }
        abortRef.current = null
        setBusy(false)
        setDrafting(false)
      }, [])

      const send = useCallback(async () => {
        const question = input.trim()
        /*
         * 只带图片、不写文字也要能发：图片本身就是问题。
         * 之前 `question === ''` 直接 return，图就发不出去。
         */
        if (busy) return
        if (question === '' && pendingImages.length === 0) return
        setInput('')
        /*
         * 待发图片在发送瞬间就清空——它们已经进入消息记录，
         * 继续留在输入框上方会让人以为还没发出去。
         */
        const sendingImages = pendingImages
        setPendingImages([])
        setBusy(true)
        setSources([])
        const assistantId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        setMessages((current) => current.concat([
          /* images 随消息一起存，这样发出去的图会留在对话里。 */
          { id: `u-${Date.now()}`, role: 'user', content: question, images: sendingImages.map((image) => ({ id: image.id, name: image.name })) },
          { id: assistantId, role: 'assistant', content: '', streaming: true },
        ]))
        const controller = new AbortController()
        abortRef.current = controller
        /*
         * 「这一轮是否成功完成」。
         *
         * 不能用 received（是否收到文字）来判断：模型只调工具、不输出
         * 任何文字时 received 一直是 false，finally 就会把图片放回待发
         * 队列——下一轮纯文字提问又把它带上，看起来像「图片被继承」。
         * 真正的完成信号是 done 事件，以及拿到过任何有意义的回执。
         */
        let completed = false
        try {
          await streamAi('chat', {
            question,
            history,
            sessionId: sessionId ?? undefined,
            noteId: quoting && draft?.id !== null && draft?.id !== undefined ? draft.id : undefined,
            categoryId: draft?.categoryId ?? undefined,
            /*
             * 传完整 ref，不只传 id。
             * 附件服务的 readImage 会逐字段比对 mediaType/bytes/width/height，
             * 少一个字段就会被判 corrupt、图片静默丢失 —— 这正是之前
             * 「发了图但模型说看不到」的原因。
             */
            images: sendingImages.map((image) => ({ id: image.id, ref: image.attachment })),
          }, (event) => {
            if (event.type === 'vision') {
              /*
               * Host 告知本次是否真的把图片传给了模型。
               * 这个值来自适配器声明的 inputModalities，所以界面可以据此
               * 明确提示「当前模型不支持看图」——而不是让用户猜。
               */
              setVision(event)
            } else if (event.type === 'delta') {
              setMessages((current) => current.map((message) => (
                message.id === assistantId ? { ...message, content: message.content + event.text } : message
              )))
            } else if (event.type === 'done') {
              /*
               * Host 的收尾信号：这一轮确实跑完了（哪怕模型一句正文都没写）。
               * 用它而不是 received 判定成功，图片才不会在「只调工具」的
               * 轮次后被放回队列、跟着下一条消息重发。
               */
              completed = true
              const fallback = typeof event.text === 'string' ? event.text.trim() : ''
              if (fallback !== '') {
                setMessages((current) => current.map((message) => (
                  message.id === assistantId && message.content.trim() === ''
                    ? { ...message, content: fallback }
                    : message
                )))
              }
            } else if (event.type === 'sources') {
              setSources(event.items ?? [])
              /*
               * 带图谱高亮：Host 已算好「命中节点 + 一跳关联」。
               * 同时自动切到图谱视图——用户问完就能看到知识是怎么串起来的，
               * 像说明书一样逐条对应，而不是只给一段文字。
               */
              if (event.highlight !== undefined) {
                onHighlight?.(event.highlight)
              }
            } else if (event.type === 'saved') {
              /* AI 真的写库了：让窗口立刻刷新列表，并给出可见回执。
               * 之前这条事件根本不存在，所以"说存好了但其实没存"时界面毫无反应。 */
              onSaved?.(event.note)
            } else if (event.type === 'deleted') {
              /* AI 删了条目：同样要刷新，否则列表里还留着已删除的那条。 */
              onDeleted?.(event.note)
            } else if (event.type === 'error') {
              setMessages((current) => current.map((message) => (
                message.id === assistantId
                  ? { ...message, content: `${message.content}\n\n⚠️ ${event.message}`, streaming: false }
                  : message
              )))
            }
          }, controller.signal)
        } catch (failure) {
          if (!controller.signal.aborted) {
            const message = failure instanceof Error ? failure.message : String(failure)
            setMessages((current) => current.map((item) => (
              item.id === assistantId ? { ...item, content: `${item.content}\n\n⚠️ ${message}`, streaming: false } : item
            )))
          }
        } finally {
          /*
           * 只有「这一轮没跑完」才把问题和图片放回去重试。
           *
           * 判据用 completed（收到 done）而不是 received（收到文字）：
           * 模型只调工具时没有任何文字，但这一轮是成功的，
           * 图片不该被退回队列——那正是「图片被继承到下一条消息」的原因。
           */
          if (!completed && !controller.signal.aborted) {
            setInput((current) => (current === '' ? question : current))
            setPendingImages((current) => (current.length === 0 ? sendingImages : current))
          }
          setMessages((current) => current.map((message) => (
            message.id === assistantId ? { ...message, streaming: false } : message
          )))
          setBusy(false)
          abortRef.current = null
        }
      }, [input, busy, history, quoting, draft, sessionId])

      const runDraft = useCallback(async () => {
        const points = input.trim()
        if (points === '' || drafting) return
        setDrafting(true)
        setDrafted('')
        const controller = new AbortController()
        abortRef.current = controller
        try {
          await streamAi('draft', {
            question: points,
            sessionId: sessionId ?? undefined,
            noteId: draft?.id ?? undefined,
            categoryId: draft?.categoryId ?? undefined,
          }, (event) => {
            if (event.type === 'delta') setDrafted((current) => current + event.text)
            else if (event.type === 'error') onFlash(`${t('error')}: ${event.message}`)
          }, controller.signal)
        } catch (failure) {
          if (!controller.signal.aborted) {
            onFlash(`${t('error')}: ${failure instanceof Error ? failure.message : String(failure)}`)
          }
        } finally {
          setDrafting(false)
          abortRef.current = null
        }
      }, [input, drafting, draft, onFlash, t, sessionId])

      const applyDraft = useCallback((how) => {
        const text = drafted.trim()
        if (text === '' || draft === null) return
        const titleMatch = /^\s*#\s+(.+)$/m.exec(text)
        const title = titleMatch === null ? '' : titleMatch[1].trim()
        const body = titleMatch === null ? text : text.replace(/^\s*#\s+.+\n?/, '').trim()
        const nextContent = how === 'replace' || draft.content.trim() === ''
          ? body
          : `${draft.content}\n\n${body}`
        onApply({ title: draft.title.trim() === '' ? title : draft.title, content: nextContent })
        setDrafted('')
      }, [drafted, draft, onApply])

      const tab = (id, label) => h('button', {
        key: id,
        type: 'button',
        className: classNames('dshkb-tab-btn', mode === id && 'dshkb-tab-active'),
        onClick: () => setMode(id),
      }, label)

      /*
       * 会话栏：每个标签是一个独立上下文。
       * 放在消息区上方而不是侧边，避免挤压本就不宽的 AI 栏。
       */
      const sessionBar = h('div', { className: 'dshkb-session-bar' },
        h('div', { className: 'dshkb-session-tabs' },
          sessions.map((session) => h('div', {
            key: session.id,
            className: classNames('dshkb-session-tab', session.id === activeSessionId && 'dshkb-session-tab-active'),
          },
          h('button', {
            type: 'button',
            className: 'dshkb-session-name',
            onClick: () => setActiveSessionId(session.id),
            title: session.title === '' ? t('newSession') : session.title,
          }, session.title === '' ? t('newSession') : session.title),
          /* 只剩一个会话时不给关闭按钮，避免关成空栏。 */
          sessions.length > 1
            ? h('button', {
              type: 'button',
              className: 'dshkb-session-close',
              onClick: (event) => {
                event.stopPropagation()
                closeSession(session.id)
              },
              'aria-label': t('closeSession'),
              title: t('closeSession'),
            }, '×')
            : null,
          )),
        ),
        h('button', {
          type: 'button',
          className: 'dshkb-session-add',
          onClick: newSession,
          title: t('newSession'),
          'aria-label': t('newSession'),
        }, '+'),
      )

      /*
       * 大图预览：点缩略图展开。
       * 点任意位置关闭，避免遮住输入区后没法退出。
       */
      const previewOverlay = previewing === null ? null : h('div', {
        className: 'dshkb-image-viewer',
        onClick: () => setPreviewing(null),
        role: 'button',
        tabIndex: 0,
        onKeyDown: (event) => { if (event.key === 'Escape') setPreviewing(null) },
      },
      h('img', {
        alt: previewing.name,
        src: `/knowledge-base?action=image&id=${encodeURIComponent(previewing.id)}`,
      }))

      const chatView = h('div', { className: 'dshkb-ai-pane', key: 'chat' },
        sessionBar,
        h('div', { className: 'dshkb-messages', ref: scrollRef },
          messages.length === 0
            ? h('p', { className: 'dshkb-empty' }, t('aiEmpty'))
            : messages.map((message) => h('div', {
              key: message.id,
              className: classNames('dshkb-msg', message.role === 'user' ? 'dshkb-msg-user' : 'dshkb-msg-assistant'),
            },
            h('div', { className: 'dshkb-msg-role' }, message.role === 'user' ? 'You' : 'DSH'),
            /* 消息里带的图片：显示在正文上方，点开看大图。 */
            Array.isArray(message.images) && message.images.length > 0
              ? h('div', { className: 'dshkb-msg-images' }, message.images.map((image) => h('img', {
                key: image.id,
                className: 'dshkb-msg-image',
                alt: image.name ?? '',
                src: `/knowledge-base?action=image&id=${encodeURIComponent(image.id)}`,
                onClick: () => setPreviewing({ id: image.id, name: image.name ?? '' }),
              })))
              : null,
            h('div', { className: 'dshkb-msg-body' },
              message.content === '' && message.streaming === true ? t('thinking') : message.content),
            )),
          sources.length === 0 ? null : h('div', { className: 'dshkb-sources' },
            h('span', { className: 'dshkb-sources-label' }, t('sources')),
            sources.map((source) => h('span', {
              key: source.id,
              className: 'dshkb-source-chip',
              title: source.categoryPath.join(' / '),
            }, source.title)),
            /*
             * 图谱入口：不强制切视图，但明确告诉用户「图谱里已经点亮了」。
             * 想看就点，不想看就继续待在列表里。
             */
            h('button', {
              type: 'button',
              className: 'dshkb-ghost dshkb-graph-link',
              onClick: onOpenGraph,
            }, t('viewInGraph')),
          ),
        ),
        h('div', {
          className: classNames('dshkb-composer', dragOver && 'dshkb-composer-over'),
          /*
           * 拖拽上传：整个输入区都是投放目标。
           * dragover 必须 preventDefault，否则浏览器会直接打开图片文件。
           */
          onDragOver: (event) => {
            event.preventDefault()
            setDragOver(true)
          },
          onDragLeave: () => setDragOver(false),
          onDrop: (event) => {
            event.preventDefault()
            setDragOver(false)
            void acceptFiles(event.dataTransfer?.files)
          },
        },
        /* 待发送图片的缩略图条。 */
        pendingImages.length === 0 ? null : h('div', { className: 'dshkb-image-strip' },
          pendingImages.map((image) => h('div', { key: image.id, className: 'dshkb-image-chip' },
            h('img', {
              alt: image.name,
              src: `/knowledge-base?action=image&id=${encodeURIComponent(image.id)}`,
              /* 小图直接显示，点开才看大图。 */
              onClick: () => setPreviewing({ id: image.id, name: image.name }),
            }),
            h('button', {
              type: 'button',
              className: 'dshkb-image-remove',
              onClick: () => setPendingImages((current) => current.filter((entry) => entry.id !== image.id)),
              'aria-label': t('removeImage'),
              title: t('removeImage'),
            }, '×'),
          )),
        ),
        /*
         * 能力提示：只有明确不支持时才警告。
         * unknown（配置未声明）不报警——那种情况照常发图，由适配器裁决。
         */
        pendingImages.length > 0 && vision !== null && vision.verdict === 'unsupported'
          ? h('p', { className: 'dshkb-vision-warn' },
            `${t('visionUnsupported')}（${t('visionNoImage')}）`)
          : null,
        /*
         * 上一轮真的没把图片送出去时也要说清楚，
         * 否则用户以为发了、模型说看不到，双方都不知道卡在哪。
         */
        pendingImages.length > 0 && vision !== null && vision.attachedCount === 0 && vision.imageCount > 0
          ? h('p', { className: 'dshkb-vision-warn' },
            `${t('visionFailed')}：${(vision.failures ?? []).join('; ').slice(0, 120)}`)
          : null,
        h('textarea', {
          className: 'dshkb-ai-input',
          value: input,
          placeholder: t('askPlaceholder'),
          rows: 2,
          onChange: (event) => setInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          },
          /* 粘贴图片也能上传。 */
          onPaste: (event) => {
            const files = Array.from(event.clipboardData?.files ?? [])
            if (files.length > 0) {
              event.preventDefault()
              void acceptFiles(files)
            }
          },
        }),
        h('div', { className: 'dshkb-composer-row' },
          h('label', { className: 'dshkb-check' },
            h('input', { type: 'checkbox', checked: quoting, onChange: (event) => setQuoting(event.target.checked) }),
            h('span', null, t('quoteNote')),
          ),
          h('label', { className: 'dshkb-check dshkb-image-pick' },
            h('input', {
              type: 'file',
              accept: 'image/png,image/jpeg,image/webp,image/gif',
              multiple: true,
              style: { display: 'none' },
              onChange: (event) => {
                void acceptFiles(event.target.files)
                /* 清空，否则选同一个文件不会再触发。 */
                event.target.value = ''
              },
            }),
            h('span', null, uploading ? t('uploading') : t('addImage')),
          ),
          h('button', {
            type: 'button',
            className: 'dshkb-primary',
            disabled: !busy && input.trim() === '' && pendingImages.length === 0,
            onClick: () => (busy ? stop() : void send()),
          }, busy ? t('stop') : t('send')),
        ),
        ),
      )

      const draftView = h('div', { className: 'dshkb-ai-pane', key: 'draft' },
        h('textarea', {
          className: 'dshkb-ai-input dshkb-draft-input',
          value: input,
          placeholder: t('organizePlaceholder'),
          onChange: (event) => setInput(event.target.value),
        }),
        h('div', { className: 'dshkb-composer-row dshkb-draft-row' },
          h('span', { className: 'dshkb-check' }, draft === null ? '' : (draft.title.trim() === '' ? t('emptyTitle') : draft.title)),
          h('button', {
            type: 'button',
            className: 'dshkb-primary',
            disabled: !drafting && input.trim() === '',
            onClick: () => (drafting ? stop() : void runDraft()),
          }, drafting ? t('stop') : t('organizeRun')),
        ),
        drafted === ''
          ? null
          : h('div', { className: 'dshkb-drafted' },
            h('div', { className: 'dshkb-drafted-body' }, drafted),
            h('div', { className: 'dshkb-composer-row' },
              h('button', { type: 'button', className: 'dshkb-ghost', onClick: () => applyDraft('append') }, t('appendToBody')),
              h('button', { type: 'button', className: 'dshkb-ghost', onClick: () => applyDraft('replace') }, t('replaceBody')),
              h('button', { type: 'button', className: 'dshkb-ghost', onClick: () => setDrafted('') }, t('discard')),
            ),
          ),
      )

      /* 模型徽标：让人一眼看出这次用的是哪个模型、来源是什么。 */
      const hasModel = modelInfo !== null && modelInfo.model !== null
      const modelSource = modelInfo?.source
      const modelLabel = !hasModel
        ? t('modelUnknown')
        : (modelSource === 'session' ? t('modelFollowSession') : (modelSource === 'config' ? t('modelFromConfig') : t('modelFromDefault')))
      const modelChip = h('span', {
        className: classNames('dshkb-model-chip', hasModel && 'dshkb-model-chip-ok'),
        title: !hasModel
          ? t('modelUnknownHint')
          : `${modelInfo.provider} / ${modelInfo.model} · ${modelLabel}`,
      }, hasModel ? modelInfo.model : t('modelUnknown'))

      return h('aside', { className: 'dshkb-col dshkb-ai' },
        h('div', { className: 'dshkb-col-head dshkb-ai-head' },
          tab('chat', t('ai')),
          tab('draft', t('organize')),
          modelChip,
        ),
        h('div', { className: 'dshkb-ai-hint' }, mode === 'chat' ? t('aiHint') : t('organizePlaceholder')),
        mode === 'chat' ? chatView : draftView,
        previewOverlay,
      )
    }

    /* ── 知识图谱视图 ─────────────────────────────────────────────── */

    /**
     * 简易力导向布局。
     *
     * 不引入任何图形库：节点少（几十个）、每帧计算量小，用固定次数的
     * 迭代把图稳定下来即可，然后一次性渲染 SVG。节点可拖动，
     * 拖动时只更新它自己的位置并重算一次斥力，不做持续动画——
     * 持续动画在低频刷新的 WebView 里反而更卡。
     */
    function layoutGraph(graph, width, height, seedPositions) {
      const nodes = graph.nodes.map((node, index) => {
        const previous = seedPositions?.get(node.id)
        if (previous !== undefined) return { ...node, x: previous.x, y: previous.y }
        /* 初始位置：沿圆周均布，避免全部叠在中心。 */
        const angle = (index / Math.max(1, graph.nodes.length)) * Math.PI * 2
        const radius = Math.min(width, height) * 0.32
        return {
          ...node,
          x: width / 2 + Math.cos(angle) * radius,
          y: height / 2 + Math.sin(angle) * radius,
        }
      })
      const byId = new Map(nodes.map((node) => [node.id, node]))
      const links = graph.links
        .map((link) => ({ ...link, s: byId.get(link.source), t: byId.get(link.target) }))
        .filter((link) => link.s !== undefined && link.t !== undefined)

      /* 迭代：斥力 + 弹簧 + 向心力。参数是手调的，够稳即可。 */
      const ITERATIONS = 120
      const REPULSION = 9000
      const SPRING = 0.012
      const CENTER = 0.004
      const IDEAL = Math.min(width, height) * 0.28

      for (let step = 0; step < ITERATIONS; step += 1) {
        const cooling = 1 - step / ITERATIONS
        /* 斥力：所有节点对。 */
        for (let i = 0; i < nodes.length; i += 1) {
          for (let j = i + 1; j < nodes.length; j += 1) {
            const a = nodes[i]
            const b = nodes[j]
            let dx = a.x - b.x
            let dy = a.y - b.y
            let dist = Math.hypot(dx, dy)
            if (dist < 0.01) {
              /* 完全重合时给一个确定性偏移，避免除零后继续重叠。 */
              dx = (i % 2 === 0 ? 1 : -1) * 0.5
              dy = (j % 2 === 0 ? 1 : -1) * 0.5
              dist = 0.7
            }
            const force = (REPULSION / (dist * dist)) * cooling
            const ux = (dx / dist) * Math.min(force, 12)
            const uy = (dy / dist) * Math.min(force, 12)
            a.x += ux
            a.y += uy
            b.x -= ux
            b.y -= uy
          }
        }
        /* 弹簧：边把两端拉到理想距离。 */
        for (const link of links) {
          const dx = link.t.x - link.s.x
          const dy = link.t.y - link.s.y
          const dist = Math.max(0.01, Math.hypot(dx, dy))
          const force = (dist - IDEAL) * SPRING * cooling
          const ux = (dx / dist) * force
          const uy = (dy / dist) * force
          link.s.x += ux
          link.s.y += uy
          link.t.x -= ux
          link.t.y -= uy
        }
        /* 向心力：防止孤立节点飘走。 */
        for (const node of nodes) {
          node.x += (width / 2 - node.x) * CENTER * cooling
          node.y += (height / 2 - node.y) * CENTER * cooling
          /* 夹在可视区内，留出卡片空间。 */
          node.x = Math.max(70, Math.min(width - 70, node.x))
          node.y = Math.max(46, Math.min(height - 46, node.y))
        }
      }

      return { nodes, links }
    }

    /** 卡片尺寸：节点的外框，也是拖动与点击的命中区。 */
    const NODE_W = 128
    const NODE_H = 54

    function GraphView(props) {
      const { t, graph, loading, highlight, activeNoteId, onOpenNote, onRefresh } = props
      const [frame, setFrame] = useState({ width: 720, height: 420 })
      const [positions, setPositions] = useState(() => new Map())
      /* 画布平移量：在空白处拖动时累加，节点坐标不动。 */
      const [pan, setPan] = useState({ x: 0, y: 0 })
      const [dragging, setDragging] = useState(null)
      /*
       * 拖动的起点与偏移放在 ref 里，而不是只依赖 dragging 状态。
       *
       * 原因：pointermove 可能在 setDragging 生效前就进来（同一帧内的快速拖动），
       * 那时闭包里的 dragging 还是 null，移动判定会被跳过，
       * 结果拖动被当成点击、一拖就跳回列表。ref 是同步可读的，不受渲染时机影响。
       */
      const dragRef = useRef(null)
      /*
       * 拖动是否真的移动过。
       *
       * 必须用 ref 而不是 dragging 状态：pointerup 会先把 dragging 置空，
       * 浏览器随后才派发 click，那时读 state 已经拿不到 moved 了。
       */
      const movedRef = useRef(false)
      /*
       * 平移状态也放 ref：与节点拖动同样是「同一帧内 setState 还没生效」的问题。
       * panRef 记录按下时的基准，避免每次移动都基于已变形的 pan 累加而抖动。
       */
      const panRef = useRef(null)
      const svgRef = useRef(null)
      const wrapRef = useRef(null)

      /* 跟随容器尺寸；窗口可缩放，图要跟着适配。 */
      useEffect(() => {
        const node = wrapRef.current
        if (node === null || typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect
          if (rect !== undefined && rect.width > 0 && rect.height > 0) {
            setFrame({ width: Math.round(rect.width), height: Math.round(rect.height) })
          }
        })
        observer.observe(node)
        return () => observer.disconnect()
      }, [])

      /* 图数据变化时重排；保留已有节点的位置，避免每次刷新都乱跳。 */
      const laid = useMemo(() => {
        if (graph === null) return { nodes: [], links: [] }
        const result = layoutGraph(graph, frame.width, frame.height, positions)
        return result
      }, [graph, frame.width, frame.height])

      const highlighted = useMemo(() => {
        if (highlight === null) return null
        return {
          seed: new Set(highlight.seedIds ?? []),
          nodes: new Set(highlight.nodeIds ?? []),
          links: new Set((highlight.links ?? []).map((l) => (
            l.source < l.target ? `${l.source}\u0000${l.target}` : `${l.target}\u0000${l.source}`
          ))),
        }
      }, [highlight])

      const onPointerDown = (node, event) => {
        event.stopPropagation()
        /*
         * 不依赖 svgRef 是否可用：拿不到 svg 时用 (0,0) 兜底。
         * 拖动判定只需要指针坐标和节点坐标，DOM 只是为了换算相对位置。
         * 之前 svg 取不到就直接 return，导致整次拖动被忽略，
         * 随后的 click 把用户弹回列表——正是要修的那个现象。
         */
        const svg = svgRef.current
        const rect = svg === null
          ? { left: 0, top: 0 }
          : svg.getBoundingClientRect()
        movedRef.current = false
        dragRef.current = {
          id: node.id,
          /* 记录指针与节点中心的偏移，拖动时保持相对位置。 */
          offsetX: event.clientX - rect.left - node.x,
          offsetY: event.clientY - rect.top - node.y,
          /* 起点：用来判断这次操作到底是拖动还是点击。 */
          startX: event.clientX,
          startY: event.clientY,
          rectLeft: rect.left,
          rectTop: rect.top,
        }
        setDragging(dragRef.current)
        try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* 合成事件 */ }
      }

      /**
       * 在空白处按下：开始平移画布。
       *
       * 只有事件源不是节点时才算平移——节点上的 pointerdown 会被
       * `onPointerDown` 拦截并 stopPropagation，所以走到这里就是空白区域。
       */
      const onCanvasPointerDown = (event) => {
        /* 只处理主键，右键/中键留给其它用途。 */
        if (event.button !== undefined && event.button !== 0) return
        panRef.current = {
          startX: event.clientX,
          startY: event.clientY,
          baseX: pan.x,
          baseY: pan.y,
        }
        movedRef.current = false
        dragRef.current = null
        setDragging({ id: '__canvas__' })
        try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* 合成事件 */ }
      }

      const onPointerMove = (event) => {
        /* 平移优先：panRef 有值说明这次是拖空白。 */
        const panStart = panRef.current
        if (panStart !== null) {
          const dx = event.clientX - panStart.startX
          const dy = event.clientY - panStart.startY
          if (!movedRef.current && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) movedRef.current = true
          setPan({ x: panStart.baseX + dx, y: panStart.baseY + dy })
          return
        }
        /* 读 ref，不读 state：同一帧内的快速拖动时 state 还没生效。 */
        const active = dragRef.current
        if (active === null) return
        /*
         * 先判「是否移动过」，再检查 svg。
         *
         * 顺序有讲究：如果 svg 取不到就提前 return，movedRef 永远不会置位，
         * 于是拖动被当成点击、一拖就跳回列表。这是最初那个 bug 的同类问题。
         * 移动判定只依赖坐标，不依赖 DOM，所以放在最前面。
         */
        if (!movedRef.current
          && (Math.abs(event.clientX - active.startX) > 3
            || Math.abs(event.clientY - active.startY) > 3)) {
          movedRef.current = true
        }
        const svg = svgRef.current
        const rect = svg === null
          ? { left: active.rectLeft ?? 0, top: active.rectTop ?? 0 }
          : svg.getBoundingClientRect()
        const x = Math.max(70, Math.min(frame.width - 70, event.clientX - rect.left - active.offsetX))
        const y = Math.max(46, Math.min(frame.height - 46, event.clientY - rect.top - active.offsetY))
        setPositions((current) => {
          const next = new Map(current)
          next.set(active.id, { x, y })
          return next
        })
      }

      /*
       * 松开指针：清掉拖动状态，并把「刚拖过」的标记延时复位。
       *
       * click 在 pointerup 之后才派发，所以现在不能立刻复位 movedRef，
       * 否则这次 click 就会被当成普通点击、一拖就跳回列表。
       * 等两帧之后再复位：那时 click 已经处理完；若 pointerup 之后没有
       * click（指针移出画布），也不会残留脏标记影响下一次点击。
       */
      const onPointerUp = () => {
        dragRef.current = null
        panRef.current = null
        setDragging(null)
        const raf = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : (fn) => setTimeout(fn, 16)
        raf(() => {
          raf(() => { movedRef.current = false })
        })
      }

      /**
       * 点击卡片：只有「没有拖动过」才打开笔记。
       *
       * 浏览器在 pointerup 之后仍会派发 click，所以拖动结束时必然收到一次
       * click——之前无条件 onOpenNote 会让人一拖就跳回列表。
       */
      const onNodeClick = (node) => {
        if (movedRef.current) return
        onOpenNote(node.id)
      }

      /*
       * 三种状态都用同一个根容器与相同尺寸约束。
       *
       * 容器宽度必须与内容无关：加载态只有一行字、就绪态是一整张 SVG，
       * 若让容器跟着内容走，切换瞬间会把右侧 AI 栏推来推去。
       */
      if (loading) {
        return h('div', { className: 'dshkb-graph-wrap', ref: wrapRef },
          h('p', { className: 'dshkb-empty' }, t('loading')))
      }
      if (graph === null || graph.nodes.length === 0) {
        return h('div', { className: 'dshkb-graph-wrap', ref: wrapRef },
          h('p', { className: 'dshkb-empty' }, t('graphEmpty')))
      }

      /*
       * 拖动时用 positions 里的坐标覆盖布局结果，
       * 不再重算力导向——否则拖一个节点整张图都会抖。
       */
      const nodes = laid.nodes.map((node) => {
        const override = positions.get(node.id)
        return override === undefined ? node : { ...node, x: override.x, y: override.y }
      })
      const byId = new Map(nodes.map((node) => [node.id, node]))

      return h('div', { className: 'dshkb-graph-wrap', ref: wrapRef },
        h('svg', {
          ref: svgRef,
          className: classNames('dshkb-graph', dragging?.id === '__canvas__' && 'dshkb-graph-panning'),
          width: '100%',
          height: '100%',
          viewBox: `0 0 ${frame.width} ${frame.height}`,
          onPointerDown: onCanvasPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerLeave: onPointerUp,
        },
        /*
         * 整层平移：节点与边一起挪，坐标本身不变。
         * 这样拖动空白处是在移动视口，而不是重排布局。
         */
        h('g', { transform: `translate(${pan.x}, ${pan.y})` },
        /* 边先画，压在卡片下面。 */
        laid.links.map((link) => {
          const s = byId.get(link.source)
          const tt = byId.get(link.target)
          if (s === undefined || tt === undefined) return null
          const key = s.id < tt.id ? `${s.id}\u0000${tt.id}` : `${tt.id}\u0000${s.id}`
          const on = highlighted !== null && highlighted.links.has(key)
          return h('line', {
            key: `e-${key}`,
            x1: s.x, y1: s.y, x2: tt.x, y2: tt.y,
            className: classNames('dshkb-edge', on && 'dshkb-edge-on',
              link.kind === 'explicit' && 'dshkb-edge-explicit'),
            strokeWidth: on ? 2.4 : 1.2,
          })
        }),
        /* 节点卡片。 */
        nodes.map((node) => {
          const on = highlighted !== null && highlighted.nodes.has(node.id)
          const isSeed = highlighted !== null && highlighted.seed.has(node.id)
          const isActive = node.id === activeNoteId
          return h('g', {
            key: node.id,
            className: classNames('dshkb-node', on && 'dshkb-node-on', isSeed && 'dshkb-node-seed', isActive && 'dshkb-node-active'),
            transform: `translate(${node.x - NODE_W / 2}, ${node.y - NODE_H / 2})`,
            onPointerDown: (event) => onPointerDown(node, event),
            onClick: () => onNodeClick(node),
            role: 'button',
            tabIndex: 0,
            onKeyDown: (event) => { if (event.key === 'Enter') onOpenNote(node.id) },
          },
          h('rect', {
            className: 'dshkb-node-card',
            width: NODE_W, height: NODE_H, rx: 9,
          }),
          /* 卡片左右各留 9px，可用宽度 = NODE_W - 18。 */
          h('text', { className: 'dshkb-node-title', x: 9, y: 20 }, clipText(node.title, NODE_W - 18, 11.5)),
          h('text', { className: 'dshkb-node-summary', x: 9, y: 38 }, clipText(node.summary, NODE_W - 18, 10)),
          h('title', null, `${node.title}\n${node.summary}${node.categoryPath.length > 0 ? `\n${node.categoryPath.join(' / ')}` : ''}`),
          )
        }),
        ),
        ),
        /*
         * 图例是 HTML，必须放在 svg 外面——svg 里放 div 不会渲染。
         * 用绝对定位覆盖在画布左下角。
         */
        h('div', { className: 'dshkb-graph-legend' },
          h('span', { className: 'dshkb-legend-item' }, h('i', { className: 'dshkb-legend-dot dshkb-legend-seed' }), t('graphSeed')),
          h('span', { className: 'dshkb-legend-item' }, h('i', { className: 'dshkb-legend-dot dshkb-legend-related' }), t('graphRelated')),
          h('button', { type: 'button', className: 'dshkb-ghost', onClick: onRefresh }, t('graphRefresh')),
          h('button', {
            type: 'button',
            className: 'dshkb-ghost',
            /* 平移跑偏了能一键回中。 */
            onClick: () => setPan({ x: 0, y: 0 }),
            title: t('graphResetPan'),
          }, t('graphResetPan')),
        ),
      )
    }

    /** 卡片文字截断：SVG 不支持 CSS 省略号，手动裁。 */
    /**
     * 按**像素宽度**截断文字。
     *
     * 原来按字符数截断（`length > max`），但中文一个字约等于两个英文字符宽，
     * 同样 17 个字符的英文放得下、中文必然溢出卡片。
     * SVG 不支持 CSS 的 text-overflow，只能自己估算宽度。
     *
     * @param text - 原始文字。
     * @param maxWidth - 可用像素宽。
     * @param fontSize - 字号（px）。
     * @returns 截断后的文字，超出时带省略号。
     */
    function clipText(text, maxWidth, fontSize) {
      const value = typeof text === 'string' ? text : ''
      if (value === '') return ''
      /* 中日韩与全角标点按 1.0 字宽，其余按 0.55 —— 接近常见无衬线字体。 */
      const widthOf = (ch) => (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.55)
      let used = 0
      let out = ''
      for (const ch of value) {
        const w = widthOf(ch) * fontSize
        /* 留一个省略号的位置。 */
        if (used + w > maxWidth - fontSize * 0.8) {
          return `${out}…`
        }
        used += w
        out += ch
      }
      return out
    }
    /* ── 主窗口 ───────────────────────────────────────────────────── */

    function KnowledgeWindow() {
      const open = useSyncExternalStore(openStore.subscribe, openStore.get, openStore.get)
      const lang = useLang()
      const t = makeT(lang)

      const [frame, setFrame] = useState(readFrame)
      const [categories, setCategories] = useState([])
      const [notes, setNotes] = useState([])
      const [status, setStatus] = useState('loading')
      const [error, setError] = useState('')
      const [selectedCategory, setSelectedCategory] = useState(null)
      const [activeNoteId, setActiveNoteId] = useState(null)
      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [query, setQuery] = useState('')
      const [results, setResults] = useState(null)
      const [searching, setSearching] = useState(false)
      const [showAi, setShowAi] = useState(true)
      const [toast, setToast] = useState('')
      /* 图谱视图：与笔记视图互斥，共用同一份窗口。 */
      const [view, setView] = useState('notes')
      const [graph, setGraph] = useState(null)
      const [graphLoading, setGraphLoading] = useState(false)
      /* 问答命中后要高亮的节点与路径。 */
      const [highlight, setHighlight] = useState(null)
      /* 正文预览里的图片大图。 */
      const [imageView, setImageView] = useState(null)
      /* 导入导出：传输中状态与结果提示。 */
      const [transferring, setTransferring] = useState(false)

      const dragRef = useRef(null)
      const resizeRef = useRef(null)
      const contentRef = useRef(null)
      const toastTimer = useRef(null)
      /* 窗口根节点：Esc 只在焦点落在它内部时才生效。 */
      const windowRef = useRef(null)
      /* useCallback 闭包里的 draft/dirty 可能是旧值，用 ref 镜像读最新状态。 */
      const draftRef = useRef(null)
      const dirtyRef = useRef(false)
      draftRef.current = draft
      dirtyRef.current = dirty

      const flash = useCallback((message) => {
        setToast(message)
        if (toastTimer.current !== null) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 2200)
      }, [])

      useEffect(() => () => {
        if (toastTimer.current !== null) clearTimeout(toastTimer.current)
      }, [])

      const load = useCallback(async () => {
        try {
          const payload = await api('list')
          const freshNotes = payload.notes ?? []
          setCategories(payload.categories ?? [])
          setNotes(freshNotes)
          setStatus('ready')
          setError('')
          /*
           * 当前打开的笔记若已不存在（被删除、或被别的会话删掉），
           * 必须把编辑器一起清空。
           *
           * 否则会出现「列表已空、正文还在」的错觉——
           * 用户以为删除没生效，其实只是编辑器还攥着旧快照。
           */
          const openId = draftRef.current?.id
          if (typeof openId === 'string' && openId !== '' && !freshNotes.some((note) => note.id === openId)) {
            setActiveNoteId(null)
            setDraft(null)
            setDirty(false)
          }
          /* 把数据回给调用方：保存后需要用它同步编辑器内容。 */
          return payload
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          setStatus('error')
          return undefined
        }
      }, [])

      /** 拉取图谱。关联在 Host 算好，这里只取结果。 */
      const loadGraph = useCallback(async () => {
        setGraphLoading(true)
        try {
          const payload = await api('graph')
          setGraph({ nodes: payload.nodes ?? [], links: payload.links ?? [] })
        } catch (failure) {
          console.warn('[knowledge-base] graph failed', failure)
          setGraph({ nodes: [], links: [] })
        } finally {
          setGraphLoading(false)
        }
      }, [])
      /**
       * 导出：请求归档并用浏览器下载。
       *
       * 走 `<a download>` 而不是 window.open —— 后者在 DSH 桌面端会被
       * 主进程拒绝（setWindowOpenHandler 返回 deny），只有系统浏览器
       * 才能打开，那样反而找不到文件。
       */
      const exportAll = useCallback(async () => {
        if (transferring) return
        setTransferring(true)
        try {
          const response = await fetch('/knowledge-base?action=export', { credentials: 'include' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const text = await response.text()
          /*
           * 文件名从响应头取；取不到就按日期自己拼。
           * 用 blob 而不是 data URL：大文件下 data URL 会超长度限制。
           */
          const disposition = response.headers.get('content-disposition') ?? ''
          const match = /filename="([^"]+)"/.exec(disposition)
          const filename = match?.[1] ?? `knowledge-base-${new Date().toISOString().slice(0, 10)}.json`
          const blob = new Blob([text], { type: 'application/json' })
          const href = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = href
          anchor.download = filename
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          /* 立刻撤销会让某些浏览器来不及开始下载，延后一点。 */
          setTimeout(() => URL.revokeObjectURL(href), 4000)
          const parsed = JSON.parse(text)
          flash(t('exportDone')
            .replace('{n}', String(parsed.counts?.notes ?? parsed.notes?.length ?? 0))
            .replace('{m}', String(parsed.counts?.images ?? parsed.images?.length ?? 0)))
        } catch (failure) {
          flash(`${t('exportFailed')}：${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setTransferring(false)
        }
      }, [flash, t, transferring])

      /**
       * 导入：读文件 → 校验 → 写入。
       *
       * 默认「合并」而不是覆盖，覆盖需要用户再次确认——
       * 误点一次就把库清空是不可接受的。
       */
      const importFrom = useCallback(async (file, mode) => {
        if (file === undefined || file === null || transferring) return
        setTransferring(true)
        try {
          const text = await file.text()
          let archive
          try {
            archive = JSON.parse(text)
          } catch {
            throw new Error(t('importBadJson'))
          }
          const payload = await api('import', { method: 'POST', body: { archive, mode } })
          const stats = payload.stats ?? {}
          flash(t('importDone')
            .replace('{n}', String(stats.notes ?? 0))
            .replace('{c}', String(stats.categories ?? 0))
            .replace('{m}', String(stats.images ?? 0)))
          if (Number(stats.missingImages ?? 0) > 0) {
            flash(`${t('importDone')}｜${t('importMissing').replace('{k}', String(stats.missingImages))}`)
          }
          /* 导入后重新加载，编辑器里打开的那条可能已被更新。 */
          await load()
          await loadGraph()
        } catch (failure) {
          flash(`${t('importFailed')}：${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setTransferring(false)
        }
      }, [api, flash, load, loadGraph, t, transferring])


      /* 切到图谱视图时才拉取；笔记变动后需要重取。 */
      useEffect(() => {
        if (open && view === 'graph') void loadGraph()
      }, [open, view, notes.length, loadGraph])

      useEffect(() => {
        if (open) void load()
      }, [open, load])

      /* 拖动 / 缩放 */
      useEffect(() => {
        const onMove = (event) => {
          const drag = dragRef.current
          if (drag !== null) {
            setFrame((current) => clampFrame({
              ...current,
              x: drag.originX + (event.clientX - drag.startX),
              y: drag.originY + (event.clientY - drag.startY),
            }))
            return
          }
          const resize = resizeRef.current
          if (resize !== null) {
            setFrame((current) => clampFrame({
              ...current,
              width: resize.originWidth + (event.clientX - resize.startX),
              height: resize.originHeight + (event.clientY - resize.startY),
            }))
          }
        }
        const onUp = () => {
          const wasActive = dragRef.current !== null || resizeRef.current !== null
          dragRef.current = null
          resizeRef.current = null
          if (wasActive) {
            setFrame((current) => {
              writeFrame(current)
              return current
            })
          }
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
      }, [])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          /*
           * 只有「焦点在本窗口内、且不在输入框」时才响应 Esc。
           * 之前是全局监听：焦点在页面上任何地方按 Esc 都会把知识库关掉，
           * 用户在别处误按一次就再也找不到窗口（面板已停在入口上，
           * 再点入口不会重新挂载）。关闭这件事必须只能是显式操作。
           */
          const root = windowRef.current
          const target = event.target
          if (root === null || !(target instanceof Node) || !root.contains(target)) return
          const typing = target instanceof HTMLElement
            && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable === true)
          if (!typing) closeWindow()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [open])

      const visibleNotes = useMemo(() => {
        const ordered = notes.slice().sort((a, b) => b.updatedAt - a.updatedAt)
        if (selectedCategory === null) return ordered
        const scope = descendantIds(categories, selectedCategory)
        return ordered.filter((note) => note.categoryId !== null && scope.has(note.categoryId))
      }, [notes, categories, selectedCategory])

      /* 搜索防抖 */
      useEffect(() => {
        const text = query.trim()
        if (text === '') {
          setResults(null)
          setSearching(false)
          return undefined
        }
        setSearching(true)
        const controller = new AbortController()
        const timer = setTimeout(() => {
          api('search', { params: { q: text, limit: 30 }, signal: controller.signal })
            .then((payload) => {
              setResults(payload.items ?? [])
              setSearching(false)
            })
            .catch((failure) => {
              if (controller.signal.aborted) return
              setResults([])
              setSearching(false)
              console.warn('[knowledge-base] search failed', failure)
            })
        }, 160)
        return () => {
          clearTimeout(timer)
          controller.abort()
        }
      }, [query])

      /*
       * 切换笔记/新建之前，先把当前草稿的未保存内容问一次。
       * 之前这里直接覆盖 draft，用户敲的东西没有任何提示就没了。
       */
      const confirmDiscard = useCallback(() => {
        if (!dirtyRef.current) return true
        const current = draftRef.current
        const hasContent = current !== null && (current.title.trim() !== '' || current.content.trim() !== '')
        if (!hasContent) return true
        return window.confirm(t('confirmDiscard'))
      }, [t])

      const selectNote = useCallback((note) => {
        if (!confirmDiscard()) return
        setActiveNoteId(note.id)
        /*
         * 不要动 selectedCategory。
         *
         * 之前这里把筛选切到笔记所属分类，于是从「全部知识」点一条笔记，
         * 左侧会跳到「未分类」，列表里其它笔记全消失了——用户只是想看一条，
         * 结果丢掉了自己正在浏览的范围。分类筛选是用户的视图状态，不该被
         * 一次点击改写。
         */
        /* 字段全部走兜底：列表里可能是工具推送的精简对象。 */
        setDraft({
          id: note.id,
          title: asText(note.title),
          content: asText(note.content),
          tags: asTags(note.tags).join(', '),
          categoryId: note.categoryId ?? null,
          updatedAt: note.updatedAt,
        })
        setDirty(false)
      }, [confirmDiscard])

      const startNewNote = useCallback((categoryId) => {
        if (!confirmDiscard()) return
        setActiveNoteId(null)
        setDraft({
          id: null,
          title: '',
          content: '',
          tags: '',
          categoryId: categoryId === undefined ? selectedCategory : categoryId,
          updatedAt: null,
        })
        setDirty(true)
      }, [confirmDiscard, selectedCategory])

      const changeDraft = useCallback((patch) => {
        setDraft((current) => (current === null ? current : { ...current, ...patch }))
        setDirty(true)
      }, [])

      const saveDraft = useCallback(async () => {
        if (draft === null) return
        const tags = draft.tags.split(/[,，;；]/).map((tag) => tag.trim()).filter((tag) => tag !== '')
        try {
          const payload = await api('note-save', {
            body: {
              note: {
                ...(draft.id === null ? {} : { id: draft.id }),
                title: draft.title,
                content: draft.content,
                categoryId: draft.categoryId,
                tags,
              },
            },
          })
          const saved = payload.note
          setNotes((current) => current.filter((note) => note.id !== saved.id).concat([saved]))
          setActiveNoteId(saved.id)
          setDraft((current) => (current === null ? current : {
            ...current,
            id: saved.id,
            updatedAt: saved.updatedAt,
          }))
          setDirty(false)
          flash(t('saved'))
        } catch (failure) {
          flash(`${t('error')}: ${failure instanceof Error ? failure.message : String(failure)}`)
        }
      }, [draft, flash, t])

      const deleteNote = useCallback(async () => {
        if (draft === null) return
        if (draft.id === null) {
          setDraft(null)
          setActiveNoteId(null)
          setDirty(false)
          return
        }
        if (!window.confirm(t('confirmDeleteNote'))) return
        try {
          await api('note-delete', { body: { id: draft.id } })
          const removed = draft.id
          setNotes((current) => current.filter((note) => note.id !== removed))
          setActiveNoteId(null)
          setDraft(null)
          setDirty(false)
        } catch (failure) {
          flash(`${t('error')}: ${failure instanceof Error ? failure.message : String(failure)}`)
        }
      }, [draft, flash, t])

      const addCategory = useCallback(async (parentId) => {
        const name = window.prompt(t('newCategory'), '')
        if (name === null || name.trim() === '') return
        try {
          const payload = await api('category-save', {
            body: { category: { name: name.trim(), parentId: parentId ?? null } },
          })
          setCategories((current) => current.concat([payload.category]))
          setSelectedCategory(payload.category.id)
        } catch (failure) {
          flash(`${t('error')}: ${failure instanceof Error ? failure.message : String(failure)}`)
        }
      }, [flash, t])

      const deleteCategory = useCallback(async (category) => {
        if (!window.confirm(t('confirmDeleteCategory'))) return
        try {
          await api('category-delete', { body: { id: category.id } })
          await load()
          setSelectedCategory((current) => (current === category.id ? null : current))
          setDraft((current) => (current !== null && current.categoryId === category.id ? { ...current, categoryId: null } : current))
        } catch (failure) {
          flash(`${t('error')}: ${failure instanceof Error ? failure.message : String(failure)}`)
        }
      }, [load, flash, t])

      /** 命中定位：选中笔记，把光标放到命中行。 */
      const jumpTo = useCallback((noteId, line) => {
        const note = notes.find((entry) => entry.id === noteId)
        if (note === undefined) return
        /* selectNote 可能被「放弃未保存修改」拦下；那种情况下搜索状态要保持原样。 */
        if (!confirmDiscard()) return
        selectNote(note)
        setQuery('')
        setResults(null)
        requestAnimationFrame(() => {
          const textarea = contentRef.current
          if (textarea === null || !Number.isSafeInteger(line)) return
          const lines = note.content.split('\n')
          let offset = 0
          for (let index = 0; index < Math.min(lines.length, Math.max(0, line - 1)); index += 1) {
            offset += lines[index].length + 1
          }
          textarea.focus()
          textarea.setSelectionRange(offset, offset + (lines[line - 1]?.length ?? 0))
          const ratio = lines.length > 1 ? (line - 1) / lines.length : 0
          textarea.scrollTop = Math.max(0, ratio * textarea.scrollHeight - textarea.clientHeight / 3)
        })
      }, [notes, selectNote, confirmDiscard])

      const onHeadPointerDown = (event) => {
        if (event.button !== 0) return
        /* target 可能是文本节点或 SVG 子元素，不一定有 closest。 */
        const target = event.target
        const element = target !== null && typeof target.closest === 'function'
          ? target
          : (target?.parentElement ?? null)
        if (element !== null && typeof element.closest === 'function' && element.closest('.dshkb-nodrag') !== null) return
        /* 按住标题栏拖动时先捕获指针，否则鼠标划出窗口就丢事件。 */
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          /* 某些合成事件没有 pointerId */
        }
        dragRef.current = { startX: event.clientX, startY: event.clientY, originX: frame.x, originY: frame.y }
      }

      const onResizePointerDown = (event) => {
        if (event.button !== 0) return
        event.stopPropagation()
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          /* 忽略 */
        }
        resizeRef.current = { startX: event.clientX, startY: event.clientY, originWidth: frame.width, originHeight: frame.height }
      }

      if (!open) return null

      const header = h('header', { className: 'dshkb-head', onPointerDown: onHeadPointerDown },
        h('span', { className: 'dshkb-head-icon' }, h(IconBook, { size: 16 })),
        h('span', { className: 'dshkb-head-title' }, t('title')),
        h('div', { className: 'dshkb-search dshkb-nodrag' },
          h(IconSearch, { size: 14 }),
          h('input', {
            className: 'dshkb-search-input',
            value: query,
            placeholder: t('searchPlaceholder'),
            'aria-label': t('searchPlaceholder'),
            onChange: (event) => setQuery(event.target.value),
          }),
          query === '' ? null : h('button', {
            type: 'button',
            className: 'dshkb-icon-btn',
            onClick: () => setQuery(''),
            'aria-label': t('close'),
          }, h(IconClose, { size: 13 })),
        ),
        /* 视图切换：笔记 / 图谱。放在 AI 开关左边，两者互不干扰。 */
        h('div', { className: 'dshkb-nodrag dshkb-view-switch', role: 'group' },
          h('button', {
            type: 'button',
            className: classNames('dshkb-tab-btn', view === 'notes' && 'dshkb-tab-active'),
            onClick: () => setView('notes'),
            title: t('viewNotes'),
          }, t('viewNotes')),
          h('button', {
            type: 'button',
            className: classNames('dshkb-tab-btn', view === 'graph' && 'dshkb-tab-active'),
            onClick: () => setView('graph'),
            title: t('viewGraph'),
          }, t('viewGraph')),
        ),
        /*
         * 导入 / 导出。
         *
         * 导入默认合并，覆盖需要用户二次确认——
         * 一次误点就清空整个知识库是不可接受的损失。
         */
        h('button', {
          type: 'button',
          className: 'dshkb-icon-btn dshkb-nodrag',
          disabled: transferring,
          onClick: () => void exportAll(),
          title: t('exportTitle'),
          'aria-label': t('exportTitle'),
        }, h(IconDownload, { size: 15 })),
        h('label', {
          className: classNames('dshkb-icon-btn dshkb-nodrag', transferring && 'dshkb-icon-btn-busy'),
          title: t('importTitle'),
          'aria-label': t('importTitle'),
        },
        h('input', {
          type: 'file',
          accept: 'application/json,.json',
          style: { display: 'none' },
          onChange: (event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file === undefined) return
            /*
             * 覆盖模式必须先问清楚：这不是可撤销操作。
             * 用原生 confirm 而不是自绘弹窗，避免焦点与 Esc 交互再出问题。
             */
            const replace = window.confirm(t('importAskReplace'))
            void importFrom(file, replace ? 'replace' : 'merge')
          },
        }),
        h(IconUpload, { size: 15 })),
        h('button', {
          type: 'button',
          className: classNames('dshkb-tab-btn', 'dshkb-nodrag', showAi && 'dshkb-tab-active'),
          onClick: () => setShowAi((current) => !current),
          title: t('ai'),
        }, h(IconSpark, { size: 14 }), h('span', null, t('ai'))),
        h('button', {
          type: 'button',
          className: 'dshkb-icon-btn dshkb-nodrag',
          onClick: () => closeWindow(),
          'aria-label': t('close'),
          title: t('close'),
        }, h(IconClose, { size: 15 })),
      )

      /*
       * 图谱视图占据主区域（分类列 + 笔记列 + 编辑器让位），
       * AI 栏始终保留——因为图谱的价值就在于和问答并排看。
       */
      const notesArea = h(React.Fragment, null,
        h(CategoriesPane, {
          t,
          categories,
          notes,
          selectedCategory,
          onSelect: setSelectedCategory,
          onAddCategory: (parentId) => void addCategory(parentId),
          onDeleteCategory: (category) => void deleteCategory(category),
          onNewNote: (categoryId) => startNewNote(categoryId),
        }),
        h(NotesPane, {
          t,
          lang,
          notes: visibleNotes,
          results,
          searching,
          activeNoteId,
          onSelect: selectNote,
          onJump: jumpTo,
          onNew: () => startNewNote(undefined),
        }),
        h(EditorPane, {
          t,
          lang,
          draft,
          categories,
          dirty,
          contentRef,
          onChange: changeDraft,
          onSave: () => void saveDraft(),
          onDelete: () => void deleteNote(),
          /* 正文预览里点图片看大图。 */
          onOpenImage: (id, name) => setImageView({ id, name: name ?? '' }),
        }),
      )

      const graphArea = h(GraphView, {
        t,
        graph,
        loading: graphLoading,
        highlight,
        activeNoteId,
        onRefresh: () => void loadGraph(),
        /* 点卡片打开对应笔记，并切回笔记视图。 */
        onOpenNote: (id) => {
          const note = notes.find((entry) => entry.id === id)
          if (note === undefined) return
          selectNote(note)
          setView('notes')
        },
      })

      const body = h('div', { className: 'dshkb-body' },
        view === 'graph' ? graphArea : notesArea,
        showAi
          ? h(AiPanel, {
            t,
            lang,
            draft,
            onApply: changeDraft,
            onFlash: flash,
            /*
             * AI 通过工具写库后：重新拉一次列表，而不是把工具返回值直接塞进来。
             *
             * 这里踩过一个致命的坑：工具的返回值是 `{id,title,category,created}`，
             * 缺 `content`/`tags`/`updatedAt`。直接塞进 notes 后，列表渲染
             * `note.content.trim()` 立刻抛错 → 错误边界把整个窗口卸载 →
             * 主面板却仍停在入口上 → 再点入口不会重新挂载 → 窗口永远打不开。
             * 重新拉取保证拿到的是完整笔记对象。
             */
            onSaved: (note) => {
              const title = note !== null && typeof note === 'object' && typeof note.title === 'string' && note.title !== ''
                ? note.title
                : t('emptyTitle')
              flash(`已存入知识库：${title}`)
              /*
               * 刷新列表，并且——如果保存的正是当前打开的那条——把编辑器里的
               * 正文一起换掉。
               *
               * 只调 load() 是不够的：notes 更新了，但 draft 还是打开时的旧快照，
               * 用户盯着编辑器看会觉得「它说写入了，可我没看到任何变化」。
               * 这正是之前那个困惑的来源。
               */
              void load().then((fresh) => {
                if (fresh === undefined) return
                const savedId = typeof note?.id === 'string' ? note.id : ''
                if (savedId === '' || draftRef.current?.id !== savedId) return
                const updated = (fresh.notes ?? []).find((entry) => entry.id === savedId)
                if (updated === undefined) return
                setDraft({
                  id: updated.id,
                  title: asText(updated.title),
                  content: asText(updated.content),
                  tags: asTags(updated.tags).join(', '),
                  categoryId: updated.categoryId ?? null,
                  updatedAt: updated.updatedAt,
                })
                /* 内容来自服务端，不存在本地未保存的改动。 */
                setDirty(false)
              })
            },
            onDeleted: (note) => {
              const isCategory = note !== null && typeof note === 'object' && note.category === true
              const title = note !== null && typeof note === 'object' && typeof note.title === 'string' && note.title !== ''
                ? note.title
                : t('emptyTitle')
              flash(`${isCategory ? t('categoryDeleted') : t('deleted')}：${title}`)
              /*
               * 清掉编辑器里的那条。
               *
               * 之前只 load() 刷新列表，中间的编辑区仍是已删除笔记的快照——
               * 列表空了、正文还在，看起来像「删了但没删」。
               * 分类删除时笔记会被移到未分类，不能清空编辑器，只刷新即可。
               */
              const removedId = typeof note?.id === 'string' ? note.id : ''
              if (!isCategory && removedId !== '' && draftRef.current?.id === removedId) {
                setActiveNoteId(null)
                setDraft(null)
                setDirty(false)
              }
              void load()
            },
            /*
             * 问答命中知识后：记录高亮并切到图谱。
             * 这是「说明书式展示」的关键一步——回答给出结论，
             * 图谱同步点亮这些结论建立在哪几条知识之上、它们又连到哪些相关内容。
             */
            /*
             * 问答命中知识后：只记录高亮，不切换视图。
             *
             * 之前这里强制 setView('graph')，结果每问一句就被弹到图谱，
             * 想继续看列表或编辑笔记都做不到。视图是用户的上下文，
             * 不能因为一次问答就抢走。高亮本身会保留，用户自己切到图谱时
             * 立刻就能看到对应节点和路径已经点亮。
             */
            onHighlight: (next) => {
              setHighlight(next)
            },
            /* 用户主动点击「在图谱中查看」时才切视图。 */
            onOpenGraph: () => setView('graph'),
          })
          : null,
      )

      const extras = []
      if (toast !== '') extras.push(h('div', { key: 'toast', className: 'dshkb-toast', role: 'status' }, toast))
      /* 正文图片大图：点任意位置关闭。 */
      if (imageView !== null) {
        extras.push(h('div', {
          key: 'image-view',
          className: 'dshkb-image-viewer',
          onClick: () => setImageView(null),
          role: 'button',
          tabIndex: 0,
          onKeyDown: (event) => { if (event.key === 'Escape') setImageView(null) },
        }, h('img', {
          alt: imageView.name,
          src: `/knowledge-base?action=image&id=${encodeURIComponent(imageView.id)}`,
        })))
      }
      if (status === 'error') {
        extras.push(h('div', { key: 'error', className: 'dshkb-error' },
          h('span', { className: 'dshkb-error-text' }, `${t('error')}: ${error}`),
          h('button', { type: 'button', className: 'dshkb-primary', onClick: () => void load() }, t('retry')),
        ))
      }
      extras.push(h('div', {
        key: 'resize',
        className: 'dshkb-resize',
        onPointerDown: onResizePointerDown,
        'aria-hidden': true,
      }))

      return h('div', {
        ref: windowRef,
        className: 'dshkb-window',
        role: 'dialog',
        'aria-label': t('title'),
        style: { left: `${frame.x}px`, top: `${frame.y}px`, width: `${frame.width}px`, height: `${frame.height}px` },
      }, header, body, extras)
    }

    /* ── 样式（沿用宿主主题 token） ───────────────────────────────── */

    /* ── 正文预览：轻量 Markdown 渲染 ─────────────────────────────── */

    /**
     * 把行内 Markdown（加粗、行内代码、链接、图片）转成 React 节点。
     *
     * 不引入完整 Markdown 库：知识库正文只需要标题、列表、代码块与图片，
     * 手写一个够用的渲染器比多打一个依赖更可控，也不会把任意 HTML 注进页面。
     *
     * @param text - 一行文字。
     * @param keyPrefix - React key 前缀。
     * @param onOpenImage - 点击图片时打开大图。
     * @returns 节点数组。
     */
    function renderInline(text, keyPrefix, onOpenImage) {
      const out = []
      /* 一次扫描，按出现顺序处理图片 / 链接 / 加粗 / 行内代码。 */
      const pattern = /!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]*)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g
      let cursor = 0
      let index = 0
      for (const match of text.matchAll(pattern)) {
        if (match.index > cursor) out.push(text.slice(cursor, match.index))
        const key = `${keyPrefix}-i${index++}`
        if (match[1] !== undefined) {
          /* 图片：kb-image:// 走本地路由，外链原样用。 */
          const src = match[2].replace(
            /^kb-image:\/\/(.+)$/,
            (_all, id) => `/knowledge-base?action=image&id=${encodeURIComponent(id)}`,
          )
          out.push(h('img', {
            key,
            className: 'dshkb-md-image',
            src,
            alt: match[1],
            /* 本地图片可点开大图；外链不劫持点击。 */
            onClick: match[2].startsWith('kb-image://')
              ? () => onOpenImage(match[2].replace('kb-image://', ''), match[1])
              : undefined,
          }))
        } else if (match[3] !== undefined) {
          out.push(h('a', {
            key,
            className: 'dshkb-md-link',
            href: match[4],
            target: '_blank',
            rel: 'noreferrer',
          }, match[3]))
        } else if (match[5] !== undefined) {
          out.push(h('strong', { key }, match[5]))
        } else {
          out.push(h('code', { key, className: 'dshkb-md-code' }, match[6]))
        }
        cursor = match.index + match[0].length
      }
      if (cursor < text.length) out.push(text.slice(cursor))
      return out
    }

    /**
     * 渲染 Markdown 正文。
     *
     * 支持：标题（#~####）、无序/有序列表、围栏代码块、引用、水平线、段落。
     * 其它语法按普通段落输出——宁可少渲染，也不要渲染错。
     */
    function renderMarkdown(content, onOpenImage) {
      const text = typeof content === 'string' ? content : ''
      if (text.trim() === '') return null
      const lines = text.split('\n')
      const blocks = []
      let paragraph = []
      let list = null
      let fence = null

      const flushParagraph = () => {
        if (paragraph.length === 0) return
        const key = `p-${blocks.length}`
        blocks.push(h('p', { key, className: 'dshkb-md-p' },
          renderInline(paragraph.join(' '), key, onOpenImage)))
        paragraph = []
      }
      const flushList = () => {
        if (list === null) return
        const key = `l-${blocks.length}`
        const Tag = list.ordered ? 'ol' : 'ul'
        blocks.push(h(Tag, { key, className: 'dshkb-md-list' },
          list.items.map((item, i) => h('li', { key: `${key}-${i}` }, renderInline(item, `${key}-${i}`, onOpenImage)))))
        list = null
      }

      for (const raw of lines) {
        /* 围栏代码块优先：里面的 # 和 - 都是字面量。 */
        if (fence !== null) {
          if (/^\s*```/.test(raw)) {
            const key = `c-${blocks.length}`
            blocks.push(h('pre', { key, className: 'dshkb-md-pre' }, h('code', null, fence.join('\n'))))
            fence = null
          } else {
            fence.push(raw)
          }
          continue
        }
        if (/^\s*```/.test(raw)) {
          flushParagraph()
          flushList()
          fence = []
          continue
        }
        if (raw.trim() === '') {
          flushParagraph()
          flushList()
          continue
        }
        const heading = /^(#{1,4})\s+(.*)$/.exec(raw)
        if (heading !== null) {
          flushParagraph()
          flushList()
          const level = Math.min(4, heading[1].length)
          const key = `h-${blocks.length}`
          blocks.push(h(`h${level + 2}`, { key, className: `dshkb-md-h dshkb-md-h${level}` },
            renderInline(heading[2], key, onOpenImage)))
          continue
        }
        const bullet = /^\s*[-*+]\s+(.*)$/.exec(raw)
        const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(raw)
        if (bullet !== null || ordered !== null) {
          flushParagraph()
          const isOrdered = ordered !== null
          if (list === null || list.ordered !== isOrdered) {
            flushList()
            list = { ordered: isOrdered, items: [] }
          }
          list.items.push((bullet ?? ordered)[1])
          continue
        }
        /* 水平线：单独一行 --- 或 *** */
        if (/^\s*(-{3,}|\*{3,})\s*$/.test(raw)) {
          flushParagraph()
          flushList()
          blocks.push(h('hr', { key: `hr-${blocks.length}`, className: 'dshkb-md-hr' }))
          continue
        }
        paragraph.push(raw.trim())
      }
      /* 收尾：未闭合的代码块也要显示出来，不能吞掉内容。 */
      if (fence !== null) {
        blocks.push(h('pre', { key: `c-${blocks.length}`, className: 'dshkb-md-pre' }, h('code', null, fence.join('\n'))))
      }
      flushParagraph()
      flushList()
      return blocks
    }

    const CSS = [
      /* 面板载体：正常只有一帧，切回失败时给出可见、可点的出口。 */
      '.dshkb-launcher{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;',
      'background:var(--dsw-alias-bg-base,transparent)}',
      '.dshkb-launcher-card{display:flex;flex-direction:column;gap:10px;max-width:420px;padding:18px 20px;border-radius:12px;',
      'background:var(--dsw-alias-bg-layer-1,#1b1b1f);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));',
      'color:var(--dsw-alias-label-primary,inherit);font-size:13px}',
      '.dshkb-launcher-title{font-size:14px;font-weight:600}',
      '.dshkb-launcher-hint{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,inherit)}',
      '.dshkb-launcher-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      /* 崩溃降级条：让使用者看得见、有抓手，而不是窗口凭空消失。 */
      '.dshkb-crash{position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:70;padding:8px 14px;border-radius:10px;',
      'font-size:12px;background:var(--dsw-alias-bg-overlay,rgba(60,20,20,.95));color:var(--dsw-alias-label-primary,#eee);',
      'border:1px solid var(--dsw-alias-state-error-primary,#c2544f)}',
      '.dshkb-window{position:fixed;display:flex;flex-direction:column;min-width:560px;min-height:380px;z-index:60;pointer-events:auto;',
      'background:var(--dsw-alias-bg-layer-1,#1b1b1f);color:var(--dsw-alias-label-primary,#eee);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));',
      'border-radius:14px;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.42),0 2px 8px rgba(0,0,0,.28);font-size:13px;line-height:1.55}',
      '.dshkb-head{display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:grab;flex:none;user-select:none;',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04));border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1))}',
      '.dshkb-head:active{cursor:grabbing}',
      '.dshkb-head-icon{display:inline-flex;flex:none;color:var(--dsw-alias-brand-primary,#4d8ef7)}',
      '.dshkb-head-title{font-weight:600;white-space:nowrap;flex:none}',
      '.dshkb-search{display:flex;align-items:center;gap:6px;flex:1;min-width:110px;max-width:420px;margin-left:6px;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.2));border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));',
      'border-radius:8px;padding:1px 6px;color:var(--dsw-alias-label-secondary,inherit);cursor:text}',
      '.dshkb-search-input{flex:1;min-width:0;border:none;outline:none;background:transparent;color:inherit;font:inherit;height:24px}',
      '.dshkb-search-input::placeholder{color:var(--dsw-alias-label-secondary,inherit);opacity:.75}',
      '.dshkb-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex:none;border:none;',
      'border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;padding:0}',
      '.dshkb-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18));color:var(--dsw-alias-label-primary,inherit)}',
      '.dshkb-tab-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;flex:none;border:1px solid transparent;',
      'border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}',
      '.dshkb-tab-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.dshkb-tab-active{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}',
      '.dshkb-body{display:flex;flex:1;min-height:0}',
      '.dshkb-col{display:flex;flex-direction:column;min-height:0;min-width:0}',
      '.dshkb-categories{width:180px;flex:none;border-right:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1))}',
      '.dshkb-notes{width:216px;flex:none;border-right:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1))}',
      '.dshkb-editor{flex:1 1 40%;border-right:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1))}',
      /*
       * AI 栏固定基准宽度，且不参与「按内容伸缩」。
       *
       * 原来是 `flex:1 1 32%`：图谱从加载态（一段文字）切到就绪态（整张图）时，
       * 左侧内容宽度变化会让它先被拉长再回弹，观感上就是「对话区抽一下」。
       * 用 flex-basis 定宽 + flex-grow:0，宽度只由窗口尺寸决定，与内容无关。
       */
      '.dshkb-ai{flex:0 0 340px;width:340px;max-width:44%;min-width:252px;',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.02))}',
      '.dshkb-col-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:8px 10px;flex:none;',
      'font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,inherit)}',
      '.dshkb-list{flex:1;overflow-y:auto;padding:0 6px 8px;display:flex;flex-direction:column;gap:2px}',
      '.dshkb-row{display:flex;align-items:center;gap:6px;padding:6px 8px;border:none;border-radius:8px;background:transparent;',
      'color:inherit;font:inherit;text-align:left;cursor:pointer;width:100%;min-height:28px;box-sizing:border-box}',
      '.dshkb-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dshkb-row-active{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}',
      '.dshkb-row-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshkb-count{font-size:11px;color:var(--dsw-alias-label-secondary,inherit);opacity:.8;flex:none}',
      '.dshkb-row-tools{display:none;align-items:center;gap:1px;flex:none}',
      '.dshkb-row-group:hover .dshkb-row-tools{display:flex}',
      '.dshkb-row-group:hover .dshkb-count{display:none}',
      '.dshkb-icon-btn.dshkb-mini{width:20px;height:20px}',
      '.dshkb-note-row{display:flex;flex-direction:column;gap:2px;padding:7px 8px;border:none;border-radius:8px;background:transparent;',
      'color:inherit;font:inherit;text-align:left;cursor:pointer;width:100%;box-sizing:border-box}',
      '.dshkb-note-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dshkb-note-active{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2))}',
      '.dshkb-note-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshkb-note-meta{display:flex;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,inherit);overflow:hidden;white-space:nowrap}',
      '.dshkb-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.dshkb-hit-loc{font-size:11px;color:var(--dsw-alias-brand-primary,#4d8ef7);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshkb-hit-snippet{font-size:11px;color:var(--dsw-alias-label-secondary,inherit);display:-webkit-box;-webkit-line-clamp:2;',
      '-webkit-box-orient:vertical;overflow:hidden}',
      '.dshkb-empty{margin:auto;padding:16px;text-align:center;color:var(--dsw-alias-label-secondary,inherit);font-size:12px}',
      /* ── 图谱视图 ── */
      '.dshkb-graph-wrap{position:relative;flex:1 1 0%;min-width:0;width:100%;display:flex;min-height:0;',
      'background:var(--dsw-alias-bg-layer-1,transparent);border-radius:10px;overflow:hidden}',
      '.dshkb-graph{display:block;touch-action:none;user-select:none;cursor:grab}',
      '.dshkb-graph-panning{cursor:grabbing}',
      '.dshkb-edge{stroke:var(--dsw-alias-border-l2,rgba(255,255,255,.16));transition:stroke .15s ease,stroke-width .15s ease}',
      '.dshkb-edge-explicit{stroke:var(--dsw-alias-state-warning-primary,rgba(230,180,80,.55));stroke-dasharray:4 3}',
      '.dshkb-edge-on{stroke:var(--dsw-alias-brand-primary,#5b8def);opacity:.95}',
      '.dshkb-node{cursor:grab}',
      '.dshkb-node:active{cursor:grabbing}',
      '.dshkb-node-card{fill:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05));',
      'stroke:var(--dsw-alias-border-l2,rgba(255,255,255,.2));stroke-width:1;transition:fill .15s ease,stroke .15s ease}',
      '.dshkb-node:hover .dshkb-node-card{fill:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.1))}',
      '.dshkb-node-title{fill:var(--dsw-alias-label-primary,inherit);font-size:11.5px;font-weight:600;pointer-events:none}',
      '.dshkb-node-summary{fill:var(--dsw-alias-label-secondary,inherit);font-size:10px;opacity:.85;pointer-events:none}',
      /* 命中节点：实心描边 + 加粗 */
      '.dshkb-node-seed .dshkb-node-card{stroke:var(--dsw-alias-brand-primary,#5b8def);stroke-width:2.2;',
      'fill:var(--dsw-alias-bg-layer-3,rgba(91,141,239,.18))}',
      /* 关联节点：虚线描边，弱于命中 */
      '.dshkb-node-on:not(.dshkb-node-seed) .dshkb-node-card{stroke:var(--dsw-alias-brand-primary,#5b8def);',
      'stroke-width:1.4;stroke-dasharray:5 3;opacity:.92}',
      /* 当前打开的笔记 */
      '.dshkb-node-active .dshkb-node-card{fill:var(--dsw-alias-bg-layer-4,rgba(255,255,255,.14))}',
      '.dshkb-graph-legend{position:absolute;left:10px;bottom:8px;display:flex;align-items:center;gap:10px;',
      'padding:4px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.3));',
      'font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit)}',
      '.dshkb-legend-item{display:inline-flex;align-items:center;gap:4px}',
      '.dshkb-legend-dot{width:8px;height:8px;border-radius:2px;display:inline-block}',
      '.dshkb-legend-seed{background:var(--dsw-alias-brand-primary,#5b8def)}',
      '.dshkb-legend-related{border:1.4px dashed var(--dsw-alias-brand-primary,#5b8def)}',
      '.dshkb-view-switch{display:inline-flex;gap:2px;flex:none}',
      '.dshkb-empty-tall{display:flex;align-items:center;justify-content:center;flex:1}',
      '.dshkb-editor-head{display:flex;align-items:center;gap:8px;padding:8px 10px 4px;flex:none}',
      '.dshkb-title-input{flex:1;min-width:0;border:none;outline:none;background:transparent;color:inherit;font:inherit;font-size:15px;font-weight:600;height:30px}',
      '.dshkb-title-input::placeholder{color:var(--dsw-alias-label-secondary,inherit);opacity:.7}',
      '.dshkb-primary{flex:none;height:26px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.2));',
      'border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}',
      '.dshkb-primary-on{color:#fff;background:var(--dsw-alias-brand-primary,#4d8ef7);border-color:transparent}',
      '.dshkb-primary:disabled{opacity:.45;cursor:not-allowed}',
      '.dshkb-ghost{flex:none;height:24px;padding:0 8px;border:none;border-radius:7px;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.06));',
      'color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11.5px;cursor:pointer}',
      '.dshkb-ghost:hover{color:var(--dsw-alias-label-primary,inherit)}',
      '.dshkb-editor-meta{display:flex;align-items:center;gap:8px;padding:0 10px 6px;flex:none;font-size:11.5px;',
      'color:var(--dsw-alias-label-secondary,inherit)}',
      '.dshkb-select,.dshkb-tags-input{height:24px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));border-radius:7px;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.16));color:inherit;font:inherit;font-size:11.5px;padding:0 6px;outline:none}',
      '.dshkb-select{max-width:170px}',
      '.dshkb-tags-input{flex:1;min-width:60px}',
      '.dshkb-editor-status{margin-left:auto;white-space:nowrap}',
      /* ── 正文预览 ── */
      '.dshkb-md{flex:1;min-height:0;overflow:auto;padding:10px 14px;font-size:13px;line-height:1.65;',
      'word-break:break-word}',
      '.dshkb-md-p{margin:0 0 9px}',
      '.dshkb-md-h{margin:14px 0 7px;font-weight:600;line-height:1.35}',
      '.dshkb-md-h1{font-size:17px}',
      '.dshkb-md-h2{font-size:15px}',
      '.dshkb-md-h3{font-size:13.5px}',
      '.dshkb-md-h4{font-size:13px;opacity:.9}',
      '.dshkb-md-list{margin:0 0 9px;padding-left:20px}',
      '.dshkb-md-list li{margin:2px 0}',
      '.dshkb-md-pre{margin:0 0 10px;padding:9px 11px;border-radius:8px;overflow-x:auto;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.28));font-size:11.5px;line-height:1.5}',
      '.dshkb-md-code{padding:1px 5px;border-radius:5px;font-size:11.5px;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.28))}',
      '.dshkb-md-link{color:var(--dsw-alias-brand-primary,#7aa7ff);text-decoration:none}',
      '.dshkb-md-link:hover{text-decoration:underline}',
      '.dshkb-md-hr{border:none;border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));margin:12px 0}',
      /* 正文插图：限制最大宽度，点击看大图。 */
      '.dshkb-md-image{display:block;max-width:100%;height:auto;margin:8px 0;border-radius:8px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1));cursor:zoom-in}',
      '.dshkb-content{flex:1;min-height:0;resize:none;border:none;outline:none;background:transparent;color:inherit;',
      'font:inherit;font-size:13px;line-height:1.7;padding:4px 12px 8px}',
      '.dshkb-content::placeholder{color:var(--dsw-alias-label-secondary,inherit);opacity:.65}',
      '.dshkb-editor-foot{display:flex;justify-content:space-between;gap:8px;padding:5px 12px 8px;flex:none;font-size:11px;',
      'color:var(--dsw-alias-label-secondary,inherit);opacity:.85}',
      '.dshkb-ai-head{justify-content:flex-start;gap:4px}',
      '.dshkb-model-chip{margin-left:auto;font-size:10.5px;padding:1px 7px;border-radius:999px;flex:none;max-width:130px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-transform:none;letter-spacing:0;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.2));color:var(--dsw-alias-label-secondary,inherit);',
      'border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1))}',
      '.dshkb-model-chip-ok{color:var(--dsw-alias-brand-primary,#7aa7ff);border-color:transparent}',
      '.dshkb-ai-hint{padding:0 12px 6px;font-size:11px;color:var(--dsw-alias-label-secondary,inherit);opacity:.85;flex:none}',
      '.dshkb-ai-pane{display:flex;flex-direction:column;flex:1;min-height:0}',
      /* ── 会话栏 ── */
      '.dshkb-session-bar{display:flex;align-items:center;gap:4px;padding:4px 6px;flex:none;',
      'border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08))}',
      '.dshkb-session-tabs{display:flex;gap:3px;overflow-x:auto;flex:1;min-width:0;scrollbar-width:none}',
      '.dshkb-session-tabs::-webkit-scrollbar{display:none}',
      '.dshkb-session-tab{display:inline-flex;align-items:center;gap:1px;flex:none;border-radius:7px;',
      'border:1px solid transparent;background:transparent}',
      '.dshkb-session-tab-active{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.2));',
      'background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.06))}',
      '.dshkb-session-name{max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'border:none;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;',
      'font-size:11px;padding:3px 6px;cursor:pointer;text-align:left}',
      '.dshkb-session-tab-active .dshkb-session-name{color:var(--dsw-alias-label-primary,inherit)}',
      '.dshkb-session-close{border:none;background:transparent;color:var(--dsw-alias-label-secondary,inherit);',
      'font-size:12px;line-height:1;padding:2px 4px;cursor:pointer;opacity:.6}',
      '.dshkb-session-close:hover{opacity:1}',
      '.dshkb-session-add{flex:none;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.2));',
      'background:transparent;color:var(--dsw-alias-label-secondary,inherit);border-radius:7px;',
      'width:20px;height:20px;font-size:13px;line-height:1;cursor:pointer}',
      '.dshkb-messages{flex:1;min-height:0;overflow-y:auto;padding:0 10px 8px;display:flex;flex-direction:column;gap:8px}',
      '.dshkb-msg-images{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:2px}',
      '.dshkb-msg-image{width:64px;height:64px;object-fit:cover;border-radius:7px;cursor:zoom-in;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.2))}',
      '.dshkb-msg{display:flex;flex-direction:column;gap:2px;max-width:100%}',
      '.dshkb-msg-role{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,inherit);opacity:.8}',
      '.dshkb-msg-body{padding:7px 10px;border-radius:10px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.18));',
      'white-space:pre-wrap;word-break:break-word;font-size:12.5px}',
      '.dshkb-msg-user .dshkb-msg-body{background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.08))}',
      '.dshkb-sources{display:flex;flex-wrap:wrap;gap:4px;padding-top:2px}',
      '.dshkb-sources-label{font-size:10.5px;color:var(--dsw-alias-label-secondary,inherit);width:100%}',
      '.dshkb-graph-link{font-size:10.5px;padding:1px 7px;border-radius:999px;margin-left:2px}',
      '.dshkb-source-chip{font-size:11px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.2));',
      'color:var(--dsw-alias-brand-primary,#7aa7ff);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshkb-composer-over{outline:2px dashed var(--dsw-alias-brand-primary,#5b8def);outline-offset:-4px;border-radius:9px}',
      '.dshkb-image-strip{display:flex;flex-wrap:wrap;gap:5px;padding-bottom:2px}',
      '.dshkb-image-chip{position:relative;width:48px;height:48px;border-radius:7px;overflow:hidden;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.2))}',
      '.dshkb-image-chip img{width:100%;height:100%;object-fit:cover;display:block;cursor:zoom-in}',
      '.dshkb-image-remove{position:absolute;top:0;right:0;width:14px;height:14px;border:none;border-radius:0 0 0 6px;',
      'background:rgba(0,0,0,.6);color:#fff;font-size:11px;line-height:1;cursor:pointer;padding:0}',
      '.dshkb-image-pick{cursor:pointer}',
      '.dshkb-vision-warn{margin:0;font-size:10.5px;color:var(--dsw-alias-state-warning-primary,#e0a94f)}',
      '.dshkb-image-viewer{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.75);',
      'display:flex;align-items:center;justify-content:center;cursor:zoom-out;padding:24px}',
      '.dshkb-image-viewer img{max-width:100%;max-height:100%;border-radius:8px;display:block}',
      '.dshkb-composer{padding:6px 10px 10px;flex:none;display:flex;flex-direction:column;gap:6px}',
      '.dshkb-ai-input{width:100%;box-sizing:border-box;resize:none;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));',
      'border-radius:9px;background:var(--dsw-alias-bg-base,rgba(0,0,0,.16));color:inherit;font:inherit;font-size:12.5px;',
      'padding:7px 9px;outline:none;min-height:52px}',
      '.dshkb-draft-input{min-height:132px;flex:none;width:calc(100% - 20px);margin:0 10px}',
      '.dshkb-draft-row{padding:0 10px 4px}',
      '.dshkb-composer-row{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.dshkb-check{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer}',
      '.dshkb-drafted{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;padding:0 10px 10px}',
      '.dshkb-drafted-body{flex:1;min-height:0;overflow:auto;white-space:pre-wrap;font-size:12px;padding:8px 10px;border-radius:9px;',
      'background:var(--dsw-alias-bg-base,rgba(0,0,0,.18))}',
      '.dshkb-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;',
      'background:linear-gradient(135deg,transparent 50%,var(--dsw-alias-border-l2,rgba(255,255,255,.3)) 50%)}',
      '.dshkb-toast{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);padding:5px 12px;border-radius:999px;font-size:12px;',
      'background:var(--dsw-alias-bg-overlay,rgba(30,30,34,.92));border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));z-index:2}',
      '.dshkb-error{position:absolute;left:12px;right:12px;bottom:12px;display:flex;align-items:center;gap:10px;padding:8px 12px;',
      'border-radius:10px;font-size:12px;background:var(--dsw-alias-bg-overlay,rgba(60,20,20,.95));',
      'border:1px solid var(--dsw-alias-state-error-primary,#c2544f);z-index:2}',
      '.dshkb-error-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}',
    ].join('')

    /* ── 插件入口 ─────────────────────────────────────────────────── */

    /*
     * `layout` 必须显式注入。
     *
     * 以前只注入 `slots`，再靠 `ctx.get('layout')` 偷看别的插件的服务：宿主里
     * ui-layout 与本插件的 apply 顺序没有保证，抢跑时拿到的就是 undefined，
     * 面板切不回去 → 中间栏变空白。写进 inject 之后 Cordis 会等这个服务就绪
     * 再 apply 本插件，顺序问题从根上消失。
     */
    const inject = ['slots', 'layout']

    function apply(ctx) {
      /*
       * `ctx.layout` 是客户端的面板导航服务（selectPanel / toggleSidebar）。
       * 它不一定出现在 inject 里；而且 apply 顺序不保证 ui-layout 已经就绪，
       * 所以这里只留 context，真正取值交给 selectPanelSafe() 现解析。
       */
      pluginCtx.current = ctx

      // 跟随宿主界面语言（拿不到就中文）
      try {
        const locale = ctx.get('locale')
        if (locale !== undefined && locale !== null) {
          try {
            ctx.effect(() => locale.register('knowledge-base', 'zh', DICT.zh))
            ctx.effect(() => locale.register('knowledge-base', 'en', DICT.en))
          } catch (error) {
            console.warn('[knowledge-base] locale dictionaries skipped', error)
          }
          const sync = () => {
            try {
              const active = String(locale.getLocale()?.active ?? 'zh').toLowerCase()
              langStore.set(active.startsWith('zh') ? 'zh' : 'en')
            } catch {
              langStore.set('zh')
            }
          }
          sync()
          ctx.effect(() => locale.subscribe(sync))
        }
      } catch (error) {
        console.warn('[knowledge-base] locale unavailable', error)
      }

      ctx.effect(() => {
        const style = document.createElement('style')
        style.id = 'dsh-knowledge-base-style'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          style.remove()
        }
      })

      /*
       * 主入口：侧边栏「插件 / 自动化任务」那一组（`sidebar.panellist`）。
       * 这一组每一行都由 DSH 自己画，行 id 同时是 `main` 槽位的 key，
       * 所以图标和"打开载体"两处都要注册，缺一行都出不来按钮。
       */
      try {
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          label: () => makeT(langStore.get())('title'),
        }, (props) => h(Guard, null, h(PanelGlyph, props)))))
      } catch (error) {
        console.error('[knowledge-base] panellist registration failed:', error)
      }

      try {
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(Guard, null, h(PanelLauncher)))))
      } catch (error) {
        console.error('[knowledge-base] main panel registration failed:', error)
      }

      try {
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'knowledge-base-window',
          order: 40,
        }, () => h(Guard, null, h(KnowledgeWindow)))))
      } catch (error) {
        console.error('[knowledge-base] window registration failed:', error)
      }

      /*
       * session 作用域的隐形探针：记住"当前会话 + 当前主面板"。
       * AI 跟随会话的模型；主面板用于点完入口后切回原处。
       */
      try {
        ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'knowledge-base-session-probe',
          order: 950,
        }, (props) => h(Guard, null, h(SessionProbe, props)))))
      } catch (error) {
        console.warn('[knowledge-base] session probe unavailable, falling back to default model:', error)
      }

      /*
       * 恢复通道：全局快捷键 Ctrl/Cmd+Shift+K。
       *
       * 面板入口依赖 DSH 的主面板切换，一旦状态错乱（例如窗口被 Esc 关掉、
       * 面板却仍停在入口上），用户就没有任何办法把窗口叫回来。这个快捷键
       * 不经过任何面板状态，直接置位 open，是最后一道保险。
       */
      ctx.effect(() => {
        const onKeyDown = (event) => {
          if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return
          if (event.key !== 'K' && event.key !== 'k') return
          if (openStore.get()) {
            closeWindow()
          } else {
            openStore.set(true)
          }
          event.preventDefault()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      })
    }

    return { inject, apply }
  },
})



















