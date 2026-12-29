package nl.tablora.agent

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/** Look of the menu. The images are files that the server adds to the files of the profile. */
object Look {
    private val main = Handler(Looper.getMainLooper())
    private val pool = Executors.newSingleThreadExecutor()
    /** Per use the last image, so returning to the menu does not flicker. Only for the main thread. */
    private val cache = HashMap<String, Pair<String, Bitmap>>()

    private fun file(id: String) = try { Files.resolve(".tablora/$id").takeIf { id.isNotEmpty() && it.isFile } } catch (e: Exception) { null }
    private fun stamp(id: String) = file(id)?.let { "$id ${it.length()} ${it.lastModified()}" }.orEmpty()

    /** Changes when the menu has to be drawn again. */
    val key get() = listOf(Prefs.menuBackground, stamp(Prefs.menuImage), stamp(Prefs.menuLogo), Prefs.menuTextColor, Prefs.menuIconSize, Prefs.menuClock, Prefs.menuText).joinToString("|")

    fun color(text: String) = try { Color.parseColor(text) } catch (e: RuntimeException) { null }

    /** White or nearly black, whichever is easier to read. */
    fun textOn(background: Int) = if (Color.luminance(background) < 0.18f) Color.WHITE else Color.rgb(18, 22, 21)

    fun average(b: Bitmap): Int {
        val small = Bitmap.createScaledBitmap(b, 16, 16, true)
        val px = IntArray(256).also { small.getPixels(it, 0, 16, 0, 0, 16, 16) }
        return Color.rgb(px.sumOf(Color::red) / 256, px.sumOf(Color::green) / 256, px.sumOf(Color::blue) / 256)
    }

    /** Gives the image for a space of this size, right away if it is known. Without a usable file nothing happens and the menu goes without. */
    fun load(id: String, width: Int, height: Int, fill: Boolean, done: (Bitmap) -> Unit) {
        val f = file(id) ?: return
        val key = "${stamp(id)} $width $height"
        val slot = if (fill) "background" else "logo"
        cache[slot]?.let { (k, b) -> if (k == key) return done(b) }
        pool.execute {
            val b = decode(f, width, height, fill) ?: return@execute
            main.post { cache[slot] = key to b; done(b) }
        }
    }

    /** Scales and crops while decoding, so the result is never larger than the space and a photo of any size fits in memory. */
    private fun decode(f: File, width: Int, height: Int, fill: Boolean): Bitmap? = try {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(f)) { d, info, _ ->
            val (w, h) = info.size.width to info.size.height
            check(w.toLong() * h <= 200_000_000) { "The image is too large" }
            d.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val x = width.toFloat() / w
            val y = height.toFloat() / h
            val scale = min(1f, if (fill) max(x, y) else min(x, y))
            val tw = ceil(w * scale).toInt().coerceIn(1, w)
            val th = ceil(h * scale).toInt().coerceIn(1, h)
            if (scale < 1) d.setTargetSize(tw, th)
            if (fill && (tw > width || th > height)) {
                val left = max(0, tw - width) / 2
                val top = max(0, th - height) / 2
                d.crop = Rect(left, top, left + min(tw, width), top + min(th, height))
            }
        }
    } catch (e: Exception) {
        Log.w("Tablora", "The image cannot be shown: ${e.message}")
        null
    } catch (e: OutOfMemoryError) {
        null
    }
}
