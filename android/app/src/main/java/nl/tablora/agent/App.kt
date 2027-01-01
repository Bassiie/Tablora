package nl.tablora.agent

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Prefs.init(this)
        Setup.check(this)
    }
}

/** Local storage: enrollment and the last configuration received, so the kiosk also works without the server. */
object Prefs {
    private lateinit var sp: SharedPreferences

    fun init(ctx: Context) {
        sp = ctx.getSharedPreferences("mdm", Context.MODE_PRIVATE)
    }

    private fun str(key: String) = sp.getString(key, "").orEmpty()

    val server get() = str("server")
    /** Fingerprint of the server certificate; empty for http or a publicly trusted certificate. */
    val serverPin get() = str("serverPin")
    val enrollToken get() = str("enrollToken")
    val name get() = str("name")
    val deviceId get() = str("deviceId")
    /** Token from the enrollment; [TabletKey] logs in with something better and encrypts this. */
    val deviceToken get() = str("deviceToken").ifEmpty { str("deviceTokenSealed").let { if (it.isEmpty()) it else TabletKey.open(it) } }
    val tokenPlain get() = str("deviceToken").isNotEmpty()
    fun sealToken(sealed: String) = sp.edit().putString("deviceTokenSealed", sealed).remove("deviceToken").commit()
    val enrolled get() = deviceId.isNotEmpty()

    /** Permissions have been handled; until then the kiosk does not lock, otherwise the settings cannot be reached. */
    var setupDone
        get() = sp.getBoolean("setupDone", false)
        set(v) { sp.edit().putBoolean("setupDone", v).commit() }

    /** Server, token and fingerprint from the QR code, while nobody has agreed yet; see [Setup.offer]. */
    var offer: JSONObject?
        get() = sp.getString("offer", null)?.let(::JSONObject)
        set(v) { sp.edit().putString("offer", v?.toString()).commit() }

    /** Same server and enrollment, different address. */
    fun move(server: String, pin: String) = sp.edit().putString("server", server.trimEnd('/')).putString("serverPin", pin).commit()

    fun provision(server: String, token: String, name: String, pin: String) {
        unlockedNow = false
        cache = null
        lostCache = null
        // A private DNS server of ours has to be removed later, whoever manages the tablet then.
        sp.edit().clear().putBoolean("dnsSet", dnsSet).putString("server", server.trimEnd('/')).putString("serverPin", pin)
            .putString("enrollToken", token).putString("name", name).commit()
    }

    fun enrolled(id: String, token: String) = sp.edit()
        .putString("deviceId", id).putString("deviceToken", token).remove("deviceTokenSealed").remove("enrollToken").commit()

    @Volatile private var cache: JSONObject? = null
    var config: JSONObject
        get() = cache ?: JSONObject(sp.getString("config", "{}")!!).also { cache = it }
        set(v) {
            cache = v
            sp.edit().putString("config", v.toString()).commit()
        }

    /** Android only tells the address while wifi is on. */
    var wifiMac
        get() = str("wifiMac")
        set(v) { sp.edit().putString("wifiMac", v).apply() }

    /** Rotation was fixed by us and has to be released again for "auto". */
    var rotationSet
        get() = sp.getBoolean("rotationSet", false)
        set(v) { sp.edit().putBoolean("rotationSet", v).apply() }

    /** What Sync added itself, so it can clean up later. */
    var managed: JSONObject
        get() = JSONObject(sp.getString("managed", "{}")!!)
        set(v) { sp.edit().putString("managed", v.toString()).commit() }

    /** See [NetworkPolicy]. */
    var network: JSONObject
        get() = JSONObject(sp.getString("network", "{}")!!)
        set(v) { sp.edit().putString("network", v.toString()).commit() }

    /** See [Apn]. */
    var apn: JSONObject
        get() = JSONObject(sp.getString("apn", "{}")!!)
        set(v) { sp.edit().putString("apn", v.toString()).commit() }

    /** Private DNS was chosen by us and has to go back to automatic later. */
    var dnsSet
        get() = sp.getBoolean("dnsSet", false)
        set(v) { if (v != dnsSet) sp.edit().putBoolean("dnsSet", v).commit() }

    /** Apps that we hid and have to show again once they leave the list. */
    var hiddenNow: Set<String>
        get() = sp.getStringSet("hiddenNow", emptySet())!!.toSet()
        set(v) { sp.edit().putStringSet("hiddenNow", v).apply() }

    /** Permissions ("package permission") and apps that [AppPolicy] changed and has to give back once their rules disappear. */
    var permissionsSet: Set<String>
        get() = sp.getStringSet("permissionsSet", emptySet())!!.toSet()
        set(v) { if (v != permissionsSet) sp.edit().putStringSet("permissionsSet", v).commit() }
    var settingsSet: Set<String>
        get() = sp.getStringSet("settingsSet", emptySet())!!.toSet()
        set(v) { if (v != settingsSet) sp.edit().putStringSet("settingsSet", v).commit() }

    /** What [AndroidSettings] changed: "table name" to { set, old }. */
    var androidSettings: JSONObject
        get() = JSONObject(sp.getString("androidSettings", "{}")!!)
        set(v) { sp.edit().putString("androidSettings", v.toString()).commit() }

    /** See [Messages]. */
    var messages: JSONArray
        get() = JSONArray(sp.getString("messages", "[]")!!)
        set(v) { sp.edit().putString("messages", v.toString()).commit() }

    /** Measured, but not confirmed by the server yet; see [Locations]. */
    var locations: JSONArray
        get() = JSONArray(sp.getString("locations", "[]")!!)
        set(v) { sp.edit().putString("locations", v.toString()).commit() }

    /** What [Usage] counted and until where the server has it. */
    var usage: JSONObject
        get() = JSONObject(sp.getString("usage", "{}")!!)
        set(v) { sp.edit().putString("usage", v.toString()).commit() }

    /** Location was off in Android and we turned it on. */
    var locationSwitched
        get() = sp.getBoolean("locationSwitched", false)
        set(v) { sp.edit().putBoolean("locationSwitched", v).commit() }

    /** For changing the lock code, encrypted; see [ScreenLock]. */
    var lockToken
        get() = str("lockToken")
        set(v) { sp.edit().putString("lockToken", v).commit() }

    /** The lock code came from the server and was not removed from there. */
    var lockCodeSet
        get() = sp.getBoolean("lockCodeSet", false)
        set(v) { if (v != lockCodeSet) sp.edit().putBoolean("lockCodeSet", v).commit() }

    // ---------- lost mode ----------
    @Volatile private var lostCache: LostInfo? = null

    /** Set while the tablet is marked as lost. Kept apart from [config], so it does not depend on profiles and survives a restart. */
    val lost get() = lostCache ?: sp.getString("lost", null)?.let { LostInfo(JSONObject(it)) }?.also { lostCache = it }

    fun setLost(json: JSONObject?) {
        val info = json?.let(::LostInfo)
        sp.edit().putString("lost", json?.toString()).commit()
        lostCache = info
    }

    /** Volume of alarms before lost mode raised it, or -1. */
    var alarmVolume
        get() = sp.getInt("alarmVolume", -1)
        set(v) { if (v != alarmVolume) sp.edit().putInt("alarmVolume", v).commit() }

    // ---------- unlocking with the PIN or remotely ----------
    @Volatile private var unlockedNow = false

    /** Unlocked at some point and not locked since; the time may be over. */
    private val unlockGiven get() = unlockedNow || (unlockPersistent && sp.getBoolean("unlocked", false))

    /** Time to lock again; 0 is never automatically. */
    val relockAt get() = if (unlocked) sp.getLong("relockAt", 0) else 0L

    /** The time to lock again has passed, but that has not been handled yet. */
    val relockDue get() = unlockGiven && sp.getLong("relockAt", 0).let { it > 0 && System.currentTimeMillis() >= it }

    /** The current unlock came from the server, not from the PIN. */
    val unlockedRemotely get() = unlocked && sp.getBoolean("unlockedRemotely", false)

    var unlocked: Boolean
        get() {
            if (!unlockGiven) return false
            val until = sp.getLong("relockAt", 0)
            return until == 0L || System.currentTimeMillis() < until
        }
        set(v) = setUnlocked(v, config.optLong("unlockMinutes"), false)

    /** Remote unlock: always ends after [minutes], whatever the settings say. */
    fun unlockFor(minutes: Long) = setUnlocked(true, minutes, true)

    private fun setUnlocked(v: Boolean, minutes: Long, remotely: Boolean) {
        sp.edit().putBoolean("unlocked", v).putBoolean("unlockedRemotely", v && remotely)
            .putLong("relockAt", if (v && minutes > 0) System.currentTimeMillis() + minutes * 60_000 else 0).commit()
        unlockedNow = v
    }

    // ---------- wrong PINs ----------
    /** Since the last right one; also counts on after a restart, which would otherwise be a way around the waiting time. */
    val pinFails get() = sp.getInt("pinFails", 0)
    private val pinDelay get() = PinDelay.after(pinFails)

    /** How long nobody can try, in milliseconds. Never longer than the delay, because the clock can have been set back. */
    val pinWait get() = (sp.getLong("pinBlockedUntil", 0) - System.currentTimeMillis()).coerceIn(0, pinDelay)

    fun wrongPin() {
        sp.edit().putInt("pinFails", pinFails + 1).commit()
        sp.edit().putLong("pinBlockedUntil", System.currentTimeMillis() + pinDelay).commit()
    }

    fun rightPin() { if (pinFails > 0) sp.edit().remove("pinFails").remove("pinBlockedUntil").commit() }

    // ---------- settings; defaults equal to server/src/schema.js ----------
    private fun list(key: String) = config.optJSONArray(key)?.let { a -> List(a.length()) { a.getString(it) } }.orEmpty()

    val url get() = config.optString("url")
    val zoom get() = config.optInt("zoom", 100)
    val idleReturnSec get() = config.optLong("idleReturnSec")
    val autoReloadMin get() = config.optLong("autoReloadMin")
    val loadTimeoutSec get() = config.optLong("loadTimeoutSec", 20)
    val retrySec get() = config.optLong("retrySec", 10)
    val allowedHosts get() = list("allowedHosts")
    val allowedUrls get() = list("allowedUrls")
    val blockedUrls get() = list("blockedUrls")
    val browserBar get() = config.optString("browserBar", "off")
    val pinchZoom get() = config.optBoolean("pinchZoom")
    val webSelection get() = config.optBoolean("webSelection", true)
    val webDialogs get() = config.optBoolean("webDialogs", true)
    val clearOnIdle get() = config.optBoolean("clearOnIdle")
    val clearAt get() = config.optString("clearAt")
    val blockedMessage get() = config.optString("blockedMessage")
    val offlineMessage get() = config.optString("offlineMessage")
    val userAgent get() = config.optString("userAgent")
    val autoplay get() = config.optBoolean("autoplay", true)
    val webCamera get() = config.optBoolean("webCamera", true)
    val webMicrophone get() = config.optBoolean("webMicrophone", true)

    val kioskWanted get() = config.optBoolean("kiosk")
    /** The tablet has to be locked; a lost tablet always, whatever the settings or an unlock say. */
    val kiosk get() = lost != null || (kioskWanted && setupDone && !unlocked)
    val pin get() = config.optString("pin")
    val unlockTaps get() = config.optInt("unlockTaps", 7)
    val unlockCorner get() = config.optString("unlockCorner", "tl")
    private val unlockPersistent get() = config.optBoolean("unlockPersistent")
    val allowedApps get() = list("allowedApps")
    val showStatusBar get() = config.optBoolean("showStatusBar")
    val powerMenu get() = config.optBoolean("powerMenu")
    val launcher get() = config.optString("kioskMode") == "launcher"
    val launcherTitle get() = config.optString("launcherTitle")
    /** Name and address of the web pages in the menu. */
    val launcherLinks get() = list("launcherLinks").map { it.substringBefore('|').trim() to it.substringAfter('|').trim() }
    val menuBackground get() = config.optString("menuBackground")
    /** Ids of files; see [Look]. */
    val menuImage get() = config.optString("menuImage")
    val menuLogo get() = config.optString("menuLogo")
    val menuTextColor get() = config.optString("menuTextColor")
    val menuIconSize get() = config.optString("menuIconSize", "normal")
    val menuClock get() = config.optBoolean("menuClock")
    val menuText get() = config.optString("menuText")
    val requiredApps get() = list("requiredApps")
    val hiddenApps get() = list("hiddenApps")

    val keepScreenOn get() = config.optBoolean("keepScreenOn", true)
    val screenTimeoutSec get() = config.optLong("screenTimeoutSec")
    val screenOnAt get() = config.optString("screenOnAt")
    val screenOffAt get() = config.optString("screenOffAt")
    val orientation get() = config.optString("orientation", "auto")
    val autoBrightness get() = config.optBoolean("autoBrightness")

    val lockComplexity get() = config.optString("lockComplexity", "none")
    val lockTimeoutSec get() = config.optLong("lockTimeoutSec")
    val lockWipeFails get() = config.optInt("lockWipeFails")
    val lockNoCamera get() = config.optBoolean("lockNoCamera")
    val lockNoNotifications get() = config.optBoolean("lockNoNotifications")
    val lockNoBiometrics get() = config.optBoolean("lockNoBiometrics")
    val lockNoTrust get() = config.optBoolean("lockNoTrust")

    val motionEnabled get() = config.optBoolean("motionEnabled")
    val motionWake get() = config.optBoolean("motionWake", true)
    val motionOffSec get() = config.optLong("motionOffSec")
    val motionSensitivity get() = config.optInt("motionSensitivity", 60)
    val motionCamera get() = config.optString("motionCamera", "front")
    val motionFrom get() = config.optString("motionFrom")
    val motionUntil get() = config.optString("motionUntil")
    val proximityWake get() = config.optBoolean("proximityWake")
    val motionOnBattery get() = config.optBoolean("motionOnBattery")

    val remoteEnabled get() = config.optBoolean("remoteEnabled", true)
    val remoteNotice get() = config.optBoolean("remoteNotice")
    val remoteClipboard get() = config.optBoolean("remoteClipboard")
    val remoteQuality get() = config.optInt("remoteQuality", 65)
    val remoteMaxSide get() = config.optInt("remoteMaxSide", 1280)
    val remoteIntervalMs get() = config.optLong("remoteIntervalMs", 340)
    val remoteVideo get() = config.optBoolean("remoteVideo", true)
    val remoteKbps get() = config.optInt("remoteKbps", 4000)
    val filesEnabled get() = config.optBoolean("filesEnabled", true)

    val locationEnabled get() = config.optBoolean("locationEnabled")
    val locationIntervalMin get() = config.optLong("locationIntervalMin", 15)

    val usageData get() = config.optBoolean("usageData")
    val usageScreen get() = config.optBoolean("usageScreen")
    val securityLog get() = config.optBoolean("securityLog")
    val networkLog get() = config.optBoolean("networkLog")
    val dataLimitMb get() = config.optLong("dataLimitMb")
    val dataLimitDay get() = config.optInt("dataLimitDay", 1)
    val dataWarnPercent get() = config.optInt("dataWarnPercent", 80)
    val dataLimitAction get() = config.optString("dataLimitAction", "alert")
    val dataLimitExcept get() = list("dataLimitExcept")

    val systemUpdates get() = config.optString("systemUpdates", "default")
    val updateFrom get() = config.optString("updateFrom", "02:00")
    val updateUntil get() = config.optString("updateUntil", "05:00")
    val freezeFrom get() = config.optString("freezeFrom")
    val freezeUntil get() = config.optString("freezeUntil")
    val frpMode get() = config.optString("frpMode", "default")
    /** Ids of Google accounts. */
    val frpAccounts get() = list("frpAccounts")
    val supportMessage get() = config.optString("supportMessage")
    val supportDetails get() = config.optString("supportDetails")
    val lockMessage get() = config.optString("lockMessage")
    val timeZone get() = config.optString("timeZone")
    val speechLanguage get() = config.optString("speechLanguage", "en-US")
    val stateIntervalSec get() = config.optLong("stateIntervalSec", 60)
    val stayConnected get() = config.optBoolean("stayConnected", true)
    /** Safe mode starts without this app, so a lost tablet never allows it. */
    fun blocked(key: String) = config.optBoolean(key) || (key == "blockSafeBoot" && lost != null)
}
