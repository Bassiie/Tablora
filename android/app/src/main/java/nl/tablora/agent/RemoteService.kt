package nl.tablora.agent

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Screen images and input through accessibility. Unlike MediaProjection this needs no permission
 * per session; Android does limit it to about 3 images per second.
 */
class RemoteService : AccessibilityService() {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private var next: ScheduledFuture<*>? = null
    @Volatile private var sink: ((ByteArray) -> Boolean)? = null
    private var lastHash = 0
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var black: BlackScreen? = null
    private val endBlack = Runnable { setBlack(false) }

    val isBlack get() = black != null

    /** On the main thread. Never stays on by itself: it ends when nobody is watching, and [BLACK_MS] after the last input. */
    fun setBlack(on: Boolean) {
        main.removeCallbacks(endBlack)
        if (on && black == null) {
            check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) { "The black screen needs Android 14 or newer" }
            black = BlackScreen(this, worker).also { it.show() }
        } else if (!on) {
            val old = black ?: return
            black = null
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) old.remove()
            MdmService.instance?.stateSoon()
        }
        if (on) main.postDelayed(endBlack, BLACK_MS)
    }

    override fun onServiceConnected() {
        instance = this
        MdmService.instance?.onRemoteReady()
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        sink = null
        setBlack(false)
        worker.shutdownNow()
        super.onDestroy()
    }

    /** Someone is using another app in the kiosk: the time until returning to the start screen starts again. */
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event != null && event.packageName?.toString() != packageName) KioskActivity.instance?.onUserInteraction()
    }
    override fun onInterrupt() = Unit

    /** [target] returns false while the network is still busy with the previous image. */
    fun startCapture(target: (ByteArray) -> Boolean) = worker.execute {
        sink = target
        lastHash = 0
        schedule(0)
    }

    fun stopCapture() {
        sink = null
        setBlack(false)
    }

    private fun schedule(delayMs: Long) {
        next?.cancel(false)
        if (sink != null && !worker.isShutdown) next = worker.schedule(::capture, delayMs, TimeUnit.MILLISECONDS)
    }

    private fun capture() {
        if (sink == null) return
        val started = SystemClock.uptimeMillis()
        fun again() = schedule((Prefs.remoteIntervalMs - (SystemClock.uptimeMillis() - started)).coerceAtLeast(10))
        val cover = black
        if (cover != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                cover.capture(displaySize()) { image ->
                    if (image != null) deliver(image)
                    again()
                }
            } catch (e: Exception) {
                Log.w("Tablora", "Capturing behind the black screen failed", e)
                schedule(1000)
            }
            return
        }
        takeScreenshot(Display.DEFAULT_DISPLAY, worker, object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                try {
                    result.hardwareBuffer.use { buffer ->
                        // The cover may have come in the meantime.
                        if (black == null) deliver(Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)!!.copy(Bitmap.Config.ARGB_8888, false))
                    }
                } catch (e: Exception) {
                    Log.w("Tablora", "Capturing the screen failed", e)
                }
                again()
            }

            override fun onFailure(errorCode: Int) =
                schedule(if (errorCode == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) 60 else 1000)
        })
    }

    private fun deliver(image: Bitmap) {
        val jpeg = encode(image)
        val hash = jpeg.contentHashCode()
        if (hash != lastHash && sink?.invoke(jpeg) == true) lastHash = hash
    }

    private fun encode(soft: Bitmap): ByteArray {
        val scale = Prefs.remoteMaxSide.toFloat() / maxOf(soft.width, soft.height)
        val out = if (scale < 1) Bitmap.createScaledBitmap(soft, (soft.width * scale).toInt(), (soft.height * scale).toInt(), true) else soft
        return ByteArrayOutputStream(128 * 1024).also { out.compress(Bitmap.CompressFormat.JPEG, Prefs.remoteQuality, it) }.toByteArray()
    }

    @Suppress("DEPRECATION")
    private fun displaySize() = Point().also {
        getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(it)
    }

    fun input(type: String, a: JSONObject) {
        if (isBlack) setBlack(true) // starts the time again
        when (type) {
            "input.tap" -> gesture(listOf(a.getDouble("x") to a.getDouble("y")), 60)
            "input.path" -> {
                val p = a.getJSONArray("points")
                gesture(List(p.length()) { p.getJSONArray(it).run { getDouble(0) to getDouble(1) } }, a.getLong("ms").coerceIn(50, 5000))
            }
            "input.text" -> inputMethod?.currentInputConnection?.commitText(a.getString("text"), 1, null)
            "input.key" -> key(a.getString("key"))
        }
    }

    private fun gesture(points: List<Pair<Double, Double>>, ms: Long) {
        if (points.isEmpty()) return
        val size = displaySize()
        val path = Path()
        points.forEachIndexed { i, (x, y) ->
            val px = (x * (size.x - 1)).toFloat().coerceAtLeast(0f)
            val py = (y * (size.y - 1)).toFloat().coerceAtLeast(0f)
            if (i == 0) path.moveTo(px, py) else path.lineTo(px, py)
        }
        val gesture = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, ms)).build()
        val cover = black
        if (cover != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) cover.letThrough(ms) { dispatchGesture(gesture, null, null) }
        else dispatchGesture(gesture, null, null)
    }

    private fun key(name: String) {
        when (name) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            else -> {
                val code = KEYS[name] ?: return
                val ic = inputMethod?.currentInputConnection ?: return
                ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
                ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
            }
        }
    }

    companion object {
        @Volatile var instance: RemoteService? = null
        private const val BLACK_MS = 15 * 60_000L
        private val KEYS = mapOf(
            "enter" to KeyEvent.KEYCODE_ENTER, "backspace" to KeyEvent.KEYCODE_DEL, "delete" to KeyEvent.KEYCODE_FORWARD_DEL,
            "tab" to KeyEvent.KEYCODE_TAB, "left" to KeyEvent.KEYCODE_DPAD_LEFT, "right" to KeyEvent.KEYCODE_DPAD_RIGHT,
            "up" to KeyEvent.KEYCODE_DPAD_UP, "down" to KeyEvent.KEYCODE_DPAD_DOWN,
        )
    }
}
