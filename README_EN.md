<div align="center">

# dsh-knowledge-base

**A knowledge-base plugin for [DeepSeek Harness](https://github.com/deepseek-ai) — local notes that stay findable**

[简体中文](README.md) | **English**

<img alt="license" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
<img alt="dependencies" src="https://img.shields.io/badge/dependencies-zero-4b6fff?style=flat-square">
<img alt="build step" src="https://img.shields.io/badge/build%20step-none-7da1de?style=flat-square">
<img alt="status" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">

</div>

Turn conclusions scattered across sessions into knowledge you can actually retrieve:
categorised, tagged notes, a fuzzy search tuned for Chinese and English alike, a knowledge
graph, and an AI window that reads **and writes** the library for real.
Everything lives in one plain `kb.json` — local, human-readable, exportable as a single file
with images embedded.

## The problem it solves

A lot happens inside DSH and very little of it survives. The session scrolls past and the
conclusion is gone.

This plugin adds one row to the sidebar that opens a **draggable, resizable overlay** with a
complete knowledge base inside:

- **Record** — categories (multi-level), notes (title / body / tags), Markdown preview.
- **Retrieve** — fuzzy search tells you *which category and which line* matched, not just a title.
- **Relate** — a force-directed graph links notes by shared keywords, so you can see what else
  belongs to the same cluster of ideas.
- **Reuse** — the in-window AI follows the model of your current session, answers grounded in
  the library, and can turn a rough draft into a structured note.
- **Be reused** — the agent side gets `knowledge_search` / `knowledge_read` / `knowledge_write`,
  so "save this to the knowledge base" in any session really writes to disk.

## Features

| Feature | Notes |
|---|---|
| **Sidebar entry** | Registered on `sidebar.panellist`; DSH draws the row itself (icon + title + hover/selected states) |
| **Draggable window** | Overlay on `shell.overlay`; movable and resizable, does not occupy the main work area |
| **Multi-level categories** | Tree of categories, rename and delete; notes fall back to "Uncategorized" |
| **Tags** | Up to 24 tags per note, 40 characters each |
| **Fuzzy search** | Substring / word-prefix / subsequence / CJK bigram overlap, weighted; returns location and a context snippet |
| **Knowledge graph** | Force-directed layout, notes as nodes, keyword co-occurrence as edges; re-layout, recenter, click-to-open |
| **AI Q&A** | Uses the host `ctx.llm.stream()` and **follows the current session's model**, answering with retrieved notes as context |
| **Draft → note** | Paste points, a draft or links; the AI produces a structured note you can append or replace with |
| **Images** | Bodies store `kb-image://<id>` placeholders, bytes live in DSH attachments; png/jpeg/webp/gif |
| **Import / export** | One JSON file with images base64-embedded; import as replace or merge |
| **Agent tools** | 7 DSH tools sharing one implementation with the in-window AI |

## Install

### With the dsh CLI (works today)

```sh
dsh plugin --profile web add github:DHX1123/dsh-knowledge-base
```

On the desktop client, replace `--profile` with your actual profile name (it is `desktop` here).

### Via the plugin marketplace

dshmarket's install endpoint only accepts sources present in the **awesome-dsh-plugin
curated registry** — anything else is rejected with `plugin is not in the curated registry`.
This repository is **not listed yet**, so it is neither searchable nor installable from the
marketplace. Use the CLI path above for now. Getting listed requires a PR to
[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin); after that the
one-click spec is:

```
github:DHX1123/dsh-knowledge-base
```

### Manual

Place this directory in your profile and declare it as a bundle:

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

Then run `pnpm install` inside that profile directory to sync the lockfile.

> ⚠️ **Never edit `package.json` without running pnpm.** A profile is a pnpm workspace and
> dshmarket runs pnpm with `CI=true` (frozen lockfile); a manifest that disagrees with the
> lockfile fails hard and triggers the "disable third-party plugins" recovery path. Prefer the
> marketplace install entry — it writes all three layers (dependency, bundles, patch row) at once.

### Activating

**Host-half changes require restarting the host application** (or triggering a plugin
re-import). **`client.js` is snapshotted at startup — refreshing the page is not enough**;
restart too.

## Where the data lives

```
$DSH_HOME/knowledge-base/kb.json     # default: C:\Users\<you>\.dsh\knowledge-base\kb.json
```

Plain JSON with the shape `{ version, categories, notes, images }`. Back it up directly, move it
between machines. Override the path with the `dataFile` config key.

**Corruption never loses data silently**: an unreadable file is renamed to
`kb.json.corrupt-<timestamp>.bak` before an empty library is rebuilt. Loading also sanitises —
dangling categories are reattached to the root, cycles in the category tree are broken,
over-long fields are truncated, invalid `categoryId`s fall back to uncategorized — so a
hand-edited file cannot crash the front end.

Image bytes are **not** in this JSON; they live in the DSH attachment store and the body only
holds a `kb-image://<attachmentId>` reference. **Backing up `kb.json` alone loses your images** —
use "Export all knowledge" in the window, which embeds the images base64 into a single JSON file.

## Using it

1. Sidebar → "Knowledge Base" opens the overlay.
2. Create categories on the left, write notes on the right (Markdown, `Ctrl/Cmd+S` to save).
3. Type into the search box; hits show the category path and the matching line.
4. Switch to "Graph" to see how notes connect.
5. Ask a question in the bottom input, or paste a draft and hit "Organize".

In any session you can also just say: "save that conclusion to the knowledge base under
'Activity economy'" — the agent calls `knowledge_write` and it actually lands.

## How it plugs in

**Four client registration points:**

```js
sidebar.panellist                 // list, root   — the entry row
main                              // keyed        — receives the click, opens the overlay, restores the main panel
shell.overlay                     // list, root   — the draggable / resizable window
conversation.input.overlay        // session      — invisible probe tracking the current session and main panel
```

**The host half** registers one prefix route, `/knowledge-base`. Every browser request goes
through it and is fenced with `connection.requestRejection(req)` — cross-site requests get 403.

GET (read): `list` `search` `ping` `image` `export` `graph` `model`
POST (write): `import` `image-upload` `chat` `note-save` `note-delete` `category-save` `category-delete`

`?action=list` and `?action=ping` both echo `build` (currently `RUNTIME_BUILD = '25'`) and
`loadedAt`. That is how you tell which code is actually running — check it first when you are
sure you changed something and nothing happened.

**7 agent tools**, defined once in `TOOL_SPECS` and shared with the in-window AI so the two
channels cannot drift apart:

| Tool | Purpose |
|---|---|
| `knowledge_search` | Fuzzy search; returns category paths and matching snippets |
| `knowledge_read` | Full text by id, or the best-matching notes for a query |
| `knowledge_write` | Create / update a note, optionally creating its category |
| `knowledge_delete` | Delete a note |
| `knowledge_categories` | List the category tree with note counts |
| `knowledge_images` | List images already embedded in notes |
| `knowledge_category_delete` | Delete a category (subcategories included; notes become uncategorized) |

Zero dependencies, no build step: `client.js` ships as a `window.__ModuleLoader__.load` bundle
and takes React from the host module table; the host half only imports
`node:fs/promises`, `node:os`, `node:path`, `node:crypto`.

## The "the AI said it saved, but it didn't" story

This is the worst class of bug this plugin ever had. It is documented here so it does not come back.

An early version had the in-window AI call `llm.stream()` exactly once, **without `tools`**.
The model never had `knowledge_write`, so "saved" was pure hallucination. Today:

1. `llm.stream({ tools: toolSchemas() })` really hands the tool declarations to the model;
2. A `tool-call` is executed against `ops.*` and the result is fed back as the next `user`
   message, for at most 6 steps (`MAX_STEPS`);
3. A successful write emits a `saved` event — only then does the window refresh and toast;
4. The system prompt is explicit: **do not claim "saved" without a tool call**.

Two related defects were fixed the same way — the caller thought it succeeded, and it had not:

- `validateToolArgs` used to treat `category: null` as a type error, silently rejecting the whole
  write. Now `null` / `undefined` mean "omit this optional argument" unless the schema explicitly
  declares `type: 'null'`.
- Aggregating tool calls by `tool-call.id` merged concurrent calls (the id is an empty string
  during the delta phase). Aggregation now keys on the content-block `index`, and the complete
  arguments from `block-end` override incrementally assembled ones.

## Configuration

| Key | Type | Default | Meaning |
|---|---|---|---|
| `dataFile` | string | `$DSH_HOME/knowledge-base/kb.json` | Where the library is stored; empty means default |
| `provider` | string | follow current session | Pin the provider route used by the AI |
| `model` | string | follow current session | Pin the model id used by the AI |
| `maxTokens` | number | `2048` | Output cap per answer |

When `provider` / `model` are unset the AI **follows the session** — switch models in a session
and the window follows. The window footer shows which model is in use and where it came from
(current session / global default / plugin config).

## Compatibility

- Requires the `sidebar.panellist`, `main`, `shell.overlay` and `conversation.input.overlay`
  client slots, plus the `webServer` and `connection` host services.
- Images depend on the `attachments` service. Without it the image endpoint returns 503 and
  everything else keeps working.
- `detectVision` probes whether the current model declares image input. A model that cannot see
  images is never handed them, and the window says so explicitly instead of dropping them silently.
- Failures and timeouts (90 s per step, plus an overall watchdog) only affect that one answer:
  nothing is written and no half-finished note is left behind.

## License

MIT

## Related

- [dsh-model-quick-picker](https://github.com/DHX1123/dsh-model-quick-picker) — two-column model picker by the same author
