package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.admin.ConnectEvent
import android.app.admin.DnsEvent
import android.app.admin.NetworkEvent
import android.app.admin.SecurityLog
import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * The security log and the network log of Android. Android collects events and tells when there is a batch. We keep those as files until the server
 * confirms them, so nothing gets lost without a connection. Files and sending have a thread of their own.
 */
@SuppressLint("StaticFieldLeak")
object DeviceLogs {
    private const val TAG = "Tablora"
    private const val ROWS = 500
    /** More than this many files without a connection, and the oldest are dropped. */
    private const val MAX_FILES = 400
    private const val HOUR = 3600_000L

    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var ctx: Context
    private var number = 0
    /** Sent, and not confirmed yet. Only one at a time. */
    private var sent: String? = null
    @Volatile private var refused = emptyList<JSONObject>()
    private var plan: Pair<Boolean, Boolean>? = null

    private val dir get() = File(ctx.filesDir, "logs")

    /** English templates with parameters; the admin page translates them. */
    fun problems() = refused

    /** Follows the settings; calling it often is harmless. On the main thread, like everything in [Policy.apply]. */
    fun sync(context: Context) {
        ctx = context.applicationContext
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val found = mutableListOf<JSONObject>()
        fun follow(msg: String, want: Boolean, now: () -> Boolean, set: (Boolean) -> Unit) {
            try {
                if (now() != want) set(want)
            } catch (e: Exception) {
                Log.w(TAG, "$msg: ${e.message}")
                if (want) found += JSONObject().put("msg", msg).put("params", JSONObject().put("reason", e.message ?: e.javaClass.simpleName))
            }
        }
        follow("Android refused the security log: {reason}", Prefs.securityLog, { dpm.isSecurityLoggingEnabled(admin) }) { dpm.setSecurityLoggingEnabled(admin, it) }
        follow("Android refused the network log: {reason}", Prefs.networkLog, { dpm.isNetworkLoggingEnabled(admin) }) { dpm.setNetworkLoggingEnabled(admin, it) }
        refused = found
        val next = Prefs.securityLog to Prefs.networkLog
        if (next == plan) return
        plan = next
        run {
            // What was not sent yet is not for anyone any more.
            dir.listFiles()?.filter { f -> (!next.first && f.name.contains("-security")) || (!next.second && f.name.contains("-network")) }?.forEach { it.delete() }
        }
        MdmService.instance?.foreground()
    }

    private fun run(block: () -> Unit) = worker.execute {
        try { block() } catch (e: Exception) { Log.w(TAG, "Logs: ${e.message}") }
    }

    fun securityAvailable(context: Context) {
        ctx = context.applicationContext
        run {
            val events = Policy.dpm(ctx).retrieveSecurityLogs(Policy.admin(ctx)).orEmpty()
            keep("security", events.map { row(it) })
        }
    }

    fun networkAvailable(context: Context, token: Long) {
        ctx = context.applicationContext
        run {
            val events = Policy.dpm(ctx).retrieveNetworkLogs(Policy.admin(ctx), token).orEmpty()
            keep("network", count(events.mapNotNull(::seen)).map { (s, n) -> JSONArray().put(s.hour).put(s.app).put(s.host).put(s.port).put(n) })
        }
    }

    private fun row(e: SecurityLog.SecurityEvent): JSONArray {
        val data = when (val d = e.data) { null -> emptyList(); is Array<*> -> d.toList(); else -> listOf(d) }
        return JSONArray().put(e.timeNanos / 1_000_000).put(e.tag).put(e.logLevel).put(JSONArray(data.map { it?.toString().orEmpty().take(190) }))
    }

    /** One time that an app used an address. Port 0 is for looking up a name. */
    data class Seen(val hour: Long, val app: String, val host: String, val port: Int)

    private fun seen(e: NetworkEvent): Seen? {
        val hour = e.timestamp - e.timestamp % HOUR
        val app = e.packageName ?: return null
        return when (e) {
            is DnsEvent -> Seen(hour, app, e.hostname ?: return null, 0)
            is ConnectEvent -> Seen(hour, app, e.inetAddress.hostAddress?.substringBefore('%') ?: return null, e.port)
            else -> null
        }
    }

    /** Thousands of events become a few rows, which also says less about exactly when somebody did something. */
    fun count(list: List<Seen>) = list.groupingBy { it }.eachCount()

    private fun keep(kind: String, rows: List<JSONArray>) {
        if (!(if (kind == "security") Prefs.securityLog else Prefs.networkLog)) return
        dir.mkdirs()
        for (part in rows.chunked(ROWS)) {
            val name = "%013d-%04d-%s".format(java.util.Locale.ROOT, System.currentTimeMillis(), number++ % 10_000, kind)
            val tmp = File(dir, "part")
            tmp.writeText(JSONArray(part).toString())
            tmp.renameTo(File(dir, name))
        }
        files().dropLast(MAX_FILES).forEach { it.delete() }
        next()
    }

    /** The oldest first. */
    private fun files() = dir.listFiles().orEmpty().filter { it.name != "part" }.sortedBy { it.name }

    private fun next() {
        if (sent?.let { File(dir, it).exists() } == true) return
        val file = files().firstOrNull() ?: return
        sent = file.name
        val rows = try { JSONArray(file.readText()) } catch (e: Exception) { JSONArray() } // a damaged file only has to go
        MdmService.instance?.sendSoon(JSONObject().put("type", "logs").put("id", file.name).put("kind", file.name.substringAfterLast('-')).put("now", System.currentTimeMillis()).put("rows", rows))
    }

    /** Once per connection: what was on its way may not have arrived. */
    fun connected() { if (::ctx.isInitialized) run { sent = null; next() } }

    fun acknowledged(id: String) = run {
        if (id != sent) return@run
        File(dir, id).delete()
        sent = null
        next()
    }
}
