export interface CatalogChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}
type Entry = {
  name?: string;
  id?: string;
  displayName?: string;
  display_name?: string;
  description?: string;
  type?: string;
  supportedGenerationMethods?: string[];
  outputModalities?: string[];
};
type Page = {
  models?: Entry[];
  voices?: Entry[];
  nextPageToken?: string;
  next_page_token?: string;
};

async function readPage(
  path: string,
  params: URLSearchParams,
  key: string,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<Page> {
  if (!key) throw new Error("Gemini key unavailable");
  const result = await request(
    "https://generativelanguage.googleapis.com/v1beta/" + path + "?" + params.toString(),
    {
      headers: { "x-goog-api-key": key },
      redirect: "error",
      signal,
    },
  );
  if (!result.ok) throw new Error("Gemini catalog HTTP " + result.status);
  return (await result.json()) as Page;
}

export async function listGeminiModels(key: string, signal: AbortSignal, request = fetch) {
  const live = new Map<string, CatalogChoice>();
  const regular = new Map<string, CatalogChoice>();
  const seen = new Set<string>();
  const params = new URLSearchParams({ pageSize: "100" });
  for (;;) {
    const page = await readPage("models", params, key, signal, request);
    for (const entry of page.models ?? []) {
      const id = entry.name?.replace(/^models\//u, "");
      if (!id || !/^gemini-[\w.-]+$/u.test(id)) continue;
      const methods = entry.supportedGenerationMethods ?? [];
      const choice = { id, label: entry.displayName || id };
      if (methods.includes("bidiGenerateContent")) live.set(id, choice);
      const textOutput = entry.outputModalities
        ? entry.outputModalities.includes("TEXT")
        : !/(?:^|-)(?:tts|image|banana|transcribe|embedding)(?:-|$)/u.test(id);
      if (methods.includes("generateContent") && textOutput) regular.set(id, choice);
    }
    if (!page.nextPageToken) break;
    if (seen.has(page.nextPageToken)) throw new Error("Repeated Gemini catalog page");
    seen.add(page.nextPageToken);
    params.set("pageToken", page.nextPageToken);
  }
  return { live: [...live.values()], regular: [...regular.values()] };
}

export type VoiceKind = "prebuilt" | "replicated";
export async function listGeminiVoices(
  key: string,
  query: { type: VoiceKind; search: string; pageToken?: string },
  signal: AbortSignal,
  request = fetch,
) {
  const params = new URLSearchParams({ type: query.type, page_size: "20" });
  if (query.search.trim()) params.set("search", query.search.trim());
  if (query.pageToken) params.set("page_token", query.pageToken);
  const page = await readPage("voices", params, key, signal, request);
  const choices: CatalogChoice[] = [];
  for (const voice of page.voices ?? []) {
    if (!voice.id || voice.type !== query.type) continue;
    choices.push({
      id: voice.id,
      label: voice.display_name || voice.displayName || voice.id,
      ...(voice.description ? { description: voice.description } : {}),
    });
  }
  return { choices, next: page.next_page_token || page.nextPageToken };
}
