// Runs every engine-independent test in object_index.test.ts against the
// Wasm index (LocalWasmTransport) instead of the KV scan.
import { setTestIndexEngine } from "./index_engine/test_engine.ts";

setTestIndexEngine("wasm");
await import("./object_index.test.ts");
