import { expect, test, vi } from "vitest";
import { createMockSystem } from "../../plug-api/system_mock.ts";
import { indexDocument } from "./document.ts";

test("indexing a document asks for cheap metadata only", async () => {
  const { spacePrimitives, space } = createMockSystem();
  await spacePrimitives.writeFile(
    "files/report.pdf",
    new Uint8Array([1, 2, 3]),
  );
  const getDocumentMeta = vi.spyOn(space, "getDocumentMeta");

  await indexDocument("files/report.pdf");

  expect(getDocumentMeta).toHaveBeenCalledTimes(1);
  expect(getDocumentMeta).toHaveBeenCalledWith("files/report.pdf", "cheap");
});

test("indexing a page does not fetch document metadata", async () => {
  const { space } = createMockSystem();
  const getDocumentMeta = vi.spyOn(space, "getDocumentMeta");

  await indexDocument("Notes/Page.md");

  expect(getDocumentMeta).not.toHaveBeenCalled();
});
