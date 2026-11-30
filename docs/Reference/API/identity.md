---
tags: maturity/experimental api/space-lua
references:
- libraries/Library/Std/APIs/Identity.md
- plugs/index/identity.ts
---
Define [[Reference/Concepts/Identity|identities]] for [[Recipient|addressing people]] with `@name` and [[Authorship|crediting authors]].

# API
## identity.define(def)
Defines an identity. Options:
* `name` _(required)_: the name it is addressed by, without the `@`. Matched case-insensitively.
* `description`: shown beside the name in autocomplete.

Accounts with access to the space are identities already and need no definition. Use this for teams and projects — anything addressable that is not an account.

## identity.list(raw)
Lists the identities in a `schema.identities()` value as `"@name"` strings, keeping their written case. `raw` is a string of names separated by spaces or commas, or a list with one name per item; a leading `@` is optional. Wikilinks name pages and are skipped. This is the same rule the indexer applies to `recipients:`.

## identity.includes(raw, name)
Returns `true` when `raw` (as for `identity.list`) contains `name`, matched case-insensitively with or without `@`:

```lua
query[[from i = index.objects("issue") where identity.includes(i.assignee, "sam")]]
```

## identity.mentions(recipient?, options?)
Returns the same open mentions, page-level recipients, and opted-in identity attributes used by the [[Recipient#The Mention Inbox|Mention Inbox]]. Pass a name with or without `@` to filter case-insensitively. Omit it to include all recipients. Completed tasks are excluded.

```space-lua
identity.mentions("helper", {limit = 100, offset = 0})
```

The result contains `recipient` when filtered, `mentions`, `total`, and `truncated`. `limit` is optional. Without it all remaining matches are returned. `offset` defaults to zero. Entries are ordered by page, UTF-16 position, and target identity. `total` counts all matches before pagination. `truncated` means more matches remain after the current page. Index changes between calls can affect pagination.

A tag schema property declared with `schema.identities { mention = true }`, or `mention = function(obj)` returning whether this object should be listed (e.g. `function(o) return not o.done end`), puts each object naming a recipient in that attribute into the queue.

Each entry has `kind` (`mention`, `page`, or `attribute`), `page`, `ref`, `target`, `snippet`, and `by` (author names). Inline mentions include `range`, `pos`, `nickname`, `fromTag`, and `inComment`. Attribute entries include `attribute`, `fromTag` (the tag that opted in), `nickname`, and `pos` for objects other than pages; their `snippet` is the object's `displayName`, when it has one. `replyTo` is the first signed author, or the current identity when no signed author is available. It is absent when neither is known. Page recipients and attribute entries use the current identity fallback, so inspect page authorship before replying. Signatures are self-declared and do not authenticate the author. References and offsets can become stale after an edit.

From the [[Integrations/CLI]]:

```sh
sb --space notes eval 'identity.mentions("helper", {limit=100})' --json
```

## Example
Install these definitions in a `space-lua` block on a page under `Library/` in your own space and reload them:
```space-lua
identity.define {
  name = "sales",
  description = "Sales team",
}

identity.define {
  name = "ops",
  description = "Operations",
}
```

Both now complete after `@`, and mentions of them are collected in the [[Recipient#The Mention Inbox|Mention Inbox]] like any other.
