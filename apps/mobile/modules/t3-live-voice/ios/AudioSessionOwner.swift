import AVFoundation
import Foundation

struct AudioRouteInfo: Equatable {
  let route: String
  let isBluetooth: Bool
  let isSpeaker: Bool
  let isHeadset: Bool

  var dictionary: [String: Any] {
    ["route": route, "isBluetooth": isBluetooth, "isSpeaker": isSpeaker]
  }
}

/// Owns the shared `AVAudioSession` for a call. Methods are called from the call coordinator's
/// queue; notifications are forwarded through the handlers with the `tag` given to `activate`, and
/// must hop back onto that queue and check it, so a notification from an earlier call is dropped.
final class AudioSessionOwner: @unchecked Sendable {
  var onInterruptionBegan: ((_ tag: Int) -> Void)?
  var onInterruptionEnded: ((_ shouldResume: Bool, _ tag: Int) -> Void)?
  /// `deviceChanged` is true when a headset or speaker arrived or left.
  var onRouteChange: ((_ deviceChanged: Bool, _ tag: Int) -> Void)?
  var onMediaServicesReset: ((_ tag: Int) -> Void)?

  /// The session is process-wide and outlives this owner (Expo can recreate the module), so the
  /// token that may deactivate it is too. Held across `setActive` so activation and a stale
  /// teardown can't interleave. Both tokens are only touched under `processLock`.
  private static let processLock = NSLock()
  nonisolated(unsafe) private static var nextProcessToken: UInt64 = 0
  nonisolated(unsafe) private static var processActiveToken: UInt64 = 0

  private let session = AVAudioSession.sharedInstance()
  private var observers: [NSObjectProtocol] = []
  private var activeToken: UInt64?
  private(set) var speakerOverride = false

  deinit {
    removeObservers()
  }

  /// Activates the session for a call and returns a process-wide token. A `deactivate` with any
  /// other token is ignored, so a stale teardown (even another owner's) can't end a newer call.
  @discardableResult
  func activate(speaker: Bool, tag: Int) throws -> UInt64 {
    speakerOverride = speaker
    Self.processLock.lock()
    defer { Self.processLock.unlock() }
    try configure()
    try session.setActive(true)
    Self.nextProcessToken += 1
    let token = Self.nextProcessToken
    Self.processActiveToken = token
    applyOutputOverride()
    activeToken = token
    installObservers(tag: tag)
    return token
  }

  func reactivate() throws {
    guard activeToken != nil else { return }
    try configure()
    try session.setActive(true)
    applyOutputOverride()
  }

  func deactivate(token: UInt64) {
    if activeToken == token {
      activeToken = nil
      removeObservers()
    }
    Self.processLock.lock()
    defer { Self.processLock.unlock() }
    guard Self.processActiveToken == token else { return }
    Self.processActiveToken = 0
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  /// AirPods arriving must win over the speaker override; leaving falls back to it.
  func refreshForRoute() {
    guard speakerOverride, activeToken != nil else { return }
    try? configure()
    applyOutputOverride()
  }

  func setSpeakerOverride(_ enabled: Bool) {
    speakerOverride = enabled
    guard activeToken != nil else { return }
    try? configure()
    applyOutputOverride()
  }

  /// False while no microphone is reachable (for example mid-route switch), when a rebuild would fail.
  var isInputAvailable: Bool {
    session.isInputAvailable
  }

  func currentRouteInfo() -> AudioRouteInfo {
    Self.routeInfo(for: session.currentRoute)
  }

  static func routeInfo(for route: AVAudioSessionRouteDescription) -> AudioRouteInfo {
    let bluetooth: Set<AVAudioSession.Port> = [.bluetoothA2DP, .bluetoothHFP, .bluetoothLE]
    let wired: Set<AVAudioSession.Port> = [.headphones, .usbAudio, .lineOut, .carAudio, .airPlay]
    let output = route.outputs.first
    let name = output?.portName ?? "Unknown"
    let type = output?.portType
    let isBluetooth = route.outputs.contains { bluetooth.contains($0.portType) }
    let isWired = route.outputs.contains { wired.contains($0.portType) }
    return AudioRouteInfo(
      route: name,
      isBluetooth: isBluetooth,
      isSpeaker: type == .builtInSpeaker,
      isHeadset: isBluetooth || isWired
    )
  }

  private func configure() throws {
    var options: AVAudioSession.CategoryOptions = [Self.bluetoothHFP, .allowBluetoothA2DP]
    if speakerOverride && !currentRouteInfo().isHeadset {
      options.insert(.defaultToSpeaker)
    }
    // Re-setting an identical category still posts a route change, which would loop through here.
    if session.category != .playAndRecord || session.mode != .voiceChat || session.categoryOptions != options {
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
    }
    try? session.setPreferredIOBufferDuration(0.02)
  }

  private func applyOutputOverride() {
    let toSpeaker = speakerOverride && !currentRouteInfo().isHeadset
    try? session.overrideOutputAudioPort(toSpeaker ? .speaker : .none)
  }

  // The iOS 26 SDK renamed `.allowBluetooth` (same raw value) and deprecated the old name.
  private static var bluetoothHFP: AVAudioSession.CategoryOptions {
    #if compiler(>=6.2)
      return .allowBluetoothHFP
    #else
      return .allowBluetooth
    #endif
  }

  private func installObservers(tag: Int) {
    removeObservers()
    let center = NotificationCenter.default
    observers.append(center.addObserver(
      forName: AVAudioSession.interruptionNotification, object: session, queue: nil
    ) { [weak self] note in
      self?.handleInterruption(note, tag: tag)
    })
    observers.append(center.addObserver(
      forName: AVAudioSession.routeChangeNotification, object: session, queue: nil
    ) { [weak self] note in
      self?.handleRouteChange(note, tag: tag)
    })
    observers.append(center.addObserver(
      forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: nil
    ) { [weak self] _ in
      self?.onMediaServicesReset?(tag)
    })
  }

  private func removeObservers() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
  }

  private func handleInterruption(_ note: Notification, tag: Int) {
    guard
      let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else { return }
    switch type {
    case .began:
      onInterruptionBegan?(tag)
    case .ended:
      let optionsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
      onInterruptionEnded?(options.contains(.shouldResume), tag)
    @unknown default:
      break
    }
  }

  private func handleRouteChange(_ note: Notification, tag: Int) {
    guard
      let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
      let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
    else { return }
    switch reason {
    case .newDeviceAvailable, .oldDeviceUnavailable:
      onRouteChange?(true, tag)
    case .override, .routeConfigurationChange, .categoryChange, .wakeFromSleep:
      onRouteChange?(false, tag)
    default:
      break
    }
  }
}
