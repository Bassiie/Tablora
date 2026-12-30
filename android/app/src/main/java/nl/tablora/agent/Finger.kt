package nl.tablora.agent

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.accessibilityservice.GestureDescription.StrokeDescription
import android.graphics.Path
import android.graphics.PointF
import android.os.Handler

/**
 * Follows the pointer of the administrator while it is down, instead of repeating a gesture afterwards. Android accepts a gesture in pieces: each one
 * continues where the previous one ended, and in between the finger stays down. All on the main thread.
 */
class Finger(private val service: AccessibilityService, private val main: Handler) : AccessibilityService.GestureResultCallback() {
    private class Touch(var at: PointF) {
        val points = mutableListOf<PointF>()
        var ms = 0L
        var up = false
        var stroke: StrokeDescription? = null
    }

    /** The current one first. A quick second tap can arrive before Android is done with the first. */
    private val touches = ArrayDeque<Touch>()
    private var busy = false
    /** Nobody holds a finger down this long without moving; the connection of the administrator may be gone. */
    private val forgotten = Runnable { up() }

    private val held get() = touches.lastOrNull()?.takeIf { !it.up }

    fun down(at: PointF) {
        up()
        touches += Touch(at)
        next()
    }

    fun move(to: List<PointF>, ms: Long) {
        val t = held ?: return
        t.points += to
        t.ms += ms
        next()
    }

    fun up() {
        (held ?: return).up = true
        next()
    }

    private fun next() {
        main.removeCallbacks(forgotten)
        if (held != null) main.postDelayed(forgotten, HOLD_MS)
        val t = touches.firstOrNull() ?: return
        val previous = t.stroke
        if (busy || (previous != null && t.points.isEmpty() && !t.up)) return
        // As fast as it went, but without falling behind.
        val ms = if (t.points.isEmpty()) TAP_MS else t.ms.coerceIn(TAP_MS, MAX_MS)
        val path = path(listOf(t.at) + t.points)
        t.at = t.points.lastOrNull() ?: t.at
        t.points.clear()
        t.ms = 0
        val stroke = previous?.continueStroke(path, 0, ms, !t.up) ?: StrokeDescription(path, 0, ms, !t.up)
        t.stroke = stroke
        busy = true
        if (!service.dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), this, null)) onCancelled(null)
    }

    override fun onCompleted(gesture: GestureDescription?) {
        busy = false
        if (touches.firstOrNull()?.stroke?.willContinue() == false) touches.removeFirst()
        next()
    }

    /** Somebody touched the tablet, for example; the rest of this movement no longer counts. */
    override fun onCancelled(gesture: GestureDescription?) {
        busy = false
        touches.removeFirstOrNull()
        next()
    }

    companion object {
        private const val HOLD_MS = 15_000L
        private const val TAP_MS = 10L
        private const val MAX_MS = 60L

        fun path(points: List<PointF>) = Path().apply {
            points.forEachIndexed { i, p -> if (i == 0) moveTo(p.x, p.y) else lineTo(p.x, p.y) }
        }
    }
}
