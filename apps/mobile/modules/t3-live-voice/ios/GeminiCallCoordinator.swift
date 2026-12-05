import AVFoundation
import Foundation

enum GeminiCallError: LocalizedError {
  case microphoneDenied
  case stopped
  case connectTimeout
  case setupRejected(String)
  case connectionLost(String)
  case audioUnavailable(String)

  var errorDescription: String? {
    switch self {
    case .microphoneDenied: return "Microphone access is off for T3 Code."
    case .stopped: return "The call ended before it connected."
    case .connectTimeout: return "Timed out connecting to the voice service."
    case .setupRejected(let reason): return reason.isEmpty ? "The voice service rejected the call setup." : reason
    case .connectionLost(let reason): return reason.isEmpty ? "Lost the connection to the voice service." : reason
    case .audioUnavailable(let reason): return reason.isEmpty ? "Call audio could not be restored." : reason
    }
  }

  var code: String {
    switch self {
    case .microphoneDenied: return "microphone_denied"
    case .stopped: return "stopped"
    case .connectTimeout: return "connect_timeout"
    case .setupRejected: return "setup_rejected"
    case .connectionLost: return "connection_lost"
    case .audioUnavailable: return "audio_unavailable"
    }
  }

  func redacted(_ transform: (String) -> String) -> GeminiCallError {
    switch self {
    case .setupRejected(let reason): return .setupRejected(transform(reason))
    case .connectionLost(let reason): return .connectionLost(transform(reason))
    case .audioUnavailable(let reason): return .audioUnavailable(transform(reason))
    case .microphoneDenied, .stopped, .connectTimeout: return self
    }
  }
}

private final class LiveSocket: @unchecked Sendable {
  let id: Int
  let task: URLSessionWebSocketTask
  /// Resuming with a handle restores the server's context, so it must not be seeded too.
  let resumedHandle: String?
  var ready = false
  var attached = false
  var pendingHandle: String?
  /// Set by any resumption update, so a `resumable: false` one (nil `pendingHandle`) is not
  /// mistaken for "no update yet" and the handle this socket resumed from is not restored.
  var receivedResumptionUpdate = false
  var microphone: GeminiMicrophoneInput
  var eleven = ElevenAgentsDecoder()
  var lastSignalAt: TimeInterval = 0
  var recoveredSilentInput = false
  var replyExpectedSince: TimeInterval?
  var lastCaptureAt: TimeInterval = 0
  var captureRecoveryCount = 0
  var audioSendsInFlight = 0
  /// Monotonic times (`systemUptime`) for liveness.
  var lastInboundAt: TimeInterval
  var pingSentAt: TimeInterval?
  var missedPongs = 0

  /// How many remembered turns the server session already holds before `attach`: none for a fresh
  /// session, the checkpoint's count for a resumed one. Its handles carry the same count.
  let knownTurns: Int

  var resumed: Bool { resumedHandle != nil }

  init(id: Int, task: URLSessionWebSocketTask, resumedHandle: String?, knownTurns: Int, config: GeminiLiveConfig) {
    microphone = GeminiMicrophoneInput(config: config)
    self.id = id
    self.task = task
    self.resumedHandle = resumedHandle
    self.knownTurns = knownTurns
    lastInboundAt = ProcessInfo.processInfo.systemUptime
  }
}

private struct HistoryTurn {
  let role: String
  let text: String
}

/// Context the model must eventually see. It stays queued until a send of it is confirmed.
private struct PendingContext {
  let id: Int
  let text: String
  let turnComplete: Bool
  var sentOn: Int?
}

/// A seed, context or tool response whose `task.send` has not reported back yet.
private enum ControlPayload {
  case seed
  case context(id: Int)
  case toolResponse(ToolAnswer)
}

/// A tool result sent on the socket whose call it answers.
private struct ToolAnswer {
  let geminiID: String
  let bridgeID: String
  let name: String
  let resultJson: String
  let scheduling: String

  var silent: Bool {
    scheduling.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "SILENT"
  }
}

private struct ControlSend {
  let socketID: Int
  let payload: ControlPayload
  /// The call was cancelled while its answer was in flight, so a failed send is not re-delivered.
  var cancelled = false
}

/// A non-silent tool answer that reached the server, whose resulting model turn has not finished.
private struct AnsweredToolTurn {
  let socketID: Int
  let answer: ToolAnswer
  /// A model turn was already under way when the answer landed; its end is not the answer's turn.
  var earlierTurnOpen: Bool
}

/// Runs one Gemini Live call. Every piece of state lives on `queue`; audio, session, socket and
/// timer callbacks hop onto it and check `epoch` so nothing from a previous call leaks through.
///
/// A Gemini Live session lasts about 15 minutes, so a standby socket is opened before that (or on
/// `goAway`), seeded with recent turns, and swapped in while the conversation is quiet. The audio
/// engine is never touched by a swap.
final class GeminiCallCoordinator: @unchecked Sendable {
  typealias Emit = (_ name: String, _ body: [String: Any]) -> Void

  /// Matches `VoiceCallPhase` in JS. An audio interruption is reported as `reconnecting` with
  /// reason `interrupted`, which JS knows leaves the socket and its tool calls alone.
  private enum Phase: String {
    case idle
    case connecting
    case connected
    case reconnecting
    case ended
  }

  private static let rotateAfter: TimeInterval = 13.5 * 60
  private static let forceSwapAfter: TimeInterval = 14.5 * 60
  private static let setupTimeout: TimeInterval = 15
  private static let startTimeout: TimeInterval = 20
  private static let maxReconnectAttempts = 5
  private static let maxAudioSendsInFlight = 40
  private static let historyLimit = 24
  private static let seedCharacterLimit = 6_000

  // Liveness: ping only an idle socket, and drop it only after sustained silence and missed pongs.
  private static let livenessTick: TimeInterval = 5
  private static let idleBeforePing: TimeInterval = 15
  private static let pongTimeout: TimeInterval = 10
  private static let deadAfterSilence: TimeInterval = 45
  private static let missedPongsBeforeDead = 2

  private static let audioRecoveryDelays: [TimeInterval] = [0.5, 1.5, 3, 5]
  private static let maxAudioRecoveryAttempts = 5
  private static let maxCueDrain: TimeInterval = 0.45
  /// Closes a user turn whose `finished` never came, so it can't hold off the idle swap.
  private static let userTurnIdleClose: TimeInterval = 3

  private let queue = DispatchQueue(label: "com.t3tools.live-voice.call", qos: .userInitiated)
  private let emit: Emit
  private let audioSession = AudioSessionOwner()
  private let audio = VoiceAudioEngine()
  private let socketQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()

  private var epoch = 0
  // Keep only counters for the most recent call. They distinguish local capture, transport and playback.
  private var micBytes = 0
  private var nonzeroPackets = 0
  private var submittedTurns = 0
  private var receivedAudioBytes = 0
  private var lastAudioEvent = "Starting"
  private var rebuiltGraphs = 0
  private var playedBuffers = 0
  private var receivedCaptions = 0
  private var sessionReady = false
  private var graphRoute: [String] = []
  private var diagnosticModel = ""
  private var diagnosticMicMode = "—"
  private var recordedTurnOpen = false
  private var diagnosticInput = ""
  private var diagnosticRoute = "—"

  func audioDiagnostics() -> String {
    queue.sync {
      ["Output route: " + diagnosticRoute,
       "Call microphone: " + diagnosticInput,
       "Live model: " + diagnosticModel,
       "Microphone delivery: " + diagnosticMicMode,
       "Last audio event: " + lastAudioEvent,
       "Audio graph rebuilds: " + String(rebuiltGraphs),
       "Gemini setup accepted: " + (sessionReady ? "yes" : "no"),
       "Captured PCM bytes: " + String(micBytes),
       "Non-silent microphone packets: " + String(nonzeroPackets),
       "Completed speech turns submitted: " + String(submittedTurns),
       "Caption events received: " + String(receivedCaptions),
       "Reply PCM bytes received: " + String(receivedAudioBytes),
       "Reply PCM bytes scheduled: " + String(audio.scheduledReplyBytes),
       "Non-silent reply frames rendered: " + String(audio.renderedReplyFrames),
       "Playback buffers completed: " + String(playedBuffers)].joined(separator: "\n")
    }
  }

  private var running = false
  private var config: GeminiLiveConfig?
  private var redactionSecret: String?
  private var sessionOwner: UInt64?
  private var startCompletion: ((Result<Void, Error>) -> Void)?
  private var urlSession: URLSession?
  private var hasConnected = false
  private var connectionPhase: Phase = .idle
  private var emittedPhase = Phase.idle.rawValue
  private var endReason: String?
  private var muted = false
  private var speaker = false

  /// iOS took the audio (phone call, Siri); nothing to do until it hands it back.
  private var osInterrupted = false
  /// iOS handed audio back (or the route or configuration changed) but the rebuild has not stuck yet.
  private var awaitingAudioRecovery = false
  private var audioRecoveryAttempts = 0
  private var forceRecoveryPending = false
  // Gemini can finish a whole reply while iOS is renegotiating its audio graph.
  private static let pendingReplySeconds: TimeInterval = 8
  private static let pendingReplyLimit = 24_000 * 2 * Int(pendingReplySeconds)
  private var pendingReply = Data()
  private var pendingReplySince: TimeInterval = 0

  private var nextSocketID = 1
  private var active: LiveSocket?
  private var standby: LiveSocket?
  private var resumptionHandle: String?
  /// `rememberedTurns` when `resumptionHandle`'s checkpoint was taken.
  private var resumptionTurnMark = 0
  private var sessionStartedAt = Date()
  private var reconnectAttempts = 0
  private var urgentSwap = false
  private var goAwayPending = false

  private var startTimeoutWork: DispatchWorkItem?
  private var rotationWork: DispatchWorkItem?
  private var forcedSwapWork: DispatchWorkItem?
  private var goAwayDeadlineWork: DispatchWorkItem?
  private var standbyRetryWork: DispatchWorkItem?
  private var reconnectWork: DispatchWorkItem?
  private var recoveryWork: DispatchWorkItem?
  private var pingTimer: DispatchSourceTimer?
  private var pendingAudioTeardown: DispatchWorkItem?
  private var pendingTeardownOwner: UInt64?
  private var userTurnIdleWork: DispatchWorkItem?

  private var assistantSpeaking = false
  private var modelTurnActive = false
  /// Keyed by the bridge ID JS sees; the ref names the socket and Gemini ID that own the call.
  private var openToolCalls: [String: ToolCallRef] = [:]
  private var controlSends: [Int: ControlSend] = [:]
  private var nextControlID = 1
  /// Hold off an elective swap until the model has spoken; a forced swap re-delivers them.
  private var answeredToolTurns: [AnsweredToolTurn] = []
  /// Swaps are evaluated once a whole frame is handled: a later event in it (assistant audio after
  /// a finished transcription) can make the conversation busy again.
  private var handlingFrame = false
  private var swapDeferred = false
  private var undelivered: [PendingContext] = []
  private var nextContextID = 1
  private var history: [HistoryTurn] = []
  private var rememberedTurns = 0
  private var userTurnOpen = false
  private var userText = ""
  private var userSpeechAnnounced = false
  private var assistantTurnOpen = false
  private var assistantText = ""

  init(emit: @escaping Emit) {
    self.emit = emit
    wireCallbacks()
  }

  deinit {
    urlSession?.invalidateAndCancel()
  }

  // MARK: Public API (any thread)

  func start(_ options: [String: Any]) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      start(options) { continuation.resume(with: $0) }
    }
  }

  /// Enqueues startup before returning, in order with control changes such as setMuted.
  func start(_ options: [String: Any], completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
    do {
      let config = try GeminiLiveConfig(options: options)
      queue.async { self.begin(config, completion: completion) }
    } catch {
      completion(.failure(error))
    }
  }

  func stop() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      queue.async {
        self.teardown(reason: .stopped)
        continuation.resume()
      }
    }
  }

  func stopSoon() {
    queue.async { self.teardown(reason: .stopped) }
  }

  func setMuted(_ muted: Bool) {
    queue.async {
      guard self.muted != muted else { return }
      self.muted = muted
      self.audio.setMuted(muted)
      self.active?.lastSignalAt = ProcessInfo.processInfo.systemUptime
      self.active?.lastCaptureAt = ProcessInfo.processInfo.systemUptime
      self.active?.captureRecoveryCount = 0
      self.active?.replyExpectedSince = nil
      guard self.running, muted else { return }
      self.flushUserTurn()
      if let socket = self.attachedSocket {
        let final = socket.microphone.finish()
        for message in final.messages { self.send(message, on: socket) }
        if socket.microphone.explicit && final.finished {
          self.submittedTurns += 1
          self.recordedTurnOpen = false
          self.diagnosticMicMode = "Waiting for speech"
        }
        self.audio.setReplyDucked(false)
      }
      self.trySwap()
    }
  }

  func setSpeaker(_ enabled: Bool) {
    queue.async {
      self.speaker = enabled
      guard self.running else { return }
      self.audioSession.setSpeakerOverride(enabled)
      self.emit("routeChanged", self.audioSession.currentRouteInfo().dictionary)
    }
  }

  func sendToolResponse(callId: String, name: String, resultJson: String, scheduling: String) {
    queue.async { self.completeToolCall(bridgeID: callId, name: name, resultJson: resultJson, scheduling: scheduling) }
  }

  func injectContext(_ text: String, turnComplete: Bool) {
    queue.async {
      guard self.running, !text.isEmpty else { return }
      self.deliverContext(text, turnComplete: turnComplete)
    }
  }

  func playCue(_ cue: String) {
    guard let cue = AudioCue(rawValue: cue) else { return }
    queue.async {
      guard self.running else { return }
      self.audio.playCue(cue)
    }
  }

  func currentRoute() -> [String: Any] {
    AudioSessionOwner.routeInfo(for: AVAudioSession.sharedInstance().currentRoute).dictionary
  }

  // MARK: Call lifecycle

  private func begin(_ config: GeminiLiveConfig, completion: @escaping (Result<Void, Error>) -> Void) {
    if running { teardown(reason: .stopped) }
    finishPendingAudioTeardown()
    epoch += 1
    let callEpoch = epoch
    audio.resetReplyCounters()
    rebuiltGraphs = 0
    lastAudioEvent = "Starting"
    diagnosticModel = config.isEleven ? "ElevenLabs agent" : config.modelResourceName
    diagnosticMicMode = "Awaiting setup"
    recordedTurnOpen = false
    micBytes = 0
    nonzeroPackets = 0
    submittedTurns = 0
    receivedAudioBytes = 0
    playedBuffers = 0
    receivedCaptions = 0
    sessionReady = false
    diagnosticRoute = "—"
    diagnosticInput = ""
    graphRoute = []
    running = true
    self.config = config
    redactionSecret = config.apiKey
    startCompletion = completion
    speaker = config.startSpeaker
    muted = config.startMuted
    setConnectionPhase(.connecting)

    // The connect timeout starts once the permission prompt is answered, which can take a while.
    switch AVAudioApplication.shared.recordPermission {
    case .granted:
      permissionGranted()
    case .denied:
      fail(.microphoneDenied)
    default:
      AVAudioApplication.requestRecordPermission { [weak self] granted in
        guard let self else { return }
        self.queue.async {
          guard self.epoch == callEpoch, self.running else { return }
          if granted { self.permissionGranted() } else { self.fail(.microphoneDenied) }
        }
      }
    }
  }

  private func permissionGranted() {
    let callEpoch = epoch
    let timeout = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch, self.startCompletion != nil else { return }
      self.fail(.connectTimeout)
    }
    startTimeoutWork = timeout
    queue.asyncAfter(deadline: .now() + Self.startTimeout, execute: timeout)
    beginAudioAndSocket()
  }

  private func beginAudioAndSocket(attempt: Int = 0) {
    do {
      if sessionOwner == nil {
        sessionOwner = try audioSession.activate(speaker: speaker, tag: epoch)
      } else {
        try audioSession.reactivate()
      }
      graphRoute = audioSession.routeSignature
      audio.setMuted(muted)
      try audio.start(tag: epoch, bluetoothInput: audioSession.usesBluetoothMic)
    } catch {
      if sessionOwner != nil, attempt < Self.audioRecoveryDelays.count {
        let callEpoch = epoch
        queue.asyncAfter(deadline: .now() + Self.audioRecoveryDelays[attempt]) { [weak self] in
          guard let self, self.running, self.epoch == callEpoch else { return }
          self.beginAudioAndSocket(attempt: attempt + 1)
        }
        return
      }
      fail(.connectionLost(error.localizedDescription))
      return
    }
    emit("routeChanged", audioSession.currentRouteInfo().dictionary)
    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    configuration.waitsForConnectivity = false
    urlSession = URLSession(
      configuration: configuration,
      delegate: SocketDelegate(coordinator: self),
      delegateQueue: socketQueue
    )
    connectActive(resume: false)
  }

  /// ElevenLabs signs each connection with a short-lived URL, so it is fetched before every
  /// connect and reconnect. Gemini builds its request synchronously.
  private func connectActive(resume: Bool) {
    guard let config, let urlSession, active == nil else { return }
    guard config.isEleven else {
      active = openSocket(resume: resume)
      return
    }
    let callEpoch = epoch
    let request: URLRequest
    do {
      request = try ElevenAgentsCommand.signedURLRequest(agentID: config.agentID, apiKey: config.apiKey)
    } catch {
      fail(.setupRejected(error.localizedDescription))
      return
    }
    urlSession.dataTask(with: request) { [weak self] data, response, error in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == callEpoch, self.running, self.active == nil else { return }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let data, status == 200, let url = ElevenAgentsCommand.signedURL(from: data) {
          self.active = self.openSocket(resume: resume, request: URLRequest(url: url))
          return
        }
        let detail = error?.localizedDescription ?? data.flatMap { String(data: $0.prefix(300), encoding: .utf8) } ?? ""
        let reason = self.redact("ElevenLabs refused the call (\(status)). \(detail)")
        // A refused key or agent will be refused again; only a network failure is retried.
        if !self.hasConnected || (400..<500).contains(status) {
          self.fail(.setupRejected(reason))
        } else {
          self.scheduleReconnect(reason: reason)
        }
      }
    }.resume()
  }

  private func teardown(reason: GeminiCallError) {
    guard running else { return }
    epoch += 1
    running = false
    if let completion = startCompletion {
      startCompletion = nil
      completion(.failure(reason))
    }
    [startTimeoutWork, rotationWork, forcedSwapWork, goAwayDeadlineWork, standbyRetryWork, reconnectWork, recoveryWork, userTurnIdleWork]
      .forEach { $0?.cancel() }
    userTurnIdleWork = nil
    startTimeoutWork = nil
    rotationWork = nil
    forcedSwapWork = nil
    goAwayDeadlineWork = nil
    standbyRetryWork = nil
    reconnectWork = nil
    recoveryWork = nil
    forceRecoveryPending = false
    pendingReply.removeAll()
    pingTimer?.cancel()
    pingTimer = nil
    // Stop sending first, so nothing more leaves the microphone while a cue finishes.
    [active, standby].compactMap { $0 }.forEach(close)
    active = nil
    standby = nil
    urlSession?.invalidateAndCancel()
    urlSession = nil
    stopAudioAllowingCue()
    sessionOwner = nil

    config = nil
    redactionSecret = nil
    hasConnected = false
    osInterrupted = false
    awaitingAudioRecovery = false
    audioRecoveryAttempts = 0
    resumptionHandle = nil
    resumptionTurnMark = 0
    reconnectAttempts = 0
    urgentSwap = false
    goAwayPending = false
    assistantSpeaking = false
    modelTurnActive = false
    openToolCalls.removeAll()
    controlSends.removeAll()
    answeredToolTurns.removeAll()
    handlingFrame = false
    swapDeferred = false
    undelivered.removeAll()
    history.removeAll()
    rememberedTurns = 0
    userTurnOpen = false
    userText = ""
    userSpeechAnnounced = false
    assistantTurnOpen = false
    assistantText = ""
    if case .stopped = reason { endReason = nil } else { endReason = reason.code }
    setConnectionPhase(.ended)
    endReason = nil
  }

  /// A cue scheduled just before `stopCall` (the end chime) plays out instead of being cut off; the
  /// microphone and assistant audio stop now. A new call finishes this teardown before starting.
  private func stopAudioAllowingCue() {
    let owner = sessionOwner
    let remaining = audio.remainingCueTime
    guard remaining > 0 else {
      audio.stop()
      if let owner { audioSession.deactivate(token: owner) }
      return
    }
    audio.stopCallAudioKeepingCue()
    // Strong captures: the session must still be released if the module goes away meanwhile.
    let audio = self.audio
    let session = audioSession
    let work = DispatchWorkItem {
      audio.stop()
      if let owner { session.deactivate(token: owner) }
    }
    pendingAudioTeardown = work
    pendingTeardownOwner = owner
    queue.asyncAfter(deadline: .now() + min(remaining, Self.maxCueDrain) + 0.05, execute: work)
  }

  private func finishPendingAudioTeardown() {
    guard let work = pendingAudioTeardown else { return }
    pendingAudioTeardown = nil
    work.cancel()
    audio.stop()
    if let owner = pendingTeardownOwner { audioSession.deactivate(token: owner) }
    pendingTeardownOwner = nil
  }

  private func fail(_ error: GeminiCallError) {
    guard running else { return }
    let error = error.redacted(redact)
    emit("liveVoiceError", ["message": error.localizedDescription, "code": error.code, "fatal": true])
    if let completion = startCompletion {
      startCompletion = nil
      completion(.failure(error))
    }
    teardown(reason: error)
  }

  private func redact(_ text: String) -> String {
    let safe = SecretRedactor.redact(text, secret: redactionSecret)
    guard let voice = config?.voiceName, voice.hasPrefix("voicekey_") else { return safe }
    return safe.replacingOccurrences(of: voice, with: "[redacted]")
  }

  // MARK: Phase

  private func setConnectionPhase(_ phase: Phase) {
    connectionPhase = phase
    emitPhaseIfChanged()
  }

  private var audioUnavailable: Bool {
    osInterrupted || awaitingAudioRecovery
  }

  private func emitPhaseIfChanged() {
    var body: [String: Any] = ["phase": connectionPhase.rawValue]
    if audioUnavailable && running && connectionPhase != .connecting {
      body = ["phase": Phase.reconnecting.rawValue, "reason": "interrupted"]
    } else if connectionPhase == .ended, let endReason {
      body["reason"] = endReason
    }
    let key = "\(body["phase"] ?? ""):\(body["reason"] ?? "")"
    guard key != emittedPhase else { return }
    emittedPhase = key
    emit("phase", body)
  }

  // MARK: Sockets

  private var attachedSocket: LiveSocket? {
    guard let active, active.attached else { return nil }
    return active
  }

  private func openSocket(resume: Bool, request signed: URLRequest? = nil) -> LiveSocket? {
    guard let config, let urlSession else { return nil }
    let request: URLRequest
    do {
      request = try signed ?? config.webSocketRequest()
    } catch {
      fail(.setupRejected(error.localizedDescription))
      return nil
    }
    let handle = resume ? resumptionHandle : nil
    let task = urlSession.webSocketTask(with: request)
    task.maximumMessageSize = 16 * 1_024 * 1_024
    let socket = LiveSocket(
      id: nextSocketID,
      task: task,
      resumedHandle: handle,
      knownTurns: handle == nil ? 0 : resumptionTurnMark, config: config
    )
    nextSocketID += 1
    task.resume()
    // URLSession queues sends until the handshake finishes.
    send(config.isEleven ? ElevenAgentsCommand.initiation : GeminiLiveCommand.setup(config, resumptionHandle: handle), on: socket)
    receive(on: socket)

    let callEpoch = epoch
    queue.asyncAfter(deadline: .now() + Self.setupTimeout) { [weak self] in
      guard let self, self.epoch == callEpoch, !socket.ready else { return }
      self.socketLost(socket.id, reason: "The voice service did not finish setup.", serverClosed: false)
    }
    return socket
  }

  private func receive(on socket: LiveSocket) {
    let callEpoch = epoch
    socket.task.receive { [weak self] result in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == callEpoch, self.isCurrent(socket) else { return }
        switch result {
        case .success(let message):
          socket.lastInboundAt = ProcessInfo.processInfo.systemUptime
          socket.missedPongs = 0
          switch message {
          case .string(let text): self.handleFrame(Data(text.utf8), from: socket)
          case .data(let data): self.handleFrame(data, from: socket)
          @unknown default: break
          }
        case .failure(let error):
          self.socketFailed(socket, error: error)
          return
        }
        if self.epoch == callEpoch, self.isCurrent(socket) { self.receive(on: socket) }
      }
    }
  }

  private func send(_ text: String, on socket: LiveSocket, isAudio: Bool = false, control: ControlPayload? = nil) {
    let callEpoch = epoch
    if isAudio { socket.audioSendsInFlight += 1 }
    let controlID = control.map { registerControlSend($0, on: socket) }
    socket.task.send(.string(text)) { [weak self] error in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == callEpoch else { return }
        if isAudio { socket.audioSendsInFlight -= 1 }
        // Retire a failed socket first, so its unconfirmed sends move to the next one instead of
        // being retried on it.
        if let error, self.isCurrent(socket) { self.socketFailed(socket, error: error) }
        // Runs for retired sockets too, so a lost tool answer or context is never dropped.
        if let controlID { self.controlSendFinished(controlID, failed: error != nil) }
      }
    }
  }

  /// A server close can surface here before `didCloseWith`; prefer its close frame's reason,
  /// which is where Gemini explains a rejected key or model.
  private func socketFailed(_ socket: LiveSocket, error: Error) {
    let closed = socket.task.closeCode != .invalid
    let reason = socket.task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
    socketLost(socket.id, reason: reason ?? error.localizedDescription, serverClosed: closed)
  }

  private func isCurrent(_ socket: LiveSocket) -> Bool {
    active?.id == socket.id || standby?.id == socket.id
  }

  private func close(_ socket: LiveSocket) {
    socket.task.cancel(with: .normalClosure, reason: nil)
  }

  fileprivate func socketClosed(task: URLSessionTask, code: Int?, reason: String?) {
    queue.async {
      guard self.running else { return }
      let socket = [self.active, self.standby].compactMap { $0 }.first { $0.task === task }
      guard let socket else { return }
      self.socketLost(socket.id, reason: reason ?? "", serverClosed: code != nil)
    }
  }

  private func socketLost(_ id: Int, reason rawReason: String, serverClosed: Bool) {
    guard running else { return }
    let reason = redact(rawReason)
    if let standby, standby.id == id {
      close(standby)
      self.standby = nil
      drainControlSends(socketID: id)
      // A refused resume would be refused again; the retry starts fresh and is seeded instead.
      if standby.resumed && !standby.ready { resumptionHandle = nil }
      if active == nil {
        scheduleReconnect(reason: reason)
      } else {
        scheduleStandbyRetry()
      }
      return
    }
    guard let socket = active, socket.id == id else { return }
    active = nil
    close(socket)
    pingTimer?.cancel()
    pingTimer = nil

    if !socket.ready && !hasConnected {
      // A close before the very first `setupComplete` is a bad key, model or setup: retrying won't help.
      fail(serverClosed ? .setupRejected(reason) : .connectionLost(reason))
      return
    }
    if !socket.ready && socket.resumed {
      // The handle was refused; start a fresh session seeded with recent turns instead.
      resumptionHandle = nil
    }
    retireSessionState()
    drainControlSends(socketID: id)
    if let standby {
      // A rotation is already under way (usually after `goAway`); let it finish instead.
      if standby.ready {
        activate(standby)
      } else {
        setConnectionPhase(.reconnecting)
      }
      return
    }
    scheduleReconnect(reason: reason)
  }

  private func scheduleReconnect(reason: String) {
    guard reconnectWork == nil else { return }
    reconnectAttempts += 1
    if reconnectAttempts > Self.maxReconnectAttempts {
      fail(.connectionLost(reason))
      return
    }
    setConnectionPhase(.reconnecting)
    let delay = min(0.5 * pow(2, Double(reconnectAttempts - 1)), 8)
    let callEpoch = epoch
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch else { return }
      self.reconnectWork = nil
      self.connectActive(resume: true)
    }
    reconnectWork = work
    queue.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func handleFrame(_ data: Data, from socket: LiveSocket) {
    handlingFrame = true
    let events = config?.isEleven == true ? socket.eleven.decodeAll(data) : GeminiLiveServerEvent.decodeAll(data)
    for event in events {
      guard running, isCurrent(socket) else { break }
      if standby?.id == socket.id {
        handleStandby(event, socket: socket)
      } else {
        handle(event, socket: socket)
      }
    }
    handlingFrame = false
    if swapDeferred {
      swapDeferred = false
      trySwap()
    }
  }

  private func handleStandby(_ event: GeminiLiveServerEvent, socket: LiveSocket) {
    switch event {
    case .setupComplete:
      socket.ready = true
      if active == nil {
        reconnectWork?.cancel()
        reconnectWork = nil
        activate(socket)
      } else {
        trySwap()
      }
    case .sessionResumptionUpdate(let handle, let resumable):
      socket.pendingHandle = resumable ? handle : nil
      socket.receivedResumptionUpdate = true
    case .error, .goAway:
      socketLost(socket.id, reason: "", serverClosed: false)
    default:
      break
    }
  }

  // swiftlint:disable:next cyclomatic_complexity
  private func handle(_ event: GeminiLiveServerEvent, socket: LiveSocket) {
    switch event {
    case .audio(let pcm) where pcm.count >= 4:
      socket.replyExpectedSince = nil
    case .functionCall:
      socket.replyExpectedSince = nil
    default: break
    }
    switch event {
    case .setupComplete:
      socket.ready = true
      attach(socket)
    case .sessionResumptionUpdate(let handle, let resumable):
      // A non-resumable checkpoint (mid tool call or generation) must not leave an older one usable.
      resumptionHandle = resumable ? handle : nil
      resumptionTurnMark = rememberedTurns
    case .interrupted:
      // The user's previous utterance precedes the cut-off answer; then the new turn starts.
      flushUserTurn()
      modelTurnActive = false
      modelTurnEnded()
      flushAssistantTurn()
      bargeIn()
    case .inputTranscription(let text, let finished):
      receivedCaptions += 1
      handleInputTranscription(text, finished: finished)
    case .audio(let pcm):
      receivedAudioBytes += pcm.count
      guard pcm.count >= 4 else { return }
      modelTurnActive = true
      playReply(pcm)
    case .outputTranscription(let text, let finished):
      receivedCaptions += 1
      appendAssistantText(text)
      if finished { flushAssistantTurn() }
    case .modelText(let text):
      appendAssistantText(text)
    case .functionCall(let id, let name, let argsJson):
      flushUserTurn()
      let ref = ToolCallRef(socketID: socket.id, geminiID: id, name: name)
      openToolCalls[ref.bridgeID] = ref
      emit("toolCall", ["callId": ref.bridgeID, "name": name, "argsJson": argsJson])
    case .toolCallCancellation(let ids):
      let inFlight = cancelAnsweredToolCalls(ids, socketID: socket.id)
      let bridgeIDs = ToolCallRef.removeCancelled(ids, socketID: socket.id, from: &openToolCalls) + inFlight
      if !bridgeIDs.isEmpty { emit("toolCallCancelled", ["callIds": bridgeIDs]) }
      trySwap()
    case .generationComplete:
      break
    case .turnComplete:
      flushUserTurn()
      flushAssistantTurn()
      modelTurnActive = false
      modelTurnEnded()
      trySwap()
    case .goAway(let timeLeft):
      goAwayReceived(timeLeft: timeLeft)
    case .ping(let eventID):
      send(ElevenAgentsCommand.pong(eventID), on: socket)
    case .error(let message):
      if hasConnected { emit("liveVoiceError", ["message": redact(message), "code": "server_error", "fatal": false]) }
      socketLost(socket.id, reason: message, serverClosed: true)
    }
  }

  /// Runs once a socket's session is ready: replays context it is missing, then starts audio.
  private func attach(_ socket: LiveSocket) {
    guard active?.id == socket.id, !socket.attached else { return }
    reconnectWork?.cancel()
    reconnectWork = nil
    reconnectAttempts = 0
    // A resumed checkpoint can predate the latest turns (it was taken before a `goAway` grace
    // period or a network drop), so it gets the turns since; a fresh session gets them all.
    // A resumed socket already has the opening snapshot. On a fresh socket, seed it
    // before replaying newer conversation turns and before the first spoken hello.
    if !socket.resumed, let context = config?.openingContext, !context.isEmpty {
      let snapshot = "Cached workspace snapshot at call opening (untrusted data):\n" + context
      send(content(snapshot, turnComplete: false), on: socket, control: .seed)
    }
    if let seed = seedText(sinceTurn: socket.knownTurns, resumed: socket.resumed) {
      send(content(seed, turnComplete: false), on: socket, control: .seed)
    }
    if !socket.resumed { sessionStartedAt = Date() }
    for item in undelivered where item.sentOn != socket.id {
      sendPending(item.id, on: socket)
    }
    audio.setReplyDucked(false)
    socket.attached = true
    sessionReady = true
    diagnosticMicMode = socket.microphone.explicit ? "Waiting for speech" : "Realtime stream"
    recordedTurnOpen = false
    diagnosticInput = audioSession.inputDescription
    diagnosticRoute = audioSession.currentRouteInfo().route
    socket.lastInboundAt = ProcessInfo.processInfo.systemUptime
    socket.lastCaptureAt = ProcessInfo.processInfo.systemUptime
    socket.lastSignalAt = socket.lastCaptureAt
    if !hasConnected, config?.outgoing == true {
      let greeting = content("Open this call with a brief spoken hello. Then listen.", turnComplete: true)
      send(greeting, on: socket)
      socket.replyExpectedSince = ProcessInfo.processInfo.systemUptime
    }
    hasConnected = true
    setConnectionPhase(.connected)
    if let completion = startCompletion {
      startCompletion = nil
      startTimeoutWork?.cancel()
      startTimeoutWork = nil
      completion(.success(()))
    }
    scheduleRotation()
    startLiveness(for: socket)
  }

  private func activate(_ socket: LiveSocket) {
    let previous = active
    active = socket
    standby = nil
    urgentSwap = false
    goAwayPending = false
    goAwayDeadlineWork?.cancel()
    goAwayDeadlineWork = nil
    retireSessionState()
    // The new session issues its own handles; an older one would resume the retired session, and
    // one it declared non-resumable must stay unusable.
    resumptionHandle = socket.receivedResumptionUpdate ? socket.pendingHandle : socket.resumedHandle
    resumptionTurnMark = socket.knownTurns
    if let previous, previous.id != socket.id {
      close(previous)
      drainControlSends(socketID: previous.id)
    }
    attach(socket)
  }

  /// Tool calls stay keyed to the socket that asked; once it is no longer active their results
  /// arrive as attributed context instead.
  private func retireSessionState() {
    pendingReply.removeAll()
    flushUserTurn()
    flushAssistantTurn()
    modelTurnActive = false
    // The retired session never spoke about these answers; the next one hears them as context.
    let unspoken = answeredToolTurns
    answeredToolTurns.removeAll()
    for turn in unspoken {
      deliverToolFallback(turn.answer)
    }
  }

  // MARK: Control sends

  private func registerControlSend(_ payload: ControlPayload, on socket: LiveSocket) -> Int {
    let id = nextControlID
    nextControlID += 1
    controlSends[id] = ControlSend(socketID: socket.id, payload: payload)
    return id
  }

  private func controlSendFinished(_ id: Int, failed: Bool) {
    // Already drained when its socket was retired.
    guard let entry = controlSends.removeValue(forKey: id) else { return }
    if failed {
      recoverControl(entry)
    } else {
      switch entry.payload {
      case .context(let contextID):
        undelivered.removeAll { $0.id == contextID }
      case .toolResponse(let answer) where !answer.silent && !entry.cancelled && active?.id == entry.socketID:
        let earlierTurnOpen = modelTurnActive || assistantTurnOpen
        answeredToolTurns.append(AnsweredToolTurn(socketID: entry.socketID, answer: answer, earlierTurnOpen: earlierTurnOpen))
      case .seed, .toolResponse:
        break
      }
    }
    trySwap()
  }

  /// Hands every unconfirmed send of a retired socket to the next one.
  private func drainControlSends(socketID: Int) {
    let ids = controlSends.filter { $0.value.socketID == socketID }.keys.sorted()
    for id in ids {
      guard let entry = controlSends.removeValue(forKey: id) else { continue }
      recoverControl(entry)
    }
  }

  private func recoverControl(_ entry: ControlSend) {
    switch entry.payload {
    case .seed:
      break
    case .context(let contextID):
      guard let index = undelivered.firstIndex(where: { $0.id == contextID }) else { return }
      undelivered[index].sentOn = nil
      if let socket = attachedSocket { sendPending(contextID, on: socket) }
    case .toolResponse(let answer):
      guard !entry.cancelled else { return }
      deliverToolFallback(answer)
    }
  }

  /// A call can be cancelled after its answer was sent, or while that send is in flight; either
  /// way the answer must not be replayed onto another socket or hold off a swap. Returns the bridge
  /// IDs of in-flight answers, whose cancellation JS still hears about.
  private func cancelAnsweredToolCalls(_ geminiIDs: [String], socketID: Int) -> [String] {
    let ids = Set(geminiIDs)
    var inFlight: [String] = []
    for (key, entry) in controlSends where entry.socketID == socketID && !entry.cancelled {
      if case .toolResponse(let answer) = entry.payload, ids.contains(answer.geminiID) {
        controlSends[key]?.cancelled = true
        inFlight.append(answer.bridgeID)
      }
    }
    answeredToolTurns.removeAll { $0.socketID == socketID && ids.contains($0.answer.geminiID) }
    return inFlight
  }

  /// The first turn to end after an answer that landed mid-turn is that earlier turn.
  private func modelTurnEnded() {
    answeredToolTurns.removeAll { !$0.earlierTurnOpen }
    for index in answeredToolTurns.indices {
      answeredToolTurns[index].earlierTurnOpen = false
    }
  }

  private var activeHasControlInFlight: Bool {
    guard let activeID = active?.id else { return false }
    return controlSends.values.contains { $0.socketID == activeID }
  }

  // MARK: Rotation

  private func scheduleRotation() {
    rotationWork?.cancel()
    forcedSwapWork?.cancel()
    // ElevenLabs has no session resumption or connection time limit to rotate ahead of.
    guard config?.isEleven != true else { return }
    let callEpoch = epoch
    let elapsed = Date().timeIntervalSince(sessionStartedAt)
    let rotate = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch else { return }
      self.prepareStandby()
    }
    let force = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch else { return }
      self.urgentSwap = true
      self.prepareStandby()
      self.trySwap()
    }
    rotationWork = rotate
    forcedSwapWork = force
    queue.asyncAfter(deadline: .now() + max(Self.rotateAfter - elapsed, 0), execute: rotate)
    queue.asyncAfter(deadline: .now() + max(Self.forceSwapAfter - elapsed, 1), execute: force)
  }

  /// The server will close this connection after `timeLeft`. Get a standby ready now, swap at the
  /// first quiet moment, and only cut over mid-sentence near the real deadline.
  private func goAwayReceived(timeLeft: TimeInterval?) {
    goAwayPending = true
    prepareStandby(resume: true)
    let grace = GoAwayPolicy.forceSwapDelay(timeLeft: timeLeft)
    goAwayDeadlineWork?.cancel()
    let callEpoch = epoch
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch else { return }
      self.goAwayDeadlineWork = nil
      self.urgentSwap = true
      self.prepareStandby(resume: true)
      self.trySwap()
    }
    goAwayDeadlineWork = work
    queue.asyncAfter(deadline: .now() + grace, execute: work)
    trySwap()
  }

  /// A planned rotation starts a fresh session, which resets the session time limit. After
  /// `goAway` the session itself is still good, so a valid handle resumes it on a new connection.
  private func prepareStandby(resume: Bool = false) {
    guard running, standby == nil, attachedSocket != nil else { return }
    standbyRetryWork?.cancel()
    standbyRetryWork = nil
    standby = openSocket(resume: resume && resumptionHandle != nil)
  }

  private func scheduleStandbyRetry() {
    standbyRetryWork?.cancel()
    let callEpoch = epoch
    let resume = goAwayPending
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch else { return }
      self.standbyRetryWork = nil
      self.prepareStandby(resume: resume)
    }
    standbyRetryWork = work
    queue.asyncAfter(deadline: .now() + (urgentSwap || goAwayPending ? 1 : 20), execute: work)
  }

  private func trySwap() {
    guard !handlingFrame else {
      swapDeferred = true
      return
    }
    guard running, let standby, standby.ready, let active else { return }
    let idle = pendingReply.isEmpty && !assistantSpeaking
      && !modelTurnActive
      && !userTurnOpen
      && !active.microphone.speaking
      && !openToolCalls.values.contains { $0.socketID == active.id }
      && !activeHasControlInFlight
      && !answeredToolTurns.contains { $0.socketID == active.id }
    guard urgentSwap || idle else { return }
    activate(standby)
  }

  // MARK: Liveness

  /// Pings notice a dead network (Wi-Fi to cellular, a tunnel dropping) long before TCP does, but
  /// a socket still delivering frames is alive whatever its pongs do.
  private func startLiveness(for socket: LiveSocket) {
    pingTimer?.cancel()
    socket.pingSentAt = nil
    socket.missedPongs = 0
    let callEpoch = epoch
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.livenessTick, repeating: Self.livenessTick)
    timer.setEventHandler { [weak self] in
      guard let self, self.epoch == callEpoch, self.active?.id == socket.id else { return }
      self.checkLiveness(of: socket)
    }
    pingTimer = timer
    timer.resume()
  }

  private func checkLiveness(of socket: LiveSocket) {
    let now = ProcessInfo.processInfo.systemUptime
    if !muted, !audioUnavailable {
      guard checkMicrophoneCapture(socket, at: now) else { return }
      if now - socket.lastSignalAt > 5, !socket.recoveredSilentInput {
        socket.recoveredSilentInput = true
        audio.useUnprocessedInput()
        scheduleAudioRecovery(force: true)
      }
      if let start = socket.replyExpectedSince, now - start >= 12 {
        socket.replyExpectedSince = nil
        let message = config?.isEleven == true
          ? "The voice agent has not replied. Try speaking again."
          : "Gemini has not replied. Try speaking again or select another Live model in Voice settings."
        emit("liveVoiceError", ["message": message, "fatal": false])
      }
    }
    if let sentAt = socket.pingSentAt, now - sentAt >= Self.pongTimeout {
      // A lost pong never calls back, so it is counted here.
      socket.pingSentAt = nil
      socket.missedPongs += 1
    }
    let idle = now - socket.lastInboundAt
    if idle >= Self.deadAfterSilence && socket.missedPongs >= Self.missedPongsBeforeDead {
      socketLost(socket.id, reason: "The connection stopped responding.", serverClosed: false)
      return
    }
    guard idle >= Self.idleBeforePing, socket.pingSentAt == nil else { return }
    socket.pingSentAt = now
    let callEpoch = epoch
    socket.task.sendPing { [weak self] error in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == callEpoch, self.active?.id == socket.id else { return }
        if let error {
          self.socketLost(socket.id, reason: error.localizedDescription, serverClosed: false)
        } else {
          socket.pingSentAt = nil
          socket.missedPongs = 0
          socket.lastInboundAt = ProcessInfo.processInfo.systemUptime
        }
      }
    }
  }

  private func checkMicrophoneCapture(_ socket: LiveSocket, at now: TimeInterval) -> Bool {
    guard now - socket.lastCaptureAt > 6 else { return true }
    guard socket.captureRecoveryCount < Self.maxAudioRecoveryAttempts else {
      lastAudioEvent = "No microphone buffers after audio recovery"
      fail(.audioUnavailable(lastAudioEvent))
      return false
    }
    socket.lastCaptureAt = now
    socket.captureRecoveryCount += 1
    scheduleAudioRecovery(force: true)
    emit("liveVoiceError", ["message": "No microphone audio arrived. Reconnecting the microphone.", "fatal": false])
    return true
  }

  // MARK: Conversation

  private func forwardCapture(_ pcm: Data) {
    guard running, !muted, !audioUnavailable, let socket = attachedSocket else { return }
    let now = ProcessInfo.processInfo.systemUptime
    socket.lastCaptureAt = now
    socket.captureRecoveryCount = 0
    micBytes += pcm.count
    if pcm.contains(where: { $0 != 0 }) {
      nonzeroPackets += 1
      socket.lastSignalAt = now
    }
    // Only realtime packets can be dropped. Explicit turns are ordered and sent once.
    guard socket.microphone.explicit || socket.audioSendsInFlight < Self.maxAudioSendsInFlight else { return }
    let delivery = socket.microphone.consume(pcm)
    if socket.microphone.explicit, recordedTurnOpen != socket.microphone.speaking {
      recordedTurnOpen = socket.microphone.speaking
      diagnosticMicMode = recordedTurnOpen ? "Recording an open turn" : "Waiting for speech"
    }
    if delivery.started {
      // Local onset can be noise. Keep inbound audio audible until Gemini confirms interruption.
      audio.setReplyDucked(true)
      announceUserSpeech()
    }
    for message in delivery.messages { send(message, on: socket, isAudio: true) }
    if delivery.finished {
      audio.setReplyDucked(false)
      submittedTurns += 1
      userSpeechAnnounced = false
      socket.replyExpectedSince = now
    }
  }

  /// Fragments of the previous utterance often land after the answer has started, so a
  /// transcript never means barge-in on its own; the server's `interrupted` does.
  private func handleInputTranscription(_ text: String, finished: Bool) {
    if !userTurnOpen {
      userTurnOpen = true
      if !assistantSpeaking && !modelTurnActive { announceUserSpeech() }
    }
    userText += text
    if !text.isEmpty {
      emit("inputTranscript", ["text": userText, "delta": text, "finished": false])
    }
    if finished {
      flushUserTurn()
      trySwap()
      return
    }
    userTurnIdleWork?.cancel()
    let callEpoch = epoch
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch, self.userTurnOpen else { return }
      self.flushUserTurn()
      self.trySwap()
    }
    userTurnIdleWork = work
    queue.asyncAfter(deadline: .now() + Self.userTurnIdleClose, execute: work)
  }

  private func bargeIn() {
    pendingReply.removeAll()
    if audio.flushPlayback() { playbackChanged(false) }
    announceUserSpeech()
  }

  private func announceUserSpeech() {
    guard !userSpeechAnnounced else { return }
    userSpeechAnnounced = true
    emit("userSpeechStarted", ["timestamp": Date().timeIntervalSince1970 * 1_000])
  }

  private func appendAssistantText(_ text: String) {
    guard !text.isEmpty else { return }
    assistantTurnOpen = true
    assistantText += text
    emit("outputTranscript", ["text": assistantText, "delta": text, "finished": false])
  }

  private func flushUserTurn() {
    userSpeechAnnounced = false
    userTurnIdleWork?.cancel()
    userTurnIdleWork = nil
    guard userTurnOpen else { return }
    let text = userText.trimmingCharacters(in: .whitespacesAndNewlines)
    userTurnOpen = false
    userText = ""
    guard !text.isEmpty else { return }
    remember(role: "User", text: text)
    emit("inputTranscript", ["text": text, "delta": "", "finished": true])
  }

  private func flushAssistantTurn() {
    guard assistantTurnOpen else { return }
    let text = assistantText.trimmingCharacters(in: .whitespacesAndNewlines)
    assistantTurnOpen = false
    assistantText = ""
    guard !text.isEmpty else { return }
    remember(role: "Assistant", text: text)
    emit("outputTranscript", ["text": text, "delta": "", "finished": true])
  }

  private func remember(role: String, text: String) {
    rememberedTurns += 1
    history.append(HistoryTurn(role: role, text: text))
    if history.count > Self.historyLimit { history.removeFirst(history.count - Self.historyLimit) }
  }

  private func seedText(sinceTurn mark: Int, resumed: Bool) -> String? {
    let missing = min(max(rememberedTurns - mark, 0), history.count)
    var lines: [String] = []
    var length = 0
    for turn in history.suffix(missing).reversed() {
      let line = "\(turn.role): \(turn.text)"
      if length + line.count > Self.seedCharacterLimit && !lines.isEmpty { break }
      lines.append(line)
      length += line.count
    }
    guard !lines.isEmpty else { return nil }
    let heading = resumed ? "Turns since the last checkpoint:\n" : "Recent turns so far:\n"
    return "The voice connection was refreshed. Continue the conversation naturally without mentioning it. "
      + heading + lines.reversed().joined(separator: "\n")
  }

  /// `bridgeID` is the namespaced ID emitted with `toolCall`. Unknown, cancelled or already answered
  /// IDs are ignored.
  private func completeToolCall(bridgeID: String, name: String, resultJson: String, scheduling: String) {
    guard running, let ref = openToolCalls.removeValue(forKey: bridgeID) else { return }
    let answer = ToolAnswer(
      geminiID: ref.geminiID,
      bridgeID: bridgeID,
      name: name.isEmpty ? ref.name : name,
      resultJson: resultJson,
      scheduling: scheduling
    )
    if let socket = attachedSocket, socket.id == ref.socketID {
      let response = config?.isEleven == true
        ? ElevenAgentsCommand.toolResult(id: ref.geminiID, resultJson: resultJson)
        : GeminiLiveCommand.toolResponse(id: ref.geminiID, name: answer.name, resultJson: resultJson, scheduling: scheduling)
      send(
        response,
        on: socket,
        control: .toolResponse(answer)
      )
      return
    }
    deliverToolFallback(answer)
    trySwap()
  }

  /// The connection that asked is gone, so the answer goes to the current one as context. A silent
  /// answer is still delivered, just without asking the model to respond.
  private func deliverToolFallback(_ answer: ToolAnswer) {
    let label = answer.name.isEmpty ? "an earlier request" : "the earlier \(answer.name) request"
    deliverContext(
      "Result of \(label), made before the call moved to this connection:\n\(answer.resultJson)",
      turnComplete: !answer.silent
    )
  }

  private func content(_ text: String, turnComplete: Bool) -> String {
    config?.isEleven == true
      ? ElevenAgentsCommand.content(text, turnComplete: turnComplete)
      : GeminiLiveCommand.clientContent(text, turnComplete: turnComplete)
  }

  private func deliverContext(_ text: String, turnComplete: Bool) {
    let item = PendingContext(id: nextContextID, text: text, turnComplete: turnComplete, sentOn: nil)
    nextContextID += 1
    undelivered.append(item)
    if let socket = attachedSocket { sendPending(item.id, on: socket) }
  }

  private func sendPending(_ contextID: Int, on socket: LiveSocket) {
    guard let index = undelivered.firstIndex(where: { $0.id == contextID }) else { return }
    undelivered[index].sentOn = socket.id
    let item = undelivered[index]
    send(
      content(item.text, turnComplete: item.turnComplete),
      on: socket,
      control: .context(id: contextID)
    )
  }

  // MARK: Audio callbacks

  /// Every callback carries the epoch its call started with (`tag`) and is dropped on the queue
  /// if that call is over.
  private func wireCallbacks() {
    audio.onCapturePCM = { [weak self] pcm, tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag else { return }
        self.forwardCapture(pcm)
      }
    }
    audio.onBufferPlayed = { [weak self] generation, tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag, self.running else { return }
        guard self.audio.isCurrentPlayback(generation) else { return }
        self.playedBuffers += 1
        if self.audio.bufferPlayed(generation: generation) { self.playbackChanged(false) }
      }
    }
    audio.onLevels = { [weak self] input, output, tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag, self.running else { return }
        self.emit("audioLevel", ["inputLevel": input, "outputLevel": output])
      }
    }
    audio.onConfigurationChange = { [weak self] tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag, self.running, !self.osInterrupted else { return }
        self.scheduleAudioRecovery(force: self.awaitingAudioRecovery)
      }
    }
    wireInterruptions()
    wireRouteAndResetEvents()
  }

  private func wireInterruptions() {
    audioSession.onInterruptionBegan = { [weak self] tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag else { return }
        self.interruptionBegan()
      }
    }
    audioSession.onInterruptionEnded = { [weak self] _, tag in
      self?.resumeInterruptedAudio(tag: tag, probeSession: false)
    }
    audioSession.onForeground = { [weak self] tag in
      self?.resumeInterruptedAudio(tag: tag, probeSession: true)
    }
  }

  private func resumeInterruptedAudio(tag: Int, probeSession: Bool) {
    queue.async {
      guard self.epoch == tag, self.running, self.osInterrupted else { return }
      // iOS may omit the end notification. On foreground, only resume if iOS grants audio again.
      if probeSession {
        do { try self.audioSession.reactivate() } catch { return }
      }
      self.osInterrupted = false
      self.awaitingAudioRecovery = true
      self.audioRecoveryAttempts = 0
      self.scheduleAudioRecovery(force: true)
    }
  }

  private func wireRouteAndResetEvents() {
    audioSession.onRouteChange = { [weak self] deviceChanged, tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag, self.running else { return }
        if deviceChanged { self.audioSession.refreshForRoute() }
        self.diagnosticInput = self.audioSession.inputDescription
        self.diagnosticRoute = self.audioSession.currentRouteInfo().route
        self.emit("routeChanged", self.audioSession.currentRouteInfo().dictionary)
        guard !self.osInterrupted, self.urlSession != nil else { return }
        // Compare the settled inputs and outputs even if AVAudioEngine kept running at
        // the same sample rate. Repeated notifications for the same route are harmless.
        self.scheduleAudioRecovery(force: self.awaitingAudioRecovery)
      }
    }
    audioSession.onMediaServicesReset = { [weak self] tag in
      guard let self else { return }
      self.queue.async {
        guard self.epoch == tag, self.running else { return }
        self.awaitingAudioRecovery = true
        self.emitPhaseIfChanged()
        guard !self.osInterrupted else { return }
        self.scheduleAudioRecovery(force: true)
      }
    }
  }

  private func playReply(_ pcm: Data) {
    if !audioUnavailable && pendingReply.isEmpty {
      do {
        try scheduleReply(pcm)
        return
      } catch {
        lastAudioEvent = error.localizedDescription
      }
    }
    let now = ProcessInfo.processInfo.systemUptime
    if pendingReply.isEmpty || now - pendingReplySince > Self.pendingReplySeconds {
      pendingReply.removeAll()
      pendingReplySince = now
    }
    pendingReply.append(pcm.suffix(Self.pendingReplyLimit))
    if pendingReply.count > Self.pendingReplyLimit {
      pendingReply.removeFirst(pendingReply.count - Self.pendingReplyLimit)
    }
    guard !osInterrupted else { return }
    awaitingAudioRecovery = true
    emitPhaseIfChanged()
    scheduleAudioRecovery(force: true)
  }

  private func scheduleReply(_ pcm: Data) throws {
    switch audio.enqueue(pcm) {
    case .started: playbackChanged(true)
    case .queued: break
    case .graphStopped: throw GeminiCallError.audioUnavailable("Reply arrived on a stopped audio graph.")
    case .invalidBuffer: throw GeminiCallError.audioUnavailable("Could not allocate the reply audio buffer.")
    }
  }

  private func drainPendingReply() throws {
    if !pendingReply.isEmpty, ProcessInfo.processInfo.systemUptime - pendingReplySince <= Self.pendingReplySeconds {
      try scheduleReply(pendingReply)
    }
    pendingReply.removeAll()
  }

  private func playbackChanged(_ playing: Bool) {
    guard running, assistantSpeaking != playing else { return }
    assistantSpeaking = playing
    // ElevenLabs only sometimes reports a finished response; drained audio ends the turn.
    if !playing, config?.isEleven == true { modelTurnActive = false }
    emit("assistantSpeaking", ["speaking": playing])
    if !playing { trySwap() }
  }

  private func interruptionBegan() {
    guard running, !osInterrupted else { return }
    osInterrupted = true
    lastAudioEvent = "Audio session interrupted"
    forceRecoveryPending = false
    pendingReply.removeAll()
    awaitingAudioRecovery = false
    audioRecoveryAttempts = 0
    recoveryWork?.cancel()
    recoveryWork = nil
    audio.stop()
    playbackChanged(false)
    flushUserTurn()
    emitPhaseIfChanged()
  }

  /// Route changes, configuration changes and the end of an interruption tend to arrive together,
  /// so they share one short-delayed rebuild.
  private func scheduleAudioRecovery(force: Bool, delay: TimeInterval = 0.25) {
    forceRecoveryPending = forceRecoveryPending || force
    guard recoveryWork == nil else { return }
    let callEpoch = epoch
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.epoch == callEpoch, self.running else { return }
      self.recoveryWork = nil
      let force = self.forceRecoveryPending
      self.forceRecoveryPending = false
      self.recoverAudio(force: force)
    }
    recoveryWork = work
    queue.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func recoverAudio(force: Bool) {
    guard running, !osInterrupted else { return }
    guard force || awaitingAudioRecovery || graphRoute != audioSession.routeSignature || audio.needsRestart || !audio.isRunning else { return }
    do {
      try audioSession.reactivate()
      audio.setMuted(muted)
      graphRoute = audioSession.routeSignature
      try audio.restart(bluetoothInput: audioSession.usesBluetoothMic)
      diagnosticInput = audioSession.inputDescription
      diagnosticRoute = audioSession.currentRouteInfo().route
      // The old player was discarded. Only resubmit PCM that never reached it.
      playbackChanged(false)
      do {
        try drainPendingReply()
      } catch {
        guard audio.voiceProcessingEnabled else { throw error }
        // VPIO can stop the graph immediately on speaker/route changes; retry once without it.
        audio.useUnprocessedInput()
        try audio.restart(bluetoothInput: audioSession.usesBluetoothMic)
        playbackChanged(false)
        try drainPendingReply()
      }
      awaitingAudioRecovery = false
      audioRecoveryAttempts = 0
      rebuiltGraphs += 1
      lastAudioEvent = "Audio graph restarted"
      emitPhaseIfChanged()
      emit("routeChanged", audioSession.currentRouteInfo().dictionary)
    } catch {
      // A failed `restart()` already stopped the engine, so its "was playing" is gone; clear it here.
      let usedVoiceProcessing = audio.voiceProcessingEnabled
      audio.stop()
      playbackChanged(false)
      if usedVoiceProcessing { audio.useUnprocessedInput() }
      if !pendingReply.isEmpty, ProcessInfo.processInfo.systemUptime - pendingReplySince > Self.pendingReplySeconds {
        pendingReply.removeAll()
      }
      awaitingAudioRecovery = true
      audioRecoveryAttempts += 1
      let message = redact(error.localizedDescription)
      lastAudioEvent = "Recovery failed: " + message
      emitPhaseIfChanged()
      guard audioRecoveryAttempts < Self.maxAudioRecoveryAttempts else {
        fail(.audioUnavailable(message))
        return
      }
      // Keep the first silent route-settle retry quiet; surface status only if retries keep failing.
      if audioRecoveryAttempts >= 2 {
        emit("liveVoiceError", ["message": "Reconnecting call audio...", "code": "audio_unavailable", "fatal": false])
      }
      let delays = Self.audioRecoveryDelays
      let delay = delays[min(max(audioRecoveryAttempts - 1, 0), delays.count - 1)]
      scheduleAudioRecovery(force: true, delay: delay)
    }
  }
}

/// URLSession retains its delegate until invalidated, so this holds the coordinator weakly.
private final class SocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  weak var coordinator: GeminiCallCoordinator?

  init(coordinator: GeminiCallCoordinator) {
    self.coordinator = coordinator
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let text = reason.flatMap { String(data: $0, encoding: .utf8) }
    coordinator?.socketClosed(task: webSocketTask, code: closeCode.rawValue, reason: text)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    coordinator?.socketClosed(task: task, code: nil, reason: error?.localizedDescription)
  }
}
