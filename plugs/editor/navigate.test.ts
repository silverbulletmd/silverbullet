import { beforeEach, expect, test, vi } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";

const editor = {
  getText: vi.fn(),
  getCursor: vi.fn(async () => 2),
  getCurrentPage: vi.fn(async () => "Notes/Source"),
  openUrl: vi.fn(),
  navigate: vi.fn(),
  flashNotification: vi.fn(),
};
vi.mock("@silverbulletmd/silverbullet/syscalls", () => ({
  editor,
  markdown: { parseMarkdown },
  config: {},
  space: {},
}));

const { clickNavigate, linkNavigate } = await import("./navigate.ts");

beforeEach(() => {
  vi.clearAllMocks();
  editor.getCurrentPage.mockResolvedValue("Notes/Source");
});

test.each([
  "https://example.com/path?q=a%20b#heading",
  "zotero://select/library/items/ABC123",
  "MAILTO:reader@example.com",
  "custom+notes.v2:open-item",
])(
  "click and keyboard navigation open <%s> as an external URL",
  async (url) => {
    for (const destination of [url, `<${url}>`]) {
      editor.getText.mockResolvedValue(`[link](${destination})`);
      await clickNavigate({
        page: "Notes/Source",
        pos: 2,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
      });
      await linkNavigate();
    }

    expect(editor.openUrl.mock.calls).toEqual([[url], [url], [url], [url]]);
    expect(editor.navigate).not.toHaveBeenCalled();
    expect(editor.flashNotification).not.toHaveBeenCalled();
  },
);

test("brackets preserve local heading navigation", async () => {
  editor.getText.mockResolvedValue("[heading](#Heading)");
  await linkNavigate();
  const [ordinary] = editor.navigate.mock.calls;
  expect(ordinary).toBeDefined();
  editor.getText.mockResolvedValue("[heading](<#Heading>)");
  await linkNavigate();
  expect(editor.navigate.mock.calls).toEqual([ordinary, ordinary]);
  expect(editor.openUrl).not.toHaveBeenCalled();
});

test.each(["Local%20note", "<Local note>", "<../Local note>"])(
  "local destination %s stays relative to the current page",
  async (destination) => {
    editor.getText.mockResolvedValue(`[link](${destination})`);
    await linkNavigate();
    expect(editor.navigate).toHaveBeenCalledWith({
      path: destination.includes("../")
        ? "Local note.md"
        : "Notes/Local note.md",
    });
    expect(editor.openUrl).not.toHaveBeenCalled();
  },
);

async function clickAt(text: string, marker: string) {
  vi.clearAllMocks();
  editor.getCurrentPage.mockResolvedValue("Notes");
  editor.getText.mockResolvedValue(text);
  await clickNavigate({
    page: "Notes",
    pos: text.indexOf(marker),
    metaKey: false,
    ctrlKey: false,
    altKey: false,
  });
  return {
    navigate: editor.navigate.mock.calls,
    openUrl: editor.openUrl.mock.calls,
  };
}

const nested = "[![Report|300](/preview.png)](/Report.pdf)";

test("a click on a link around an image opens the link target", async () => {
  const { navigate, openUrl } = await clickAt(nested, "](/Report");
  expect(navigate.map(([ref]) => ref.path)).toEqual(["Report.pdf"]);
  expect(openUrl).toEqual([]);
});

test("a click on the image inside a link opens the image", async () => {
  const { navigate, openUrl } = await clickAt(nested, "/preview");
  expect(navigate.map(([ref]) => ref.path)).toEqual(["preview.png"]);
  expect(openUrl).toEqual([]);
});

test("plain links and images open their url", async () => {
  expect(
    (await clickAt("[text](Page.md)", "text")).navigate.map(([r]) => r.path),
  ).toEqual(["Page.md"]);
  expect(
    (await clickAt("![alt|300](image.png)", "alt")).navigate.map(
      ([r]) => r.path,
    ),
  ).toEqual(["image.png"]);
  const { navigate, openUrl } = await clickAt(
    "[home](https://example.com)",
    "home",
  );
  expect(navigate).toEqual([]);
  expect(openUrl).toEqual([["https://example.com"]]);
});
