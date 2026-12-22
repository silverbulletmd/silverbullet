// Workloads shared by compile.bench.ts and the allocation probe.
export const programs: Record<string, string> = {
  "numeric for": `
    local s = 0
    for i = 1, 200000 do s = s + i end
    assert(s == 20000100000)`,
  "simple addition calls": `
    local function add(a, b) return a + b end
    local s = 0
    for i = 1, 100000 do s = add(s, i) end
    assert(s == 5000050000)`,
  ipairs: `
    local t = {}
    for i = 1, 100000 do t[i] = i end
    local s = 0
    for _, v in ipairs(t) do s = s + v end
    assert(s == 5000050000)`,
  pairs: `
    local t = {}
    for i = 1, 100000 do t[i] = i end
    local s = 0
    for _, v in pairs(t) do s = s + v end
    assert(s == 5000050000)`,
  "recursive fib(22)": `
    local function fib(n) if n < 2 then return n end return fib(n-1) + fib(n-2) end
    assert(fib(22) == 17711)`,
  "tables + fields": `
    local items = {}
    for i = 1, 20000 do items[#items+1] = {name = "item" .. i, value = i % 7} end
    local total = 0
    for _, it in ipairs(items) do if it.value > 3 then total = total + it.value end end
    assert(total > 0)`,
  "OOP method calls": `
    local Point = {}
    Point.__index = Point
    function Point.new(x, y) return setmetatable({x = x, y = y}, Point) end
    function Point:add(o) return Point.new(self.x + o.x, self.y + o.y) end
    local p = Point.new(0, 0)
    local d = Point.new(1, 2)
    for i = 1, 20000 do p = p:add(d) end
    assert(p.x == 20000)`,
  "closures + higher-order": `
    local function map(t, f) local r = {} for i, v in ipairs(t) do r[i] = f(v) end return r end
    local function filter(t, f) local r = {} for _, v in ipairs(t) do if f(v) then r[#r+1] = v end end return r end
    local xs = {}
    for i = 1, 5000 do xs[i] = i end
    local n = 0
    for k = 1, 5 do n = n + #filter(map(xs, function(x) return x * k end), function(x) return x % 3 == 0 end) end
    assert(n > 0)`,
  "string building": `
    local parts = {}
    for i = 1, 5000 do parts[#parts+1] = string.format("%d:%s", i, tostring(i * 2)) end
    local s = table.concat(parts, ",")
    assert(#s > 0)`,
  "async calls (2000 awaits)": `
    local s = 0
    for i = 1, 2000 do s = s + asyncEcho(i) end
    assert(s == 2001000)`,
  "query: where + order by + select (5k rows)": `
    local rows = {}
    for i = 1, 5000 do rows[i] = {name = "item" .. i, value = i % 17, tags = {"a", "b"}} end
    local r = query[[
      from p = rows
      where p.value > 3 and p.name ~= "item7" and #p.tags == 2
      order by p.value desc, p.name
      select {n = p.name, v = p.value * 2}
    ]]
    assert(#r > 0)`,
  "query: unbound fields + group by (5k rows)": `
    local rows = {}
    for i = 1, 5000 do rows[i] = {name = "item" .. i, value = i % 17, kind = "k" .. (i % 5)} end
    local r = query[[
      from rows
      where value > 3
      group by kind
      select {kind = key, n = count(), total = sum(value)}
    ]]
    assert(#r == 5)`,
};
