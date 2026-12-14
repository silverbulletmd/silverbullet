import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import * as sass from "sass";

import { patchBundledJS } from "../client/plugos/plug_compile.ts";
import { writeIconAssets } from "./build_icons.ts";
import { buildWasm, WASM_DIST_PATH } from "./build_wasm.ts";

export async function buildClient(): Promise<void> {
  // esbuild never prunes its outdir: without this, every build's content-hashed
  // chunks pile up, get embedded in the binary and precached by the service worker.
  await rm("client_bundle/client", { recursive: true, force: true });
  await mkdir("client_bundle/client", { recursive: true });
  await mkdir("client_bundle/base_fs", { recursive: true });

  console.log("Now ESBuilding the client and service workers...");

  const baseBuildConfig: esbuild.BuildOptions = {
    outdir: "client_bundle/client",
    absWorkingDir: process.cwd(),
    bundle: true,
    treeShaking: true,
    // Safari 16.4 is the oldest engine the client actually works on (regex lookbehind and CSS
    // @property need it) and corresponds to macOS 12 Monterey
    target: ["safari16.4"],
    sourcemap: "linked",
    minify: true,
    jsxFactory: "h",
    format: "esm",
    chunkNames: ".client/[name]-[hash]",
    jsx: "automatic",
    jsxFragment: "Fragment",
    jsxImportSource: "preact",
    // react-icons (the md-* action button icons) would otherwise bundle real
    // React, whose elements Preact renders as nothing.
    alias: {
      react: "preact/compat",
      "react/jsx-runtime": "preact/jsx-runtime",
    },
  };

  const buildConfigs: Array<[String, esbuild.BuildOptions]> = [
    [
      "client",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/boot.ts",
            out: ".client/client",
          },
        ],
        splitting: true,
        metafile: true,
      },
    ],
    [
      "service worker",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/service_worker.ts",
            out: "service_worker",
          },
        ],
        splitting: false,
      },
    ],
    [
      "dashboard UI",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/dashboard/dashboard.tsx",
            out: ".client/dashboard",
          },
        ],
        splitting: false,
      },
    ],
    [
      "setup ui",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/dashboard/setup.tsx",
            out: ".client/setup",
          },
        ],
        splitting: false,
      },
    ],
    [
      "migration ui",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/dashboard/migrate.tsx",
            out: ".client/migrate",
          },
        ],
        splitting: false,
      },
    ],
    [
      "auth ui",
      {
        ...baseBuildConfig,
        entryPoints: [
          {
            in: "client/dashboard/auth.tsx",
            out: ".client/auth",
          },
          { in: "client/dashboard/central.tsx", out: ".client/central" },
        ],
        splitting: false,
      },
    ],
  ];

  let clientMetafile: esbuild.Metafile | undefined;
  for (const [buildName, buildConfig] of buildConfigs) {
    const result = await esbuild.build(buildConfig);
    if (buildName === "client") clientMetafile = result.metafile;
  }

  await copyAssets("client_bundle/client/.client");
  await injectPreloads(
    "client_bundle/client/.client/index.html",
    clientMetafile!,
  );
  await patchServiceWorker();

  console.log("Built!");
}

async function copyAssets(dist: string) {
  await mkdir(dist, { recursive: true });
  if (!existsSync(WASM_DIST_PATH)) {
    await buildWasm();
  }
  await cp(WASM_DIST_PATH, `${dist}/silverbullet_index.wasm`);
  await writeIconAssets(dist);
  await cp("client/fonts", dist, { recursive: true });
  await cp("client/html", dist, { recursive: true });
  await cp("client/images/favicon-96x96.png", `${dist}/favicon-96x96.png`);
  await cp("client/images/favicon.svg", `${dist}/favicon.svg`);
  await cp("client/images/favicon.ico", `${dist}/favicon.ico`);
  await cp(
    "client/images/apple-touch-icon.png",
    `${dist}/apple-touch-icon.png`,
  );
  await cp("client/images/logo.png", `${dist}/logo.png`);
  await cp("client/images/logo-dock.png", `${dist}/logo-dock.png`);
  // Avoid loading the 405 KB original for a ~26 CSS px wordmark.
  await cp("client/images/logo-dock-96x96.png", `${dist}/logo-dock-96x96.png`);

  // Keep components.css's name: panelStyles() and plug documentation rely on it.
  for (const [entry, output] of [
    ["main.scss", "main.css"],
    ["app.scss", "app.css"],
    ["components_bundle.scss", "components.css"],
  ]) {
    const scss = await readFile(`client/styles/${entry}`, "utf-8");
    const compiled = sass.compileString(scss, {
      loadPaths: ["client/styles"],
      style: "compressed",
    });
    await writeFile(`${dist}/${output}`, compiled.css, "utf-8");
  }

  // HACK: Patch the JS by removing an invalid regex
  let bundleJs = await readFile(`${dist}/client.js`, "utf-8");
  bundleJs = patchBundledJS(bundleJs);
  await writeFile(`${dist}/client.js`, bundleJs, "utf-8");
}

/**
 * Without these hints the browser only discovers client.js's chunks once it
 * has downloaded and parsed it, and `/.tooling` once all of them have run:
 * three round trips in a row before boot can even start on a slow link.
 */
async function injectPreloads(indexPath: string, metafile: esbuild.Metafile) {
  const outdir = "client_bundle/client/";
  const chunks = new Set<string>();
  const visit = (output: string) => {
    for (const imp of metafile.outputs[output]?.imports ?? []) {
      if (imp.kind !== "import-statement" || chunks.has(imp.path)) continue;
      chunks.add(imp.path);
      visit(imp.path);
    }
  };
  visit(`${outdir}.client/client.js`);
  const links = [...chunks]
    .sort()
    .map(
      (path) =>
        `<link rel="modulepreload" href="${path.slice(outdir.length)}" />`,
    );
  // Must match fetchTooling()'s request (same-origin credentials, no custom
  // headers), or the browser fetches it a second time.
  links.push(
    `<link rel="preload" href=".tooling" as="fetch" crossorigin="anonymous" />`,
  );
  const html = await readFile(indexPath, "utf-8");
  const marker = "<!-- sb:preloads -->";
  if (!html.includes(marker)) {
    throw new Error(`${indexPath} lacks the ${marker} marker`);
  }
  await writeFile(
    indexPath,
    html.replace(marker, links.join("\n        ")),
    "utf-8",
  );
}

// Shells and bundles for the server-level surfaces (Dashboard at /.dashboard,
// the setup wizard at /.setup) and the per-space login page. None of these are
// part of the offline app shell: they are entry points the service worker must
// never answer from cache. Add an entry here when adding a bundle entry point.
const NOT_PRECACHED = new Set([
  "auth.html",
  "authorize.html",
  "auth.js",
  "index.html",
  "central.html",
  "central.js",
  "dashboard.html",
  "dashboard.js",
  "setup.html",
  "setup.js",
  "app.css",
  "LICENSE.md",
  // Not an entry point: only the icon picker's keyword search reads it, so it
  // loads on demand rather than adding ~64 KB gzipped to every install
  "icon-tags.json",
]);

/** The service worker's install-time precache for the files built into `.client/`. */
export function precacheList(clientFiles: string[]): string[] {
  return [
    "/", // The index page
    ...clientFiles
      .filter((f) => !f.endsWith(".map") && !NOT_PRECACHED.has(f))
      .map((f) => `/.client/${f}`),
  ];
}

async function patchServiceWorker() {
  const clientDir = "client_bundle/client/.client";
  const allFiles = await readdir(clientDir);
  const precacheFiles = precacheList(allFiles);
  const precacheFilesStr = precacheFiles.join(",");

  let swCode = await readFile(
    "client_bundle/client/service_worker.js",
    "utf-8",
  );
  swCode = swCode.replaceAll("{{CACHE_NAME}}", `cache-${Date.now()}`);
  swCode = swCode.replaceAll("{{PRECACHE_FILES}}", precacheFilesStr);
  await writeFile("client_bundle/client/service_worker.js", swCode, "utf-8");
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  await buildClient();
  await esbuild.stop();
}
