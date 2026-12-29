package nl.tablora.agent

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityService.ScreenshotResult
import android.accessibilityservice.AccessibilityService.TakeScreenshotCallback
import android.accessibilityservice.AccessibilityServiceInfo
import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.TextView
import java.util.concurrent.Executor

/**
 * Covers the screen for whoever is at the tablet, while the administrator keeps seeing and operating what is behind it.
 * A normal image of the screen would show the cover as well, so the windows behind it are captured one by one. That needs Android 14.
 */
@SuppressLint("ViewConstructor")
@TargetApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
class BlackScreen(private val service: AccessibilityService, private val worker: Executor) {
    private val main = Handler(Looper.getMainLooper())
    private val manager = service.getSystemService(WindowManager::class.java)
    private val view = TextView(service).apply {
        setBackgroundColor(Color.BLACK)
        setTextColor(Color.DKGRAY)
        textSize = 18f
        gravity = Gravity.CENTER
        setText(R.string.black_screen)
    }
    private val params = LayoutParams(-1, -1, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, BLOCKING, PixelFormat.OPAQUE).apply {
        layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        fitInsetsTypes = 0
        screenBrightness = LayoutParams.BRIGHTNESS_OVERRIDE_OFF
    }
    /** The last image of every window; only used on the thread of the worker. */
    private var images = mapOf<Int, Bitmap>()
    private val block = Runnable { touchable(true) }

    fun show() {
        windows(true)
        manager.addView(view, params)
    }

    fun remove() {
        main.removeCallbacksAndMessages(null)
        windows(false)
        manager.removeViewImmediate(view)
    }

    /** Only asked of Android while it is needed, because keeping track of all windows costs it some work. */
    private fun windows(on: Boolean) {
        val flag = AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        service.serviceInfo = (service.serviceInfo ?: return).apply { flags = if (on) flags or flag else flags and flag.inv() }
    }

    private fun touchable(on: Boolean) {
        params.flags = if (on) BLOCKING else BLOCKING or LayoutParams.FLAG_NOT_TOUCHABLE
        manager.updateViewLayout(view, params)
    }

    /** Lets a gesture of the administrator through to the apps, and blocks the screen again afterwards. */
    fun letThrough(ms: Long, gesture: () -> Unit) {
        main.removeCallbacks(block)
        touchable(false)
        // Android needs a moment before touches go to the window behind this one.
        main.postDelayed(gesture, OPEN_MS)
        main.postDelayed(block, OPEN_MS + ms + OPEN_MS)
    }

    /** Calls [done] on the worker, with null when there was nothing to see. */
    fun capture(size: Point, done: (Bitmap?) -> Unit) {
        val windows = service.windows.filter { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }.sortedBy { it.layer }
        if (windows.isEmpty()) return done(null)
        val found = mutableMapOf<Int, Bitmap>()
        var left = windows.size
        fun finished() {
            if (--left > 0) return
            images = found
            done(if (found.isEmpty()) null else draw(size, windows, found))
        }
        for (w in windows) service.takeScreenshotOfWindow(w.id, worker, object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                try {
                    result.hardwareBuffer.use { b -> found[w.id] = Bitmap.wrapHardwareBuffer(b, result.colorSpace)!!.copy(Bitmap.Config.ARGB_8888, false) }
                } catch (e: Exception) {
                    Log.w("Tablora", "Capturing a window failed", e)
                }
                finished()
            }

            override fun onFailure(errorCode: Int) {
                // Asked too soon: the previous image is still good enough. Protected windows stay black.
                if (errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) images[w.id]?.let { found[w.id] = it }
                finished()
            }
        })
    }

    private fun draw(size: Point, windows: List<AccessibilityWindowInfo>, found: Map<Int, Bitmap>): Bitmap {
        val out = Bitmap.createBitmap(size.x, size.y, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out).apply { drawColor(Color.BLACK) }
        val at = Rect()
        for (w in windows) {
            val image = found[w.id] ?: continue
            // The image can have a margin for a shadow, and the window can claim more than it draws. The content is in the middle of both.
            w.root?.getBoundsInScreen(at) ?: w.getBoundsInScreen(at)
            canvas.drawBitmap(image, at.exactCenterX() - image.width / 2f, at.exactCenterY() - image.height / 2f, null)
        }
        return out
    }

    private companion object {
        const val OPEN_MS = 80L
        const val BLOCKING = LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_LAYOUT_IN_SCREEN or LayoutParams.FLAG_LAYOUT_NO_LIMITS or LayoutParams.FLAG_KEEP_SCREEN_ON
    }
}
