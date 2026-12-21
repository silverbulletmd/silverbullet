local parsedExpr = spacelua.parseExpression("1 + 1")
local evalResult = spacelua.evalExpression(parsedExpr)
assert(evalResult == 2, "Eval should return 2")

-- Slightly more advanced example with augmented environment
local parsedExpr = spacelua.parseExpression("tostring(a + 1)")
local evalResult = spacelua.evalExpression(parsedExpr, { a = 1 })
assert(evalResult == "2", "Eval should return 2 as a string")

-- Repeated interpolation reuses cached template plans and falls back to globals
fallbackVal = "global"
local tpl = "Hello ${name}, ${fallbackVal}, ${id}"
assert(spacelua.interpolate(tpl, { name = "Ada", id = 1 }) == "Hello Ada, global, 1")
assert(spacelua.interpolate(tpl, { name = "Grace", id = 2 }) == "Hello Grace, global, 2")
assert(spacelua.interpolate("plain text", { name = "Unused" }) == "plain text")
local ok, err = pcall(function() return spacelua.interpolate("bad ${1 + }", {}) end)
assert(not ok and string.find(err, 'Error evaluating "1 + "', 1, true), "expected compile error message, got: " .. tostring(err))
local ok2, err2 = pcall(function() return spacelua.interpolate("${missing.x}", {}) end)
assert(not ok2 and string.find(err2, 'Error evaluating "missing.x"', 1, true), "expected runtime error message, got: " .. tostring(err2))
