-- How tables store keys: JS names are not keys, nils are not keys, and the
-- array part grows and shrinks without exposing holes.

local function assertEquals(actual, expected, msg)
  if actual ~= expected then
    error("assertEquals failed: " .. msg .. ": got " .. tostring(actual))
  end
end

local function count(t)
  local n = 0
  for _ in pairs(t) do n = n + 1 end
  return n
end

-- 1. JS's Object.prototype names are ordinary absent keys
do
  local t = {}
  assertEquals(t.constructor, nil, "constructor")
  assertEquals(t.toString, nil, "toString")
  assertEquals(t.hasOwnProperty, nil, "hasOwnProperty")
  assertEquals(t.__proto__, nil, "__proto__")
  assertEquals(rawget(t, "valueOf"), nil, "rawget valueOf")
  t.__proto__ = 1
  t.constructor = 2
  assertEquals(t.__proto__, 1, "__proto__ stored")
  assertEquals(t.constructor, 2, "constructor stored")
  assertEquals(count(t), 2, "both visible to pairs")
  t.__proto__ = nil
  assertEquals(count(t), 1, "__proto__ removed")
end

-- 2. Nil values are not keys
do
  local t = {1, nil, 3}
  assertEquals(count(t), 2, "pairs skips a nil in a constructor")
  for k, v in pairs(t) do
    assertEquals(v ~= nil, true, "pairs value for key " .. tostring(k))
  end
  local r = {a = 1, b = nil}
  assertEquals(count(r), 1, "nil field in a constructor")
end

-- 3. next: first key, emptiness
do
  assertEquals(next({}), nil, "next of empty")
  assertEquals(next({a = 1}), "a", "next of a record")
  assertEquals(next({10, 20}), 1, "next of an array")
  local t = {1}
  t[1] = nil
  assertEquals(next(t), nil, "next after removing the only element")
  local k, v = next({x = "y"})
  assertEquals(v, "y", "next value")
  local seen = 0
  local key = next(t)
  local m = {a = 1, b = 2, 3}
  key = next(m)
  while key ~= nil do
    seen = seen + 1
    key = next(m, key)
  end
  assertEquals(seen, 3, "walking with next")
end

-- 4. A nil slot in the array part still consults __index
do
  local t = setmetatable({1, nil, 3}, {__index = function() return "d" end})
  assertEquals(t[2], "d", "__index for a nil array slot")
  assertEquals(t[1], 1, "present slot")
  local mt = {__index = {greet = "hi"}}
  local obj = setmetatable({name = "x"}, mt)
  assertEquals(obj.name, "x", "own field with a metatable")
  assertEquals(obj.greet, "hi", "field through __index")
end

-- 5. The array part: appends, sparse writes, promotion, shrinking
do
  local t = {}
  for i = 1, 10 do t[i] = i end
  assertEquals(#t, 10, "appended")
  t[12] = 12
  assertEquals(#t, 10, "sparse write is not part of the sequence")
  t[11] = 11
  assertEquals(#t, 12, "filling the gap promotes the sparse key")
  t[12] = nil
  t[11] = nil
  assertEquals(#t, 10, "shrinks from the end")
  assertEquals(count(t), 10, "removed keys are gone")
  t[-0.0] = "zero"
  assertEquals(t[0], "zero", "-0 and 0 are one key")
  t[2.0] = "two"
  assertEquals(t[2], "two", "float key with an integer value")
end

-- 6. Constructors: positional fields, then fields and spreads
do
  local function three() return 7, 8, 9 end
  local t = {1, 2, x = "x", 3, three()}
  assertEquals(#t, 6, "positional fields and a spread")
  assertEquals(t[3], 3, "positional after a field")
  assertEquals(t[6], 9, "spread at the end")
  assertEquals(t.x, "x", "field")
  local order = {}
  local function f(v) order[#order + 1] = v return v end
  local _ = {f(1), f(2), y = f(3), f(4)}
  assertEquals(table.concat(order, ","), "1,2,3,4", "evaluation order")
end
