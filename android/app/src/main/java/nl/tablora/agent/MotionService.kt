package nl.tablora.agent

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.Image
import android.media.ImageReader
import android.os.BatteryManager
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.util.Range
import kotlin.math.abs

/** Compares two coarse brightness grids. Independent of Android, so the rules live in one place. */
class MotionDetector {
    private companion object { const val TAG = "TabloraMotion" }

    private var last: IntArray? = null
    private var hits = 0

    fun reset() { last = null; hits = 0 }

    /** True after motion in two comparisons in a row; that filters noise and single flashes. */
    fun moved(grid: IntArray, sensitivity: Int): Boolean {
        val prev = last
        last = grid
        if (prev == null || prev.size != grid.size) return false
        // A change in exposure makes the whole image lighter or darker: that is subtracted.
        val shift = IntArray(grid.size) { grid[it] - prev[it] }.sorted()[grid.size / 2]
        val slack = 100 - sensitivity
        val threshold = 6 + slack / 4
        val cells = 2 + grid.size * slack / 2000
        val changed = grid.indices.filter { abs(grid[it] - prev[it] - shift) > threshold }
        // Tuning: adb shell setprop log.tag.TabloraMotion VERBOSE
        if (Log.isLoggable(TAG, Log.VERBOSE)) {
            Log.v(TAG, "${changed.size}/$cells cells above $threshold, largest ${grid.indices.maxOf { abs(grid[it] - prev[it] - shift) }}, where ${changed.take(12)}")
        }
        hits = if (changed.size >= cells) hits + 1 else 0
        return hits >= 2
    }
}

/**
 * Motion detection with the camera: screen on when someone is in front of it, and optionally off again.
 * A service of its own, because Android requires a separate kind of foreground service for the camera.
 */
class MotionService : Service() {
    private val thread = HandlerThread("motion").apply { start() }
    private val bg = Handler(thread.looper)
    private val detector = MotionDetector()
    private lateinit var cameras: CameraManager
    private lateinit var wake: PowerManager.WakeLock
    private var camera: CameraDevice? = null
    private var reader: ImageReader? = null
    private var opening = false
    private var opened = ""
    private var nextFrame = 0L
    private var ignoreUntil = 0L
    private var screenOn = true

    private val retry = Runnable { openCamera() }
    private val clear = Runnable { motion = false; MdmService.instance?.stateSoon() }
    override fun onBind(intent: Intent?): IBinder? = null

    @SuppressLint("WakelockTimeout")
    override fun onCreate() {
        super.onCreate()
        cameras = getSystemService(CameraManager::class.java)
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:motion")
        val note = Notification.Builder(this, "mdm").setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.motion_active)).setOngoing(true).build()
        try {
            startForeground(2, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
        } catch (e: Exception) {
            // Can happen right after booting; MdmService tries again.
            fail("Android does not allow the camera now: ${e.message}")
            // Stopping without startForeground makes Android crash the app.
            startForeground(2, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            stopSelf()
            return
        }
        wake.acquire()
        instance = this
        MdmService.instance?.seen(wake = false)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (instance === this) bg.post {
            if (opened.isNotEmpty() && opened != Prefs.motionCamera) closeCamera()
            openCamera()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        bg.removeCallbacksAndMessages(null)
        bg.post { closeCamera(); thread.quitSafely() }
        motion = false
        if (wake.isHeld) wake.release()
        super.onDestroy()
    }

    private fun fail(why: String) {
        if (error != why) Log.w(TAG, "Motion detection: $why")
        error = why
        MdmService.instance?.stateSoon()
    }

    // ---------- camera (all on its own thread) ----------
    private fun again(why: String) {
        closeCamera()
        fail(why)
        bg.removeCallbacks(retry)
        bg.postDelayed(retry, 10_000)
    }

    private fun closeCamera() {
        opening = false
        opened = ""
        camera?.close()
        camera = null
        reader?.close()
        reader = null
        detector.reset()
    }

    private fun openCamera() {
        bg.removeCallbacks(retry)
        if (camera != null || opening) return
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return again("The app may not use the camera")
        try {
            val facing = if (Prefs.motionCamera == "back") CameraCharacteristics.LENS_FACING_BACK else CameraCharacteristics.LENS_FACING_FRONT
            val ids = cameras.cameraIdList
            val id = ids.firstOrNull { cameras.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == facing }
                ?: return again(if (ids.isEmpty()) "No camera available" else "This tablet has no camera on that side")
            opening = true
            opened = Prefs.motionCamera
            cameras.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    opening = false
                    camera = device
                    try { capture(device) } catch (e: Exception) { again("The camera does not start: ${e.message}") }
                }

                override fun onDisconnected(device: CameraDevice) { device.close(); again("The camera is in use by another app") }
                override fun onError(device: CameraDevice, code: Int) { device.close(); again("Camera error $code") }
            }, bg)
        } catch (e: Exception) {
            again("The camera is not available: ${e.message}")
        }
    }

    private fun capture(device: CameraDevice) {
        val info = cameras.getCameraCharacteristics(device.id)
        val sizes = info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)!!.getOutputSizes(ImageFormat.YUV_420_888)
        val size = sizes.filter { it.width >= 320 && it.height >= 240 }.minByOrNull { it.width * it.height } ?: sizes.first()
        val r = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2)
        reader = r
        r.setOnImageAvailableListener({ source ->
            source.acquireLatestImage()?.use { image ->
                val now = SystemClock.elapsedRealtime()
                if (now < nextFrame) return@use
                nextFrame = now + FRAME_MS
                // The light of the screen itself must not count as motion. Check directly: the message from Android comes too late.
                val on = getSystemService(PowerManager::class.java).isInteractive
                if (on != screenOn) {
                    screenOn = on
                    ignoreUntil = now + SETTLE_MS
                    detector.reset()
                }
                if (now >= ignoreUntil && detector.moved(grid(image), Prefs.motionSensitivity)) onMotion()
            }
        }, bg)
        val slow = info.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.minWithOrNull(compareBy<Range<Int>> { it.upper }.thenBy { it.lower })
        val request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
            addTarget(r.surface)
            slow?.let { set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, it) }
        }.build()
        device.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR, listOf(OutputConfiguration(r.surface)), { bg.post(it) },
            object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(session: CameraCaptureSession) {
                    try {
                        session.setRepeatingRequest(request, null, bg)
                        error = ""
                        MdmService.instance?.stateSoon()
                    } catch (e: Exception) {
                        again("The camera does not start: ${e.message}")
                    }
                }

                override fun onConfigureFailed(session: CameraCaptureSession) = again("The camera does not support this format")
            }))
    }

    /** Average brightness per cell. Many pixels per cell average out the noise in a dark room. */
    private fun grid(image: Image): IntArray {
        val y = image.planes[0]
        val buf = y.buffer
        val sums = IntArray(COLS * ROWS)
        val counts = IntArray(COLS * ROWS)
        val step = (image.width / 320).coerceAtLeast(1)
        for (row in 0 until image.height step step) for (col in 0 until image.width step step) {
            val cell = row * ROWS / image.height * COLS + col * COLS / image.width
            sums[cell] += buf.get(row * y.rowStride + col * y.pixelStride).toInt() and 0xff
            counts[cell]++
        }
        return IntArray(sums.size) { sums[it] / counts[it].coerceAtLeast(1) }
    }

    private fun onMotion() {
        bg.removeCallbacks(clear)
        bg.postDelayed(clear, HOLD_MS)
        if (!motion) {
            motion = true
            MdmService.instance?.stateSoon()
        }
        MdmService.instance?.seen(Prefs.motionWake)
    }

    companion object {
        private const val TAG = "Tablora"
        private const val COLS = 32
        private const val ROWS = 24
        private const val FRAME_MS = 250L
        private const val SETTLE_MS = 2500L
        private const val HOLD_MS = 10_000L

        @Volatile var instance: MotionService? = null
        @Volatile var motion = false
        @Volatile var error = ""

        /** Starts or stops detection according to the settings; calling it often is harmless. */
        fun sync(ctx: Context) {
            val battery = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val plugged = (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
            val intent = Intent(ctx, MotionService::class.java)
            if (Prefs.motionEnabled && !Prefs.blocked("blockCamera") && (plugged || Prefs.motionOnBattery)) {
                try { ctx.startForegroundService(intent) } catch (e: Exception) { error = "Android does not allow the camera now: ${e.message}" }
            } else {
                ctx.stopService(intent)
                error = if (Prefs.motionEnabled && Prefs.blocked("blockCamera")) "The camera is disabled under Restrictions" else ""
            }
        }
    }
}
