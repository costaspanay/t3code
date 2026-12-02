import { expect, it } from "vite-plus/test";

import { LiveContentChunker } from "./contentChunker";

it("removes technical markup without losing the outcome around it", () => {
  const raw = [
    "[COMPLETE] ## **The build passed.**",
    "See [the report](https://example.com/report) for `Mirror`, revision 648bef013bb324e43043d391e234e5b24843f593.",
    "",
    "| secret | result |",
    "| --- | --- |",
    "| raw | passed |",
    "",
    "```ts",
    "throw new Error('never read this');",
    "```",
    "The fix is ready for review.",
  ].join("\n");

  expect(LiveContentChunker.clean(raw)).toBe(
    "The build passed. See the report for Mirror, revision. A table. A code block. The fix is ready for review.",
  );
});

it("keeps all cleaned prose across chunks and prefers complete sentences", () => {
  const raw = "First check passed. Then the setup recovered. Final check passed.";
  const chunks = LiveContentChunker.commentaryChunks(raw, 30);
  expect(chunks).toEqual([
    "First check passed.",
    "Then the setup recovered.",
    "Final check passed.",
  ]);
  expect(LiveContentChunker.preview(raw, 30)).toBe("First check passed.");
  expect(LiveContentChunker.chunks("A".repeat(35), 10).map((chunk) => chunk.length)).toEqual([
    10, 10, 10, 5,
  ]);
  expect(LiveContentChunker.commentaryChunks(" ```ts\nunfinished code")).toEqual(["A code block."]);
  expect(LiveContentChunker.chunks(raw, 0)).toEqual([]);
});
