import AVFoundation
import Foundation

enum AudioCue: String {
  case connect
  case delegating
  case result
  case end
}

enum VoiceAudioEngineError: LocalizedError {
  case noInput
  case formatUnavailable
  case graphStopped

  var errorDescription: String? {
    switch self {
    case .noInput: return "No microphone input is available."
    case .formatUnavailable: return "The audio format for the call could not be created."
    case .graphStopped: return "The call audio engine stopped immediately after starting."
    }
  }
}

/// Full-duplex call audio: the microphone goes out as 16 kHz Int16 mono, Gemini's 24 kHz Int16
/// mono comes back in, with Apple's voice processing cancelling the echo between them.
///
/// Control methods (`start`, `stop`, `restart`, `enqueue`, `flushPlayback`, `bufferPlayed`,
/// `playCue`) must be called from one serial queue, which also owns the playback state they return.
/// Callbacks arrive on audio threads carrying the `tag` given to `start`; hop and check it before
/// touching call state.
final class VoiceAudioEngine: @unchecked Sendable {
  var onCapturePCM: ((_ pcm: Data, _ tag: Int) -> Void)?
  /// A buffer finished playing; pass `generation` back to `bufferPlayed` on the control queue.
  var onBufferPlayed: ((_ generation: Int, _ tag: Int) -> Void)?
  var onLevels: ((_ input: Float, _ output: Float, _ tag: Int) -> Void)?
  var onConfigurationChange: ((_ tag: Int) -> Void)?

  private(set) var isRunning = false
  private(set) var voiceProcessingEnabled = false

  private var preferVoiceProcessing = true
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var cuePlayer: AVAudioPlayerNode?
  private var captureSampleRate: Double = 0
  private var configObserver: NSObjectProtocol?
  private var levelTimer: DispatchSourceTimer?
  private var tag = 0
  private var cueEndsAt: TimeInterval = 0

  private let playbackFormat: AVAudioFormat
  private let captureFormat: AVAudioFormat
  private let captureChunkBytes = 1_600
  private let levelQueue = DispatchQueue(label: "com.t3tools.live-voice.levels")

  // Shared with the audio render and tap threads.
  private let lock = NSLock()
  private var muted = false
  private var pendingCapture = Data()
  private var inputLevel: Float = 0
  private var outputLevel: Float = 0
  private var playing = false
  private var lastEmittedSilent = false

  // Control-queue only.
  private var playbackGeneration = 0
  private var scheduledBuffers = 0
  private(set) var scheduledReplyBytes = 0
  private var audibleReplyFrames = 0
  var renderedReplyFrames: Int { lock.withLock { audibleReplyFrames } }

  func resetReplyCounters() {
    scheduledReplyBytes = 0
    lock.withLock { audibleReplyFrames = 0 }
  }

  func isCurrentPlayback(_ generation: Int) -> Bool {
    generation == playbackGeneration && scheduledBuffers > 0
  }

  init() {
    // Both are plain PCM layouts AVAudioFormat always accepts.
    playbackFormat = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)
      ?? AVAudioFormat()
    captureFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)
      ?? AVAudioFormat()
  }

  deinit {
    if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
    levelTimer?.cancel()
  }

  // MARK: Lifecycle

  func start(tag: Int, bluetoothInput: Bool = false) throws {
    guard !isRunning else { return }
    if self.tag != tag { preferVoiceProcessing = true }
    self.tag = tag
    let useVoiceProcessing = preferVoiceProcessing && !bluetoothInput
    do {
      try startEngine(tag: tag, enableVoiceProcessing: useVoiceProcessing)
    } catch {
      guard useVoiceProcessing else { throw error }
      // AVAudioSession .voiceChat already provides system voice processing; if the VPIO graph
      // refuses to stay running on this route, fall back cleanly to unprocessed input.
      preferVoiceProcessing = false
      try startEngine(tag: tag, enableVoiceProcessing: false)
    }
  }

  private func startEngine(tag: Int, enableVoiceProcessing: Bool) throws {
    let engine = AVAudioEngine()
    let input = engine.inputNode
    do {
      // HFP already provides a duplex call path. Enabling the voice-processing I/O unit
      // renegotiates that route while its capture and playback formats are settling.
      if enableVoiceProcessing { try input.setVoiceProcessingEnabled(true) }
      voiceProcessingEnabled = input.isVoiceProcessingEnabled
    } catch {
      // The simulator and some routes refuse voice processing; the call still works, with echo.
      voiceProcessingEnabled = false
    }

    let hardware = input.outputFormat(forBus: 0)
    guard hardware.sampleRate > 0, hardware.channelCount > 0 else { throw VoiceAudioEngineError.noInput }
    guard let converter = AVAudioConverter(from: hardware, to: captureFormat) else {
      throw VoiceAudioEngineError.formatUnavailable
    }
    converter.downmix = true

    let player = AVAudioPlayerNode()
    let cuePlayer = AVAudioPlayerNode()
    engine.attach(player)
    engine.attach(cuePlayer)
    engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)
    engine.connect(cuePlayer, to: engine.mainMixerNode, format: playbackFormat)
    cuePlayer.volume = 0.6

    captureSampleRate = hardware.sampleRate
    input.installTap(onBus: 0, bufferSize: 1_024, format: hardware) { [weak self] buffer, _ in
      self?.capture(buffer, converter: converter, tag: tag)
    }
    player.installTap(onBus: 0, bufferSize: 1_024, format: playbackFormat) { [weak self] buffer, _ in
      self?.measureOutput(buffer)
    }

    engine.prepare()
    do {
      try engine.start()
      guard engine.isRunning else { throw VoiceAudioEngineError.graphStopped }
    } catch {
      input.removeTap(onBus: 0)
      player.removeTap(onBus: 0)
      engine.stop()
      throw error
    }
    player.play()
    cuePlayer.play()

    self.engine = engine
    self.player = player
    self.cuePlayer = cuePlayer
    isRunning = true
    observeConfiguration(of: engine, tag: tag)
    startLevelTimer(tag: tag)
  }

  /// Returns whether assistant audio was playing, so the caller can publish the change.
  @discardableResult
  func stop() -> Bool {
    levelTimer?.cancel()
    levelTimer = nil
    if let configObserver {
      NotificationCenter.default.removeObserver(configObserver)
      self.configObserver = nil
    }
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      player?.removeTap(onBus: 0)
      player?.stop()
      cuePlayer?.stop()
      engine.stop()
      [player, cuePlayer].compactMap { $0 }.forEach { engine.detach($0) }
    }
    engine = nil
    player = nil
    cuePlayer = nil
    isRunning = false
    cueEndsAt = 0
    let wasPlaying = resetPlaybackState()
    lock.withLock {
      pendingCapture.removeAll(keepingCapacity: false)
      inputLevel = 0
    }
    return wasPlaying
  }

  /// Ends the call's audio but lets an already scheduled cue finish: the microphone tap and
  /// assistant playback stop now, the engine keeps running for the cue. Follow with `stop()`.
  @discardableResult
  func stopCallAudioKeepingCue() -> Bool {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      player?.stop()
    }
    let wasPlaying = resetPlaybackState()
    lock.withLock {
      muted = true
      pendingCapture.removeAll(keepingCapacity: false)
      inputLevel = 0
    }
    return wasPlaying
  }

  /// How much of the scheduled cue audio is still to play.
  var remainingCueTime: TimeInterval {
    guard isRunning, let engine, engine.isRunning else { return 0 }
    return max(cueEndsAt - ProcessInfo.processInfo.systemUptime, 0)
  }

  /// Rebuilds the graph from scratch. A new engine picks up the current route's formats, which is
  /// what route, configuration and media-services changes all need.
  @discardableResult
  func restart(bluetoothInput: Bool) throws -> Bool {
    let wasPlaying = stop()
    try start(tag: tag, bluetoothInput: bluetoothInput)
    return wasPlaying
  }

  /// A configuration change stops the engine; one that left it running changed nothing we use.
  var needsRestart: Bool {
    guard isRunning, let engine else { return false }
    return !engine.isRunning || engine.inputNode.outputFormat(forBus: 0).sampleRate != captureSampleRate
  }

  func setMuted(_ muted: Bool) {
    lock.withLock {
      self.muted = muted
      if muted { pendingCapture.removeAll(keepingCapacity: true) }
    }
  }

  // MARK: Playback

  enum ScheduleResult { case started, queued, graphStopped, invalidBuffer }

  /// A running player and a stopped graph need different handling at the call boundary.
  @discardableResult
  func enqueue(_ pcm: Data) -> ScheduleResult {
    guard isRunning, let engine, let player else { return .graphStopped }
    if !engine.isRunning {
      guard engine.inputNode.outputFormat(forBus: 0).sampleRate == captureSampleRate else {
        return .graphStopped
      }
      do {
        try engine.start()
      } catch {
        return .graphStopped
      }
      guard engine.isRunning else { return .graphStopped }
    }
    let frames = pcm.count / 2
    guard frames > 0,
      let buffer = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: AVAudioFrameCount(frames)),
      let channel = buffer.floatChannelData?[0]
    else { return .invalidBuffer }
    pcm.withUnsafeBytes { raw in
      for index in 0..<frames {
        let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
        channel[index] = Float(sample) / 32_768
      }
    }
    buffer.frameLength = AVAudioFrameCount(frames)

    let generation = playbackGeneration
    scheduledBuffers += 1
    scheduledReplyBytes += frames * 2
    let started = lock.withLock { () -> Bool in
      let started = !playing
      playing = true
      return started
    }
    let tag = tag
    // Completions can run synchronously inside `player.stop()`; the handler must only hop queues.
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.onBufferPlayed?(generation, tag)
    }
    if !player.isPlaying { player.play() }
    return started ? .started : .queued
  }

  /// Keep duplex audio audible while the user starts talking. Server-confirmed barge-in
  /// still flushes the queued generation immediately.
  func setReplyDucked(_ ducked: Bool) {
    player?.volume = ducked ? 0.4 : 1
  }

  func useUnprocessedInput() { preferVoiceProcessing = false }

  @discardableResult
  func flushPlayback() -> Bool {
    let wasPlaying = resetPlaybackState()
    if let engine, engine.isRunning, let player {
      player.stop()
      player.play()
    }
    return wasPlaying
  }

  /// Counts down a played buffer. Returns true when the last buffer of the current generation
  /// drained; a completion from before a flush or stop belongs to an older generation and is ignored.
  func bufferPlayed(generation: Int) -> Bool {
    guard generation == playbackGeneration, scheduledBuffers > 0 else { return false }
    scheduledBuffers -= 1
    guard scheduledBuffers == 0 else { return false }
    return lock.withLock { () -> Bool in
      guard playing else { return false }
      playing = false
      outputLevel = 0
      return true
    }
  }

  func playCue(_ cue: AudioCue) {
    guard isRunning, let engine, engine.isRunning, let cuePlayer else { return }
    guard let buffer = Self.cueBuffer(cue, format: playbackFormat) else { return }
    cuePlayer.scheduleBuffer(buffer, completionHandler: nil)
    if !cuePlayer.isPlaying { cuePlayer.play() }
    let now = ProcessInfo.processInfo.systemUptime
    cueEndsAt = max(cueEndsAt, now) + Double(buffer.frameLength) / playbackFormat.sampleRate
  }

  private func resetPlaybackState() -> Bool {
    playbackGeneration += 1
    scheduledBuffers = 0
    return lock.withLock { () -> Bool in
      outputLevel = 0
      let wasPlaying = playing
      playing = false
      return wasPlaying
    }
  }

  // MARK: Capture

  private func capture(_ buffer: AVAudioPCMBuffer, converter: AVAudioConverter, tag: Int) {
    let frames = Int(buffer.frameLength)
    guard frames > 0, buffer.format.sampleRate > 0 else { return }
    let capacity = AVAudioFrameCount(Double(frames) * captureFormat.sampleRate / buffer.format.sampleRate) + 64
    guard let output = AVAudioPCMBuffer(pcmFormat: captureFormat, frameCapacity: capacity) else { return }
    let supplied = InputOnce(buffer)
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, outStatus in
      guard let next = supplied.take() else {
        outStatus.pointee = .noDataNow
        return nil
      }
      outStatus.pointee = .haveData
      return next
    }
    guard status != .error, output.frameLength > 0, let samples = output.int16ChannelData?[0] else { return }
    let count = Int(output.frameLength)
    var power: Float = 0
    for i in 0..<count {
      let sample = Float(samples[i]) / 32768
      power += sample * sample
    }
    let level = Self.normalizedPower(power / Float(count))
    let bytes = Data(bytes: samples, count: count * 2)

    let chunks = lock.withLock { () -> [Data] in
      inputLevel = max(level, inputLevel * 0.6)
      guard !muted else { return [] }
      pendingCapture.append(bytes)
      var chunks: [Data] = []
      while pendingCapture.count >= captureChunkBytes {
        chunks.append(pendingCapture.prefix(captureChunkBytes))
        pendingCapture.removeFirst(captureChunkBytes)
      }
      return chunks
    }
    chunks.forEach { onCapturePCM?(Data($0), tag) }
  }

  private func measureOutput(_ buffer: AVAudioPCMBuffer) {
    let frames = Int(buffer.frameLength)
    guard frames > 0, let channel = buffer.floatChannelData?[0] else { return }
    let level = Self.normalizedLevel(channel, count: frames)
    lock.withLock {
      if level > 0 { audibleReplyFrames += frames }
      outputLevel = playing ? max(level, outputLevel * 0.6) : 0
    }
  }

  // MARK: Levels

  private func startLevelTimer(tag: Int) {
    levelTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: levelQueue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(66), leeway: .milliseconds(10))
    timer.setEventHandler { [weak self] in self?.emitLevels(tag: tag) }
    levelTimer = timer
    timer.resume()
  }

  private func emitLevels(tag: Int) {
    let levels = lock.withLock { () -> (Float, Float)? in
      let input = inputLevel
      let output = outputLevel
      inputLevel *= 0.7
      if !playing { outputLevel = 0 }
      // Keep the bridge quiet while nothing is audible, which is most of a locked-phone call.
      let silent = input < 0.01 && output < 0.01
      defer { lastEmittedSilent = silent }
      if silent && lastEmittedSilent { return nil }
      return (silent ? 0 : input, silent ? 0 : output)
    }
    if let levels { onLevels?(levels.0, levels.1, tag) }
  }

  private static func normalizedLevel(_ samples: UnsafePointer<Float>, count: Int) -> Float {
    var sum: Float = 0
    for index in 0..<count {
      let sample = samples[index]
      sum += sample * sample
    }
    return normalizedPower(sum / Float(count))
  }

  private static func normalizedPower(_ power: Float) -> Float {
    let rms = power.squareRoot()
    guard rms > 0 else { return 0 }
    // Map -60 dBFS...0 dBFS onto 0...1, which tracks speech far better than linear RMS.
    let decibels = 20 * log10(rms)
    return min(max((decibels + 60) / 60, 0), 1)
  }

  // MARK: Configuration

  private func observeConfiguration(of engine: AVAudioEngine, tag: Int) {
    if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self] _ in
      self?.onConfigurationChange?(tag)
    }
  }

  // MARK: Cues

  private struct Tone {
    let frequency: Double
    let start: Double
    let duration: Double
    let gain: Float
  }

  private static func cueBuffer(_ cue: AudioCue, format: AVAudioFormat) -> AVAudioPCMBuffer? {
    let tones: [Tone]
    switch cue {
    case .connect:
      tones = [
        Tone(frequency: 659.25, start: 0, duration: 0.16, gain: 0.16),
        Tone(frequency: 987.77, start: 0.09, duration: 0.24, gain: 0.14),
      ]
    case .delegating:
      tones = [Tone(frequency: 1_318.5, start: 0, duration: 0.05, gain: 0.07)]
    case .result:
      tones = [
        Tone(frequency: 783.99, start: 0, duration: 0.14, gain: 0.12),
        Tone(frequency: 987.77, start: 0.08, duration: 0.14, gain: 0.12),
        Tone(frequency: 1_174.66, start: 0.16, duration: 0.3, gain: 0.11),
      ]
    case .end:
      tones = [
        Tone(frequency: 783.99, start: 0, duration: 0.16, gain: 0.13),
        Tone(frequency: 523.25, start: 0.11, duration: 0.3, gain: 0.13),
      ]
    }
    let rate = format.sampleRate
    let length = tones.map { $0.start + $0.duration }.max() ?? 0
    let frames = Int(length * rate)
    guard frames > 0,
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
      let channel = buffer.floatChannelData?[0]
    else { return nil }
    channel.initialize(repeating: 0, count: frames)
    for tone in tones {
      let first = Int(tone.start * rate)
      let count = min(Int(tone.duration * rate), frames - first)
      let attack = 0.006 * rate
      for offset in 0..<max(count, 0) {
        let time = Double(offset) / rate
        let envelope = min(Double(offset) / attack, 1) * exp(-time * 5.0 / tone.duration)
        let phase = 2 * Double.pi * tone.frequency * time
        // A quiet octave partial makes the sine sound like a soft bell instead of a test tone.
        let wave = sin(phase) + 0.18 * sin(2 * phase)
        channel[first + offset] += Float(wave * envelope) * tone.gain
      }
    }
    buffer.frameLength = AVAudioFrameCount(frames)
    return buffer
  }
}

/// Hands the converter one buffer, then reports no data until the next tap callback.
private final class InputOnce: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?

  init(_ buffer: AVAudioPCMBuffer) {
    self.buffer = buffer
  }

  func take() -> AVAudioPCMBuffer? {
    defer { buffer = nil }
    return buffer
  }
}
