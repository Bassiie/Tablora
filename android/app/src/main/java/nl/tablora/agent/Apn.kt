package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.telephony.CarrierConfigManager
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import android.telephony.data.ApnSetting
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Which APNs are in effect, as text. [good] worked before, [trial] still has to prove itself; with [back] the good ones are in effect during the
 * trial. [failed] is refused until something else is asked for.
 */
data class ApnTrial(val good: String = NONE, val trial: String? = null, val back: Boolean = false, val tries: Int = 0, val failed: String? = null) {
    val active get() = if (trial == null || back) good else trial

    fun want(list: String): ApnTrial = when (list) {
        good -> ApnTrial(good)
        trial -> this
        failed -> copy(trial = null, back = false, tries = 0)
        else -> ApnTrial(good, trial = list)
    }

    /** [ok]: it works, or not, since [lasted] milliseconds. If the server was just down, it is not the fault of the APNs, so they get another try. */
    fun judge(ok: Boolean, lasted: Long): ApnTrial = when {
        trial == null -> this
        back -> if (!ok) this else if (tries + 1 < MAX_TRIES) copy(back = false, tries = tries + 1) else ApnTrial(good, failed = trial)
        !ok && lasted >= FAIL_MS -> copy(back = true)
        ok && lasted >= PROVE_MS -> ApnTrial(trial)
        else -> this
    }

    companion object {
        const val NONE = "[]"
        const val FAIL_MS = 180_000L
        const val PROVE_MS = 60_000L
        private const val MAX_TRIES = 2
    }
}

/**
 * The APNs of the profiles. Android calls them override APNs: only a Device Owner can add them, and once they are on it uses no others.
 *
 * Wrong ones could cut the tablet off for good, so changed ones are on trial as in [NetworkPolicy]. But over wifi nothing can be said about them:
 * only the time without wifi counts, see [blame]. Until then the trial stays open. Everything runs on one thread of its own.
 */
@SuppressLint("StaticFieldLeak")
object Apn {
    private const val TAG = "Tablora"
    private const val TICK_MS = 15_000L
    private val TYPES = mapOf(
        "default" to ApnSetting.TYPE_DEFAULT, "mms" to ApnSetting.TYPE_MMS, "supl" to ApnSetting.TYPE_SUPL, "dun" to ApnSetting.TYPE_DUN,
        "ims" to ApnSetting.TYPE_IMS, "xcap" to ApnSetting.TYPE_XCAP, "ia" to ApnSetting.TYPE_IA,
    )
    private val PROTOCOLS = mapOf("ip" to ApnSetting.PROTOCOL_IP, "ipv6" to ApnSetting.PROTOCOL_IPV6, "ipv4v6" to ApnSetting.PROTOCOL_IPV4V6)
    private val AUTH = mapOf("none" to ApnSetting.AUTH_TYPE_NONE, "pap" to ApnSetting.AUTH_TYPE_PAP, "chap" to ApnSetting.AUTH_TYPE_CHAP, "papchap" to ApnSetting.AUTH_TYPE_PAP_OR_CHAP)

    private val worker = Executors.newSingleThreadScheduledExecutor()
    private lateinit var ctx: Context
    private val connectivity by lazy { ctx.getSystemService(ConnectivityManager::class.java) }
    /** Without it a sleeping tablet would only find out after waking up that it is cut off. */
    private val lock by lazy {
        ctx.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:apn").apply { setReferenceCounted(false) }
    }
    private var ticking: ScheduledFuture<*>? = null
    // Since when it works or not. Null while nothing can be said about it.
    private var works: Boolean? = null
    private var since = 0L
    private var checked = 0L
    @Volatile private var refused = emptyList<JSONObject>()
    /** For the admin page; null if there is nothing to tell. */
    @Volatile var status: String? = null
        private set

    private var state: ApnTrial
        get() = Prefs.apn.let { j ->
            fun text(key: String) = if (j.has(key)) j.getString(key) else null
            ApnTrial(text("good") ?: ApnTrial.NONE, text("trial"), j.optBoolean("back"), j.optInt("tries"), text("failed"))
        }
        set(v) {
            Prefs.apn = Prefs.apn.put("good", v.good).put("trial", v.trial).put("back", v.back).put("tries", v.tries).put("failed", v.failed)
        }

    /** English templates with parameters; the admin page translates them. */
    fun problems(): List<JSONObject> = refused

    /** What the server wants, so it can be reached now. */
    fun sync(context: Context, want: JSONArray) {
        start(context)
        run {
            val list = want.toString()
            val next = if (telephony()) state.want(list) else ApnTrial(list)
            if (next.trial != null && next.trial != state.trial) Log.i(TAG, "APNs: trying out ${names(next.trial)}")
            change(next)
        }
    }

    /** After a start or a change of the network or the SIM card; calling it often is harmless. */
    fun follow(context: Context) {
        start(context)
        run { change(state) }
    }

    /** There is a connection to the server. */
    fun connected() {
        if (!::ctx.isInitialized) return
        run {
            if (state.trial == null && onMobile() == true) Prefs.apn = Prefs.apn.put("mobile", true)
            change(state)
        }
    }

    /** Before Device Owner is given up: the APNs would otherwise stay behind. */
    fun release(context: Context) {
        start(context)
        worker.submit {
            Prefs.apn = JSONObject()
            if (telephony()) put(JSONArray())
            settle()
        }.get(20, TimeUnit.SECONDS)
    }

    private fun start(context: Context) {
        if (::ctx.isInitialized) return
        ctx = context.applicationContext
        // Another SIM card can need other APNs, or none of ours.
        ctx.registerReceiver(object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) = follow(c)
        }, IntentFilter(CarrierConfigManager.ACTION_CARRIER_CONFIG_CHANGED).apply { addAction(SubscriptionManager.ACTION_DEFAULT_SUBSCRIPTION_CHANGED) })
    }

    private fun run(block: () -> Unit) = worker.execute {
        try { block() } catch (e: Exception) { Log.w(TAG, "APNs: ${e.message}") }
    }

    // ---------- trial ----------
    /** Saved before anything is applied, so not even a crash leaves APNs behind that nobody checks. */
    private fun change(next: ApnTrial) {
        if (next != state) {
            state = next
            works = null
        }
        if (Policy.isOwner(ctx) && telephony()) put(JSONArray(next.active))
        settle()
        if (next.trial != null) later(TICK_MS)
    }

    private fun later(ms: Long) {
        ticking?.cancel(false)
        ticking = worker.schedule({ try { tick() } catch (e: Exception) { Log.w(TAG, "APNs: ${e.message}"); later(TICK_MS) } }, ms, TimeUnit.MILLISECONDS)
    }

    private fun tick() {
        val s = state
        if (s.trial == null || !Policy.isOwner(ctx)) return
        val mobile = onMobile()
        // Over wifi there is nothing to do; losing it calls [follow].
        if (!s.back && mobile == null) { works = null; settle(); return }
        val ok = if (s.back) reached() else mobile == true && works()
        val now = SystemClock.elapsedRealtime()
        if (ok != works) {
            works = ok
            since = now
            if (!ok && !s.back) lock.acquire(ApnTrial.FAIL_MS + 60_000)
        } else if (!ok && !s.back) since += ((now - checked) * (1 - blame(s))).toLong()
        checked = now
        val next = s.judge(ok, now - since)
        if (next != s) {
            Log.i(TAG, "APNs: " + when {
                next.back -> "mobile data does not work, back to ${names(next.good)}"
                next.failed != null -> "refused ${names(next.failed)}"
                next.trial == null -> "mobile data works, done"
                else -> "attempt ${next.tries + 1} with ${names(next.trial!!)}"
            })
            change(next)
            MdmService.instance?.stateSoon()
        } else {
            settle()
            later(if (s.back) 4 * TICK_MS else TICK_MS)
        }
    }

    /** Null over something else, such as wifi, and false without any network. */
    private fun onMobile(): Boolean? {
        val c = connectivity.getNetworkCapabilities(connectivity.activeNetwork) ?: return false
        return if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) null else if (c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) true else null
    }

    private fun reached() = try { Net.ping(Prefs.server, Prefs.serverPin, TabletKey.credentials(Net.client(Prefs.serverPin))); true } catch (e: Exception) { false }

    /** A server that was never reached over mobile data can be one that only answers on the wifi at home. Then the internet is enough. */
    private fun works() = reached() ||
        (!Prefs.apn.optBoolean("mobile") && connectivity.getNetworkCapabilities(connectivity.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)

    /**
     * How much of the time without a connection counts against the new APNs. Without coverage it hardly does. It cannot be left out: a tablet
     * with a weak signal has no coverage now and then, and 0 can also mean that the modem does not tell.
     */
    @SuppressLint("MissingPermission") // ACCESS_NETWORK_STATE is enough, which lint does not know
    private fun blame(s: ApnTrial): Double {
        val phone = phone()
        val off = !phone.isDataEnabled || Settings.Global.getInt(ctx.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0
        return if (off || effect(JSONArray(s.trial)) == effect(JSONArray(s.good))) 0.0 else if ((phone.signalStrength?.level ?: 0) > 0) 1.0 else 0.1
    }

    // ---------- applying ----------
    private fun telephony() = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
    /** Of the SIM card that is used for mobile data. */
    private fun phone() = ctx.getSystemService(TelephonyManager::class.java).createForSubscriptionId(SubscriptionManager.getDefaultDataSubscriptionId())
    private fun list(a: JSONArray) = List(a.length()) { a.getJSONObject(it) }
    private fun names(text: String) = list(JSONArray(text)).joinToString(prefix = "[", postfix = "]") { it.getString("name") }
    private fun types(a: JSONObject) = a.getJSONArray("types").let { t -> List(t.length()) { t.getString(it) } }

    /** The ones for this SIM card, or nothing: without one for the internet Android is better off with its own. */
    private fun effect(all: JSONArray): String? {
        val operator = phone().simOperator
        val fit = list(all).filter { it.getString("operator") == operator }
        return if (fit.none { "default" in types(it) }) null else fit.toString()
    }

    private fun settle() {
        val s = state
        val before = status
        val none = s.good == ApnTrial.NONE && s.trial == null && s.failed == null
        status = when {
            none || !Policy.isOwner(ctx) -> null
            !telephony() -> "noTelephony"
            s.failed != null -> "failed"
            s.trial != null && effect(JSONArray(s.trial)) != effect(JSONArray(s.good)) -> if (works == null && !s.back) "waiting" else "trial"
            effect(JSONArray(s.active)) == null -> if (s.active == ApnTrial.NONE) null else "otherSim"
            else -> "active"
        }
        if (s.failed != null) refused = refused + JSONObject().put("msg", "Mobile data did not work with the new APNs, so the tablet went back to the previous ones").put("params", JSONObject())
        refused = refused.distinctBy { it.toString() }
        if (status != before) MdmService.instance?.stateSoon()
    }

    private fun setting(a: JSONObject): ApnSetting = ApnSetting.Builder()
        .setEntryName(a.getString("name")).setApnName(a.getString("apn")).setOperatorNumeric(a.getString("operator"))
        .setApnTypeBitmask(types(a).fold(0) { bits, x -> bits or (TYPES[x] ?: 0) })
        .setProtocol(PROTOCOLS.getValue(a.getString("protocol"))).setRoamingProtocol(PROTOCOLS.getValue(a.getString("roaming")))
        .setAuthType(AUTH.getValue(a.getString("auth"))).setUser(a.optString("user")).setPassword(a.optString("password"))
        .setProxyAddress(a.optString("proxy")).setProxyPort(a.optInt("proxyPort", -1))
        .setMmsProxyAddress(a.optString("mmsProxy")).setMmsProxyPort(a.optInt("mmsPort", -1))
        .setMmsc(a.optString("mmsc").takeIf { it.isNotEmpty() }?.let(Uri::parse))
        .setCarrierEnabled(true).build() ?: error("Android refuses these values")

    /** Everything that we set, as Android gives it back. Writing an APN again interrupts mobile data. */
    private fun content(a: ApnSetting) = listOf(
        a.apnName, a.operatorNumeric, a.apnTypeBitmask, a.protocol, a.roamingProtocol, a.authType, a.user.orEmpty(), a.password.orEmpty(),
        a.proxyAddressAsString.orEmpty(), a.proxyPort, a.mmsProxyAddressAsString.orEmpty(), a.mmsProxyPort, a.mmsc?.toString().orEmpty(), a.isEnabled,
    )

    /** All override APNs are ours: nobody but the Device Owner can add them. */
    private fun put(want: JSONArray) {
        val dpm: DevicePolicyManager = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val problems = mutableListOf<JSONObject>()
        fun attempt(name: String, block: () -> Unit) {
            try { block() } catch (e: Exception) {
                Log.w(TAG, "APN $name: ${e.message}")
                problems += JSONObject().put("msg", "APN {name} does not work: {reason}").put("params", JSONObject().put("name", name).put("reason", e.message ?: e.javaClass.simpleName))
            }
        }
        val old = dpm.getOverrideApns(admin).toMutableList()
        val wanted = list(want)
        val names = wanted.map { it.getString("name") }
        // First, because Android refuses one that equals another.
        for (a in old.filter { it.entryName !in names }) attempt(a.entryName) {
            check(dpm.removeOverrideApn(admin, a.id)) { "Android did not remove it" }
            Log.i(TAG, "APN ${a.entryName} was removed")
        }
        for (w in wanted) attempt(w.getString("name")) {
            val next = setting(w)
            val now = old.find { it.entryName == next.entryName }
            if (now != null && content(now) == content(next)) return@attempt
            check(if (now != null) dpm.updateOverrideApn(admin, now.id, next) else dpm.addOverrideApn(admin, next) != -1) { "Android refused it" }
            Log.i(TAG, "APN ${next.entryName} was ${if (now != null) "changed" else "added"}")
        }
        val on = effect(want) != null
        if (dpm.isOverrideApnEnabled(admin) != on) {
            dpm.setOverrideApnsEnabled(admin, on)
            Log.i(TAG, "Own APNs are ${if (on) "on" else "off"}")
        }
        refused = problems
    }
}
