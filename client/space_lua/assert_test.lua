-- assert follows Lua 5.4: it passes for anything but nil and false, returns
-- all its arguments, and raises its message as given

local function check(cond, what)
  if not cond then error("assert_test failed: " .. what) end
end

local function raises(expected, ...)
  local ok, err = pcall(assert, ...)
  check(not ok, "expected an error for " .. expected)
  check(err == expected, "expected error '" .. tostring(expected) .. "', got '" .. tostring(err) .. "'")
end

-- Returns all its arguments
local a, b, c = assert(42, "message", "extra")
check(a == 42 and b == "message" and c == "extra", "returns all its arguments")
check(select("#", assert(1, nil, nil)) == 3, "returns trailing nils too")
check(assert(tonumber("7")) == 7, "local x = assert(f()) gets the value")

-- Only nil and false fail
check(assert(0) == 0, "0 is truthy")
check(assert("") == "", "the empty string is truthy")
local t = {}
check(assert(t) == t, "a table is truthy")

-- The message is raised as given; without one, "assertion failed!"
raises("assertion failed!", false)
raises("assertion failed!", nil)
raises("boom", false, "boom")
raises(12, nil, 12) -- a number stays a number

-- A call's results all become arguments
local function failing() return false, "from call" end
local ok, err = pcall(function() return assert(failing()) end)
check(not ok and err == "from call", "a call's second result is the message")
