import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@silverbulletmd\/silverbullet\/lib\/(.*)$/,
        replacement: path.resolve(__dirname, "plug-api/lib/$1.ts"),
      },
      {
        find: /^@silverbulletmd\/silverbullet\/type\/(.*)$/,
        replacement: path.resolve(__dirname, "plug-api/types/$1.ts"),
      },
      {
        find: "@silverbulletmd/silverbullet/syscall",
        replacement: path.resolve(__dirname, "plug-api/syscall.ts"),
      },
      {
        find: "@silverbulletmd/silverbullet/syscalls",
        replacement: path.resolve(__dirname, "plug-api/syscalls.ts"),
      },
      {
        find: "@silverbulletmd/silverbullet/constants",
        replacement: path.resolve(__dirname, "plug-api/constants.ts"),
      },
      {
        find: "@silverbulletmd/silverbullet/ui",
        replacement: path.resolve(__dirname, "plug-api/ui/index.ts"),
      },
      {
        find: "fuse",
        replacement: "fuse.js",
      },
    ],
  },
  test: {
    include: ["**/*.test.ts"],
    // SB_LUA_COMPILE_STATS=1 reports how much each test run compiled.
    setupFiles: ["client/space_lua/compiler_tests/test_setup.ts"],
    exclude: [
      "**/node_modules/**",
      "**/.opencode/**",
      "dist",
      "client_bundle",
      "e2e",
      "browser-tests",
      "docs",
      "server",
      // Exclude helper test files (no test() blocks, only export helper functions)
      "client/data/kv_primitives.test.ts",
      "client/spaces/space_primitives.test.ts",
    ],
  },
});
