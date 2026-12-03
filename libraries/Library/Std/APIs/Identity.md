#meta/api

Implements the API for defining identities addressable with `@name`.

# API

## identity.define(def)
Defines an identity. Repeated calls with the same `name` merge (set a field to `config.unset` to remove it). Options:
* `name` _(required)_: the name it is addressed by, without the `@`. Matched case-insensitively.
* `description`: shown beside the name in autocomplete.

Accounts with access to the space are identities already and need no definition. Use this for teams, projects, agents — anything addressable that is not an account.

## identity.own()
Returns the identity the current user is, as `{ name, id, detail? }`, or nil when the space does not know. On an owner-only deployment without account usernames, this is `self` with the ID `@self`.

## identity.list(raw)
Lists the identities in a `schema.identities()` value as `"@name"` strings, keeping their written case. `raw` is either a string of names separated by spaces or commas (`"@sam, @alex"` or `"sam alex"`) or a list with one name per item; a leading `@` is optional. Wikilinks name pages, not identities, and are skipped. This is the same rule the indexer applies to `recipients:`.

## identity.includes(raw, name)
Returns `true` when `raw` (a string or list of identities) contains `name`, matched case-insensitively with or without a leading `@`. Useful in queries over `schema.identities()` attributes:

```lua
where identity.includes(i.assignee, "sam")
```

## identity.mentions(recipient?, options?)
Returns open mentions, page-level recipients, and schema-opted identity attributes from the current index. `recipient` accepts a name with or without `@`, matched case-insensitively; omit it to list all recipients. Completed tasks are excluded. Signatures and code examples do not create addressing mentions. Any `schema.identities()` property on a tag with `mention = true` or `mention = function(obj)` opts matching objects into this queue.

`options.limit` bounds the result; omitted means all matches. `options.offset` skips matches (default `0`). Results are sorted by page, UTF-16 position, and target identity. The returned table contains `recipient` (when filtered), `mentions`, `total` (before pagination), and `truncated` (more matches remain after this page).

Each entry has `kind` (`mention`, `page`, or `attribute`), `page`, `ref`, `target`, `snippet`, `by` (author names), and optional `replyTo`. Inline mentions also carry `range`, `pos`, `nickname`, `fromTag`, and `inComment`. Schema-opted `attribute` entries also carry `attribute`, `fromTag` (the tag whose schema opted in), `nickname`, and optional `pos` (for non-page objects such as data blocks); their `snippet` is the object's `displayName`, or absent. `replyTo` is the first signed author, falling back to the current user's identity; it is absent when neither is known. Page-level recipients and attribute mentions use that fallback; inspect page authorship before replying. Authorship is self-declared, not authenticated identity. References and offsets can become stale after edits.

```lua
identity.mentions("helper", {limit = 100, offset = 0})
```

# Example
```lua
identity.define {
  name        = "sales",
  description = "Sales team",
}
```

# Implementation

```space-lua
-- priority: 50
identity = identity or {}

--- Defines an identity addressable with `@name`, or merges `spec` into an existing one with the same name.
--- @param spec table { name: string, description?: string }; `name` is matched case-insensitively, without the `@`
--- @see API/identity
function identity.define(spec)
  config.merge({"identities", spec.name}, spec)
end

--- Returns the identity the current user is, or nil when the space does not know.
--- An anonymous reader of a public space is nobody; owner-only deployments without account usernames use `self`.
--- @return table? `{ name, id, detail? }`
--- @see API/identity
function identity.own()
  local me
  for _, account in ipairs(system.listAccounts()) do
    if account.me then
      me = account.username and account.username:lower() or "self"
    end
  end
  if not me then return end
  for _, r in ipairs(system.invokeFunction("index.listIdentities")) do
    if r.name:lower() == me then return r end
  end
end

--- Lists the identities in a `schema.identities()` value as `"@name"` strings, in their written case.
--- @param raw any a string of names separated by spaces or commas, or a list of names; a leading `@` is optional
--- @return string[] list of `"@name"` strings
--- @see API/identity
function identity.list(raw)
  -- The same rule as declaredIdentityNames in plugs/index/identity.ts, which
  -- parses `recipients:`; identity_mentions.test.ts runs shared cases
  -- against both. A wikilink stays one entry so its halves are not read as
  -- names, then is dropped: it names a page, not an identity.
  local entries = {}
  if type(raw) == "string" then
    local i = 1
    while true do
      local s = raw:find("[^%s,]", i)
      if not s then break end
      local _, e = raw:find("^%[%[[^%]]*%]%]", s)
      if not e then _, e = raw:find("^[^%s,]+", s) end
      table.insert(entries, raw:sub(s, e))
      i = e + 1
    end
  elseif type(raw) == "table" then
    for _, item in ipairs(raw) do table.insert(entries, tostring(item)) end
  end
  local result = {}
  for _, entry in ipairs(entries) do
    local name = entry:match("^%s*(.-)%s*$"):gsub("^@", "")
    if name ~= "" and not name:find("%[%[.-%]%]") then
      name = name:gsub(" ", "")
      if name ~= "" then table.insert(result, "@" .. name) end
    end
  end
  return result
end

--- Checks whether a `schema.identities()` value contains `name` (case-insensitive, with or without a leading `@`).
--- @param raw any string or list of identity names
--- @param name string identity name to look for
--- @return boolean true when `raw` includes `name`
--- @see API/identity
function identity.includes(raw, name)
  if type(name) ~= "string" then return false end
  local target = name:match("^%s*(.-)%s*$"):gsub("^@", ""):lower()
  if target == "" then return false end
  for _, entry in ipairs(identity.list(raw)) do
    if entry:sub(2):lower() == target then
      return true
    end
  end
  return false
end

-- Same rule as displayNameOf in client/lib/wiki_link.ts.
local function displayNameOf(obj)
  if type(obj.displayName) ~= "string" then return nil end
  local trimmed = obj.displayName:match("^%s*(.-)%s*$")
  if trimmed ~= "" then return trimmed end
end

local function isIdentityFormat(s)
  return type(s) == "table" and (s.format == "identity" or s.format == "identities"
    or (type(s.items) == "table" and s.items.format == "identity"))
end

-- The `mention` rule of an identity-typed property as a predicate over the
-- object, or nil when the property does not opt in.
local function mentionPredicate(prop)
  local s = schema.unwrap(prop)
  if type(s) ~= "table" then return nil end
  local isIdentity = isIdentityFormat(s)
  for _, branch in ipairs(s.anyOf or {}) do
    isIdentity = isIdentity or isIdentityFormat(branch)
  end
  if not isIdentity then return nil end
  if s.mention == true then
    return function() return true end
  end
  if type(s.mention) == "function" then
    return function(obj)
      local ok, res = pcall(s.mention, obj)
      return ok and res and true or false
    end
  end
end

local function collectAttributeMentions(mentions, target, fallback)
  local seen = {}
  for tagName, tagDef in pairs(config.get("tags", {})) do
    local properties = type(tagDef) == "table" and type(tagDef.schema) == "table"
      and tagDef.schema.properties
    local props = {}
    for propName, prop in pairs(type(properties) == "table" and properties or {}) do
      local predicate = mentionPredicate(prop)
      if predicate then
        table.insert(props, { name = propName, predicate = predicate })
      end
    end
    if #props > 0 then
      for _, obj in ipairs(query[[from index.objects(tagName)]]) do
        local page = obj.page or obj.name
        if type(page) == "string" and page ~= "" then
          local ref = obj.ref or page
          local pos = obj.tag ~= "page" and (obj.pos or (obj.range and obj.range[1])) or nil
          for _, prop in ipairs(props) do
            local matching = {}
            for _, entry in ipairs(identity.list(obj[prop.name])) do
              local id = entry:lower()
              if not target or id == target then
                table.insert(matching, { id = id, nickname = entry:sub(2) })
              end
            end
            if #matching > 0 and prop.predicate(obj) then
              for _, m in ipairs(matching) do
                local key = ref .. "\0" .. prop.name .. "\0" .. m.id
                if not seen[key] then
                  seen[key] = true
                  table.insert(mentions, {
                    kind = "attribute",
                    attribute = prop.name,
                    fromTag = tagName,
                    target = m.id,
                    nickname = m.nickname,
                    by = {},
                    page = page,
                    ref = ref,
                    pos = pos,
                    snippet = displayNameOf(obj),
                    replyTo = fallback,
                  })
                end
              end
            end
          end
        end
      end
    end
  end
end

--- Lists open addressed mentions, page recipients, and schema-opted identity attributes from the index.
--- @param recipient? string identity name, with or without `@`; omit it to list all recipients
--- @param options? table { limit?: number, offset?: number }; `limit` is a positive integer, `offset` defaults to 0
--- @return table { recipient?, mentions, total, truncated }
--- @see API/identity
function identity.mentions(recipient, options)
  local target
  if recipient ~= nil then
    assert(type(recipient) == "string", "invalid recipient")
    local normalized = recipient:gsub("^@", "")
    assert(normalized ~= "" and not normalized:find("[%s%c@]"), "invalid recipient")
    target = "@" .. normalized:lower()
  end
  options = options or {}
  assert(type(options) == "table", "options must be a table")
  local limit = options.limit
  local offset = options.offset or 0
  assert(limit == nil or (type(limit) == "number" and limit >= 1 and limit % 1 == 0), "limit must be a positive integer")
  assert(type(offset) == "number" and offset >= 0 and offset % 1 == 0, "offset must be a nonnegative integer")
  local names = {}
  for _, entry in ipairs(system.invokeFunction("index.listIdentities")) do
    names[entry.id] = entry.name
  end
  local own = identity.own()
  local fallback = own and own.name or nil
  local mentions = {}
  for _, m in ipairs(query[[from r = index.relations("at-mention") select r]]) do
    if not target or m.to == target then
      local task = m.fromTag == "task" and index.getObjectByRef(m.page, "task", m.from) or nil
      if not (task and task.done) then
        local authors = {}
        for _, author in ipairs(m.by or {}) do
          table.insert(authors, names[author] or author:gsub("^@", ""))
        end
        local pos = m.range and m.range[1] or nil
        table.insert(mentions, {
          kind = "mention",
          target = m.to,
          range = m.range,
          nickname = m.alias,
          page = m.page,
          ref = pos and (m.page .. "@" .. tostring(pos)) or m.from,
          pos = pos,
          snippet = m.snippet,
          fromTag = m.fromTag,
          inComment = m.inComment or false,
          by = authors,
          replyTo = authors[1] or fallback,
        })
      end
    end
  end
  for _, relation in ipairs(query[[from r = index.relations("recipients") where r.toTag == "identity" select r]]) do
    if not target or relation.to == target then
      table.insert(mentions, {
        kind = "page",
        target = relation.to,
        nickname = relation.alias,
        by = {},
        page = relation.page,
        ref = relation.page,
        snippet = relation.snippet,
        replyTo = fallback,
      })
    end
  end
  collectAttributeMentions(mentions, target, fallback)
  table.sort(mentions, function(a, b)
    if a.page ~= b.page then return a.page < b.page end
    if (a.pos or -1) ~= (b.pos or -1) then
      return (a.pos or -1) < (b.pos or -1)
    end
    if a.target ~= b.target then return a.target < b.target end
    return (a.attribute or "") < (b.attribute or "")
  end)
  local out = {}
  for i = offset + 1, math.min(offset + (limit or #mentions), #mentions) do
    table.insert(out, mentions[i])
  end
  return {recipient = target, mentions = out, total = #mentions, truncated = offset + #out < #mentions}
end
```
