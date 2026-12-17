import { LuaRuntimeError } from "../../space_lua/runtime.ts";
import { errorFrames, LuaErrorDetails } from "../shared/lua_error.tsx";
import { errorMessage } from "../shared/value_preview.ts";

/** An error from running or explaining the builder's query */
export function QueryError({ error }: { error: unknown }) {
  return error instanceof LuaRuntimeError ? (
    <LuaErrorDetails
      err={error}
      frames={errorFrames(error, () => undefined)}
      onOpen={() => {}}
    />
  ) : (
    <div className="sb-wb-message">{errorMessage(error)}</div>
  );
}
