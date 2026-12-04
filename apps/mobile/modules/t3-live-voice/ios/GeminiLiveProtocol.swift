import Foundation

enum GeminiLiveConfigError: LocalizedError {
  case missing(String)
  case invalidTools(String)
  case invalidURL

  var errorDescription: String? {
    switch self {
    case .missing(let field): return "startCall needs a non-empty \(field)."
    case .invalidTools(let reason): return "toolsJson is not a JSON array of function declarations: \(reason)"
    case .invalidURL: return "The Gemini Live address could not be built."
    }
  }
}

/// Everything a socket needs to send `setup`. Only plain values, so it can cross queues freely.
struct GeminiLiveConfig: Sendable {
  let apiKey: String
  let model: String
  let voiceName: String
  let openingContext: String
  let systemInstruction: String
  let toolsJson: String
  let vadSensitivity: String
  let silenceDurationMs: Int
  let outgoing: Bool
  let startSpeaker: Bool
  let startMuted: Bool
  /// `gemini` or `elevenlabs`. ElevenLabs calls use `apiKey` for the signed URL and `agentID`
  /// for the provisioned agent; `model` and `voiceName` describe the agent for diagnostics.
  let provider: String
  let agentID: String

  var isEleven: Bool { provider == "elevenlabs" }

  init(options: [String: Any]) throws {
    func string(_ key: String) -> String {
      (options[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
    apiKey = string("apiKey")
    model = string("model")
    voiceName = string("voiceName")
    systemInstruction = (options["systemInstruction"] as? String) ?? ""
    openingContext = string("openingContext")
    toolsJson = string("toolsJson")
    vadSensitivity = string("vadSensitivity").lowercased()
    // JS numbers arrive as NSNumber (usually Double), so read them loosely.
    let silence = (options["silenceDurationMs"] as? NSNumber)?.doubleValue ?? 600
    silenceDurationMs = Int(min(max(silence.isFinite ? silence : 600, 100), 5_000))
    outgoing = (options["outgoing"] as? Bool) == true
    startSpeaker = (options["startSpeaker"] as? Bool) ?? outgoing
    startMuted = (options["startMuted"] as? NSNumber)?.boolValue ?? false
    provider = string("provider").lowercased() == "elevenlabs" ? "elevenlabs" : "gemini"
    agentID = string("agentId")
    if apiKey.isEmpty { throw GeminiLiveConfigError.missing("apiKey") }
    if provider == "elevenlabs" && agentID.isEmpty { throw GeminiLiveConfigError.missing("agentId") }
    if provider == "gemini" && model.isEmpty { throw GeminiLiveConfigError.missing("model") }
    _ = try tools()
  }

  var modelResourceName: String {
    model.hasPrefix("models/") ? model : "models/\(model)"
  }

  /// Accepts a bare array of function declarations (kept verbatim, so `behavior: "NON_BLOCKING"`
  /// survives), and also already-wrapped `Tool` objects such as `{ functionDeclarations }`.
  func tools() throws -> [[String: Any]] {
    guard !toolsJson.isEmpty else { return [] }
    let parsed: Any
    do {
      parsed = try JSONSerialization.jsonObject(with: Data(toolsJson.utf8))
    } catch {
      throw GeminiLiveConfigError.invalidTools(error.localizedDescription)
    }
    let entries: [[String: Any]]
    if let array = parsed as? [[String: Any]] {
      entries = array
    } else if let object = parsed as? [String: Any] {
      entries = [object]
    } else {
      throw GeminiLiveConfigError.invalidTools("expected an array of objects")
    }
    let declarations = entries.filter { $0["name"] is String }
    let wrapped = entries.filter { !($0["name"] is String) }
    var tools: [[String: Any]] = []
    if !declarations.isEmpty { tools.append(["functionDeclarations": declarations]) }
    tools.append(contentsOf: wrapped)
    return tools
  }

  /// Long-lived keys go in the `x-goog-api-key` header so they never sit in a URL. Ephemeral
  /// tokens only work on the constrained endpoint, as the `access_token` query parameter.
  func webSocketRequest() throws -> URLRequest {
    let ephemeral = apiKey.hasPrefix("auth_tokens/")
    let method = ephemeral ? "BidiGenerateContentConstrained" : "BidiGenerateContent"
    var components = URLComponents()
    components.scheme = "wss"
    components.host = "generativelanguage.googleapis.com"
    components.path = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.\(method)"
    if ephemeral {
      // URLComponents leaves `+` alone, which the server would read as a space.
      components.percentEncodedQuery = "access_token=\(Self.queryEncoded(apiKey))"
    }
    guard let url = components.url else { throw GeminiLiveConfigError.invalidURL }
    var request = URLRequest(url: url)
    if !ephemeral { request.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key") }
    return request
  }

  static func queryEncoded(_ value: String) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
  }
}

/// Keeps credentials out of anything that reaches JS. URLSession errors and close reasons can echo
/// the socket URL, whose query carries an ephemeral token; the key itself is redacted as a backstop.
enum SecretRedactor {
  static let placeholder = "[redacted]"

  static func redact(_ text: String, secret: String?) -> String {
    var result = text
    if let secret, !secret.isEmpty {
      let encoded = GeminiLiveConfig.queryEncoded(secret)
      for form in Set([secret, encoded, secret.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? secret]) {
        result = result.replacingOccurrences(of: form, with: placeholder)
      }
    }
    return result.replacingOccurrences(
      of: "(?i)\\b(key|access_token|conversation_signature)=[^&\\s\"'<>]*",
      with: "$1=\(placeholder)",
      options: .regularExpression
    )
  }
}

/// Gemini call IDs are only unique within one connection, and a standby swap starts a new one, so
/// JS sees IDs namespaced by socket.
struct ToolCallRef: Equatable {
  let socketID: Int
  let geminiID: String
  let name: String

  var bridgeID: String { Self.bridgeID(socketID: socketID, geminiID: geminiID) }

  static func bridgeID(socketID: Int, geminiID: String) -> String {
    "s\(socketID):\(geminiID)"
  }

  /// Removes the calls a socket cancelled and returns their bridge IDs. Gemini IDs are looked up
  /// only under that socket, so a newer connection's call with the same ID is left alone.
  static func removeCancelled(_ geminiIDs: [String], socketID: Int, from open: inout [String: ToolCallRef]) -> [String] {
    geminiIDs
      .map { bridgeID(socketID: socketID, geminiID: $0) }
      .filter { open.removeValue(forKey: $0) != nil }
  }
}

enum GoAwayPolicy {
  static let margin: TimeInterval = 8
  static let minimumGrace: TimeInterval = 2
  static let defaultGrace: TimeInterval = 15

  /// How long to keep waiting for a quiet moment before forcing the swap.
  static func forceSwapDelay(timeLeft: TimeInterval?) -> TimeInterval {
    guard let timeLeft, timeLeft.isFinite, timeLeft >= 0 else { return defaultGrace }
    return max(minimumGrace, timeLeft - margin)
  }
}

/// Tracks the ambient RMS level in 16 kHz mono capture, including the noise present when
/// a headset first opens. Freeze the floor during speech so a long sentence stays one turn.
private struct MicrophoneSpeechLevel {
  private var ambient: Double?
  private var startupLevels: [Double] = []
  private var startupSamples = 0
  private var speechPeak: Double = 0
  // Two cascaded 250 Hz high-pass sections at 16 kHz suppress engine and road rumble.
  // Use their output only to detect turns. Gemini receives the original microphone PCM.
  private static let lowPassWeight = 1 - exp(-2 * Double.pi * 250 / 16_000)
  private var firstLowPass = 0.0
  private var secondLowPass = 0.0

  mutating func isVoiced(_ pcm: Data, speaking: Bool, minimum: Double) -> Bool {
    let count = pcm.count / 2
    guard count > 0 else { return false }
    let energy = pcm.withUnsafeBytes { raw in
      var sum = 0.0
      for i in 0..<count {
        let sample = Double(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
        firstLowPass += Self.lowPassWeight * (sample - firstLowPass)
        let firstHighPass = sample - firstLowPass
        secondLowPass += Self.lowPassWeight * (firstHighPass - secondLowPass)
        let filtered = firstHighPass - secondLowPass
        sum += filtered * filtered
      }
      return sum / Double(count)
    }
    let rms = sqrt(energy)
    // Bluetooth capture can start with a digital-zero buffer before the real noise floor arrives.
    // The caller already keeps 300 ms of pre-roll, including this short calibration window.
    if ambient == nil {
      guard rms > 0 else { return false }
      startupSamples += count
      startupLevels.append(rms)
      guard startupSamples >= 2_400 else { return false }
      ambient = startupLevels.sorted()[startupLevels.count / 2]
      startupLevels.removeAll()
    }
    let floor = ambient ?? rms
    // Require a rise above ambient to open, then let quieter syllables hold the turn.
    let threshold = speaking
      ? max(minimum * 0.7, floor * 1.55, speechPeak * 0.10)
      : max(minimum, floor * 2.25)
    let voiced = rms > threshold
    if !voiced {
      let weight = rms < floor ? 0.45 : 0.08
      ambient = floor + weight * (rms - floor)
    }
    speechPeak = voiced ? max(rms, speaking ? speechPeak * 0.97 : 0) : speechPeak
    return voiced
  }
}

/// Gemini's automatic detector can leave a spoken turn open on an otherwise healthy socket.
struct MicrophoneTurnBoundary {
  private var level = MicrophoneSpeechLevel()
  private var heardSpeech = false
  private var quietSamples = 0

  mutating func endsTurn(_ pcm: Data, silenceMs: Int) -> Bool {
    let samples = pcm.count / 2
    guard samples > 0 else { return false }
    if level.isVoiced(pcm, speaking: heardSpeech, minimum: 180) {
      heardSpeech = true
      quietSamples = 0
    } else if heardSpeech {
      quietSamples += samples
      if quietSamples >= max(950, silenceMs + 250) * 16 {
        heardSpeech = false
        quietSamples = 0
        return true
      }
    }
    return false
  }
}

/// 3.8 Live can acknowledge realtime microphone packets without ever answering them.
/// Submit each spoken turn once as ordered client content. Other models keep their realtime stream.
struct GeminiMicrophoneInput {
  struct Output {
    var messages: [String] = []
    var started = false
    var finished = false
  }

  let explicit: Bool
  /// ElevenAgents detects turns server-side and takes plain audio chunks.
  private let eleven: Bool
  private let silenceMs: Int
  private let threshold: Double
  private var level = MicrophoneSpeechLevel()
  private var boundary = MicrophoneTurnBoundary()
  private var prefix = Data()
  private var speech = Data()
  private var quietSamples = 0
  private var voicedSamples = 0
  private(set) var speaking = false

  init(config: GeminiLiveConfig) {
    eleven = config.isEleven
    explicit = !eleven && config.modelResourceName == "models/gemini-3.8-live"
    silenceMs = config.silenceDurationMs
    threshold = config.vadSensitivity == "low" ? 180 : config.vadSensitivity == "high" ? 70 : 105
  }

  mutating func consume(_ pcm: Data) -> Output {
    if eleven { return Output(messages: [ElevenAgentsCommand.audio(pcm)]) }
    if !explicit {
      let finished = boundary.endsTurn(pcm, silenceMs: silenceMs)
      var result = Output(messages: [GeminiLiveCommand.audio(pcm)], finished: finished)
      if finished { result.messages.append(GeminiLiveCommand.audioStreamEnd) }
      return result
    }
    let samples = pcm.count / 2
    guard samples > 0 else { return Output() }
    let voiced = level.isVoiced(pcm, speaking: speaking, minimum: threshold)
    var result = Output()
    if !speaking {
      prefix.append(pcm)
      // Keep 300 ms before onset, including consonants below the voice threshold.
      if prefix.count > 9600 { prefix.removeFirst(prefix.count - 9600) }
      voicedSamples = voiced ? voicedSamples + samples : 0
      guard voicedSamples >= 1200 else { return result }
      speech = prefix
      prefix = Data()
      speaking = true
      result.started = true
    } else {
      speech.append(pcm)
    }
    quietSamples = voiced ? 0 : quietSamples + samples
    if quietSamples >= max(400, silenceMs) * 16 {
      result = finish()
    } else if speech.count >= 256_000 {
      result.messages.append(GeminiLiveCommand.spokenTurn(speech, complete: false))
      speech = Data()
    }
    return result
  }

  mutating func finish() -> Output {
    defer {
      prefix = Data()
      speech = Data()
      voicedSamples = 0
      quietSamples = 0
      speaking = false
      boundary = MicrophoneTurnBoundary()
    }
    if eleven { return Output() }
    if !explicit { return Output(messages: [GeminiLiveCommand.audioStreamEnd], finished: true) }
    guard speaking else { return Output() }
    return Output(messages: [GeminiLiveCommand.spokenTurn(speech, complete: true)], finished: true)
  }
}

/// Client-to-server messages, encoded as UTF-8 JSON text frames.
enum GeminiLiveCommand {
  static func setup(_ config: GeminiLiveConfig, resumptionHandle: String?) -> String {
    var generation: [String: Any] = ["responseModalities": ["AUDIO"]]
    if !config.voiceName.isEmpty {
      if config.voiceName.hasPrefix("voice_") || config.voiceName.hasPrefix("voicekey_") {
        generation["speechConfig"] = ["voiceConfig": ["voice": config.voiceName]]
      } else {
        generation["speechConfig"] = ["voiceConfig": ["prebuiltVoiceConfig": ["voiceName": config.voiceName]]]
      }
    }
    var detection: [String: Any] = ["disabled": false, "silenceDurationMs": config.silenceDurationMs]
    switch config.vadSensitivity {
    case "high":
      detection["startOfSpeechSensitivity"] = "START_SENSITIVITY_HIGH"
      detection["endOfSpeechSensitivity"] = "END_SENSITIVITY_HIGH"
    case "low":
      detection["startOfSpeechSensitivity"] = "START_SENSITIVITY_LOW"
      detection["endOfSpeechSensitivity"] = "END_SENSITIVITY_LOW"
    default:
      break
    }
    var resumption: [String: Any] = [:]
    // The first connection must omit the handle; an empty string disables the updates.
    if let resumptionHandle, !resumptionHandle.isEmpty { resumption["handle"] = resumptionHandle }

    var setup: [String: Any] = [
      "model": config.modelResourceName,
      "generationConfig": generation,
      "inputAudioTranscription": [String: Any](),
      "outputAudioTranscription": [String: Any](),
      "realtimeInputConfig": ["automaticActivityDetection": detection],
      "sessionResumption": resumption,
    ]
    if !config.systemInstruction.isEmpty {
      setup["systemInstruction"] = ["parts": [["text": config.systemInstruction]]]
    }
    if let tools = try? config.tools(), !tools.isEmpty { setup["tools"] = tools }
    return encode(["setup": setup])
  }

  /// 16 kHz mono little-endian Int16 PCM. Built by hand: it runs 20 times a second and base64
  /// never needs escaping.
  static func audio(_ pcm: Data) -> String {
    "{\"realtimeInput\":{\"audio\":{\"mimeType\":\"audio/pcm;rate=16000\",\"data\":\"\(pcm.base64EncodedString())\"}}}"
  }

  /// Tells the server's activity detection the microphone paused, so a half-heard turn ends.
  static let audioStreamEnd = "{\"realtimeInput\":{\"audioStreamEnd\":true}}"

  static func toolResponse(id: String, name: String, resultJson: String, scheduling: String) -> String {
    var response: [String: Any] = ["id": id, "name": name, "response": responseObject(resultJson)]
    let scheduling = scheduling.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    if !scheduling.isEmpty { response["scheduling"] = scheduling }
    return encode(["toolResponse": ["functionResponses": [response]]])
  }

  static func spokenTurn(_ pcm: Data, complete: Bool) -> String {
    let parts = pcm.isEmpty ? [] : [["inlineData": ["mimeType": "audio/pcm;rate=16000", "data": pcm.base64EncodedString()]]]
    return encode(["clientContent": ["turns": [["role": "user", "parts": parts]], "turnComplete": complete] as [String: Any]])
  }

  static func clientContent(_ text: String, turnComplete: Bool) -> String {
    encode([
      "clientContent": [
        "turns": [["role": "user", "parts": [["text": text]]]],
        "turnComplete": turnComplete,
      ] as [String: Any],
    ])
  }

  /// `FunctionResponse.response` must be a JSON object.
  private static func responseObject(_ json: String) -> [String: Any] {
    guard let parsed = try? JSONSerialization.jsonObject(with: Data(json.utf8), options: [.fragmentsAllowed]) else {
      return ["result": json]
    }
    if let object = parsed as? [String: Any] { return object }
    return ["result": parsed]
  }

  static func encode(_ object: Any) -> String {
    guard JSONSerialization.isValidJSONObject(object),
      let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]),
      let text = String(data: data, encoding: .utf8)
    else { return "{}" }
    return text
  }
}

/// Server-to-client events. One frame can carry several (the last audio chunk alongside
/// `turnComplete`), so `decodeAll` returns them in causal order.
enum GeminiLiveServerEvent: Equatable {
  case setupComplete
  case interrupted
  case inputTranscription(text: String, finished: Bool)
  case outputTranscription(text: String, finished: Bool)
  case audio(Data)
  case modelText(String)
  case functionCall(id: String, name: String, argsJson: String)
  case toolCallCancellation([String])
  /// The model finished generating; audio may still be playing and `turnComplete` follows.
  case generationComplete
  case turnComplete
  case goAway(timeLeft: TimeInterval?)
  /// ElevenAgents liveness; answered with a `pong` carrying the same ID.
  case ping(eventID: Int)
  case sessionResumptionUpdate(handle: String?, resumable: Bool)
  case error(String)

  /// Text and binary frames both carry UTF-8 JSON; Gemini usually sends binary.
  static func decodeAll(_ data: Data) -> [GeminiLiveServerEvent] {
    guard let envelope = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return [] }
    var events: [GeminiLiveServerEvent] = []

    if envelope["setupComplete"] != nil { events.append(.setupComplete) }

    if let error = envelope["error"] as? [String: Any] {
      let message = (error["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      events.append(.error(message.isEmpty ? "The Gemini Live session failed." : message))
    }

    if let content = envelope["serverContent"] as? [String: Any] {
      events.append(contentsOf: decodeServerContent(content))
    }

    if let toolCall = envelope["toolCall"] as? [String: Any],
      let calls = toolCall["functionCalls"] as? [[String: Any]] {
      events.append(contentsOf: calls.compactMap(functionCall))
    }

    if let cancellation = envelope["toolCallCancellation"] as? [String: Any],
      let ids = cancellation["ids"] as? [String], !ids.isEmpty {
      events.append(.toolCallCancellation(ids))
    }

    if let goAway = envelope["goAway"] as? [String: Any] {
      events.append(.goAway(timeLeft: parseDuration(goAway["timeLeft"])))
    }

    if let update = envelope["sessionResumptionUpdate"] as? [String: Any] {
      let handle = (update["newHandle"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      events.append(.sessionResumptionUpdate(handle: handle, resumable: (update["resumable"] as? Bool) ?? false))
    }

    return events
  }

  private static func decodeServerContent(_ content: [String: Any]) -> [GeminiLiveServerEvent] {
    var events: [GeminiLiveServerEvent] = []
    if content["interrupted"] as? Bool == true { events.append(.interrupted) }
    if let input = transcription(content["inputTranscription"]) {
      events.append(.inputTranscription(text: input.text, finished: input.finished))
    }
    if let turn = content["modelTurn"] as? [String: Any], let parts = turn["parts"] as? [[String: Any]] {
      for part in parts {
        if let inline = part["inlineData"] as? [String: Any],
          let mime = inline["mimeType"] as? String, mime.hasPrefix("audio/pcm"),
          let base64 = inline["data"] as? String,
          let pcm = Data(base64Encoded: base64), !pcm.isEmpty {
          events.append(.audio(pcm))
        }
        if let text = part["text"] as? String, !text.isEmpty, part["thought"] as? Bool != true {
          events.append(.modelText(text))
        }
        if let call = part["functionCall"] as? [String: Any], let event = functionCall(call) {
          events.append(event)
        }
      }
    }
    if let output = transcription(content["outputTranscription"]) {
      events.append(.outputTranscription(text: output.text, finished: output.finished))
    }
    if content["generationComplete"] as? Bool == true { events.append(.generationComplete) }
    if content["turnComplete"] as? Bool == true { events.append(.turnComplete) }
    return events
  }

  private struct Transcription {
    let text: String
    let finished: Bool
  }

  private static func transcription(_ value: Any?) -> Transcription? {
    guard let object = value as? [String: Any] else { return nil }
    let text = object["text"] as? String ?? ""
    let finished = object["finished"] as? Bool ?? false
    guard !text.isEmpty || finished else { return nil }
    return Transcription(text: text, finished: finished)
  }

  private static func functionCall(_ call: [String: Any]) -> GeminiLiveServerEvent? {
    guard let name = call["name"] as? String, !name.isEmpty else { return nil }
    let id = (call["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "gemini-call-\(UUID().uuidString)"
    let args = call["args"] ?? [String: Any]()
    return .functionCall(id: id, name: name, argsJson: GeminiLiveCommand.encode(args))
  }

  /// Protobuf `Duration` in JSON is a string such as `"9.5s"`; some encoders send
  /// `{ seconds, nanos }`. Anything negative, non-finite or malformed is nil.
  static func parseDuration(_ value: Any?) -> TimeInterval? {
    let seconds: TimeInterval?
    if let text = value as? String {
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard trimmed.hasSuffix("s") else { return nil }
      let number = trimmed.dropLast()
      // `TimeInterval("nan")`, `"inf"` and hex forms parse, so accept plain decimals only.
      guard !number.isEmpty, number.allSatisfy({ $0.isNumber || $0 == "." || $0 == "-" }) else { return nil }
      seconds = TimeInterval(number)
    } else if let object = value as? [String: Any] {
      let whole = (object["seconds"] as? NSNumber)?.doubleValue
        ?? (object["seconds"] as? String).flatMap { TimeInterval($0) }
        ?? 0
      let nanos = (object["nanos"] as? NSNumber)?.doubleValue ?? 0
      seconds = whole + nanos / 1_000_000_000
    } else if let number = value as? NSNumber {
      seconds = number.doubleValue
    } else {
      seconds = nil
    }
    guard let seconds, seconds.isFinite, seconds >= 0 else { return nil }
    return seconds
  }
}
