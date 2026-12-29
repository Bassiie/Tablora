package nl.tablora.agent

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.net.ProxySelector
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/** Collects everything that helps to find a problem from a distance. Names are English keys that the admin page translates. */
object Diagnostics {
    private class Answer(val code: Int, val ms: Long, val clockOffMs: Long?)

    private fun ask(http: OkHttpClient, url: String, auth: String?): Answer {
        val client = http.newBuilder().connectTimeout(8, TimeUnit.SECONDS).readTimeout(8, TimeUnit.SECONDS).build()
        val request = Request.Builder().url(url).apply { if (auth != null) header("Authorization", auth) }.build()
        val start = SystemClock.elapsedRealtime()
        return client.newCall(request).execute().use { r ->
            val date = r.headers.getDate("Date")?.time
            Answer(r.code, SystemClock.elapsedRealtime() - start, date?.let { System.currentTimeMillis() - it })
        }
    }

    @Suppress("DEPRECATION")
    fun run(ctx: Context, server: OkHttpClient): JSONObject {
        val checks = JSONArray()
        val facts = JSONObject()
        fun check(name: String, ok: Boolean, detail: String = "") { checks.put(JSONObject().put("name", name).put("ok", ok).put("detail", detail)) }

        try {
            val a = ask(server, "${Prefs.server}/device/ping", TabletKey.credentials(server))
            check("Connection to the server", a.code == 200, "HTTP ${a.code}, ${a.ms} ms")
            a.clockOffMs?.let { check("Clock is right", abs(it) < 120_000, "${it / 1000} s") }
        } catch (e: Exception) {
            check("Connection to the server", false, e.message.orEmpty())
        }
        if (Prefs.url.isNotEmpty()) try {
            val a = ask(Net.client("").newBuilder().proxySelector(ProxySelector.getDefault()).build(), Prefs.url, null) // like the browser
            check("Start page can be reached", a.code < 500, "HTTP ${a.code}, ${a.ms} ms")
        } catch (e: Exception) {
            check("Start page can be reached", false, e.message.orEmpty())
        }
        val connectivity = ctx.getSystemService(ConnectivityManager::class.java)
        val network = connectivity.activeNetwork
        val caps = connectivity.getNetworkCapabilities(network)
        check("Internet access", caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
        check("Device Owner", Policy.isOwner(ctx))
        check("Permission for the remote screen", RemoteService.instance != null)
        check("Permission for file management", Environment.isExternalStorageManager())
        check("Excluded from battery saving", ctx.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName))
        if (Prefs.kioskWanted) check("Kiosk is locked", ctx.getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_LOCKED)
        val disk = StatFs(Environment.getDataDirectory().path)
        check("Enough free storage", disk.availableBytes > disk.totalBytes / 20, "${disk.availableBytes / 1_000_000} MB")
        val battery = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val health = battery?.getIntExtra(BatteryManager.EXTRA_HEALTH, 0) ?: 0
        val healthName = mapOf(
            BatteryManager.BATTERY_HEALTH_GOOD to "Good", BatteryManager.BATTERY_HEALTH_OVERHEAT to "Overheated", BatteryManager.BATTERY_HEALTH_DEAD to "Dead",
            BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE to "Voltage too high", BatteryManager.BATTERY_HEALTH_COLD to "Too cold",
        )[health]
        if (healthName != null) check("Battery health", health == BatteryManager.BATTERY_HEALTH_GOOD, healthName)
        if (Locations.reporting) check("Location", Locations.error.isEmpty(), Locations.error)
        for ((name, error) in listOf("Motion detection" to MotionService.error)) if (error.isNotEmpty()) check(name, false, error)

        val link = connectivity.getLinkProperties(network)
        val wifi = ctx.applicationContext.getSystemService(WifiManager::class.java).connectionInfo
        val up = SystemClock.elapsedRealtime() / 60_000
        facts.put("Running since restart", "${up / 1440} d ${up / 60 % 24} h ${up % 60} min")
        facts.put("Date and time", ZonedDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss VV")))
        if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true) facts.put("Wifi signal", "${wifi.rssi} dBm, ${wifi.frequency} MHz, ${wifi.linkSpeed} Mbps")
        facts.put("IP addresses", link?.linkAddresses?.joinToString { it.address.hostAddress.orEmpty() }.orEmpty())
        facts.put("Gateway", link?.routes.orEmpty().filter { it.isDefaultRoute }.mapNotNull { it.gateway }.filter { !it.isAnyLocalAddress }.joinToString { it.hostAddress.orEmpty() })
        facts.put("DNS servers", link?.dnsServers?.joinToString { it.hostAddress.orEmpty() }.orEmpty())
        facts.put("Battery voltage", "${battery?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0)} mV")

        val exits = JSONArray()
        for (x in ctx.getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(null, 0, 0)) {
            // Skip the helper processes of the WebView, which come and go all the time.
            if (x.processName != ctx.packageName || exits.length() == 10) continue
            exits.put(JSONObject().put("at", x.timestamp).put("reason", "${REASONS[x.reason] ?: "Code ${x.reason}"} ${x.description.orEmpty()}".trim()))
        }
        return JSONObject().put("at", System.currentTimeMillis()).put("checks", checks).put("facts", facts).put("exits", exits).put("log", log())
    }

    /** Without extra permission Android only returns the log lines of this app. */
    private fun log() = try {
        val p = ProcessBuilder("logcat", "-d", "-v", "time", "-t", "400").redirectErrorStream(true).start()
        p.inputStream.bufferedReader().use { it.readText() }.takeLast(60_000)
    } catch (e: Exception) {
        e.message.orEmpty()
    }

    private val REASONS = mapOf(
        ApplicationExitInfo.REASON_CRASH to "Crash", ApplicationExitInfo.REASON_CRASH_NATIVE to "Native crash", ApplicationExitInfo.REASON_ANR to "Not responding",
        ApplicationExitInfo.REASON_LOW_MEMORY to "Low memory", ApplicationExitInfo.REASON_USER_REQUESTED to "Stopped by user or update",
        ApplicationExitInfo.REASON_PACKAGE_UPDATED to "App updated", ApplicationExitInfo.REASON_SIGNALED to "Stopped by Android",
        ApplicationExitInfo.REASON_EXIT_SELF to "Stopped by itself", ApplicationExitInfo.REASON_PERMISSION_CHANGE to "Permission changed",
        ApplicationExitInfo.REASON_OTHER to "Other",
    )
}
