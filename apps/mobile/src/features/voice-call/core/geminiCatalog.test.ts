import { expect, it, vi } from "vite-plus/test";
import { listGeminiModels, listGeminiVoices } from "./geminiCatalog";

it("discovers later-page and dual-capability models, and keeps specialized models out of the delegator", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        models: [
          { name: "models/gemini-4-live", supportedGenerationMethods: ["bidiGenerateContent"] },
          {
            name: "models/gemini-image-test",
            supportedGenerationMethods: ["generateContent"],
            outputModalities: ["IMAGE"],
          },
          { name: "models/gemini-embedding", supportedGenerationMethods: ["embedContent"] },
        ],
        nextPageToken: "next+page",
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        models: [
          {
            name: "models/gemini-4-hydrogen",
            displayName: "Gemini 4 Hydrogen",
            supportedGenerationMethods: ["generateContent"],
          },
          {
            name: "models/gemini-future",
            supportedGenerationMethods: ["generateContent", "bidiGenerateContent"],
          },
        ],
      }),
    );
  const signal = new AbortController().signal;
  const catalog = await listGeminiModels("fixture-key", signal, request);
  expect(catalog.live.map((v) => v.id).sort()).toEqual(["gemini-4-live", "gemini-future"]);
  expect(catalog.regular.map((v) => v.id).sort()).toEqual(["gemini-4-hydrogen", "gemini-future"]);
  const [url, options] = request.mock.calls[1]!;
  expect(new URL(String(url)).searchParams.get("pageToken")).toBe("next+page");
  expect(String(url)).not.toContain("fixture-key");
  expect(options?.headers).toMatchObject({ "x-goog-api-key": "fixture-key" });
});

it("keeps voice search, type and cursor attached to the same Google voices request", async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      voices: [
        { id: "voice_123", display_name: "My speaker", type: "replicated" },
        { id: "voice_design", type: "prompted" },
      ],
      next_page_token: "more",
    }),
  );
  const page = await listGeminiVoices(
    "fixture-key",
    { type: "replicated", search: "My speaker", pageToken: "cursor" },
    new AbortController().signal,
    request,
  );
  expect(page.choices.map((v) => [v.id, v.label])).toEqual([["voice_123", "My speaker"]]);
  expect(page.next).toBe("more");
  const query = new URL(String(request.mock.calls[0]![0])).searchParams;
  expect([query.get("type"), query.get("search"), query.get("page_token")]).toEqual([
    "replicated",
    "My speaker",
    "cursor",
  ]);
});

it("rejects a rejected page without exposing a partial catalog or credential", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ models: [], nextPageToken: "b" }))
    .mockResolvedValueOnce(new Response("fixture-key", { status: 403 }));
  await expect(
    listGeminiModels("fixture-key", new AbortController().signal, request),
  ).rejects.toThrow("403");
});
