local function assertEqual(a, b)
    if a ~= b then
        error("Assertion failed: " .. tostring(a) .. " is not equal to " .. tostring(b))
    end
end

-- Basic string functions
assert(string.len("Hello") == 5)
assert(string.byte("Hello", 1) == 72)
assert(string.char(72) == "H")
assert(string.rep("Hello", 3) == "HelloHelloHello")
assert(string.sub("Hello", 2, 4) == "ell")
assert(string.upper("Hello") == "HELLO")
assert(string.lower("Hello") == "hello")

-- string.byte tests
local a, b = string.byte('Mo0')
assert(a == 77, 'string.byte() should return the code for the first char')
assert(b == nil, 'string.byte() should return only one item when no length is given')

a, b = string.byte('Mo0', 2)
assert(a == 111, 'string.byte() should return the code for the nth character')
assert(b == nil, 'string.byte() should return only one item when no length is given')

local a2, b2, c2 = string.byte('Mo0', 2, 3)
assert(a2 == 111, 'string.byte() multi-return [1]')
assert(b2 == 48, 'string.byte() multi-return [2]')
assert(c2 == nil, 'string.byte() should stop at end of string')

a2, b2 = string.byte('Mo0', 3, 20)
assert(a2 == 48, 'string.byte() should clamp to string length')
assert(b2 == nil, 'string.byte() should not return past end of string')

-- string.char tests
assertEqual(string.char(), '')
assertEqual(string.char(116, 101, 115, 116), 'test')

-- string.len tests
assertEqual(string.len(''), 0)
assertEqual(string.len('McLaren Mercedes'), 16)

-- string.lower tests
assertEqual(string.lower(''), '')
assertEqual(string.lower('McLaren Mercedes'), 'mclaren mercedes')

-- string.upper tests
assertEqual(string.upper(''), '')
assertEqual(string.upper('JavaScript'), 'JAVASCRIPT')

-- string.rep tests
assertEqual(string.rep('Ho', 0), '')
assertEqual(string.rep('Ho', 1), 'Ho')
assertEqual(string.rep('Ho', 3), 'HoHoHo')
assertEqual(string.rep("ab", 3, ","), "ab,ab,ab")
assertEqual(string.rep("x", 1, ","), "x")

-- string.reverse tests
assertEqual(string.reverse(''), '')
assertEqual(string.reverse('x'), 'x')
assertEqual(string.reverse('tpircSavaJ'), 'JavaScript')

-- string.sub tests
assertEqual(string.sub("hello", 1), "hello")
assertEqual(string.sub("hello", 1, 1), "h")
-- with negative indices
assertEqual(string.sub("hello", -1), "o")
assertEqual(string.sub("hello", -2), "lo")
assertEqual(string.sub("hello", -2, -1), "lo")

local s = 'Pub Standards'
assertEqual(string.sub(s, 1), 'Pub Standards')
assertEqual(string.sub(s, 5), 'Standards')
assertEqual(string.sub(s, -4), 'ards')
assertEqual(string.sub(s, 1, 3), 'Pub')
assertEqual(string.sub(s, 7, 9), 'and')
assertEqual(string.sub(s, 5, -2), 'Standard')
assertEqual(string.sub(s, 0), 'Pub Standards')

-- Invoke string metatable methods
assertEqual(("hello"):len(), 5)
assertEqual(("hello"):upper(), "HELLO")
assertEqual(('Hey'):lower(), 'hey')

-- Test string.split (non-standard)
local parts = string.split("a,b,c", ",")
assertEqual(parts[1], "a")
assertEqual(parts[2], "b")
assertEqual(parts[3], "c")

-- Test non-standard string extensions
assertEqual(string.startsWith("hello world", "hello"), true)
assertEqual(string.startsWith("hello world", "world"), false)
assertEqual(string.endsWith("hello world", "world"), true)
assertEqual(string.endsWith("hello world", "hello"), false)

-- Test matchRegexAll (non-standard, regex-based)
local matches = {}
for match in string.matchRegexAll("hellolllbl", "(l+)") do
    table.insert(matches, match)
end
assertEqual(#matches, 3)
assertEqual(matches[1][1], "ll")
assertEqual(matches[2][1], "lll")
assertEqual(matches[3][1], "l")

-- escapeHtml
assertEqual(string.escapeHtml("plain text"), "plain text")
assertEqual(string.escapeHtml([[<a href="x">Tom & 'Jerry'</a>]]),
  "&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;")
assertEqual(string.escapeHtml("&lt;"), "&amp;lt;")
assertEqual(("<b>"):escapeHtml(), "&lt;b&gt;")

-- Numbers are strings to the string library, integer arguments are checked
do
  local function fails(needle, f, ...)
    local ok, err = pcall(f, ...)
    assertEqual(ok, false)
    assertEqual(string.find(tostring(err), needle, 1, true) ~= nil, true)
  end
  assertEqual(string.len(123), 3)
  assertEqual(string.len(1.5), 3)
  assertEqual(string.upper(12), "12")
  assertEqual(string.lower(2.0), "2.0")
  assertEqual(string.reverse(123), "321")
  assertEqual(string.rep(12, 2), "1212")
  assertEqual(string.rep("a", "3"), "aaa")
  assertEqual(string.sub(12345, 2, 3), "23")
  assertEqual(string.sub("abc", "2"), "bc")
  assertEqual(string.sub("abc", 1.0, 2), "ab")
  assertEqual(string.byte(65), 54)
  assertEqual(string.byte("abc", "2"), 98)
  assertEqual(string.byte("abc", -1), 99)
  assertEqual(select("#", string.byte("abc", -2, -1)), 2)
  assertEqual(string.char("65", 66.0), "AB")
  assertEqual(string.find(12345, 34), 3)
  assertEqual(string.find("a1b", 1), 2)
  assertEqual(string.match(2024, "%d%d"), "20")
  assertEqual(string.gsub(1234, 2, 9), "1934")
  fails("number has no integer representation", string.sub, "abc", 1.5)
  fails("number has no integer representation", string.char, 1.5)
  fails("value out of range", string.char, 256)
  fails("string expected, got nil", string.len, nil)
  fails("string expected, got table", string.len, {})
  fails("string expected, got nil", string.find, "a", nil)
  fails("number expected, got nil", string.rep, "a", nil)
  fails("number expected, got string", string.byte, "abc", 1, "x")
  fails("string/function/table expected, got boolean", string.gsub, "a", "a", true)
end
