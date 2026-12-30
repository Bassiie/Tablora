package nl.tablora.agent

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.AppOpsManager
import android.app.PendingIntent
import android.app.usage.NetworkStats
import android.app.usage.NetworkStatsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Data usage and screen time per app, and the monthly limit for mobile data. Android counts by itself; this only reads the totals, every hour
 * while the tablet is awake, when the limit comes close, and when an administrator asks. Everything runs on one thread of its own.
 */
@Suppress("DEPRECATION") // the network types; the replacement is not available to apps
@SuppressLint("StaticFieldLeak")
object Usage {
    private const val TAG = "Tablora"
    private const val HOUR = 3600_000L
    private const val KEEP_DAYS = 40L
    /** How far back to look for what is in front when counting begins. */
    private const val LOOK_BACK = 7 * 24 * HOUR
    /** Android wants some freedom to combine alarms. */
    private const val WINDOW = 10 * 60_000L
    private const val MB = 1_000_000L
    /** Android adds up data per two hours, and takes a proportional part of a block that is only partly asked for. So periods never end now, but later. */
    private const val BUCKET = 2 * HOUR
    private val NETWORKS = listOf(ConnectivityManager.TYPE_MOBILE, ConnectivityManager.TYPE_WIFI)

    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var ctx: Context
    private val network by lazy { ctx.getSystemService(NetworkStatsManager::class.java) }
    private var plan: String? = null
    private var problem: JSONObject? = null
    /** Apps that Android does not let us block, such as other device administrators. */
    private var refused = emptySet<String>()
    private var watching: NetworkStatsManager.UsageCallback? = null
    /** Day on which the last report was made; the days before it were complete. */
    private var reported: LocalDate? = null
    /** There is a report that the server has not confirmed. */
    @Volatile private var waiting = true

    val reporting get() = Prefs.usageData || Prefs.usageScreen
    private val wanted get() = reporting || Prefs.dataLimitMb > 0

    /** Android has no way to grant this ourselves: only adb or the user can. */
    fun allowed(ctx: Context) = when (ctx.getSystemService(AppOpsManager::class.java).unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)) {
        AppOpsManager.MODE_ALLOWED -> true
        AppOpsManager.MODE_DEFAULT -> ctx.checkSelfPermission(Manifest.permission.PACKAGE_USAGE_STATS) == PackageManager.PERMISSION_GRANTED
        else -> false
    }

    /** English template with parameters; the admin page translates it. */
    fun problems() = listOfNotNull(problem)

    /** Follows the settings; calling it often is harmless. */
    fun sync(context: Context) {
        ctx = context.applicationContext
        val next = listOf(Prefs.usageData, Prefs.usageScreen, Prefs.dataLimitMb, Prefs.dataLimitDay, Prefs.dataWarnPercent, Prefs.dataLimitAction).joinToString()
        run {
            val changed = next != plan
            plan = next
            update(changed)
            if (changed) Handler(Looper.getMainLooper()).post { MdmService.instance?.foreground() }
        }
    }

    fun tick(context: Context) {
        ctx = context.applicationContext
        run { update(true) }
    }

    /** For an administrator who asks; waits until the report is on its way, so not on the main thread. */
    fun now(context: Context) {
        ctx = context.applicationContext
        check(wanted) { "Reporting the usage is off" }
        worker.submit { update(true) }.get(50, TimeUnit.SECONDS)
    }

    /** Once per connection, if the last report did not arrive. */
    fun connected() { if (waiting && ::ctx.isInitialized) run { if (waiting && wanted) report() } }

    /** Before Device Owner is given up: a block would otherwise stay behind. */
    fun release(context: Context) {
        ctx = context.applicationContext
        worker.submit { block(false) }.get(20, TimeUnit.SECONDS)
    }

    private fun run(block: () -> Unit) = worker.execute {
        try { block() } catch (e: Exception) { Log.w(TAG, "Usage: ${e.message}") }
    }

    private fun update(send: Boolean) {
        val saved = Prefs.usage
        // Only what happens from now on counts, although Android knows more. It cannot split the block of two hours that is going on.
        if (!Prefs.usageData) saved.remove("dataSince") else if (!saved.has("dataSince")) saved.put("dataSince", System.currentTimeMillis().let { it - it % BUCKET })
        if (!Prefs.usageScreen) saved.remove("screen") else if (allowed(ctx)) saved.put("screen", screenTime(saved.optJSONObject("screen")))
        if (!wanted) saved.remove("confirmed")
        Prefs.usage = saved
        val before = blocked()
        limit()
        schedule()
        if (wanted && (send || before != blocked())) report()
    }

    private fun schedule() {
        val alarms = ctx.getSystemService(AlarmManager::class.java)
        val pi = PendingIntent.getBroadcast(ctx, 0, Intent(ctx, UsageReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        alarms.cancel(pi)
        if (!wanted) return
        val now = System.currentTimeMillis()
        val month = if (Prefs.dataLimitMb > 0) Days.start(month().plusMonths(1), ZoneId.systemDefault()) - now + 1000 else HOUR
        // Does not wake a sleeping tablet; then it follows as soon as the tablet wakes up.
        alarms.setWindow(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + minOf(HOUR, month), WINDOW, pi)
    }

    // ---------- screen time ----------
    private fun screenTime(saved: JSONObject?): JSONObject {
        val zone = ZoneId.systemDefault()
        val now = System.currentTimeMillis()
        val stats = ctx.getSystemService(UsageStatsManager::class.java)
        val from = saved?.getLong("at")?.takeIf { it <= now }
        val old = saved?.optJSONObject("days") ?: JSONObject()
        val first = Days.of(now, zone).minusDays(KEEP_DAYS - 1).toString()
        val days = old.keys().asSequence().filter { it >= first }.associateWithTo(mutableMapOf()) { d ->
            old.getJSONObject(d).let { o -> o.keys().asSequence().associateWithTo(mutableMapOf()) { o.getLong(it) } }
        }
        fun read(time: ScreenTime, begin: Long) {
            val events = stats.queryEvents(begin, now) ?: return
            val e = UsageEvents.Event()
            while (events.getNextEvent(e)) {
                val kind = when (e.eventType) {
                    UsageEvents.Event.ACTIVITY_RESUMED -> ScreenTime.Kind.RESUMED
                    UsageEvents.Event.ACTIVITY_PAUSED -> ScreenTime.Kind.PAUSED
                    UsageEvents.Event.ACTIVITY_STOPPED -> ScreenTime.Kind.STOPPED
                    UsageEvents.Event.SCREEN_NON_INTERACTIVE -> ScreenTime.Kind.SCREEN_OFF
                    UsageEvents.Event.DEVICE_SHUTDOWN -> ScreenTime.Kind.SHUTDOWN
                    UsageEvents.Event.DEVICE_STARTUP -> ScreenTime.Kind.STARTUP
                    else -> continue
                }
                time.event(kind, e.packageName.orEmpty(), e.className.orEmpty(), e.timeStamp)
            }
            time.until(now)
        }
        val time = if (from != null) ScreenTime(zone, from, saved.getJSONObject("open").let { o -> o.keys().asSequence().associateWith(o::getInt) }, days).also { read(it, from) }
        else {
            // The first time only to know what is in front.
            val past = ScreenTime(zone, now - LOOK_BACK).also { read(it, now - LOOK_BACK) }
            ScreenTime(zone, now, past.save(), days)
        }
        return JSONObject().put("at", time.at).put("open", JSONObject(time.save())).put("days", JSONObject(time.days.mapValues { JSONObject(it.value.toMap()) }))
    }

    // ---------- data ----------
    private fun total(type: Int, from: Long, to: Long): Long = network.querySummaryForDevice(type, null, from, to)?.let { it.rxBytes + it.txBytes } ?: 0

    private fun name(uid: Int) = when {
        uid == NetworkStats.Bucket.UID_REMOVED -> "removed"
        uid == NetworkStats.Bucket.UID_TETHERING -> "tethering"
        uid < Process.FIRST_APPLICATION_UID -> "system"
        // Some apps share an id; Android cannot tell those apart.
        else -> ctx.packageManager.getPackagesForUid(uid)?.min() ?: "removed"
    }

    private fun data(from: Long, to: Long): JSONObject {
        val apps = mutableMapOf<String, LongArray>()
        NETWORKS.forEachIndexed { i, type ->
            network.querySummary(type, null, from, to)?.use { stats ->
                val b = NetworkStats.Bucket()
                while (stats.getNextBucket(b)) if (b.rxBytes + b.txBytes > 0) apps.getOrPut(name(b.uid)) { LongArray(2) }[i] += b.rxBytes + b.txBytes
            }
        }
        val (mobile, wifi) = NETWORKS.map { total(it, from, to) }
        return JSONObject().put("mobile", mobile).put("wifi", wifi).put("apps", JSONObject(apps.mapValues { JSONArray(it.value.toList()) }))
    }

    private inline fun <T> NetworkStats.use(block: (NetworkStats) -> T) = try { block(this) } finally { close() }

    // ---------- limit ----------
    private fun month() = Days.month(LocalDate.now(), Prefs.dataLimitDay)
    private fun used() = total(ConnectivityManager.TYPE_MOBILE, Days.start(month(), ZoneId.systemDefault()), System.currentTimeMillis() + BUCKET)

    private fun blocked() = Policy.isOwner(ctx) && Policy.dpm(ctx).getMeteredDataDisabledPackages(Policy.admin(ctx)).isNotEmpty()

    private fun limit() {
        watching?.let(network::unregisterUsageCallback)
        watching = null
        if (!Policy.isOwner(ctx)) return
        try {
            val limit = Prefs.dataLimitMb * MB
            val used = if (limit > 0) used() else 0
            block(limit > 0 && Prefs.dataLimitAction == "block" && used >= limit)
            // Android tells when this much more was used, so the limit does not wait for the next hour.
            val next = listOf(limit * Prefs.dataWarnPercent / 100, limit).filter { it > used }.minOrNull()
            if (next != null) watch(next - used)
            problem = null
        } catch (e: Exception) {
            Log.w(TAG, "Limit for mobile data: ${e.message}")
            problem = JSONObject().put("msg", "The limit for mobile data does not work: {reason}").put("params", JSONObject().put("reason", e.message ?: e.javaClass.simpleName))
        }
    }

    private fun watch(bytes: Long) {
        val callback = object : NetworkStatsManager.UsageCallback() {
            override fun onThresholdReached(networkType: Int, subscriberId: String?) = tick(ctx)
        }
        network.registerUsageCallback(ConnectivityManager.TYPE_MOBILE, null, bytes, callback, Handler(Looper.getMainLooper()))
        watching = callback
    }

    /** Android remembers the list and applies it to every metered network, also after a restart. */
    private fun block(on: Boolean) {
        if (!Policy.isOwner(ctx)) return
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val want = if (on) apps() else emptySet()
        if (want - refused == dpm.getMeteredDataDisabledPackages(admin).toSet()) return
        refused = dpm.setMeteredDataDisabledPackages(admin, want.toList()).toSet()
        Log.i(TAG, "Mobile data is blocked for ${want.size - refused.size} apps")
    }

    /**
     * All apps that use the network, except us, what the settings exempt, and what the tablet itself needs: a VPN app can be the way to our server,
     * and calls can go through an app. The system itself is no app and is never blocked.
     */
    private fun apps(): Set<String> {
        val pm = ctx.packageManager
        val services = listOf("android.net.VpnService", "android.telephony.ims.ImsService").flatMap { pm.queryIntentServices(Intent(it), 0) }.map { it.serviceInfo.packageName }
        val installed = pm.getInstalledPackages(PackageManager.GET_PERMISSIONS)
        val exempt = (Prefs.dataLimitExcept + services + ctx.packageName).toSet()
        val uids = installed.filter { it.packageName in exempt }.map { it.applicationInfo!!.uid }.toSet()
        return installed.filter { p ->
            val uid = p.applicationInfo!!.uid
            uid >= Process.FIRST_APPLICATION_UID && uid !in uids && p.requestedPermissions?.contains(Manifest.permission.INTERNET) == true
        }.map { it.packageName }.toSet()
    }

    // ---------- report ----------
    /** All days that the server has not confirmed, and yesterday and today once more. */
    private fun report() {
        val saved = Prefs.usage
        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        val since = saved.optLong("dataSince")
        val screen = saved.optJSONObject("screen")?.getJSONObject("days")
        val first = listOfNotNull(
            if (Prefs.usageData) Days.of(since, zone) else null, screen?.keys()?.asSequence()?.minOrNull()?.let(LocalDate::parse),
        ).minOrNull() ?: today.plusDays(1)
        val open = saved.optString("confirmed").let { if (it.isEmpty()) first else minOf(LocalDate.parse(it).plusDays(1), today.minusDays(1)) }
        val days = JSONArray()
        var day = maxOf(first, open, today.minusDays(KEEP_DAYS - 1))
        while (day <= today) {
            val o = JSONObject().put("day", day.toString())
            if (Prefs.usageData) o.put("data", data(maxOf(since, Days.start(day, zone)), Days.start(day.plusDays(1), zone)))
            screen?.optJSONObject(day.toString())?.let { apps -> o.put("screen", JSONObject(apps.keys().asSequence().associateWith { apps.getLong(it) / 1000 })) }
            days.put(o)
            day = day.plusDays(1)
        }
        val m = JSONObject().put("type", "usage").put("days", days)
        if (Prefs.dataLimitMb > 0 && problem == null && Policy.isOwner(ctx)) m.put("limit", JSONObject().put("start", month().toString()).put("used", used()).put("blocked", blocked()))
        reported = today
        waiting = true
        MdmService.instance?.sendUsage(m)
    }

    fun acknowledged(days: JSONArray) {
        waiting = false
        run {
            val complete = List(days.length()) { days.getString(it) }.filter { it < reported.toString() }.maxOrNull() ?: return@run
            Prefs.usage = Prefs.usage.put("confirmed", complete)
        }
    }
}

class UsageReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) = Usage.tick(ctx)
}
