import ExpoModulesCore
import Foundation

/// Locked-phone Gemini Live voice calls. The call runs natively so it survives the JS thread being
/// suspended; JS only steers it and hears about it through events.
public final class T3LiveVoiceModule: Module {
  // Built with the module, not lazily: Expo calls functions from several threads.
  private let call = LiveVoiceCall()

  private var coordinator: GeminiCallCoordinator {
    call.coordinator
  }

  public func definition() -> ModuleDefinition {
    Name("T3LiveVoice")
    Constants([
      "callbackEnvironmentId": Bundle.main.object(forInfoDictionaryKey: "PocketCallbackEnvironmentID") as? String ?? "",
      "callbackGrantUrl": PocketCallback.grantURL?.absoluteString ?? "",
    ])
    Events(
      "phase",
      "userSpeechStarted",
      "inputTranscript",
      "outputTranscript",
      "toolCall",
      "toolCallCancelled",
      "assistantSpeaking",
      "audioLevel",
      "routeChanged",
      // Expo broadcasts events by name; T3WebSocket already declares "error".
      "liveVoiceError"
    )

    AsyncFunction("startCall") { (options: [String: Any]) async throws in
      try await self.coordinator.start(options.merging(["outgoing": true]) { _, new in new })
    }

    AsyncFunction("clearCallbacks") { () async in
      await MainActor.run { PocketCallback.shared.clearTickets() }
    }

    AsyncFunction("configureCallback") { (input: [String: String]) async throws in
      try await PocketCallback.shared.configure(input)
    }

    AsyncFunction("stopCall") { () async in
      await self.coordinator.stop()
      await MainActor.run { PocketCallback.shared.releaseHeld() }
    }

    Function("setMuted") { (muted: Bool) in
      self.coordinator.setMuted(muted)
    }

    Function("setSpeaker") { (enabled: Bool) in
      self.coordinator.setSpeaker(enabled)
    }

    Function("sendToolResponse") { (callId: String, name: String, resultJson: String, scheduling: String) in
      self.coordinator.sendToolResponse(callId: callId, name: name, resultJson: resultJson, scheduling: scheduling)
    }

    Function("injectContext") { (text: String, turnComplete: Bool) in
      self.coordinator.injectContext(text, turnComplete: turnComplete)
    }

    Function("playCue") { (cue: String) in
      self.coordinator.playCue(cue)
    }

    Function("audioDiagnostics") { () -> String in
      self.coordinator.audioDiagnostics()
    }

    Function("getAudioRoute") { () -> [String: Any] in
      self.coordinator.currentRoute()
    }

    OnCreate {
      self.call.events.attach(self)
    }

    OnDestroy {
      self.coordinator.stopSoon()
    }
  }
}

/// Owns the coordinator and routes its events to the module, which it holds weakly.
private final class LiveVoiceCall: @unchecked Sendable {
  let events: LiveVoiceEvents
  let coordinator: GeminiCallCoordinator

  init() {
    let events = LiveVoiceEvents()
    self.events = events
    coordinator = GeminiCallCoordinator { name, body in events.send(name, body) }
  }
}

private final class LiveVoiceEvents: @unchecked Sendable {
  private let lock = NSLock()
  private weak var module: T3LiveVoiceModule?

  func attach(_ module: T3LiveVoiceModule) {
    lock.lock()
    self.module = module
    lock.unlock()
  }

  func send(_ name: String, _ body: [String: Any]) {
    lock.lock()
    let module = module
    lock.unlock()
    module?.sendEvent(name, body)
  }
}
