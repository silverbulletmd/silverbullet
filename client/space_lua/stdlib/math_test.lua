local function assertEquals(a, b, msg)
  if a ~= b then
    error((msg or "assertEquals failed") .. ": expected " .. tostring(b) .. " got " .. tostring(a))
  end
end

local function assertTrue(v, msg)
  if not v then
    error(msg or "assertTrue failed")
  end
end

local function assertClose(a, b, eps, msg)
  eps = eps or 1e-12
  if a ~= a and b ~= b then
    return
  end
  if a == b then
    return
  end
  local d = a - b
  if d < 0 then d = -d end
  if d > eps then
    error((msg or "assertClose failed") .. ": expected " .. tostring(b) .. " got " .. tostring(a))
  end
end

local function assertError(fn, msg)
  local ok, err = pcall(fn)
  if ok then
    error((msg or "assertError failed") .. ": expected an error but none was raised")
  end
end

-- math.type (basic)
do
  assertEquals(math.type(0), "integer", "math.type(0)")
  assertEquals(math.type(1), "integer", "math.type(1)")
  assertEquals(math.type(0.0), "float", "math.type(0.0)")
  assertEquals(math.type(-0.0), "float", "math.type(-0.0)")
  assertEquals(math.type(1.5), "float", "math.type(1.5)")
end

-- constants
do
  assertTrue(type(math.pi) == "number", "math.pi exists")
  assertTrue(type(math.huge) == "number", "math.huge exists")
end

-- abs
do
  assertEquals(math.abs(-5), 5, "abs(-5)")
  assertEquals(math.abs(-3), 3, "abs(-3)")
  assertEquals(math.abs(3), 3, "abs(3)")
  assertClose(math.abs(-3.25), 3.25, 1e-12, "abs(-3.25)")
end

-- floor/ceil (rounding correctness)
do
  assertEquals(math.floor(3.7), 3, "floor(3.7)")
  assertEquals(math.floor(3), 3, "floor(3)")
  assertEquals(math.floor(3.0), 3, "floor(3.0)")
  assertEquals(math.floor(3.1), 3, "floor(3.1)")
  assertEquals(math.floor(3.9), 3, "floor(3.9)")
  assertEquals(math.floor(-3.1), -4, "floor(-3.1)")
  assertEquals(math.floor(-3.9), -4, "floor(-3.9)")

  assertEquals(math.ceil(3.3), 4, "ceil(3.3)")
  assertEquals(math.ceil(3), 3, "ceil(3)")
  assertEquals(math.ceil(3.0), 3, "ceil(3.0)")
  assertEquals(math.ceil(3.1), 4, "ceil(3.1)")
  assertEquals(math.ceil(3.9), 4, "ceil(3.9)")
  assertEquals(math.ceil(-3.1), -3, "ceil(-3.1)")
  assertEquals(math.ceil(-3.9), -3, "ceil(-3.9)")
end

-- min/max
do
  assertEquals(math.max(1, 2, 3, 4), 4, "max(1,2,3,4)")
  assertEquals(math.min(1, 2, 3, 4), 1, "min(1,2,3,4)")

  assertEquals(math.max(1, 2, 3), 3, "max")
  assertEquals(math.min(1, 2, 3), 1, "min")
  assertEquals(math.max(-1, -2), -1, "max negative")
  assertEquals(math.min(-1, -2), -2, "min negative")
end

-- modf
do
  local i, f = math.modf(3.5)
  assertEquals(math.type(i), "integer", "modf int part is integer")
  assertEquals(math.type(f), "float",   "modf frac part is float")
  assertEquals(i, 3, "modf(3.5) int")
  assertClose(f, 0.5, 1e-12, "modf(3.5) frac")

  local i2, f2 = math.modf(-3.5)
  assertEquals(math.type(i2), "integer", "modf neg int part is integer")
  assertEquals(math.type(f2), "float",   "modf neg frac part is float")
  assertEquals(i2, -3, "modf(-3.5) int")
  assertClose(f2, -0.5, 1e-12, "modf(-3.5) frac")

  local i3, f3 = math.modf(4.0)
  assertEquals(math.type(i3), "integer", "modf whole int part is integer")
  assertEquals(math.type(f3), "float", "modf whole frac is float")
  assertEquals(i3, 4, "modf(4.0) int")
  assertEquals(f3, 0.0, "modf(4.0) frac")
end

-- sqrt/exp/log/pow
do
  assertEquals(math.exp(0), 1, "exp(0)")
  assertClose(math.log(math.exp(1)), 1, 1e-12, "log(exp(1))")
  assertClose(math.log(8, 2), 3, 1e-12, "log base 2 of 8")
  assertEquals(math.pow(2, 3), 8, "pow(2,3)")
  assertEquals(math.sqrt(9), 3, "sqrt(9)")
end

-- trigonomic
do
  assertEquals(math.cos(0), 1, "cos(0)")
  assertEquals(math.sin(0), 0, "sin(0)")
  assertEquals(math.tan(0), 0, "tan(0)")
  assertEquals(math.acos(1), 0, "acos(1)")
  assertEquals(math.asin(0), 0, "asin(0)")
  assertEquals(math.atan(0), 0, "atan(0)")
  assertEquals(math.atan(0, 1), 0, "atan(0,1)")
end

-- hyperbolic
do
  assertEquals(math.cosh(0), 1, "cosh(0)")
  assertEquals(math.sinh(0), 0, "sinh(0)")
  assertEquals(math.tanh(0), 0, "tanh(0)")
end

-- remainder
do
  assertEquals(math.fmod(7, 3), 1, "fmod(7,3)")
end

-- random
do
  local a1 = math.random()
  assertTrue(a1 >= 0 and a1 < 1, "random() range")

  local aN = math.random(10)
  assertTrue(aN >= 1 and aN <= 10, "random(10) range")

  local aR = math.random(5, 10)
  assertTrue(aR >= 5 and aR <= 10, "random(5,10) range")
end

-- unsigned less-than
do
  assertEquals(math.ult(1, 2), true, "ult(1,2)")
  assertEquals(math.ult(2, 1), false, "ult(2,1)")
end

-- reported regression
do
  local x1 = 8 * 0.5
  local x2 = 8 * 0.49
  local x3 = 9 * 0.5

  assertClose(x1, 4.0, 0, "8*0.5 == 4.0")
  assertClose(x2, 3.92, 1e-12, "8*0.49 == 3.92")
  assertClose(x3, 4.5, 1e-12, "9*0.5 == 4.5")

  local f1 = math.floor(x1)
  local f2 = math.floor(x2)
  local f3 = math.floor(x3)

  assertTrue(f1 == f1, "floor(8*0.5) not NaN")
  assertTrue(f2 == f2, "floor(8*0.49) not NaN")
  assertTrue(f3 == f3, "floor(9*0.5) not NaN")

  assertEquals(f1, 4, "floor(8*0.5)")
  assertEquals(f2, 3, "floor(8*0.49)")
  assertEquals(f3, 4, "floor(9*0.5)")
end

-- math.tointeger
do
  -- integers pass through unchanged
  assertEquals(math.tointeger(0),  0,  "tointeger(0)")
  assertEquals(math.tointeger(42), 42, "tointeger(42)")
  assertEquals(math.tointeger(-7), -7, "tointeger(-7)")
  assertEquals(math.type(math.tointeger(1)), "integer", "tointeger result is integer")

  -- float with whole value yields integer
  assertEquals(math.tointeger(3.0),  3,  "tointeger(3.0)")
  assertEquals(math.tointeger(-1.0), -1, "tointeger(-1.0)")
  assertEquals(math.type(math.tointeger(3.0)), "integer", "tointeger(3.0) type")

  -- float with fractional part yields nil
  assertEquals(math.tointeger(3.5),  nil, "tointeger(3.5)")
  assertEquals(math.tointeger(-0.1), nil, "tointeger(-0.1)")

  -- string coercion: integer-valued string yields integer
  assertEquals(math.tointeger("3"),  3,   "tointeger(string int)")
  assertEquals(math.tointeger("3.0"), 3,  "tointeger(string float whole)")
  assertEquals(math.tointeger("3.5"), nil, "tointeger(string float frac)")
  assertEquals(math.tointeger("x"),   nil, "tointeger(non-numeric string)")

  -- nil yields nil
  assertEquals(math.tointeger(nil),  nil, "tointeger(nil)")

  -- inf and nan yields nil
  assertEquals(math.tointeger(1/0),  nil, "tointeger(inf)")
  assertEquals(math.tointeger(0/0),  nil, "tointeger(nan)")
end

-- random and randomseed
do
  -- random(): float in [0, 1)
  for _ = 1, 20 do
    local v = math.random()
    assertTrue(v >= 0 and v < 1, "random() in [0,1)")
    assertEquals(math.type(v), "float", "random() returns float")
  end

  -- random(n): integer in [1, n]
  for _ = 1, 20 do
    local v = math.random(10)
    assertTrue(v >= 1 and v <= 10, "random(10) in [1,10]")
    assertEquals(math.type(v), "integer", "random(n) returns integer")
  end

  -- random(m, n): integer in [m, n]
  for _ = 1, 20 do
    local v = math.random(5, 10)
    assertTrue(v >= 5 and v <= 10, "random(5,10) in [5,10]")
    assertEquals(math.type(v), "integer", "random(m,n) returns integer")
  end

  -- random(m, m): always returns m
  for _ = 1, 5 do
    assertEquals(math.random(7, 7), 7, "random(m,m) == m")
  end

  -- random(0): raw 64-bit integer, type integer
  local r0 = math.random(0)
  assertEquals(math.type(r0), "integer", "random(0) returns integer")

  -- random(n) with n=1: always 1
  for _ = 1, 5 do
    assertEquals(math.random(1), 1, "random(1) == 1")
  end

  -- error: random(0.5) — non-integer arg1
  assertError(function() math.random(0.5) end)

  -- error: random(1, 0) — empty interval
  assertError(function() math.random(1, 0) end)

  -- error: random(0) is valid (raw), but random(-1) is not
  assertError(function() math.random(-1) end)

  -- error: random(1, 1.5) — non-integer arg2
  assertError(function() math.random(1, 1.5) end)

  -- randomseed arg validation
  assertError(function() math.randomseed(0.5) end)
  assertError(function() math.randomseed(1, 0.5) end)
  assertError(function() math.randomseed(1/0) end)
end

-- randomseed: determinism
do
  -- same seed yields identical sequence
  math.randomseed(42)
  local a1, a2, a3 = math.random(), math.random(100), math.random(1, 50)

  math.randomseed(42)
  local b1, b2, b3 = math.random(), math.random(100), math.random(1, 50)

  assertEquals(a1, b1, "randomseed: float sequence reproducible")
  assertEquals(a2, b2, "randomseed: random(n) reproducible")
  assertEquals(a3, b3, "randomseed: random(m,n) reproducible")

  -- different seeds yields different first values
  math.randomseed(1)
  local c1 = math.random()
  math.randomseed(2)
  local d1 = math.random()
  assertTrue(c1 ~= d1, "different seeds give different values")

  -- two-argument seed: same pair yields same sequence
  math.randomseed(123, 456)
  local e1, e2 = math.random(), math.random()
  math.randomseed(123, 456)
  local f1, f2 = math.random(), math.random()
  assertEquals(e1, f1, "randomseed(x,y): first value reproducible")
  assertEquals(e2, f2, "randomseed(x,y): second value reproducible")

  -- two-argument seed: different second arg yields different sequence
  math.randomseed(123, 456)
  local g1 = math.random()
  math.randomseed(123, 789)
  local h1 = math.random()
  assertTrue(g1 ~= h1, "randomseed(x,y1) ~= randomseed(x,y2)")

  -- no-args seed does not error and produces valid range
  math.randomseed()
  local i1 = math.random()
  assertTrue(i1 >= 0 and i1 < 1, "randomseed(): range valid after auto-seed")

  -- return values: two integers (Lua 5.4 contract)
  local s1, s2 = math.randomseed(99)
  assertEquals(math.type(s1), "integer", "randomseed returns integer s1")
  assertEquals(math.type(s2), "integer", "randomseed returns integer s2")

  -- re-seeding restores determinism after auto-seed
  math.randomseed(7)
  local j1 = math.random()
  math.randomseed(7)
  local j2 = math.random()
  assertEquals(j1, j2, "determinism restored after re-seed")
end

-- frexp / ldexp
do
  -- frexp: x = m * 2^e, 0.5 <= |m| < 1
  local m, e = math.frexp(8)
  assertClose(m, 0.5, 1e-15, "frexp(8) m")
  assertEquals(e, 4, "frexp(8) e")

  local m2, e2 = math.frexp(1)
  assertClose(m2, 0.5, 1e-15, "frexp(1) m")
  assertEquals(e2, 1, "frexp(1) e")

  local m3, e3 = math.frexp(-4)
  assertClose(m3, -0.5, 1e-15, "frexp(-4) m")
  assertEquals(e3, 3, "frexp(-4) e")

  local m4, e4 = math.frexp(0)
  assertEquals(m4, 0, "frexp(0) m")
  assertEquals(e4, 0, "frexp(0) e")

  -- ldexp: m * 2^e
  assertClose(math.ldexp(0.5, 4), 8.0, 1e-15, "ldexp(0.5,4)")
  assertClose(math.ldexp(0.5, 1), 1.0, 1e-15, "ldexp(0.5,1)")
  assertClose(math.ldexp(-0.5, 3), -4.0, 1e-15, "ldexp(-0.5,3)")
  assertClose(math.ldexp(0.0, 10), 0.0, 1e-15, "ldexp(0,10)")

  -- round-trip: ldexp(frexp(x)) == x
  local orig = 3.14159
  local fm, fe = math.frexp(orig)
  assertClose(math.ldexp(fm, fe), orig, 1e-14, "frexp/ldexp round-trip")
end

-- math.min / math.max return the winning argument itself, float or integer
-- (the first one on a tie), and compare as Lua's < does
do
  local function t(v) return math.type(v) .. ":" .. tostring(v) end
  assertEquals(t(math.min(1, -1.0)), "float:-1.0", "min keeps a float")
  assertEquals(t(math.max(2.0, 1)), "float:2.0", "max keeps a float")
  assertEquals(t(math.min(1.0, 1)), "float:1.0", "min: first wins a tie")
  assertEquals(t(math.max(1, 1.0)), "integer:1", "max: first wins a tie")
  assertEquals(t(math.max(3)), "integer:3", "max of one")
  assertEquals(math.min("b", "a"), "a", "min compares strings")
  assertError(function() return math.min(1, "7") end, "min of number and string")
  assertError(function() return math.max() end, "max of nothing")
end

-- math.fmod: integer result only for two integers (and an error for an
-- integer zero divisor), C fmod otherwise
do
  local function t(v) return math.type(v) .. ":" .. tostring(v) end
  assertEquals(t(math.fmod(7, 3)), "integer:1", "fmod int")
  assertEquals(t(math.fmod(-7, 3)), "integer:-1", "fmod takes the dividend's sign")
  assertEquals(t(math.fmod(-6, 3)), "integer:0", "fmod int zero")
  assertEquals(t(math.fmod(7.0, 3)), "float:1.0", "fmod float")
  assertEquals(t(math.fmod(2147483647, 1e15)), "float:2147483647.0", "fmod float divisor")
  assertEquals(t(math.fmod(-6.0, 3)), "float:-0.0", "fmod float keeps -0.0")
  assertEquals(t(math.fmod(5, math.huge)), "float:5.0", "fmod by inf")
  assertError(function() return math.fmod(1, 0) end, "fmod int by zero")
  assertTrue(math.fmod(1, 0.0) ~= math.fmod(1, 0.0), "fmod float by zero is nan")
end

-- Result types follow Lua 5.4: the transcendental functions always give a
-- float, abs keeps its argument's type, floor/ceil/modf give an integer when
-- it fits (else a float)
do
  local function t(v) return math.type(v) .. ":" .. tostring(v) end
  assertEquals(t(math.sqrt(4)), "float:2.0", "sqrt is float")
  assertEquals(t(math.exp(0)), "float:1.0", "exp is float")
  assertEquals(t(math.log(1)), "float:0.0", "log is float")
  assertEquals(t(math.log(8, 2)), "float:3.0", "log base 2 is float")
  assertEquals(t(math.log(100, 10)), "float:2.0", "log base 10 is float")
  assertEquals(t(math.sin(0)), "float:0.0", "sin is float")
  assertEquals(t(math.cos(0)), "float:1.0", "cos is float")
  assertEquals(t(math.atan(0)), "float:0.0", "atan is float")
  assertEquals(t(math.abs(-2.0)), "float:2.0", "abs keeps a float")
  assertEquals(t(math.abs(0.0)), "float:0.0", "abs of float zero")
  assertEquals(t(math.abs(-3)), "integer:3", "abs keeps an integer")
  assertEquals(t(math.floor(-0.0)), "integer:0", "floor of -0.0")
  assertEquals(t(math.floor(1e100)), "float:1e+100", "floor beyond integers")
  assertEquals(t(math.ceil(-1e100)), "float:-1e+100", "ceil beyond integers")
  assertEquals(t(math.floor(2.5)), "integer:2", "floor of a float")
  local i, f = math.modf(1/0)
  assertEquals(t(i) .. " " .. t(f), "float:inf float:0.0", "modf of inf")
  i, f = math.modf(-0.0)
  assertEquals(t(i) .. " " .. t(f), "integer:0 float:0.0", "modf of -0.0")
  i, f = math.modf(-3.5)
  assertEquals(t(i) .. " " .. t(f), "integer:-3 float:-0.5", "modf of -3.5")
end

-- math.tointeger: only values that fit in a 64-bit integer; -0.0 is 0
do
  assertEquals(math.tointeger(1e300), nil, "tointeger beyond integers")
  assertEquals(math.tointeger(2^63), nil, "tointeger of 2^63")
  assertEquals(math.tointeger(-2^63), -2^63, "tointeger of -2^63")
  assertEquals(math.type(math.tointeger(-0.0)), "integer", "tointeger of -0.0")
  assertEquals(math.tointeger(3.5), nil, "tointeger of 3.5")
  assertEquals(math.pow and math.pow(1, 0/0) or 1.0, 1.0, "math.pow(1, nan)")
end

-- math.min/max compare with Lua's <, so __lt applies
do
  local mt = { __lt = function(a, b) return a.v < b.v end }
  local one, two = setmetatable({ v = 1 }, mt), setmetatable({ v = 2 }, mt)
  assertEquals(math.min(two, one), one, "min: __lt picks the smaller object")
  assertEquals(math.max(one, two), two, "max: __lt picks the larger object")
  assertEquals(math.min("b", "a"), "a", "min: strings compare")
  assertEquals(pcall(math.min, 1, {}), false, "min: number and table do not compare")
end

-- math.tointeger converts strings as Lua does
assertEquals(math.tointeger(""), nil, "tointeger: empty string")
assertEquals(math.tointeger("0b11"), nil, "tointeger: not a Lua numeral")
assertEquals(math.tointeger(" 8.0 "), 8, "tointeger: float string")
assertEquals(math.tointeger("0x10"), 16, "tointeger: hex string")
assertEquals(math.tointeger("8.5"), nil, "tointeger: fractional string")

-- Arguments are checked as in Lua: numbers or numeric strings
do
  local function fails(needle, f, ...)
    local ok, err = pcall(f, ...)
    assertEquals(ok, false, "expected an error: " .. needle)
    assertEquals(string.find(tostring(err), needle, 1, true) ~= nil, true, needle .. " in " .. tostring(err))
  end
  for _, name in ipairs({ "abs", "ceil", "floor", "sqrt", "exp", "log", "sin", "cos", "tan", "asin", "acos", "atan", "modf" }) do
    fails("number expected, got nil", math[name], nil)
    fails("number expected, got string", math[name], "x")
    fails("number expected, got boolean", math[name], true)
    fails("number expected, got table", math[name], {})
  end
  fails("number expected, got", math.fmod, 1)
  fails("number expected, got string", math.log, 8, "x")
  fails("number expected, got string", math.atan, 1, "x")
  fails("number has no integer representation", math.ult, 1, 2.5)
  fails("value expected", math.tointeger)
  fails("number expected, got string", math.random, "x")
  fails("interval is empty", math.random, 2, 1)
  fails("wrong number of arguments", math.random, 1, 2, 3)
  fails("number expected, got string", math.randomseed, 1, "x")
  assertEquals(math.floor("2.5"), 2, "numeric strings convert")
  assertEquals(math.sqrt("4"), 2.0, "numeric strings convert")
  assertEquals(math.log(8, nil), math.log(8), "nil base is no base")
  assertEquals(math.atan(1, nil), math.atan(1), "nil x is 1")
  assertEquals(math.ult(1, -1), true, "ult compares unsigned")
  assertEquals(math.ult(-1, 1), false, "ult compares unsigned")
  assertEquals(math.ult("1", 2), true, "ult converts strings")
end
