import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export const WASM_DIST_PATH = "dist/silverbullet_index.wasm";
const CARGO_WASM_PATH =
  "target/wasm32-unknown-unknown/wasm-release/silverbullet_index_wasm.wasm";
const CLIENT_WASM_PATH = "client_bundle/client/.client/silverbullet_index.wasm";

// The Wasm features rustc enables for wasm32-unknown-unknown; wasm-opt must
// accept exactly these (`rustc --print cfg --target wasm32-unknown-unknown`).
const WASM_OPT_FEATURES = [
  "--enable-bulk-memory",
  "--enable-multivalue",
  "--enable-mutable-globals",
  "--enable-nontrapping-float-to-int",
  "--enable-reference-types",
  "--enable-sign-ext",
];
// -O3 gzips as small as -Oz here without -Oz's slowdown.
const WASM_OPT_LEVEL = "-O3";

/** The `binaryen` devDependency's wasm-opt: a Node script, so it runs wherever
 * `npm ci` did. A missing one fails the build rather than shipping an
 * unoptimized, larger module. */
function resolveWasmOpt(): string {
  const require = createRequire(import.meta.url);
  try {
    return join(
      dirname(require.resolve("binaryen/package.json")),
      "bin",
      "wasm-opt",
    );
  } catch {
    throw new Error(
      "wasm-opt not found: the `binaryen` devDependency is missing; run `npm install`",
    );
  }
}

function resolveExecutable(name: string): string | null {
  const pathEnv = process.env.PATH;
  if (!pathEnv) return null;
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Skip missing or inaccessible PATH entries (e.g. sandboxed directories).
      }
    }
  }
  return null;
}

export async function buildWasm(): Promise<void> {
  const cargoBin = process.env.CARGO || resolveExecutable("cargo");
  if (!cargoBin) {
    throw new Error("Could not find `cargo` on PATH");
  }

  console.log("Building silverbullet-index-wasm (wasm32-unknown-unknown)...");
  execFileSync(
    cargoBin,
    [
      "build",
      "--profile",
      "wasm-release",
      "-p",
      "silverbullet-index-wasm",
      "--target",
      "wasm32-unknown-unknown",
    ],
    { stdio: "inherit" },
  );

  await mkdir("dist", { recursive: true });

  execFileSync(
    process.execPath,
    [
      resolveWasmOpt(),
      ...WASM_OPT_FEATURES,
      WASM_OPT_LEVEL,
      "-o",
      WASM_DIST_PATH,
      CARGO_WASM_PATH,
    ],
    { stdio: "inherit" },
  );

  await mkdir("client_bundle/client/.client", { recursive: true });
  await copyFile(WASM_DIST_PATH, CLIENT_WASM_PATH);

  const rawBytes = await readFile(WASM_DIST_PATH);
  const gzipBytes = gzipSync(rawBytes);
  console.log(
    `Built ${WASM_DIST_PATH}: ${(rawBytes.byteLength / 1024).toFixed(1)} KB raw, ${(gzipBytes.byteLength / 1024).toFixed(1)} KB gzipped (wasm-opt ${WASM_OPT_LEVEL})`,
  );
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  await buildWasm();
}
