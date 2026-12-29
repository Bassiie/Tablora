package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.admin.DevicePolicyManager
import android.app.admin.WifiSsidPolicy
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.ProxyInfo
import android.net.Uri
import android.net.wifi.WifiManager
import android.net.wifi.WifiSsid
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.UserManager
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Always-on VPN, proxy, wifi rules and private DNS. All on the main thread, except the requests to servers.
 *
 * A wrong setting could cut the tablet off for good, so changed settings are first on trial:
 * - They are only applied while the server is connected, so it is known that the server could be reached before.
 * - Reaching the server for [PROVE_MS] while everything is in effect ends the trial. From then on being offline changes nothing.
 * - Without the server for [FAIL_MS] the previous settings come back. If the server was just down, it stays unreachable with those as well.
 *   So only once it answers again the settings get another try, and after [MAX_TRIES] failures exactly these settings are refused.
 * - A part can take effect much later, such as a VPN app that still has to be installed or set up. Until then the trial stays open. If the
 *   server was reached for [PROVE_MS] without that part, being offline is not held against the settings until the part does take effect.
 */
@SuppressLint("StaticFieldLeak")
object NetworkPolicy {
    private const val TAG = "Tablora"
    private const val FAIL_MS = 180_000L
    private const val PROVE_MS = 60_000L
    private const val MAX_TRIES = 2
    private const val TICK_MS = 15_000L
    private const val SLOW_TICK_MS = 60_000L
    /** Time for answering the server and for adding the wifi networks that arrive together with the settings. */
    private const val START_MS = 3000L
    private const val NONE = "{}"

    /**
     * Settings are compared as text, see [wanted]. [good] worked before, [trial] still has to prove itself; with [back] the good ones
     * are in effect during the trial. Kept in the preferences, so a restart does not end a trial.
     */
    private data class State(
        val good: String = NONE, val trial: String? = null, val back: Boolean = false, val proven: Boolean = false, val tries: Int = 0, val failed: String? = null,
    ) {
        val active get() = if (trial == null || back) good else trial
    }

    private var state: State
        get() = Prefs.network.let { j ->
            fun text(key: String) = if (j.has(key)) j.getString(key) else null
            State(text("good") ?: NONE, text("trial"), j.optBoolean("back"), j.optBoolean("proven"), j.optInt("tries"), text("failed"))
        }
        set(v) {
            Prefs.network = JSONObject().put("good", v.good).put("trial", v.trial).put("back", v.back).put("proven", v.proven).put("tries", v.tries).put("failed", v.failed)
        }

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var ctx: Context
    private val connectivity by lazy { ctx.getSystemService(ConnectivityManager::class.java) }
    private val wifi by lazy { ctx.applicationContext.getSystemService(WifiManager::class.java) }
    /** Without it a sleeping tablet would only find out after waking up that it is cut off. */
    private val lock by lazy {
        ctx.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:network").apply { setReferenceCounted(false) }
    }

    // Since when the server can or cannot be reached. After a restart the time starts again.
    private var reached: Boolean? = null
    private var since = 0L
    private var wasComplete = false
    /** Makes the answer to an older question worthless. */
    private var round = 0

    private val refused = mutableListOf<JSONObject>()
    private var proxySet: String? = null
    private var dnsBusy = false
    private var dnsFailed: String? = null

    private val connected get() = MdmService.instance?.connected == true
    val onTrial get() = state.trial != null

    /** Only what matters, so changing a field that is not used does not start a trial. */
    private fun wanted() = JSONObject().apply {
        val c = Prefs.config
        c.optString("vpnPackage").let { if (it.isNotEmpty()) put("vpn", it).put("lockdown", c.optBoolean("vpnLockdown")) }
        when (c.optString("proxyMode")) {
            "host" -> put("proxy", c.optString("proxyHost")).put("port", c.optInt("proxyPort", 8080)).put("direct", c.optJSONArray("proxyExclude") ?: JSONArray())
            "pac" -> put("pac", c.optString("proxyPac"))
        }
        when (c.optString("wifiMinSecurity")) {
            "personal" -> put("security", DevicePolicyManager.WIFI_SECURITY_PERSONAL)
            "enterprise" -> put("security", DevicePolicyManager.WIFI_SECURITY_ENTERPRISE_EAP)
        }
        c.optString("wifiPolicy").let { if (it == "allow" || it == "deny") put("ssids", c.optJSONArray("wifiSsids") ?: JSONArray()).put("allow", it == "allow") }
        if (c.optBoolean("wifiKeepOn")) put("wifiOn", true)
        when (c.optString("dnsMode")) {
            "automatic" -> put("dns", "")
            "host" -> put("dns", c.optString("dnsHost"))
        }
    }.toString()

    // ---------- trial ----------
    /** Follows the settings; calling it often is harmless. Never throws, because locking matters more. */
    fun sync(context: Context) {
        ctx = context.applicationContext
        val want = wanted()
        // Other settings in between make it possible to try the refused ones again.
        if (state.failed != null && want != state.failed) state = state.copy(failed = null)
        if (state.trial != null && (want == state.good || want == state.failed)) state = State(good = state.good, failed = state.failed)
        put()
        if (state.trial != null && !main.hasCallbacks(tick)) later(TICK_MS)
        main.removeCallbacks(begin)
        if (isNew(want)) main.postDelayed(begin, START_MS)
    }

    private fun isNew(want: String) = state.let { want != it.good && want != it.trial && want != it.failed }

    /** Without a connection nothing happens: the server sends the settings again when it connects. */
    private val begin = Runnable {
        val want = wanted()
        if (connected && Policy.isOwner(ctx) && isNew(want)) start(State(good = state.good, trial = want))
    }

    /** Saved before anything is applied, so not even a crash leaves settings behind that nobody checks. */
    private fun start(next: State) {
        Log.i(TAG, "Network settings: attempt ${next.tries + 1} with ${next.trial}")
        state = next.copy(back = false, proven = false)
        switched()
    }

    private fun undo() {
        Log.w(TAG, "Network settings: the server cannot be reached, back to ${state.good}")
        state = state.copy(back = true, proven = false)
        switched()
        attempt("wifi") { @Suppress("DEPRECATION") wifi.reconnect() }
    }

    private fun switched() {
        round++
        reached = null
        wasComplete = false
        lock.acquire(FAIL_MS + 60_000)
        put()
        later(TICK_MS)
        MdmService.instance?.stateSoon()
    }

    private fun later(ms: Long) {
        main.removeCallbacks(tick)
        main.postDelayed(tick, ms)
    }

    private val tick: Runnable = Runnable {
        val at = round
        if (state.trial == null) return@Runnable
        // A connection that was already open says nothing about new ones, so ask over a new one.
        if (!connected || state.proven) judge(connected)
        else worker.execute {
            val ok = try { Net.ping(Prefs.server, Prefs.serverPin, TabletKey.credentials(Net.client(Prefs.serverPin))); true } catch (e: Exception) { false }
            main.post { if (at == round) judge(ok) }
        }
    }

    private fun judge(ok: Boolean) {
        val s = state
        val trial = s.trial ?: return
        val now = SystemClock.uptimeMillis()
        if (ok != reached) { reached = ok; since = now }
        if (s.back) {
            if (!ok || wanted() != trial) return later(TICK_MS)
            // With the previous settings the server does answer.
            if (s.tries + 1 < MAX_TRIES) return start(s.copy(tries = s.tries + 1))
            Log.w(TAG, "Network settings: refused after $MAX_TRIES attempts")
            state = State(good = s.good, failed = trial)
            MdmService.instance?.stateSoon()
            return
        }
        val complete = complete()
        if (complete != wasComplete) { wasComplete = complete; if (ok) since = now }
        if (complete && s.proven) {
            state = s.copy(proven = false)
            since = now
            lock.acquire(FAIL_MS + 60_000)
        }
        val lasted = now - since
        if (!ok && !state.proven && lasted >= FAIL_MS) return undo()
        if (ok && lasted >= PROVE_MS) {
            if (complete) {
                Log.i(TAG, "Network settings: the server can be reached, done")
                state = State(good = trial)
                MdmService.instance?.stateSoon()
                return
            }
            if (!state.proven) state = state.copy(proven = true)
        }
        if (!complete) put()
        later(if (state.proven) SLOW_TICK_MS else TICK_MS)
    }

    private fun vpnUp() = @Suppress("DEPRECATION") connectivity.allNetworks.any { connectivity.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }

    /** Everything that was asked for is in effect. */
    private fun complete(): Boolean {
        val p = JSONObject(state.active)
        return refused.isEmpty() && (!p.has("vpn") || vpnUp()) && (p.optString("dns").isEmpty() || dnsHost() == p.getString("dns"))
    }

    // ---------- applying ----------
    private fun problem(msg: String, vararg params: Pair<String, String>) = JSONObject().put("msg", msg).put("params", JSONObject(params.toMap()))

    /** English templates with parameters; the admin page translates them. */
    fun problems(): JSONArray {
        val out = JSONArray()
        if (!::ctx.isInitialized) return out
        val p = JSONObject(state.active)
        if (state.failed != null) out.put(problem("The server could not be reached with the new network settings, so the tablet went back to the previous ones"))
        // Failing to clear something that was never set is no reason to bother anyone.
        if (state.active != NONE) refused.forEach(out::put)
        if (refused.isEmpty() && p.has("vpn") && !vpnUp()) out.put(problem("The VPN is not connected"))
        dnsFailed?.let { if (it == p.optString("dns")) out.put(problem("Private DNS server {host} does not answer", "host" to it)) }
        return out
    }

    private fun attempt(name: String, block: () -> Unit) {
        try { block() } catch (e: Exception) {
            Log.w(TAG, "Android refused the network settings ($name): ${e.message}")
            refused += problem("Android refused a network setting ({name}): {reason}", "name" to name, "reason" to (e.message ?: e.javaClass.simpleName))
        }
    }

    private fun put() {
        val p = JSONObject(state.active)
        val dpm = Policy.dpm(ctx)
        refused.clear()
        attempt("VPN") { vpn(dpm, p) }
        attempt("proxy") { proxy(dpm, p) }
        attempt("wifi") { wifi(dpm, p) }
        attempt("DNS") { dns(dpm, p) }
    }

    /** Android starts this VPN also if [UserManager.DISALLOW_CONFIG_VPN] is set. Setting it again would interrupt the VPN. */
    private fun vpn(dpm: DevicePolicyManager, p: JSONObject) {
        val admin = Policy.admin(ctx)
        val now = dpm.getAlwaysOnVpnPackage(admin)
        val app = p.optString("vpn")
        if (app.isNotEmpty()) {
            val lockdown = p.getBoolean("lockdown")
            // Without this exception a VPN that does not work would make the tablet unmanageable.
            val exempt = setOf(ctx.packageName)
            if (now == app && dpm.isAlwaysOnVpnLockdownEnabled(admin) == lockdown && (!lockdown || dpm.getAlwaysOnVpnLockdownWhitelist(admin) == exempt)) return
            try {
                return dpm.setAlwaysOnVpnPackage(admin, app, lockdown, exempt)
            } catch (e: PackageManager.NameNotFoundException) {
                refused += problem("VPN app {app} is not installed yet", "app" to app)
            } catch (e: UnsupportedOperationException) {
                refused += problem("App {app} cannot be used as an always-on VPN", "app" to app)
            }
        }
        if (now != null) dpm.setAlwaysOnVpnPackage(admin, null, false)
    }

    private fun proxy(dpm: DevicePolicyManager, p: JSONObject) {
        val want = when {
            p.has("proxy") -> ProxyInfo.buildDirectProxy(p.getString("proxy"), p.getInt("port"), p.getJSONArray("direct").texts())
            p.has("pac") -> ProxyInfo.buildPacProxy(Uri.parse(p.getString("pac")))
            else -> null
        }
        // Android does not tell what was set, and loads a PAC file again every time.
        if (proxySet == want.toString()) return
        dpm.setRecommendedGlobalProxy(Policy.admin(ctx), want)
        proxySet = want.toString()
    }

    private fun wifi(dpm: DevicePolicyManager, p: JSONObject) {
        val admin = Policy.admin(ctx)
        val level = p.optInt("security", DevicePolicyManager.WIFI_SECURITY_OPEN)
        if (dpm.minimumRequiredWifiSecurityLevel != level) dpm.minimumRequiredWifiSecurityLevel = level
        val ssids = p.optJSONArray("ssids")?.let { list ->
            val type = if (p.getBoolean("allow")) WifiSsidPolicy.WIFI_SSID_POLICY_TYPE_ALLOWLIST else WifiSsidPolicy.WIFI_SSID_POLICY_TYPE_DENYLIST
            WifiSsidPolicy(type, list.texts().map { WifiSsid.fromBytes(it.toByteArray()) }.toSet())
        }
        if (dpm.wifiSsidPolicy != ssids) dpm.wifiSsidPolicy = ssids
        val on = p.optBoolean("wifiOn")
        if (dpm.getUserRestrictions(admin).getBoolean(UserManager.DISALLOW_CHANGE_WIFI_STATE) != on) {
            if (on) dpm.addUserRestriction(admin, UserManager.DISALLOW_CHANGE_WIFI_STATE) else dpm.clearUserRestriction(admin, UserManager.DISALLOW_CHANGE_WIFI_STATE)
        }
        @Suppress("DEPRECATION")
        if (on && !wifi.isWifiEnabled) wifi.isWifiEnabled = true
    }

    private fun dnsHost() = Policy.dpm(ctx).run {
        val admin = Policy.admin(ctx)
        if (getGlobalPrivateDnsMode(admin) == DevicePolicyManager.PRIVATE_DNS_MODE_PROVIDER_HOSTNAME) getGlobalPrivateDnsHost(admin) else null
    }

    private fun dns(dpm: DevicePolicyManager, p: JSONObject) {
        val admin = Policy.admin(ctx)
        val host = p.optString("dns")
        if (host.isEmpty()) {
            // Android cannot give the choice back; automatic is what it starts with.
            if ((p.has("dns") || Prefs.dnsSet) && dpm.getGlobalPrivateDnsMode(admin) != DevicePolicyManager.PRIVATE_DNS_MODE_OPPORTUNISTIC) dpm.setGlobalPrivateDnsModeOpportunistic(admin)
            Prefs.dnsSet = p.has("dns")
            return
        }
        if (dnsBusy || dnsHost() == host) return
        dnsBusy = true
        // Android first connects to the DNS server.
        worker.execute {
            val ok = try {
                dpm.setGlobalPrivateDnsModeSpecifiedHost(admin, host) == DevicePolicyManager.PRIVATE_DNS_SET_NO_ERROR
            } catch (e: Exception) {
                Log.w(TAG, "Private DNS $host: ${e.message}")
                false
            }
            main.post {
                dnsBusy = false
                dnsFailed = host.takeUnless { ok }
                if (ok) Prefs.dnsSet = true
                // The settings may have changed in the meantime.
                if (ok && Policy.isOwner(ctx)) put()
                MdmService.instance?.stateSoon()
            }
        }
    }

    private fun JSONArray.texts() = List(length()) { getString(it) }
}
