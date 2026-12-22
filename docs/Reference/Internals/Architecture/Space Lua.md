---
tags: component
partOf: "[[Architecture/Client]]"
connectsTo:
- "[[Architecture/Syscalls]]"
references:
- client/space_lua.ts
- client/space_lua/runtime.ts
- client/space_lua/parse.ts
---
[[Reference/Space Lua]] is SilverBullet’s embedded Lua dialect and runtime for extensions. It implements most of the Lua 5.4 standard library plus Space Lua-specific [[Reference/API]]s, and can reach all [[Architecture/Syscalls]].

Space Lua code runs by compiling to JavaScript; see [[Architecture/Space Lua Compiler]] for how.
