package nl.tablora.agent

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.math.roundToLong

/**
 * Reports where the tablet is: if the settings ask for it, as long as it is lost, and once when an administrator asks. Between two measurements
 * nothing listens to the location. Positions never go to the log, because that is part of the diagnostics. All on the main thread, except [now].
 */
@SuppressLint("StaticFieldLeak", "MissingPermission")
object Locations {
    private const val TAG = "Tablora"
    private const val LOST_MINUTES = 15L
    private const val SEARCH_MS = 60_000L
    private const val ASKED_MS = 40_000L
    /** Time that Android needs to start the providers after location was turned on. */
    private const val SETTLE_MS = 2000L
    private const val KEEP = 1000
    private val PROVIDERS = listOf(LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)

    /** [precise] costs more battery. */
    private data class Plan(val minutes: Long, val precise: Boolean)

    private val main = Handler(Looper.getMainLooper())
    private lateinit var ctx: Context
    private val manager by lazy { ctx.getSystemService(LocationManager::class.java) }
    /** Keeps a sleeping tablet awake during a search and while sending the result. */
    private val lock by lazy {
        ctx.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:location").apply { setReferenceCounted(false) }
    }
    private val searches = mutableSetOf<Search>()
    private var plan: Plan? = null
    private val first = Runnable { tick(ctx) }

    /** Why the last measurement for the settings or lost mode failed. */
    @Volatile var error = ""
        private set

    val reporting get() = Prefs.lost != null || Prefs.locationEnabled

    private fun wanted() = when {
        Prefs.lost != null -> Plan(if (Prefs.locationEnabled) minOf(LOST_MINUTES, Prefs.locationIntervalMin) else LOST_MINUTES, true)
        Prefs.locationEnabled -> Plan(Prefs.locationIntervalMin, false)
        else -> null
    }

    fun allowed(ctx: Context) = ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** Follows the settings and lost mode; calling it often is harmless. Never throws, because locking matters more. */
    fun sync(context: Context) {
        ctx = context.applicationContext
        val want = wanted()
        if (want != null) prepare()
        else {
            searches.filter { !it.asked }.forEach { it.stop() }
            save(all().filter { it.optBoolean("asked") })
            error = ""
            restore()
        }
        if (want == plan) return
        plan = want
        main.removeCallbacks(first)
        alarms().cancel(alarm())
        MdmService.instance?.foreground()
        if (want != null) main.postDelayed(first, SETTLE_MS)
    }

    private fun alarms() = ctx.getSystemService(AlarmManager::class.java)

    private fun alarm() = PendingIntent.getBroadcast(
        ctx, 0, Intent(ctx, LocationReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /** Measures and plans the next time; the alarm can also arrive in a new process. */
    fun tick(context: Context) {
        ctx = context.applicationContext
        val want = wanted() ?: return
        // Not exact, so Android can combine it with other work.
        alarms().setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + want.minutes * 60_000, alarm())
        if (searches.any { !it.asked }) return
        search(false, want.precise) { error = it.orEmpty() }
    }

    /** One measurement, also if reporting is off. Waits for the result, so not on the main thread. */
    fun now(context: Context) {
        val result = CompletableFuture<String?>()
        main.post {
            ctx = context.applicationContext
            search(true, true) { result.complete(it) }
        }
        result.get(ASKED_MS + 2 * SETTLE_MS, TimeUnit.MILLISECONDS)?.let { error(it) }
    }

    private fun search(asked: Boolean, precise: Boolean, done: (String?) -> Unit) {
        val wait = prepare()
        val s = Search(asked, precise, done)
        searches += s
        lock.acquire(SEARCH_MS + 2 * SETTLE_MS)
        main.postDelayed(s.start, if (wait) SETTLE_MS else 0)
    }

    /** Gets the permission and turns location on. Returns whether Android needs a moment for that. */
    private fun prepare(): Boolean {
        if (!Policy.isOwner(ctx)) return false
        try {
            val dpm = Policy.dpm(ctx)
            val admin = Policy.admin(ctx)
            // Android wants them in this order. They are never taken back, because that would stop the app.
            for (p in listOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
                if (ctx.checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) dpm.setPermissionGrantState(admin, ctx.packageName, p, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
            }
            if (manager.isLocationEnabled) return false
            Prefs.locationSwitched = true
            dpm.setLocationEnabled(admin, true)
            return true
        } catch (e: Exception) {
            Log.w(TAG, "Android refused the location: ${e.message}")
            return false
        }
    }

    /** Turns location off again if it was off before we needed it. */
    private fun restore() {
        if (!Prefs.locationSwitched || reporting || searches.isNotEmpty() || !Policy.isOwner(ctx)) return
        try {
            Policy.dpm(ctx).setLocationEnabled(Policy.admin(ctx), false)
            Prefs.locationSwitched = false
        } catch (e: Exception) {
            Log.w(TAG, "Location stays on: ${e.message}")
        }
    }

    /** Listens to everything the tablet has until a position is good enough, or takes the best one when the time is up. */
    private class Search(val asked: Boolean, private val precise: Boolean, private val done: (String?) -> Unit) : LocationListener {
        private var best: Location? = null
        private val timeUp = Runnable { finish(if (best == null) "No position found" else null) }

        val start = Runnable {
            if (!allowed(ctx)) return@Runnable finish("The app may not use the location")
            if (!manager.isLocationEnabled) return@Runnable finish("Location is turned off on the tablet")
            val providers = PROVIDERS.filter { manager.hasProvider(it) && manager.isProviderEnabled(it) }
            if (providers.isEmpty()) return@Runnable finish("This tablet cannot determine its location")
            main.postDelayed(timeUp, if (asked) ASKED_MS else SEARCH_MS)
            val request = LocationRequest.Builder(1000)
                .setQuality(if (precise) LocationRequest.QUALITY_HIGH_ACCURACY else LocationRequest.QUALITY_BALANCED_POWER_ACCURACY).build()
            try {
                for (p in providers) manager.requestLocationUpdates(p, request, ctx.mainExecutor, this)
            } catch (e: Exception) {
                finish(e.message ?: e.javaClass.simpleName)
            }
        }

        override fun onLocationChanged(l: Location) {
            // Android can start with an old position.
            if (this !in searches || !l.hasAccuracy() || l.elapsedRealtimeAgeMillis > MAX_AGE_MS) return
            if (l.accuracy < (best?.accuracy ?: Float.MAX_VALUE)) best = l
            if (l.accuracy <= if (precise) 30 else 100) finish(null)
        }

        fun stop() {
            manager.removeUpdates(this)
            main.removeCallbacks(start)
            main.removeCallbacks(timeUp)
            searches -= this
            if (searches.isEmpty() && lock.isHeld) lock.acquire(SEND_MS)
        }

        private fun finish(error: String?) {
            stop()
            if (error == null) best?.let { add(it, asked) }
            restore()
            done(error)
        }
    }

    private const val MAX_AGE_MS = 60_000L
    private const val SEND_MS = 5000L

    // ---------- positions that the server has not confirmed yet ----------
    private fun all() = Prefs.locations.let { a -> List(a.length()) { a.getJSONObject(it) } }
    private fun save(list: List<JSONObject>) { if (list.size != Prefs.locations.length()) Prefs.locations = JSONArray(list) }

    private fun add(l: Location, asked: Boolean) {
        fun round(v: Double) = (v * 1e6).roundToLong() / 1e6
        val p = JSONObject().put("id", UUID.randomUUID().toString()).put("at", System.currentTimeMillis() - l.elapsedRealtimeAgeMillis)
            .put("lat", round(l.latitude)).put("lon", round(l.longitude)).put("accuracy", l.accuracy.roundToLong())
        if (asked) p.put("asked", true)
        Prefs.locations = JSONArray((all() + p).takeLast(KEEP))
        MdmService.instance?.sendLocations()
    }

    /** Null if everything has arrived. `now` lets the server see that our clock is wrong. */
    fun report() = Prefs.locations.takeIf { it.length() > 0 }?.let { JSONObject().put("type", "location").put("now", System.currentTimeMillis()).put("points", it) }

    fun acknowledged(ids: JSONArray) {
        val known = List(ids.length()) { ids.getString(it) }.toSet()
        save(all().filter { it.getString("id") !in known })
    }
}

class LocationReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) = Locations.tick(ctx)
}
