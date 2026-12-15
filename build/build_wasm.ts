import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export const WASM_DIST_PATH = "dist/silverbullet_index.wasm";
const CARGO_WASM_PATH =
  "target/wasm32-unknown-unknown/wasm-release/silverbullet_index_wasm.wasm";
const CLIENT_WASM_PATH = "client_bundle/client/.client/silverbullet_index.wasm";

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

  // Optionally shrink further with Binaryen's wasm-opt when installed.
  const wasmOptBin = resolveExecutable("wasm-opt");
  if (wasmOptBin) {
    execFileSync(
      wasmOptBin,
      ["--all-features", "-Os", "-o", WASM_DIST_PATH, CARGO_WASM_PATH],
      {
        stdio: "inherit",
      },
    );
  } else {
    await copyFile(CARGO_WASM_PATH, WASM_DIST_PATH);
  }

  await mkdir("client_bundle/client/.client", { recursive: true });
  await copyFile(WASM_DIST_PATH, CLIENT_WASM_PATH);

  const rawBytes = await readFile(WASM_DIST_PATH);
  const gzipBytes = gzipSync(rawBytes);
  console.log(
    `Built ${WASM_DIST_PATH}: ${(rawBytes.byteLength / 1024).toFixed(1)} KB raw, ${(gzipBytes.byteLength / 1024).toFixed(1)} KB gzipped${wasmOptBin ? " (wasm-opt -Os)" : ""}`,
  );
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  await buildWasm();
}
