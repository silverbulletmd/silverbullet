---
description: Optimistic value overlays, rank planning and saving for data widgets.
---
Optimistic overlay state, rank ordering and planning, and `overlay.commit`, which shows changes at once, saves them through `object.update` and takes back the ones that didn't save, for `widgets.table` and `widgets.board`. Internal implementation of data widgets. Not a public API: it may change without notice.

```space-lua
-- priority: 30
-- lazy: true
dataKit = dataKit or {}

-- Gap between ranks when seeding a list or extending past either end
local STEP = 1000

local function rowKey(item, shown)
  shown = shown or item
  if type(shown) == "table" and shown.ref ~= nil then return shown.ref end
  return item
end

-- Saves one write's changes in a single `object.update`
local function saveWrite(write)
  local patch, remove = {}, {}
  for _, change in ipairs(write.changes) do
    if dataKit.model.isEmpty(change[2]) then
      remove[#remove + 1] = change[1]
    else
      patch[change[1]] = change[2]
    end
  end
  local ok, err
  if #remove > 0 then
    ok, err = pcall(object.update, write.item, patch, { remove = remove })
  else
    ok, err = pcall(object.update, write.item, patch)
  end
  if ok then return true end
  return false, err
end

local function newOverlay()
  local pending = {}
  local self = {}

  function self.set(item, attribute, value)
    local slot = pending[item]
    if not slot then
      slot = {}
      pending[item] = slot
    end
    local previous = slot[attribute]
    slot[attribute] = { value = value }
    return previous
  end

  function self.restore(item, attribute, entry)
    local slot = pending[item]
    if not slot and entry == nil then return end
    if not slot then
      slot = {}
      pending[item] = slot
    end
    slot[attribute] = entry
  end

  function self.view(item)
    local shown = {}
    for k, v in pairs(item) do shown[k] = v end
    for attribute, entry in pairs(pending[item] or {}) do shown[attribute] = entry.value end
    return shown
  end

  function self.key(item, shown)
    return rowKey(item, shown or self.view(item))
  end

  -- True while `commit` runs; moves check it so that one started from a
  -- `changed` callback doesn't overlap the one in progress
  self.busy = false

  -- Shows each write's `changes` (`{ attribute, value }` pairs; an empty value
  -- removes the attribute) at once, then saves the writes in order with
  -- `save` (default: `object.update`). When one fails, it and the writes after
  -- it are taken back. `changed` is called after showing and after taking
  -- back. Returns true, or false and the error (nil when `save` reported it).
  function self.commit(writes, changed, save)
    save = save or saveWrite
    local previous = {}
    for i, write in ipairs(writes) do
      previous[i] = {}
      for j, change in ipairs(write.changes) do
        previous[i][j] = self.set(write.item, change[1], change[2])
      end
    end
    local unsaved = 1
    local function takeBack()
      for i = #writes, unsaved, -1 do
        local write = writes[i]
        for j = #write.changes, 1, -1 do
          self.restore(write.item, write.changes[j][1], previous[i][j])
        end
      end
      unsaved = #writes + 1
    end

    self.busy = true
    local ok, saved, err = pcall(function()
      changed()
      for i, write in ipairs(writes) do
        local done, failure = save(write)
        if not done then
          takeBack()
          changed()
          return false, failure
        end
        unsaved = i + 1
      end
      return true
    end)
    self.busy = false
    if not ok then
      takeBack()
      error(saved)
    end
    return saved, err
  end

  return self
end

local function numRank(item, field)
  local v = type(item) == "table" and item[field] or nil
  return type(v) == "number" and v or nil
end

local function sortByRank(items, rankOf)
  local position, rank = {}, {}
  for i, item in ipairs(items) do
    position[item] = i
    rank[item] = rankOf(item)
  end
  local sorted = {}
  for i, item in ipairs(items) do sorted[i] = item end
  table.sort(sorted, function(a, b)
    local ra, rb = rank[a], rank[b]
    if ra ~= rb then
      if ra == nil then return false end
      if rb == nil then return true end
      return ra < rb
    end
    return position[a] < position[b]
  end)
  return sorted
end

local function allocateRanks(nextItems, toIndex, rankOf)
  local n = #nextItems
  local function rankAt(i)
    return i >= 1 and i <= n and rankOf(nextItems[i]) or nil
  end

  local lo, hi = toIndex, toIndex
  while true do
    local below, above = rankAt(lo - 1), rankAt(hi + 1)
    local count = hi - lo + 1
    if below ~= nil or lo == 1 then
      below = below or (above and above - (count + 1) * STEP) or 0
      above = above or below + (count + 1) * STEP
      local b0, a0 = math.floor(below), math.ceil(above)
      if a0 - b0 > count then
        local updates = {}
        for i = lo, hi do
          local rank = math.floor(b0 + (a0 - b0) * (i - lo + 1) / (count + 1))
          table.insert(updates, { item = nextItems[i], rank = rank })
        end
        return { nextItems = nextItems, updates = updates }
      end
    end
    if lo > 1 then lo = lo - 1 end
    if rankAt(hi + 1) ~= nil then hi = hi + 1 end
  end
end

local function planInsert(targetItems, item, toIndex, rankOf)
  local n = #targetItems
  local nextItems = {}
  local duplicate = false
  for i = 1, n do
    if targetItems[i] == item then duplicate = true end
    nextItems[i] = targetItems[i]
  end
  if duplicate or toIndex < 1 or toIndex > n + 1 then
    return { nextItems = nextItems, updates = {} }
  end
  table.insert(nextItems, toIndex, item)
  return allocateRanks(nextItems, toIndex, rankOf)
end

-- Moves the item at `fromIndex` to `toIndex`: taken out of `items`, then
-- inserted at `toIndex` of what remains
local function planMove(items, fromIndex, toIndex, rankOf)
  local n = #items
  if fromIndex == toIndex or fromIndex < 1 or fromIndex > n or toIndex < 1 or toIndex > n then
    local nextItems = {}
    for i = 1, n do nextItems[i] = items[i] end
    return { nextItems = nextItems, updates = {} }
  end
  local others = {}
  for i = 1, n do
    if i ~= fromIndex then others[#others + 1] = items[i] end
  end
  return planInsert(others, items[fromIndex], toIndex, rankOf)
end

dataKit.overlay = {
  rowKey = rowKey,
  new = newOverlay,
  numRank = numRank,
  sortByRank = sortByRank,
  planMove = planMove,
  planInsert = planInsert,
}
```
