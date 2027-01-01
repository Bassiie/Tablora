package nl.tablora.agent

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.database.ContentObserver
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.util.Log
import android.webkit.WebView
import android.widget.Toast
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/** Keeps the connection to the server open and executes commands. */
class MdmService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val pool = Executors.newCachedThreadPool()
    @Volatile private var http = OkHttpClient()
    @Volatile private var transferHttp = http

    private fun newClients() {
        http = Net.client(Prefs.serverPin)
        transferHttp = http.newBuilder().readTimeout(0, TimeUnit.SECONDS).writeTimeout(0, TimeUnit.SECONDS).build()
    }

    @Volatile private var socket: WebSocket? = null
    @Volatile private var open = false
    private var generation = 0
    private var backoffMs = 1000L
    private var ip = ""
    @Volatile private var watching = false
    /** Everybody who watches can show video. */
    private var videoWanted = false
    /** Asked Android once since watching began, so it is not asked over and over when it refuses. */
    private var videoAsked = false
    private lateinit var video: ScreenVideo
    private var tts: TextToSpeech? = null
    private lateinit var cpuLock: PowerManager.WakeLock
    private lateinit var wifiLock: WifiManager.WifiLock

    private val connectTask = Runnable { connect() }
    private val stateTask = object : Runnable {
        override fun run() {
            sendState()
            main.removeCallbacks(this)
            main.postDelayed(this, Prefs.stateIntervalSec * 1000)
        }
    }

    /** Also a second chance when Android still refuses the camera right after booting. */
    private val motionTask = object : Runnable {
        override fun run() {
            MotionService.sync(this@MdmService)
            presence.sync()
            main.removeCallbacks(this)
            if (Prefs.motionEnabled) main.postDelayed(this, 60_000)
        }
    }

    val isWatched get() = watching
    val connected get() = open
    private lateinit var presence: Presence

    /** Someone is there: seen by the camera, or a touch. May be called from any thread. */
    fun seen(wake: Boolean) { main.post { if (wake) presence.wake() else presence.activity() } }

    private val relockTask = Runnable { relock() }

    /** After the setup wizard (QR setup) come to the front to finish. */
    private val wizardDone = object : ContentObserver(main) {
        override fun onChange(selfChange: Boolean) {
            if (wizardFinished()) main.postDelayed({ KioskActivity.show(this@MdmService) }, 1500)
        }
    }

    /** Somebody allowed or refused seeing the usage of apps. */
    private val usageAccess = AppOpsManager.OnOpChangedListener { _, _ -> main.post { hello(); Usage.sync(this) } }

    private fun wizardFinished() = Settings.Global.getInt(contentResolver, Settings.Global.DEVICE_PROVISIONED, 0) == 1

    private val systemEvents = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_POWER_CONNECTED || intent.action == Intent.ACTION_POWER_DISCONNECTED) {
                updateLocks()
                main.postDelayed(motionTask, 1000)
            }
            // The timer for locking again stands still while the tablet sleeps.
            if (intent.action == Intent.ACTION_SCREEN_ON && Prefs.relockDue) relock()
            // Restarts the timers for the screen and for returning to the start screen.
            if (intent.action == Intent.ACTION_SCREEN_ON) KioskActivity.instance?.onUserInteraction() ?: presence.activity()
            stateSoon()
        }
    }

    private val packagesChanged = Runnable {
        Policy.apply(this)
        applyAppPolicy()
        hello()
        KioskActivity.refresh()
    }

    /** Also without the server; the results are reported by the "sync" command. */
    private fun applyAppPolicy() = pool.execute { AppPolicy.apply(this); AndroidSettings.apply(this) }

    /** An app was installed, updated or removed. */
    private val packageEvents = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            main.removeCallbacks(packagesChanged)
            main.postDelayed(packagesChanged, 1500)
        }
    }

    private val networkEvents = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post { if (!open) { backoffMs = 1000; reconnect(0) } }
            Apn.follow(this@MdmService)
        }

        override fun onLost(network: Network) = Apn.follow(this@MdmService)

        override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
            ip = lp.linkAddresses.map { it.address }.firstOrNull { it is Inet4Address }?.hostAddress.orEmpty()
            stateSoon()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    @Suppress("DEPRECATION")
    override fun onCreate() {
        super.onCreate()
        instance = this
        presence = Presence(this, main)
        video = ScreenVideo(this, main) { data -> open && socket?.send(data.toByteString()) == true }
        newClients()
        SystemUpdate.clean(this)
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel("mdm", getString(R.string.channel), NotificationManager.IMPORTANCE_LOW))
        Messages.createChannel(this)
        foreground()

        cpuLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:cpu")
        wifiLock = getSystemService(WifiManager::class.java).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "tablora:wifi")
        updateLocks()
        Policy.apply(this)
        registerReceiver(systemEvents, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        })
        registerReceiver(packageEvents, IntentFilter().apply {
            addAction(Intent.ACTION_PACKAGE_ADDED)
            addAction(Intent.ACTION_PACKAGE_REMOVED)
            addDataScheme("package")
        })
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkEvents)
        tts = TextToSpeech(this) { }
        contentResolver.registerContentObserver(Settings.Global.getUriFor(Settings.Global.DEVICE_PROVISIONED), false, wizardDone)
        getSystemService(AppOpsManager::class.java).startWatchingMode(AppOpsManager.OPSTR_GET_USAGE_STATS, packageName, usageAccess)
        ScheduleReceiver.schedule(this)
        main.postDelayed(motionTask, 3000)
        scheduleRelock()
        reconnect(0)
        main.postDelayed(stateTask, Prefs.stateIntervalSec * 1000)
        if (Prefs.lost != null) KioskActivity.show(this)
        Messages.restore(this)
    }

    /** The notification says so while the location is reported. Android requires a type of its own for as long as the screen can be recorded. */
    fun foreground(projecting: Boolean = video.allowed) {
        val reporting = Locations.reporting
        val seen = listOfNotNull(if (reporting) R.string.location_active else null, if (Usage.reporting) R.string.usage_active else null,
            if (Prefs.securityLog) R.string.security_active else null, if (Prefs.networkLog) R.string.network_active else null)
        val note = Notification.Builder(this, "mdm").setSmallIcon(R.drawable.ic_notification).setContentTitle(getString(R.string.active))
            .setContentText(seen.joinToString("\n", transform = ::getString).ifEmpty { null }).setOngoing(true).build()
        val base = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or if (projecting) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
        // Android refuses this type without the permission, and that must never stop the service.
        if (reporting && Locations.allowed(this)) try {
            return startForeground(1, note, base or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        } catch (e: Exception) {
            Log.w(TAG, "Android does not allow a service for the location: ${e.message}")
        }
        startForeground(1, note, base)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.getBooleanExtra("restart", false) == true) {
            Policy.apply(this)
            newClients()
            backoffMs = 1000
            reconnect(0)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        instance = null
        presence.stop()
        video.close()
        generation++
        main.removeCallbacksAndMessages(null)
        socket?.cancel()
        unregisterReceiver(systemEvents)
        unregisterReceiver(packageEvents)
        contentResolver.unregisterContentObserver(wizardDone)
        getSystemService(AppOpsManager::class.java).stopWatchingMode(usageAccess)
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkEvents)
        tts?.shutdown()
        if (cpuLock.isHeld) cpuLock.release()
        if (wifiLock.isHeld) wifiLock.release()
        pool.shutdownNow()
        super.onDestroy()
    }

    /** Stay reachable on the charger with the screen off; on battery the tablet may sleep. */
    @Suppress("WakelockTimeout")
    private fun updateLocks() {
        val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val plugged = Prefs.stayConnected && (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
        if (plugged && !cpuLock.isHeld) { cpuLock.acquire(); wifiLock.acquire() }
        if (!plugged && cpuLock.isHeld) { cpuLock.release(); wifiLock.release() }
    }

    // ---------- connection (all on the main thread) ----------
    private fun reconnect(delayMs: Long) {
        main.removeCallbacks(connectTask)
        main.postDelayed(connectTask, delayMs)
    }

    private fun retry() {
        reconnect(backoffMs)
        backoffMs = (backoffMs * 2).coerceAtMost(30_000)
    }

    private fun connect() {
        val gen = ++generation
        socket?.cancel()
        open = false
        stopWatching() // the server asks for it again
        if (Prefs.server.isEmpty()) return
        if (!Prefs.enrolled) {
            pool.execute { enroll(gen) }
            return
        }
        val client = http
        pool.execute {
            try {
                val credentials = TabletKey.credentials(client)
                post(gen) { listen(gen, credentials) }
            } catch (e: Exception) {
                post(gen) { lost("logging in failed: ${e.message}") }
            }
        }
    }

    private fun listen(gen: Int, credentials: String) {
        val request = Request.Builder().url("${Prefs.server}/device/ws").header("Authorization", credentials).build()
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = post(gen) {
                open = true
                backoffMs = 1000
                hello()
                sendState()
                sendReceipts()
                sendLocations()
                Usage.connected()
                DeviceLogs.connected()
                Apn.connected()
                KioskActivity.refresh()
            }

            override fun onMessage(webSocket: WebSocket, text: String) = post(gen) { onCommand(JSONObject(text)) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = post(gen) { lost("closed: $reason") }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (response?.code == 401) TabletKey.forget()
                post(gen) { lost("${t.message}") }
            }
        })
    }

    private fun post(gen: Int, block: () -> Unit) { main.post { if (gen == generation) block() } }

    private fun lost(why: String) {
        Log.w(TAG, "Connection lost: $why")
        open = false
        stopWatching()
        retry()
    }

    private fun enroll(gen: Int) {
        try {
            val body = JSONObject().put("token", Prefs.enrollToken).put("name", Prefs.name).toString()
            val req = Request.Builder().url("${Prefs.server}/device/enroll").post(body.toRequestBody("application/json".toMediaType())).build()
            http.newCall(req).execute().use { r ->
                check(r.isSuccessful) { "server answers ${r.code}" }
                val j = JSONObject(r.body!!.string())
                TabletKey.reset()
                Prefs.enrolled(j.getString("deviceId"), j.getString("deviceToken"))
            }
            Log.i(TAG, "Enrolled as ${Prefs.deviceId}")
            post(gen) { reconnect(0) }
        } catch (e: Exception) {
            Log.w(TAG, "Enrolling failed: ${e.message}")
            post(gen) { retry() }
        }
    }

    private fun hello() = send(JSONObject().put("type", "hello").put("info", info()))

    private fun send(m: JSONObject) { if (open) socket?.send(m.toString()) }

    /** [status] is installed, removed, failed or waiting (for confirmation on the tablet). */
    fun reportInstall(status: String, pkg: String, reason: String) =
        send(JSONObject().put("type", "install").put("status", status).put("package", pkg).put("reason", reason))

    /** Repeated on every connection until the server confirms it. */
    fun sendReceipts() { main.post { Messages.receipts().forEach(::send) } }

    /** The same for positions. */
    fun sendLocations() { main.post { Locations.report()?.let(::send) } }

    fun sendSoon(m: JSONObject) { main.post { send(m) } }

    fun stateSoon() {
        main.removeCallbacks(stateTask)
        main.postDelayed(stateTask, 400)
    }

    private fun sendState() {
        if (open) send(JSONObject().put("type", "state").put("state", state()))
    }

    fun onRemoteReady() {
        main.post {
            hello()
            if (watching) startWatching()
        }
    }

    // ---------- commands ----------
    private fun onCommand(m: JSONObject) {
        val id = m.optString("id")
        val cmd = m.getString("cmd")
        val args = m.optJSONObject("args") ?: JSONObject()
        // Many times per second, so without everything around a command.
        if (cmd == "screen.ack") return video.confirmed(args.getInt("n"), args.optBoolean("slow"))
        val onMain = cmd !in BACKGROUND
        val task = Runnable {
            val reply = JSONObject().put("type", "result").put("id", id)
            try {
                val data = if (onMain) runMain(cmd, args) else runBackground(cmd, args)
                reply.put("ok", true)
                if (data != Unit) reply.put("data", data)
            } catch (e: Exception) {
                Log.w(TAG, "Command $cmd failed", e)
                reply.put("ok", false).put("error", e.message ?: e.javaClass.simpleName)
            }
            if (id.isNotEmpty()) send(reply)
        }
        if (onMain) task.run() else pool.execute(task)
    }

    @Suppress("DEPRECATION")
    private fun runMain(cmd: String, a: JSONObject): Any {
        val dpm = Policy.dpm(this)
        when (cmd) {
            "config" -> {
                val wasKiosk = Prefs.kioskWanted
                val pin = Prefs.pin
                Prefs.config = a
                if (Prefs.pin != pin) Prefs.rightPin() // whoever changed it has to be able to use it
                if (!wasKiosk && Prefs.kioskWanted) Prefs.unlocked = false
                try {
                    Policy.apply(this)
                } finally {
                    applyAppPolicy()
                    ScheduleReceiver.schedule(this)
                    updateLocks()
                    motionTask.run()
                    if (watching && Prefs.remoteEnabled) updateWatching() else stopWatching()
                    // Showing turns the screen on and leaves an allowed app, and the configuration also arrives after every reconnect.
                    val locked = getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_LOCKED
                    val awake = getSystemService(PowerManager::class.java).isInteractive
                    if (Prefs.kiosk && (!wasKiosk || KioskActivity.instance == null || (awake && !locked))) KioskActivity.show(this)
                    KioskActivity.refresh()
                }
            }
            "lost" -> lost(a)
            "reload" -> activity().reload()
            "home" -> { KioskActivity.show(this); KioskActivity.instance?.goHome() }
            "clearWebData" -> activity().clearWebData()
            "loadUrl" -> { notLost(); KioskActivity.show(this); activity().load(a.getString("url")) }
            "screen" -> setScreen(a.getBoolean("on"))
            "lock" -> { Policy.requireOwner(this); dpm.lockNow() }
            "relock" -> relock()
            "unlock" -> {
                notLost()
                check(Prefs.kioskWanted) { "Kiosk mode is not on" }
                val minutes = a.getLong("minutes")
                require(minutes in 1..1440) { "Choose a time from 1 to 1440 minutes" }
                Prefs.unlockFor(minutes)
                KioskActivity.unlockChanged(this)
            }
            "wipe" -> {
                Policy.requireOwner(this)
                // Whoever found or stole the tablet should not get past the protection. The lost mode itself may not have arrived yet.
                val keepProtection = Prefs.lost != null || a.optBoolean("lost")
                // Answer first, then erase.
                main.postDelayed({ try { Policy.wipe(this, keepProtection) } catch (e: Exception) { Log.e(TAG, "Erasing failed", e) } }, 1000)
            }
            "brightness" -> {
                Policy.requireOwner(this)
                check(!Prefs.autoBrightness) { "Automatic brightness is on" }
                dpm.setSystemSetting(Policy.admin(this), Settings.System.SCREEN_BRIGHTNESS, (a.getInt("value") * 2.55).roundToInt().coerceAtLeast(1).toString())
            }
            "volume" -> {
                val am = getSystemService(AudioManager::class.java)
                val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                am.setStreamVolume(AudioManager.STREAM_MUSIC, (a.getInt("value") * max / 100.0).roundToInt(), 0)
            }
            "speak" -> tts?.setLanguage(Locale.forLanguageTag(Prefs.speechLanguage)).let { check(tts?.speak(a.getString("text"), TextToSpeech.QUEUE_ADD, null, "mdm") == TextToSpeech.SUCCESS) { "No speech engine available on the tablet" } }
            "message" -> {
                notLost()
                if (Messages.receive(this, a)) {
                    wake()
                    // A screen that still has to start shows the message by itself.
                    KioskActivity.show(this)
                    KioskActivity.instance?.showMessages()
                }
            }
            "message.ack" -> Messages.acknowledged(a.getString("id"))
            "location.ack" -> return Locations.acknowledged(a.getJSONArray("ids"))
            "logs.ack" -> DeviceLogs.acknowledged(a.getString("id"))
            "usage.ack" -> return Usage.acknowledged(a.getJSONArray("days"))
            "reboot" -> {
                Policy.requireOwner(this)
                main.postDelayed({ dpm.reboot(Policy.admin(this)) }, 500)
            }
            "releaseOwner" -> { Policy.release(this); KioskActivity.refresh(); onRemoteReady() }
            "apps.open" -> {
                notLost()
                val pkg = a.getString("package")
                check(!Prefs.kiosk || pkg == packageName || pkg in Prefs.allowedApps) { "This app is not allowed in kiosk mode" }
                startActivity(packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: error("The app cannot be opened"))
            }
            "apps.uninstall" -> Installer.uninstall(this, a.getString("package"))
            "screen.start" -> {
                check(Prefs.remoteEnabled) { "The remote screen is turned off in the settings" }
                wake()
                watching = true
                videoWanted = a.optBoolean("video")
                videoAsked = false
                video.retry()
                startWatching()
                if (Prefs.remoteNotice) Toast.makeText(this, R.string.being_watched, Toast.LENGTH_LONG).show()
            }
            "screen.stop" -> stopWatching()
            // The same viewers, but another way or a complete image is needed.
            "screen.mode" -> if (watching) {
                videoWanted = a.optBoolean("video")
                updateWatching()
            }
            "screen.video" -> {
                notLost()
                check(watching) { "Nobody is watching this tablet" }
                check(Prefs.remoteVideo) { "Video is turned off in the settings" }
                video.retry()
                if (video.allowed) updateWatching() else { wake(); video.ask() }
            }
            "clipboard.set" -> { clipboard(); Clipboard.set(this, a.getString("text")) }
            "screen.black" -> {
                val on = a.getBoolean("on")
                if (on) {
                    notLost()
                    check(watching) { "Nobody is watching this tablet" }
                }
                val remote = RemoteService.instance
                check(remote != null || !on) { "The accessibility service is off on the tablet" }
                remote?.setBlack(on)
            }
            "input.tap", "input.path", "input.down", "input.move", "input.up", "input.text", "input.key" -> if (watching && (!video.asking || a.optString("key") in LEAVE)) RemoteService.instance?.input(cmd, a)
            else -> error("Unknown command; update the app")
        }
        if (!cmd.startsWith("input.") && cmd != "screen.mode") stateSoon()
        return Unit
    }

    private fun notLost() = check(Prefs.lost == null) { "The tablet is in lost mode" }

    /** Also arrives again after a reconnect if the server missed our answer, so only a real change wakes the tablet. */
    private fun lost(a: JSONObject) {
        val changed = Prefs.lost?.at != if (a.getBoolean("on")) a.getLong("at") else null
        if (changed) Prefs.setLost(a.takeIf { it.getBoolean("on") })
        // Whoever finds the tablet has to be able to read the message.
        if (Prefs.lost != null) RemoteService.instance?.setBlack(false)
        try {
            Policy.apply(this)
        } finally {
            if (changed && Prefs.lost != null) wake()
            if (changed) Messages.restore(this)
            if (Prefs.kiosk) KioskActivity.show(this)
            // Locking takes a moment; report it as soon as it has happened.
            main.postDelayed({ stateSoon() }, 3000)
            // Android refuses to lock while another app is still in front; onResume does it then.
            try { KioskActivity.refresh() } catch (e: IllegalArgumentException) { Log.i(TAG, "Locking follows later: ${e.message}") }
        }
    }

    fun setScreen(on: Boolean) {
        if (on) return wake()
        check(Policy.dpm(this).isAdminActive(Policy.admin(this))) { "The app is not a device administrator" }
        Policy.dpm(this).lockNow()
    }

    /** Ends an unlock with the PIN or from the server. */
    private fun relock() {
        Prefs.unlocked = false
        Policy.apply(this)
        if (Prefs.kiosk) KioskActivity.show(this)
        KioskActivity.refresh()
        stateSoon()
    }

    fun scheduleRelock() {
        main.removeCallbacks(relockTask)
        val at = Prefs.relockAt
        if (at > 0) main.postDelayed(relockTask, (at - System.currentTimeMillis()).coerceAtLeast(0) + 200)
    }

    private fun runBackground(cmd: String, a: JSONObject): Any {
        check(Prefs.filesEnabled || !cmd.startsWith("fs.")) { "File management is turned off in the settings" }
        return background(cmd, a)
    }

    /** Only switch when the server answers on the new address and knows this tablet. */
    private fun moveServer(url: String, pin: String) {
        Net.ping(url, pin, TabletKey.credentials(http))
        Prefs.move(url, pin)
        main.postDelayed({ newClients(); backoffMs = 1000; reconnect(0) }, 1000)
    }

    private fun background(cmd: String, a: JSONObject): Any = when (cmd) {
        "server" -> moveServer(a.getString("url"), a.optString("pin"))
        "apps.list" -> apps()
        "apps.describe" -> if (a.has("package")) AppPolicy.describe(this, a.getString("package")) else AppPolicy.apps(this)
        "locate" -> Locations.now(this)
        "usage" -> Usage.now(this)
        "clipboard.get" -> Clipboard.get(clipboard())
        "script" -> Shell.run(this, a.getString("text"), a.getLong("seconds").coerceIn(1, 300)).let {
            JSONObject().put("code", it.code ?: JSONObject.NULL).put("output", it.output).put("timedOut", it.code == null)
        }
        "lock.code", "lock.clear" -> {
            ScreenLock.setCode(this, if (cmd == "lock.code") a.getString("code") else null)
            main.post { Policy.apply(this); KioskActivity.refresh(); stateSoon() }
            Unit
        }
        "systemUpdate" -> SystemUpdate.start(this, a) { id, from -> transferHttp.newCall(request("updates/$id").apply { if (from > 0) header("Range", "bytes=$from-") }.build()).execute() }
        "systemUpdate.cancel" -> SystemUpdate.cancel(a.getString("id"))
        "attest" -> Attestation.run(this, a.getString("challenge"))
        "diagnostics" -> Diagnostics.run(this, http)
        "sync" -> Sync.run(this, a) { id, file -> call(request("files/$id").build()) { r -> file.outputStream().use { r.body!!.byteStream().copyTo(it) } } }
            .also { main.post { KioskActivity.instance?.refreshMenu() } }
        "fs.list" -> Files.list(a.getString("path"))
        "fs.mkdir" -> Files.mkdir(a.getString("path"))
        "fs.delete" -> Files.delete(a.getString("path"))
        "fs.rename" -> Files.rename(a.getString("path"), a.getString("to"))
        "fs.send" -> {
            val f = Files.resolve(a.getString("path"))
            check(f.isFile && f.canRead()) { "The file does not exist or cannot be read" }
            call(request("transfers/${a.getString("transferId")}?name=${URLEncoder.encode(f.name, "UTF-8")}")
                .put(f.asRequestBody("application/octet-stream".toMediaType())).build()) { }
        }
        "fs.receive" -> {
            val f = Files.resolve(a.getString("path"))
            f.parentFile!!.mkdirs()
            download("transfers/${a.getString("transferId")}", File(f.parentFile, ".${f.name}.part"), f)
        }
        "install" -> {
            val apk = File(cacheDir, "update.apk")
            val path = "releases/${a.getString("releaseId")}"
            val parts = a.optJSONArray("parts")
            synchronized(Installer) {
                if (parts != null) installParts(path, List(parts.length()) { parts.getJSONObject(it) }, a.getString("package"))
                else {
                    download("$path/apk", File(cacheDir, "update.part"), apk)
                    Installer.install(this, listOf(apk to a.getString("sha256")), a.getString("package"))
                    apk.delete()
                }
            }
            Unit
        }
        else -> error("Unknown command; update the app")
    }

    /** An app that consists of several APKs, the base first; only downloads what this tablet needs. */
    private fun installParts(path: String, parts: List<JSONObject>, pkg: String) {
        val dir = File(cacheDir, "parts")
        dir.deleteRecursively()
        try {
            check(dir.mkdirs()) { "The folder cannot be created" }
            val chosen = Splits.choose(this, parts.map { it.getString("name") })
            val apks = parts.withIndex().filter { it.value.getString("name") in chosen }.map { (i, p) ->
                val apk = File(dir, "$i.apk")
                download("$path/parts/$i", File(dir, "part"), apk)
                apk to p.getString("sha256")
            }
            Installer.install(this, apks, pkg)
        } finally {
            dir.deleteRecursively()
        }
    }

    private fun activity() = KioskActivity.instance ?: run { KioskActivity.show(this); error("The browser is starting, try again") }

    private fun request(path: String) = Request.Builder().url("${Prefs.server}/device/$path").header("Authorization", TabletKey.credentials(http))

    private fun call(req: Request, block: (Response) -> Unit) = transferHttp.newCall(req).execute().use { r ->
        check(r.isSuccessful) { "The server answers ${r.code}" }
        block(r)
    }

    /** To a temporary file first, so an interrupted transfer damages nothing. */
    private fun download(path: String, tmp: File, target: File) {
        try {
            call(request(path).build()) { r -> tmp.outputStream().use { r.body!!.byteStream().copyTo(it) } }
            check(tmp.renameTo(target)) { "The file cannot be saved" }
        } finally {
            tmp.delete()
        }
    }

    private fun startWatching() {
        checkNotNull(RemoteService.instance) { "The accessibility service is off on the tablet" }
        Protection.screenshots(this)
        updateWatching()
    }

    /** Video if everything for that is there, and separate images otherwise. Also starts again with a complete image. On the main thread. */
    fun updateWatching() {
        val remote = RemoteService.instance
        if (!watching || remote == null) return
        // Video shows what is on the screen, which is the cover while the screen is black.
        val possible = videoWanted && Prefs.remoteVideo && !remote.isBlack && video.error.isEmpty()
        if (possible && video.start()) return remote.stopImages()
        video.pause()
        remote.startCapture { jpeg ->
            val s = socket
            open && s != null && s.queueSize() < 400_000 && s.send(jpeg.toByteString())
        }
        if (possible && !videoAsked && video.granted) {
            videoAsked = true
            video.ask()
        }
    }

    /** The answer of Android to [ScreenVideo.ask]. */
    fun onRecording(code: Int, data: Intent?) {
        video.answered(code, data)
        if (watching) updateWatching() else video.stop()
        stateSoon()
    }

    /** The clipboard belongs to the remote screen, so it is only available while someone is watching. */
    private fun clipboard(): RemoteService {
        check(Prefs.remoteClipboard) { "The clipboard is turned off in the settings" }
        check(watching) { "Nobody is watching this tablet" }
        return RemoteService.instance ?: error("The accessibility service is off on the tablet")
    }

    private fun stopWatching() {
        watching = false
        video.stop()
        RemoteService.instance?.stopCapture()
        Protection.screenshots(this)
    }

    @Suppress("DEPRECATION")
    private fun wake() {
        getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "tablora:wake").acquire(3000)
    }

    // ---------- data ----------
    private fun info() = Hardware.describe(this)
        .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
        .put("android", "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        .put("versionCode", BuildConfig.VERSION_CODE).put("versionName", BuildConfig.VERSION_NAME)
        .put("webview", WebView.getCurrentWebViewPackage()?.versionName)
        .put("deviceOwner", Policy.isOwner(this)).put("remote", RemoteService.instance != null)
        .put("files", Environment.isExternalStorageManager()).put("proximity", presence.hasSensor)
        .put("keyLevel", TabletKey.level).put("sdk", Build.VERSION.SDK_INT).put("patch", Build.VERSION.SECURITY_PATCH)
        .put("usageAccess", Usage.allowed(this))
        .put("device", Build.DEVICE).put("fingerprint", Build.FINGERPRINT).put("buildTime", Build.TIME / 1000)
        .put("adb", Settings.Global.getInt(contentResolver, Settings.Global.ADB_ENABLED, 0) == 1)
        .put("features", JSONArray(listOf("sync", "lost", "messages", "location", "appPolicy", "attestation", "network", "look", "clipboard", "scripts", "androidSettings", "pinLimit", "protection", "splitApks", "nestedSettings", "screenLock", "enterpriseWifi", "screenVideo", "usage", "apn", "liveTouch", "systemUpdate", "logs") + if (Build.VERSION.SDK_INT >= 34) listOf("blackScreen") else emptyList())).put("packages", packages())

    /** Version per app, without the apps that came with the tablet unless they are updated or required. */
    private fun packages() = JSONObject().also { o ->
        val required = Prefs.requiredApps
        for (p in packageManager.getInstalledPackages(0)) {
            val flags = p.applicationInfo!!.flags
            val own = flags and ApplicationInfo.FLAG_SYSTEM == 0 || flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP != 0
            if (own || p.packageName in required) o.put(p.packageName, p.longVersionCode)
        }
    }

    @Suppress("DEPRECATION")
    private fun state(): JSONObject {
        val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val am = getSystemService(AudioManager::class.java)
        val ram = ActivityManager.MemoryInfo().also { getSystemService(ActivityManager::class.java).getMemoryInfo(it) }
        val disk = StatFs(Environment.getDataDirectory().path)
        val wifi = getSystemService(WifiManager::class.java).connectionInfo
        return JSONObject()
            .put("battery", getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
            .put("charging", (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0)
            .put("batteryTemp", (battery?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0) / 10.0)
            .put("batteryVoltage", battery?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0) ?: 0)
            .put("screen", getSystemService(PowerManager::class.java).isInteractive)
            .put("brightness", (Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 0) / 2.55).roundToInt())
            .put("volume", am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / am.getStreamMaxVolume(AudioManager.STREAM_MUSIC))
            .put("locked", getSystemService(ActivityManager::class.java).lockTaskModeState == ActivityManager.LOCK_TASK_MODE_LOCKED)
            .put("pinFails", Prefs.pinFails).put("pinBlockedUntil", if (Prefs.pinWait > 0) System.currentTimeMillis() + Prefs.pinWait else 0)
            .put("lostAt", Prefs.lost?.at ?: 0).put("lostAlarm", LostAlarm.playing)
            .put("unlocked", Prefs.kioskWanted && Prefs.unlocked)
            .put("unlockedRemotely", Prefs.unlockedRemotely).put("relockAt", Prefs.relockAt).put("setupDone", Prefs.setupDone)
            .put("motion", MotionService.motion).put("motionError", MotionService.error)
            .put("near", presence.near).put("proximityError", presence.error)
            .put("currentUrl", KioskActivity.instance?.currentUrl.orEmpty())
            .put("ip", ip).put("black", RemoteService.instance?.isBlack == true)
            .put("video", video.way).put("videoError", video.error)
            .put("policyProblems", JSONArray(Protection.problems() + Usage.problems() + Apn.problems() + DeviceLogs.problems())).put("apn", Apn.status).put("networkProblems", NetworkPolicy.problems()).put("networkTrial", NetworkPolicy.onTrial)
            .put("wifiRssi", wifi.rssi).put("wifiSpeed", wifi.linkSpeed).put("wifiFrequency", wifi.frequency)
            .put("storageFree", disk.availableBytes).put("storageTotal", disk.totalBytes)
            .put("ramFree", ram.availMem).put("ramTotal", ram.totalMem)
            .put("pendingUpdate", Policy.pendingUpdate(this)).put("uptime", SystemClock.elapsedRealtime() / 60_000)
            .also { ScreenLock.report(this, it) }
    }

    private fun apps(): JSONArray {
        val launchable = packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .map { it.activityInfo.packageName }.toSet()
        return JSONArray(packageManager.getInstalledPackages(0).filter { it.packageName in launchable }.map {
            val app = it.applicationInfo!!
            JSONObject().put("package", it.packageName).put("version", it.versionName)
                .put("label", app.loadLabel(packageManager).toString())
                .put("system", app.flags and ApplicationInfo.FLAG_SYSTEM != 0)
        } + Prefs.hiddenNow.mapNotNull { pkg ->
            // Android reports hidden apps as uninstalled.
            val flag = PackageManager.PackageInfoFlags.of(PackageManager.MATCH_UNINSTALLED_PACKAGES.toLong())
            val p = try { packageManager.getPackageInfo(pkg, flag) } catch (e: PackageManager.NameNotFoundException) { return@mapNotNull null }
            JSONObject().put("package", pkg).put("version", p.versionName).put("label", p.applicationInfo!!.loadLabel(packageManager).toString())
                .put("system", true).put("hidden", true)
        })
    }

    companion object {
        private const val TAG = "Tablora"
        /** Keys that make a question of Android go away. */
        private val LEAVE = setOf("back", "home")
        private val BACKGROUND = setOf("sync", "diagnostics", "locate", "usage", "server", "apps.list", "apps.describe", "fs.list", "fs.mkdir", "fs.delete", "fs.rename", "fs.send", "fs.receive", "install", "attest", "clipboard.get", "script", "lock.code", "lock.clear", "systemUpdate", "systemUpdate.cancel")
        @Volatile var instance: MdmService? = null

        fun start(ctx: Context, restart: Boolean = false) {
            ctx.startForegroundService(Intent(ctx, MdmService::class.java).putExtra("restart", restart))
        }
    }
}
