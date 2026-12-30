package nl.tablora.agent

import android.app.Activity
import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Display
import java.nio.ByteBuffer

/**
 * The screen as H.264 video, which is much smoother than separate images. Android only allows that with its own permission for recording the screen:
 * given over adb once (see [granted]), or by somebody at the tablet, which holds until the tablet locks or restarts, or somebody ends it.
 * Everything runs on the main thread, except for the encoder.
 *
 * A frame is [1 = complete, 2 = builds on the previous one] [number, 4 bytes] [H.264 with start codes]. A JPEG image starts with FF, so the two cannot be confused.
 */
class ScreenVideo(private val service: MdmService, private val main: Handler, private val send: (ByteArray) -> Boolean) {
    private val thread = HandlerThread("video").apply { start() }
    private val worker = Handler(thread.looper)
    private var projection: MediaProjection? = null
    private var screen: VirtualDisplay? = null
    private var encoder: Encoder? = null
    private var refreshed = 0L
    /** Why the encoder does not work here; tried again whenever somebody starts watching. */
    var error = ""
        private set

    /** Android then gives the permission without asking anybody. */
    val granted get() = service.getSystemService(AppOpsManager::class.java)
        .unsafeCheckOpNoThrow(PROJECT_MEDIA, Process.myUid(), service.packageName) == AppOpsManager.MODE_ALLOWED
    /** There is a permission to record right now. */
    val allowed get() = projection != null
    /** Android shows its question. That is for whoever is at the tablet to answer, so the administrator cannot do that from a distance. */
    val asking get() = RecordActivity.current != null
    private var refused = false

    /** For the administrator: what is needed for video. */
    val way get() = when {
        !Prefs.remoteVideo -> "off"
        error.isNotEmpty() -> "failed"
        granted || allowed -> "ready"
        asking -> "asking"
        refused -> "refused"
        else -> "permission"
    }

    private val displays = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(id: Int) = Unit
        override fun onDisplayRemoved(id: Int) = Unit
        override fun onDisplayChanged(id: Int) {
            val e = encoder ?: return
            // Turned; other changes, such as the brightness, do not matter.
            if (id == Display.DEFAULT_DISPLAY && size().let { (w, h) -> w != e.width || h != e.height }) start()
        }
    }

    init { service.getSystemService(DisplayManager::class.java).registerDisplayListener(displays, main) }

    /** Asks Android, which asks whoever is at the tablet unless the permission is [granted]. */
    fun ask() {
        refused = false
        RecordActivity.show(service)
    }

    /** What Android, or somebody at the tablet, said. */
    fun answered(code: Int, data: Intent?) {
        refused = code != Activity.RESULT_OK || data == null
        if (code != Activity.RESULT_OK || data == null) return
        release()
        try {
            service.foreground(projecting = true) // required before the projection itself
            val p = service.getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data)!!
            p.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    if (projection !== p) return
                    Log.i(TAG, "Android ended recording the screen")
                    release()
                    service.updateWatching()
                }
            }, main)
            projection = p
        } catch (e: Exception) {
            fail(e)
            service.foreground()
        }
    }

    fun retry() { error = "" }

    fun fail(e: Exception) {
        Log.w(TAG, "Video of the screen failed", e)
        error = e.message ?: e.javaClass.simpleName
        release()
    }

    /** Starts, or starts again with a complete image. False when it does not work. */
    fun start(): Boolean {
        val p = projection ?: return false
        try {
            val (width, height, dpi) = size()
            val max = Prefs.remoteKbps * 1000
            val old = encoder
            if (old != null && old.width == width && old.height == height && old.max == max) {
                refresh()
                return true
            }
            old?.stop()
            val new = Encoder(width, height, max)
            encoder = new
            new.live = true
            val shown = screen
            if (shown == null) {
                screen = p.createVirtualDisplay("Tablora", width, height, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, new.surface, null, null)
            } else {
                shown.resize(width, height, dpi)
                shown.surface = new.surface
            }
            return true
        } catch (e: Exception) {
            fail(e)
            return false
        }
    }

    /** Nothing is sent after this, until [start]. */
    fun pause() {
        encoder?.stop()
        encoder = null
        screen?.surface = null
    }

    /** Nobody is watching. A permission that somebody gave stays, because nobody wants to ask that every time; Android keeps showing it. */
    fun stop() {
        pause()
        RecordActivity.current?.cancel()
        if (granted || !Prefs.remoteEnabled || !Prefs.remoteVideo) release()
    }

    fun release() {
        encoder?.stop()
        encoder = null
        screen?.release()
        screen = null
        val p = projection ?: return
        projection = null
        p.stop()
        service.foreground()
    }

    fun close() {
        release()
        service.getSystemService(DisplayManager::class.java).unregisterDisplayListener(displays)
        main.removeCallbacks(refreshSoon)
        thread.quitSafely()
    }

    fun confirmed(n: Int, slow: Boolean) { worker.post { encoder?.confirmed(n, slow) } }

    private val refreshSoon = Runnable { refresh() }

    /** A complete image, also when nothing changes on the screen: Android draws it again for a surface that is new to it. */
    private fun refresh() {
        val e = encoder ?: return
        main.removeCallbacks(refreshSoon)
        val wait = refreshed + REFRESH_MS - SystemClock.uptimeMillis()
        if (wait > 0) {
            main.postDelayed(refreshSoon, wait)
            return
        }
        refreshed = SystemClock.uptimeMillis()
        e.complete()
        screen?.run { surface = null; surface = e.surface }
    }

    /** Width, height and density; the encoder needs even numbers. */
    private fun size(): Triple<Int, Int, Int> {
        val real = Point()
        @Suppress("DEPRECATION")
        service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(real)
        val scale = minOf(1f, Prefs.remoteMaxSide.toFloat() / maxOf(real.x, real.y))
        fun even(v: Int) = (v * scale).toInt() / 2 * 2
        return Triple(even(real.x), even(real.y), service.resources.displayMetrics.densityDpi)
    }

    private inner class Encoder(val width: Int, val height: Int, val max: Int) : MediaCodec.Callback() {
        private val pace = VideoPace(max) // only used on the worker
        private var bitrate = pace.bitrate
        private var config = ByteArray(0)
        private val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        private val gate = Any()
        /** Only changed and used within [gate], so nothing is sent after stopping. */
        var live = false
            set(v) = synchronized(gate) { field = v }
        val surface = try {
            codec.setCallback(this, worker)
            // Not every tablet accepts everything that helps against delay.
            try { configure(true) } catch (e: Exception) { codec.reset(); codec.setCallback(this, worker); configure(false) }
            codec.createInputSurface().also { codec.start() }
        } catch (e: Exception) {
            codec.release()
            throw e
        }

        private fun configure(fast: Boolean) = codec.configure(MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
            setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 3600) // only when asked
            setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, FPS.toFloat())
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000) // makes a still image sharp
            if (fast) {
                // The baseline profile has no frames that wait for later ones, so a decoder can show each one at once.
                setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel41)
                setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                setInteger(MediaFormat.KEY_LATENCY, 1)
                setInteger(MediaFormat.KEY_PRIORITY, 0)
            }
        }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)

        fun complete() = set(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)

        private fun set(key: String, value: Int) = try { codec.setParameters(Bundle().apply { putInt(key, value) }) } catch (e: IllegalStateException) { Log.w(TAG, "The encoder refused $key", e) }

        fun confirmed(n: Int, slow: Boolean) {
            if (pace.confirmed(n, slow, SystemClock.elapsedRealtime())) main.post { if (encoder === this) refresh() }
            follow()
        }

        private fun follow() {
            if (pace.bitrate == bitrate) return
            bitrate = pace.bitrate
            synchronized(gate) { if (live) set(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrate) }
        }

        fun stop() {
            live = false
            try { codec.stop() } catch (e: IllegalStateException) { Log.w(TAG, "Stopping the encoder failed", e) }
            codec.release()
            surface.release()
        }

        override fun onInputBufferAvailable(codec: MediaCodec, index: Int) = Unit
        override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) = Unit
        override fun onError(codec: MediaCodec, e: MediaCodec.CodecException) {
            main.post {
                if (encoder !== this) return@post
                fail(e)
                service.updateWatching()
            }
        }

        override fun onOutputBufferAvailable(codec: MediaCodec, index: Int, info: MediaCodec.BufferInfo): Unit = synchronized(gate) {
            if (!live) return
            val data = codec.getOutputBuffer(index)!!.apply { position(info.offset); limit(info.offset + info.size) }
            val complete = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
            if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) config = ByteArray(info.size).also { data.get(it) }
            else if (info.size > 0) pace.send(complete, SystemClock.elapsedRealtime())?.let { n ->
                // With every complete image, so a viewer can start at each of them.
                val head = if (complete) config else ByteArray(0)
                send(ByteBuffer.allocate(5 + head.size + info.size).put(if (complete) 1 else 2).putInt(n).put(head).put(data).array())
            }
            codec.releaseOutputBuffer(index, false)
            follow()
        }
    }

    private companion object {
        const val TAG = "Tablora"
        /** Not public in the SDK, but the name that adb knows as PROJECT_MEDIA. */
        const val PROJECT_MEDIA = "android:project_media"
        const val FPS = 30
        const val REFRESH_MS = 500L
    }
}

/** Only passes on the question of Android itself, which is not shown when the permission was given over adb. */
class RecordActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        if (savedInstanceState != null) return // turned while the question is shown
        val manager = getSystemService(MediaProjectionManager::class.java)
        // One app instead of the whole screen would be of no use.
        @Suppress("DEPRECATION")
        startActivityForResult(
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            else manager.createScreenCaptureIntent(), 1,
        )
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        answer(resultCode, data)
        finish()
    }

    /** Also when the question disappeared without an answer. */
    override fun onDestroy() {
        if (isFinishing) answer(RESULT_CANCELED, null)
        if (current === this) current = null
        super.onDestroy()
    }

    private var answered = false
    private fun answer(code: Int, data: Intent?) {
        if (answered) return
        answered = true
        current = null
        MdmService.instance?.onRecording(code, data)
    }

    /** Nobody is waiting for the answer any more, which is not a refusal. */
    fun cancel() {
        answered = true
        finishActivity(1)
        finish()
    }

    override fun finish() {
        super.finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }

    companion object {
        /** While the question is open; only used on the main thread. */
        var current: RecordActivity? = null
            private set

        fun show(ctx: Context) = ctx.startActivity(Intent(ctx, RecordActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }
}
