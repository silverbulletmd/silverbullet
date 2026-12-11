// Pure naming helpers for libraries and repositories

/** Where libraries install: the folder the tab's toolbar checks for access */
export const LIBRARY_ROOT = "Library/";
export const REPOSITORY_PAGE_PREFIX = "Library/Repository/";

/** The page a repository named `name` is installed to. */
export function repositoryPage(name: string): string {
  return name.startsWith(REPOSITORY_PAGE_PREFIX)
    ? name
    : REPOSITORY_PAGE_PREFIX + name;
}

export function suggestRepoNameFromUri(uri: string): string {
  const parts = uri.split(":");
  let name = parts[parts.length - 1];
  const strip = [".md", "/REPO", "/main", "/blob", "/silverbullet-libraries"];
  for (const s of strip) {
    if (name.endsWith(s)) name = name.slice(0, -s.length);
  }
  name = name.replace(/@.+$/, "");
  const segs = name.split("/");
  return segs[segs.length - 1] || name;
}
