@file:OptIn(ExperimentalJsExport::class)

package ai.opencode.feature.voice

// Browser bridge to OpenCode Mobile's Wisp simulation and its two-texel-per-LED raster.
private var reducedMotion = false
private val sim = WispOrbSim()
private val tuning = WispOrbTuning()
private val count = tuning.columns * tuning.columns
private val phosphor = FloatArray(count * 4)
private val cells = FloatArray(count * 8)
private val waves = FloatArray(64 * 4)
private val texture = FloatArray(count * 8)

@JsExport
fun orbFrame(
  dt: Float,
  user: Float,
  output: Float,
  status: String,
  side: Float
): FloatArray {
  val mode = when (status) {
    "connecting", "reconnecting" -> WispOrbState.connecting
    "ended" -> WispOrbState.sleeping
    "speaking" -> if (user > 0.06f) WispOrbState.bothSpeaking else WispOrbState.speaking
    "thinking" -> WispOrbState.thinking
    else -> WispOrbState.listening
  }
  sim.step(dt, user, output, mode, reducedMotion, tuning)
  val u = sim.frame(
    tuning,
    WispOrbPlacement(
      side / 2f,
      side / 2f,
      side / (tuning.diameter + 2f * WispOrb.bleed)
    )
  )
  for (i in 0 until 64) {
    waves[i * 4] = sim.userTrace.newestAmplitude(i)
    waves[i * 4 + 1] = sim.userTrace.newestHarmonic(i)
    waves[i * 4 + 2] = sim.agentTrace.newestAmplitude(i)
    waves[i * 4 + 3] = sim.agentTrace.newestHarmonic(i)
  }
  WispOrbCells.evaluate(u.data, phosphor, waves, cells)
  for (i in 0 until count) {
    val p = i * 8
    texture[p] = cells[p]
    texture[p + 1] = cells[p + 2]
    texture[p + 2] = cells[p + 3]
    texture[p + 3] = 1f
    cells.copyInto(texture, p + 4, p + 4, p + 8)
  }
  return u.data
}

@JsExport
fun orbTexture(): FloatArray = texture

@JsExport
fun setOrbMuted(muted: Boolean) = sim.setMuted(muted)

@JsExport
fun setOrbReducedMotion(enabled: Boolean) {
  reducedMotion = enabled
}
