Pod::Spec.new do |s|
  s.name = 'T3LiveVoice'
  s.version = '1.0.0'
  s.summary = 'Full-duplex Gemini Live voice calls for T3 Code mobile.'
  s.description = 'Owns the audio session, a voice-processing AVAudioEngine and the Gemini Live WebSocket so a call keeps running with the phone locked, over AirPods, Bluetooth or the speaker.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AVFoundation', 'AudioToolbox', 'CallKit', 'PushKit', 'Security'
end
