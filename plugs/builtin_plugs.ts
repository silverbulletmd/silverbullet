// TODO: Figure out how to keep this up-to-date automatically
export const builtinPlugNames = [
  "editor",
  "index",
  "sync",
  "emoji",
  "image-viewer",
  "html-viewer",
  "object-graph",
];

export const builtinPlugPaths = builtinPlugNames.map(
  (name) => `Library/Std/Plugs/${name}.plug.js`,
);
