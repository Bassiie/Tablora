package nl.tablora.agent

import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.PowerManager
import android.util.Log
import java.time.LocalTime

/** Screen on when someone is there (camera or proximity sensor) and off again when nobody is left. All on the main thread. */
class Presence(private val service: MdmService, private val main: Handler) : SensorEventListener {
    private val sensors = service.getSystemService(SensorManager::class.java)
    private val power = service.getSystemService(PowerManager::class.java)

    // The wake-up variant wakes a sleeping tablet; the normal one only works while the processor stays awake.
    private val sensor: Sensor? = sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY, true) ?: sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY)
    private var listening = false
    private var first = true

    val hasSensor get() = sensor != null
    var near = false
        private set
    val error get() = if (Prefs.proximityWake && sensor == null) "This tablet has no proximity sensor" else ""

    private val sleep = Runnable {
        if (!wanted()) return@Runnable
        if (near || service.isWatched) return@Runnable activity()
        try { service.setScreen(false) } catch (e: Exception) { Log.w("Tablora", "Turning the screen off failed: ${e.message}") }
    }

    private fun wanted() = Prefs.motionOffSec > 0 && (listening || MotionService.instance != null)

    /** Follows the settings; calling it often is harmless. */
    fun sync() {
        val want = Prefs.proximityWake && sensor != null
        if (want && !listening) {
            first = true
            listening = sensors.registerListener(this, sensor, SensorManager.SENSOR_DELAY_NORMAL, main)
        } else if (!want && listening) stop()
        // This also runs every minute: do not restart a timer that is already running.
        if (!main.hasCallbacks(sleep)) activity()
    }

    fun stop() {
        sensors.unregisterListener(this)
        listening = false
        near = false
        main.removeCallbacks(sleep)
    }

    /** Motion, proximity or touch: the time until the screen turns off starts again. */
    fun activity() {
        main.removeCallbacks(sleep)
        if (wanted() && power.isInteractive) main.postDelayed(sleep, Prefs.motionOffSec.coerceAtLeast(10) * 1000)
    }

    fun wake() {
        activity()
        if (!power.isInteractive && inHours()) service.setScreen(true)
    }

    override fun onSensorChanged(event: SensorEvent) {
        // Many sensors only know near (0) and far (the maximum).
        val now = event.values[0] < minOf(event.sensor.maximumRange, 5f)
        // The first measurement is the initial state, not a change.
        val changed = now != near
        near = now
        if (changed) {
            if (now && !first) wake() else activity()
            service.stateSoon()
        }
        first = false
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) = Unit

    private fun inHours(): Boolean {
        if (Prefs.motionFrom.isEmpty() || Prefs.motionUntil.isEmpty()) return true
        val from = LocalTime.parse(Prefs.motionFrom)
        val until = LocalTime.parse(Prefs.motionUntil)
        val now = LocalTime.now()
        return if (from <= until) now >= from && now < until else now >= from || now < until
    }
}
