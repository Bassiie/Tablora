package nl.tablora.agent

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject

/** What an administrator wants to show on a lost tablet. [at] identifies this version, so the server knows what has arrived. */
class LostInfo(json: JSONObject) {
    val at = json.getLong("at")
    val message = json.optString("message")
    val phone = json.optString("phone")
    val alarm = json.optBoolean("alarm")
}

/** Covers everything on a lost tablet. */
@SuppressLint("ViewConstructor")
class LostScreen(ctx: Context, info: LostInfo) : ScrollView(ctx) {
    init {
        val pad = (32 * resources.displayMetrics.density).toInt()
        setBackgroundColor(Color.BLACK)
        isFillViewport = true
        isClickable = true
        addView(LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            fun line(value: String, size: Float) = addView(TextView(ctx).apply {
                text = value
                textSize = size
                gravity = Gravity.CENTER
                setTextColor(Color.WHITE)
                setPadding(0, 0, 0, pad / 2)
            })
            line(ctx.getString(R.string.lost_title), 32f)
            if (info.message.isNotEmpty()) line(info.message, 22f)
            if (info.phone.isNotEmpty()) line(ctx.getString(R.string.lost_call, info.phone), 26f)
        })
    }
}

/** Sound on a lost tablet. It keeps trying and never throws, because locking matters more. All on the main thread. */
@SuppressLint("StaticFieldLeak")
object LostAlarm {
    private const val CHECK_MS = 5000L
    private val main = Handler(Looper.getMainLooper())
    private lateinit var ctx: Context
    private var player: MediaPlayer? = null
    private var logged = false

    val playing get() = try { player?.isPlaying == true } catch (e: IllegalStateException) { false }

    private val check = Runnable { run() }

    /** Follows the lost mode; calling it often is harmless. */
    fun sync(context: Context) {
        ctx = context.applicationContext
        run()
    }

    private fun run() {
        main.removeCallbacks(check)
        val audio = ctx.getSystemService(AudioManager::class.java)
        if (Prefs.lost?.alarm != true) {
            stop()
            // Kept in the preferences, so it is also restored after a restart.
            val before = Prefs.alarmVolume
            if (before >= 0) attempt { audio.setStreamVolume(AudioManager.STREAM_ALARM, before, 0) }
            Prefs.alarmVolume = -1
            logged = false
            return
        }
        attempt {
            if (Prefs.alarmVolume < 0) Prefs.alarmVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
            audio.setStreamVolume(AudioManager.STREAM_ALARM, audio.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0)
        }
        if (!playing) {
            stop()
            // Not every tablet has an alarm sound.
            for (type in listOf(RingtoneManager.TYPE_ALARM, RingtoneManager.TYPE_RINGTONE, RingtoneManager.TYPE_NOTIFICATION)) if (player == null) attempt { start(type) }
        }
        main.postDelayed(check, CHECK_MS)
    }

    private fun start(type: Int) {
        val uri = RingtoneManager.getDefaultUri(type) ?: return
        val p = MediaPlayer()
        try {
            p.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            p.setWakeMode(ctx, PowerManager.PARTIAL_WAKE_LOCK)
            p.setDataSource(ctx, uri)
            p.isLooping = true
            p.prepare()
            p.start()
            player = p
        } catch (e: Exception) {
            p.release()
            throw e
        }
    }

    private fun stop() {
        player?.release()
        player = null
    }

    private fun attempt(block: () -> Unit) {
        try { block() } catch (e: Exception) {
            if (!logged) Log.w("Tablora", "The alarm does not work: ${e.message}")
            logged = true
        }
    }
}
