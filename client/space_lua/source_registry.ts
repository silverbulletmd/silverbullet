// Lua source text by AST ref (`Page@offset`, `console#n`, …), recorded at parse
// time so compiled code can carry source maps back to the original Lua.
// Bounded: the oldest refs are dropped once the cap is reached; a re-parsed
// ref moves to the back with its new text.
const MAX_SOURCES = 2000;
const sources = new Map<string, string>();

export function recordLuaSource(ref: string, code: string) {
  sources.delete(ref);
  sources.set(ref, code);
  if (sources.size > MAX_SOURCES) {
    sources.delete(sources.keys().next().value!);
  }
}

export function luaSourceFor(ref: string): string | undefined {
  return sources.get(ref);
}
