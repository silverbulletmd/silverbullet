import { editor, space } from "@silverbulletmd/silverbullet/syscalls";

export function countWords(str: string): number {
  // A word is letters, digits and combining marks in any script, optionally
  // joined by an apostrophe, hyphen or underscore. Lone "-" and "---" don't count.
  const matches = str.match(
    /[\p{L}\p{N}\p{M}]+(?:['’_-][\p{L}\p{N}\p{M}]+)*/gu,
  );
  return matches ? matches.length : 0;
}

function readingTime(wordCount: number): number {
  // 225 is average word reading speed for adults
  return Math.ceil(wordCount / 225);
}

export async function statsCommand() {
  const text = await editor.getText();
  const allPages = await space.listPages();
  const wordCount = countWords(text);
  const time = readingTime(wordCount);
  await editor.flashNotification(
    `${text.length} characters; ${wordCount} words; ${time} minutes read; ${allPages.length} total pages in space.`,
  );
}
