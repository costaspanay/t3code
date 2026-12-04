import Foundation

/// ElevenAgents conversation socket (`/v1/convai/conversation`). The agent, its prompt and its
/// client tools are provisioned by JS; a call only needs a signed URL for that agent.
enum ElevenAgentsCommand {
  static let initiation = #"{"type":"conversation_initiation_client_data"}"#

  /// 16 kHz mono little-endian Int16 PCM, as the provisioned agent's `user_input_audio_format`.
  static func audio(_ pcm: Data) -> String {
    "{\"user_audio_chunk\":\"\(pcm.base64EncodedString())\"}"
  }

  static func pong(_ eventID: Int) -> String {
    GeminiLiveCommand.encode(["type": "pong", "event_id": eventID])
  }

  static func toolResult(id: String, resultJson: String) -> String {
    GeminiLiveCommand.encode([
      "type": "client_tool_result", "tool_call_id": id, "result": resultJson, "is_error": false,
    ])
  }

  /// A completed turn asks the agent to answer it; anything else is silent background context.
  static func content(_ text: String, turnComplete: Bool) -> String {
    GeminiLiveCommand.encode(["type": turnComplete ? "user_message" : "contextual_update", "text": text])
  }

  static func signedURLRequest(agentID: String, apiKey: String) throws -> URLRequest {
    var components = URLComponents(string: "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url")
    components?.queryItems = [URLQueryItem(name: "agent_id", value: agentID)]
    guard let url = components?.url else { throw GeminiLiveConfigError.invalidURL }
    var request = URLRequest(url: url, timeoutInterval: 10)
    request.setValue(apiKey, forHTTPHeaderField: "xi-api-key")
    return request
  }

  static func signedURL(from data: Data) -> URL? {
    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let text = object["signed_url"] as? String, let url = URL(string: text), url.scheme == "wss"
    else { return nil }
    return url
  }
}

/// Maps ElevenAgents server events onto the shared Live event set. One decoder per socket: it
/// remembers the output sample rate and the latest interruption.
struct ElevenAgentsDecoder {
  static let playbackRate = 24_000

  private var outputRate = Self.playbackRate
  /// Audio is tagged with the response's `event_id`; chunks from an interrupted response can
  /// still be in flight when the interruption arrives.
  private var interruptedThrough = -1

  // swiftlint:disable:next cyclomatic_complexity
  mutating func decodeAll(_ data: Data) -> [GeminiLiveServerEvent] {
    guard let envelope = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let type = envelope["type"] as? String
    else { return [] }
    // Each event carries one payload object, usually `<type>_event`, but not always
    // (`user_transcript` arrives as `user_transcription_event`, `client_tool_call` bare).
    let body = envelope["\(type)_event"] as? [String: Any]
      ?? envelope.first { $0.key != "type" && $0.value is [String: Any] }?.value as? [String: Any]
      ?? [:]
    let eventID = (body["event_id"] as? NSNumber)?.intValue
    switch type {
    case "conversation_initiation_metadata":
      let input = body["user_input_audio_format"] as? String ?? "pcm_16000"
      guard input == "pcm_16000" else {
        return [.error("The ElevenLabs agent expects \(input) input. Set it up again in Voice settings.")]
      }
      guard let rate = Self.pcmRate(body["agent_output_audio_format"] as? String) else {
        return [.error("The ElevenLabs agent uses an unsupported audio format. Set it up again in Voice settings.")]
      }
      outputRate = rate
      return [.setupComplete]
    case "audio":
      guard let base64 = body["audio_base_64"] as? String, let pcm = Data(base64Encoded: base64), !pcm.isEmpty
      else { return [] }
      if let eventID, eventID <= interruptedThrough { return [] }
      return [.audio(Self.resample(pcm, from: outputRate, to: Self.playbackRate))]
    case "interruption":
      if let eventID { interruptedThrough = max(interruptedThrough, eventID) }
      return [.interrupted]
    case "vad_score":
      // The realtime model sends no tentative transcripts; voice activity marks speech onset.
      let score = (body["vad_score"] as? NSNumber)?.doubleValue ?? 0
      return score >= 0.8 ? [.inputTranscription(text: "", finished: false)] : []
    case "tentative_user_transcript":
      let text = body["user_transcript"] as? String ?? ""
      return text.isEmpty ? [] : [.inputTranscription(text: "", finished: false)]
    case "user_transcript":
      let text = (body["user_transcript"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      // Silence transcribes as an ellipsis.
      guard !text.isEmpty, text.contains(where: { $0.isLetter || $0.isNumber }) else { return [] }
      return [.inputTranscription(text: text, finished: true)]
    case "agent_response":
      let text = (body["agent_response"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard text.contains(where: { $0.isLetter || $0.isNumber }) else { return [] }
      return [.outputTranscription(text: text, finished: true)]
    case "agent_response_complete":
      return [.turnComplete]
    case "client_tool_call":
      guard let name = body["tool_name"] as? String, !name.isEmpty,
        let id = body["tool_call_id"] as? String, !id.isEmpty
      else { return [] }
      let args = body["parameters"] as? [String: Any] ?? [:]
      return [.functionCall(id: id, name: name, argsJson: GeminiLiveCommand.encode(args))]
    case "ping":
      return eventID.map { [.ping(eventID: $0)] } ?? []
    case "client_error":
      let message = (body["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return [.error(message.isEmpty ? "The ElevenLabs session failed." : message)]
    default:
      return []
    }
  }

  static func pcmRate(_ format: String?) -> Int? {
    guard let format, format.hasPrefix("pcm_"), let rate = Int(format.dropFirst(4)), rate >= 8_000, rate <= 48_000
    else { return nil }
    return rate
  }

  /// Linear interpolation is enough for speech; the agent is provisioned at 24 kHz, so this only
  /// runs if someone changes the agent's output format by hand.
  static func resample(_ pcm: Data, from source: Int, to target: Int) -> Data {
    let count = pcm.count / 2
    guard source != target, count > 1 else { return pcm }
    let samples = pcm.withUnsafeBytes { raw in
      (0..<count).map { Int16(littleEndian: raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self)) }
    }
    let outputCount = max(1, count * target / source)
    var output = Data(count: outputCount * 2)
    output.withUnsafeMutableBytes { raw in
      for index in 0..<outputCount {
        let position = Double(index) * Double(source) / Double(target)
        let lower = min(Int(position), count - 1)
        let upper = min(lower + 1, count - 1)
        let fraction = position - Double(lower)
        let value = Double(samples[lower]) + (Double(samples[upper]) - Double(samples[lower])) * fraction
        raw.storeBytes(of: Int16(value.rounded()).littleEndian, toByteOffset: index * 2, as: Int16.self)
      }
    }
    return output
  }
}
