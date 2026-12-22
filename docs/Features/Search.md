---
description: "Search the full text of a space."
tags: glossary maturity/beta
references:
- libraries/Library/Std/APIs/Search.md
- server-search/src/fulltext/mod.rs
- server-search/src/semantic/mod.rs
- server-search/src/limits.rs
---
Search searches the text of every page in your space. Open it from the command palette or press `Ctrl-Shift-f` (`Cmd-Shift-f` on macOS). Each result shows the page name and an excerpt with the matching words highlighted.

Reopening search brings back your last query and its results in that browser tab, selected so you can type over it.

# Segments
Like the [[Space Tree]], search has three segments:
* **Content** searches pages outside `Library/`.
* **Library** searches your [[Library Page|Library pages]] and the built-in `Library/Std` pages. Try `widgets.calendar` to see how the calendar works. Your own library wins ties.
* **All** searches your content and your own Library pages. To include built-in code, select **Library**.

# Modes
The dropdown next to the input chooses how your query is matched:
* **All words** finds pages that contain every word you typed, in any order, in the page or its name.
* **Exact phrase** finds the words exactly as typed, next to each other.
* **Semantic** (spaces with semantic search only) finds pages about what you typed, also in other words or another language. It considers both the matching passage and the rest of the page. A close page name can come first even with a typo. For longer questions, a passage about your question can outrank a page that contains the words far apart.

When the passage contains words from your query, the preview can highlight them and take you straight to the first highlight. If **Semantic** finds very little, try **All words** to see more partial matches.

# Languages
**All words** and **Exact phrase** handle these languages fully:
* English, Dutch, German, Spanish and French: **All words** also finds a word’s other forms (`bikes` finds `bike`).
* Arabic: **All words** also finds a word’s other forms on pages written mostly in Arabic (`مكتبة` finds `المكتبة`), and both modes ignore how it is spelled: alef with or without hamza or madda, ة or ه, ى or ي, short vowel marks and tatweel.
* Chinese, Japanese and Korean: words are found inside text without spaces, so `東京` finds `東京タワー`.

In languages written in the Latin alphabet, a word typed without its accents also finds it with them (`zolw` finds `żółw`, `cafe` finds `café`). Pages with the accents as you typed them come first.

In other languages, such as Polish, Russian or Turkish, search finds words only in the form you typed: `żółwie` doesn’t find `żółw`. In spaces with semantic search, **Semantic** finds them in any form.

# What is searched
Search covers the Markdown pages in your space, up to 1 MiB each. Only the **Library** segment includes built-in pages under `Library/Std`. Search skips other bundled files and attachments.

# The search index
The server keeps a full-text index of the space and updates it as pages change, usually within a second. After the server starts, it builds or catches up the index in the background. Until that finishes, results come with a “Search index building” notice and may be incomplete.

Where the index lives:
* On a server, under `search/indexes/` in the server’s data folder, so restarts reuse it.
* In SilverBullet Desktop, in the app’s data folder.
* On a site served with `silverbullet publish`, in memory only, rebuilt each time the server starts. Such a site has no semantic search. See [[Publishing#Search]].

# Related Pages
**Related Pages** suggests up to five content pages below [[Linked Mention|Linked Mentions]], even when semantic search is off. Each suggestion explains the connection.

* **Mentioned together in** links to the passage where someone linked both pages in the same paragraph or list item.
* **Also links to** opens a page that both pages link to. Links in typed attributes count too.
* **Similar topic** appears when semantic search finds a matching passage. If the same page also has a link connection, you see the link explanation alongside the matching excerpt.

Click a page title to open it at the excerpt when available. The panel stays hidden on the page if there are no suggestions. Toggle it with `Navigate: Related Pages` and change the limit with `config.set("std.search.relatedPages", { limit = 8 })`.

In [[Reference/Space Lua]], [[API/search|search.related()]] returns the semantic matches only.

# Semantic search
Semantic search is off by default. It runs locally on your server or, in SilverBullet Desktop, on your computer. Your pages and queries stay there.

1. In the server dashboard, open **Settings → Search** as an administrator and check **Enable semantic search**. For Desktop, see [[#SilverBullet Desktop]].
2. To keep a space on full-text search only, open its settings, go to **Search** and uncheck **Semantic search**.

SilverBullet downloads Granite Embedding 97M Multilingual R2 (IBM, Apache-2.0) once and shares it across spaces. The download is 220 MB and the model uses about 490 MB of memory. Check **Status → Search** to follow indexing.

Semantic search is good at paraphrases, questions and other languages. For names, codes and exact wording, **All words** and **Exact phrase** stay the better choice.

## Space size
Once a model is configured, spaces with up to 5,000 Markdown pages are eligible for semantic search by default. Larger spaces require explicit opt-in. A space that grows past this threshold keeps its existing semantic search and shows a warning about relevance. 5,000 is a default policy threshold, not a hard page limit. Full-text search remains available.

## SilverBullet Desktop
Open **Settings → Search** and check **Enable semantic search**. SilverBullet asks before reloading open spaces to apply a change. To keep a space on full-text search only, open its settings, go to **Advanced** and uncheck **Semantic search**. The same 5,000-page rule applies. The model and indexes live in the app’s data folder.

# Space Lua and the command line
The same search is available from [[Reference/Space Lua]] as `search.status()` and `search.find()`. See [[API/search]].

From the command line, run it with `sb lua` (see [[Integrations/CLI]]):

```bash
sb lua 'search.find("garden plan")'
sb lua 'search.find("flat tire", {mode = "phrase", limit = 10})'
```

The result is JSON with `items` (each with `page`, `line`, `excerpt` and more) and `total`.
