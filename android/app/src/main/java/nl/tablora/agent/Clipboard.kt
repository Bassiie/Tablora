package nl.tablora.agent

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.view.View
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Text on the clipboard, for the remote screen. The text itself never goes into the log. */
object Clipboard {
    private const val MAX = 100_000
    private const val WAIT_MS = 3000L
    private val main = Handler(Looper.getMainLooper())

    /** Marked as sensitive, so Android does not show a preview to whoever is at the tablet. */
    fun set(ctx: Context, text: String) {
        val clip = ClipData.newPlainText("Tablora", text)
        clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
    }

    /** Android only lets the app in front read the clipboard, so an invisible window takes the focus for a moment. Not on the main thread. */
    fun get(service: AccessibilityService): String {
        val windows = service.getSystemService(WindowManager::class.java)
        val result = CompletableFuture<String>()
        val view = object : View(service) {
            override fun onWindowFocusChanged(focused: Boolean) {
                if (!focused || result.isDone) return
                try { result.complete(read(service)) } catch (e: Exception) { result.completeExceptionally(e) }
            }
        }
        val params = LayoutParams(1, 1, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_ALT_FOCUSABLE_IM, PixelFormat.TRANSLUCENT)
        main.post { try { windows.addView(view, params) } catch (e: Exception) { result.completeExceptionally(e) } }
        try {
            return result.get(WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (e: TimeoutException) {
            error("Android gave no access to the clipboard. Turn on and unlock the screen first")
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } finally {
            main.post { if (view.isAttachedToWindow) windows.removeViewImmediate(view) }
        }
    }

    private fun read(ctx: Context): String {
        val clip = ctx.getSystemService(ClipboardManager::class.java).primaryClip ?: error("The clipboard is empty")
        check(clip.description.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE) != true) { "The text on the clipboard is marked as secret, such as a password" }
        val text = List(clip.itemCount) { clip.getItemAt(it).text }.filterNotNull().joinToString("\n")
        check(text.isNotEmpty()) { "There is no text on the clipboard" }
        check(text.length <= MAX) { "The text on the clipboard is too long" }
        return text
    }
}
