import { expect, it, vi } from "vite-plus/test";

import {
  elevenAgentVersion,
  ensureElevenAgent,
  extractElevenAsrKeywords,
  isElevenSetupError,
} from "./elevenAgent";

function api() {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const missing = new Set<string>();
  let next = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = String(input).replace("https://api.elevenlabs.io", "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: JSON.parse(String(init?.body)) });
    if (missing.has(path)) return new Response("{}", { status: 404 });
    if (method === "PATCH") return Response.json({});
    return Response.json(
      path.endsWith("/create") ? { agent_id: "agent_new" } : { id: `tool_${next++}` },
    );
  });
  return { fetch, calls, missing };
}

it("creates client tools and a realtime agent once, then reuses or repairs it", async () => {
  const { fetch, calls, missing } = api();
  const first = await ensureElevenAgent({
    apiKey: "xi-fixture",
    model: "eleven_realtime_v1_mini",
    voiceId: "",
    record: null,
    fetch,
  });
  expect(first.agentId).toBe("agent_new");
  expect(Object.keys(first.toolIds)).toEqual([
    "t3_overview",
    "t3_read",
    "t3_send",
    "t3_callback",
    "delegate_t3_request",
  ]);
  const agent = calls.at(-1)!;
  expect(agent.path).toBe("/v1/convai/agents/create");
  expect(agent.body).toMatchObject({
    conversation_config: {
      realtime_model: "eleven_realtime_v1_mini",
      tts: { agent_output_audio_format: "pcm_24000" },
      asr: {
        user_input_audio_format: "pcm_16000",
        keywords: ["callback", "CTO", "P&L", "PR", "T3"],
      },
      turn: { turn_timeout: -1 },
      agent: { prompt: { tool_ids: Object.values(first.toolIds) } },
    },
    platform_settings: { auth: { enable_auth: true } },
  });
  const delegate = calls.find(
    (call) => call.body.tool_config && JSON.stringify(call.body).includes("delegate_t3_request"),
  );
  expect(delegate?.body.tool_config).toMatchObject({
    execution_mode: "async",
    expects_response: true,
  });
  expect(JSON.stringify(calls)).not.toContain("threadId");
  expect(
    fetch.mock.calls.every(
      ([, init]) => new Headers(init?.headers).get("xi-api-key") === "xi-fixture",
    ),
  ).toBe(true);

  calls.length = 0;
  expect(
    await ensureElevenAgent({
      apiKey: "xi-fixture",
      model: "eleven_realtime_v1_mini",
      voiceId: "",
      record: first,
      fetch,
    }),
  ).toBe(first);
  expect(calls).toEqual([]);

  missing.add("/v1/convai/agents/agent_new");
  const repaired = await ensureElevenAgent({
    apiKey: "xi-fixture",
    model: "eleven_realtime_v1_max",
    voiceId: "voice1",
    record: first,
    fetch,
  });
  expect(calls.filter((call) => call.method === "PATCH").map((call) => call.path)).toEqual([
    ...Object.values(first.toolIds).map((id) => `/v1/convai/tools/${id}`),
    "/v1/convai/agents/agent_new",
  ]);
  expect(calls.at(-1)).toMatchObject({
    method: "POST",
    path: "/v1/convai/agents/create",
    body: {
      conversation_config: {
        realtime_model: "eleven_realtime_v1_max",
        tts: { voice_id: "voice1" },
      },
    },
  });
  expect(repaired).toEqual({
    agentId: "agent_new",
    toolIds: first.toolIds,
    version: elevenAgentVersion("eleven_realtime_v1_max", "voice1"),
  });
});

it("reports a workspace without Realtime access in ElevenLabs' words", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json(
      { detail: { message: "Realtime models are not available for this workspace." } },
      { status: 403 },
    ),
  );
  const error = await ensureElevenAgent({
    apiKey: "xi-fixture",
    model: "eleven_realtime_v1_mini",
    voiceId: "",
    record: null,
    fetch,
  }).catch((failure: unknown) => failure);
  expect(isElevenSetupError(error) && error.message).toBe(
    "Realtime models are not available for this workspace.",
  );
});

it("extracts deterministic workspace ASR keywords and includes them in agent config and version", async () => {
  const keywords = extractElevenAsrKeywords([
    { projectName: "Panay Industries", title: "CTO — Panay Industries" },
    { projectName: "Panay Industries", title: "Alpha Research Desk" },
  ]);
  expect(keywords).toContain("CTO");
  expect(keywords).toContain("Panay");
  expect(keywords).toContain("Alpha");
  expect(keywords).toContain("P&L");
  expect(elevenAgentVersion("eleven_realtime_v1_max", "", keywords)).not.toBe(
    elevenAgentVersion("eleven_realtime_v1_max", ""),
  );

  const { fetch, calls } = api();
  await ensureElevenAgent({
    apiKey: "xi-fixture",
    model: "eleven_realtime_v1_max",
    voiceId: "",
    keywords,
    record: null,
    fetch,
  });
  expect(calls.at(-1)?.body).toMatchObject({
    conversation_config: {
      realtime_model: "eleven_realtime_v1_max",
      asr: { user_input_audio_format: "pcm_16000", keywords },
    },
  });
});
