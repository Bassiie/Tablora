package nl.tablora.agent

import android.Manifest
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.app.admin.FreezePeriod
import android.app.admin.SystemUpdatePolicy
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Build
import android.os.UserHandle
import android.os.UserManager
import android.provider.Settings
import android.util.Log
import android.view.Display
import org.json.JSONObject
import java.time.LocalTime
import java.time.MonthDay
import java.util.TimeZone

class AdminReceiver : DeviceAdminReceiver() {
    override fun onProfileProvisioningComplete(context: Context, intent: Intent) = Setup.offer(Setup.extras(intent))
    override fun onPasswordChanged(context: Context, intent: Intent, user: UserHandle) { MdmService.instance?.stateSoon() }
    override fun onSecurityLogsAvailable(context: Context, intent: Intent) = DeviceLogs.securityAvailable(context)
    override fun onNetworkLogsAvailable(context: Context, intent: Intent, batchToken: Long, networkLogsCount: Int) = DeviceLogs.networkAvailable(context, batchToken)
    /** Without this an app in the kiosk could not get a certificate: the screen of Android to choose one is not allowed there. */
    override fun onChoosePrivateKeyAlias(context: Context, intent: Intent, uid: Int, uri: Uri?, alias: String?) = Certificates.choose(Certificates.names, alias)
}

/** Everything that goes through Device Owner. */
object Policy {
    private const val TAG = "Tablora"

    fun dpm(ctx: Context): DevicePolicyManager = ctx.getSystemService(DevicePolicyManager::class.java)
    fun admin(ctx: Context) = ComponentName(ctx, AdminReceiver::class.java)
    fun isOwner(ctx: Context) = dpm(ctx).isDeviceOwnerApp(ctx.packageName)

    fun requireOwner(ctx: Context) = check(isOwner(ctx)) { "The app is not Device Owner" }

    fun apply(ctx: Context) {
        LostAlarm.sync(ctx)
        Locations.sync(ctx)
        Usage.sync(ctx)
        Setup.check(ctx)
        enableRemote(ctx)
        rotate(ctx)
        if (!isOwner(ctx)) return
        val dpm = dpm(ctx)
        val admin = admin(ctx)
        val kiosk = Prefs.kiosk
        val lost = Prefs.lost != null
        val home = ComponentName(ctx, "${ctx.packageName}.HomeAlias")

        for (p in listOf(Manifest.permission.POST_NOTIFICATIONS, Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO, Manifest.permission.READ_PHONE_STATE)) {
            dpm.setPermissionGrantState(admin, ctx.packageName, p, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
        }
        dpm.setLockTaskPackages(admin, if (kiosk) (listOf(ctx.packageName) + if (lost) emptyList() else Prefs.allowedApps).toTypedArray() else emptyArray())
        var features = DevicePolicyManager.LOCK_TASK_FEATURE_NONE
        // Without a home button you cannot get back from another app.
        if (!lost && (Prefs.launcher || Prefs.allowedApps.isNotEmpty())) features = features or DevicePolicyManager.LOCK_TASK_FEATURE_HOME
        if (!lost && Prefs.showStatusBar) features = features or DevicePolicyManager.LOCK_TASK_FEATURE_SYSTEM_INFO
        if (!lost && Prefs.powerMenu) features = features or DevicePolicyManager.LOCK_TASK_FEATURE_GLOBAL_ACTIONS
        dpm.setLockTaskFeatures(admin, features)
        ctx.packageManager.setComponentEnabledSetting(
            home,
            if (kiosk) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
            PackageManager.DONT_KILL_APP,
        )
        dpm.clearPackagePersistentPreferredActivities(admin, ctx.packageName)
        if (kiosk) {
            val filter = IntentFilter(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
                addCategory(Intent.CATEGORY_DEFAULT)
            }
            dpm.addPersistentPreferredActivity(admin, filter, home)
        }
        dpm.setKeyguardDisabled(admin, kiosk)
        dpm.setStatusBarDisabled(admin, kiosk && (lost || !Prefs.showStatusBar))
        ScreenLock.sync(ctx)
        NetworkPolicy.sync(ctx)
        Apn.follow(ctx)
        device(ctx, dpm, admin)
        Protection.apply(ctx)
        DeviceLogs.sync(ctx)
    }

    private val restrictions = mapOf(
        "blockUsbTransfer" to UserManager.DISALLOW_USB_FILE_TRANSFER,
        "blockSafeBoot" to UserManager.DISALLOW_SAFE_BOOT,
        "blockFactoryReset" to UserManager.DISALLOW_FACTORY_RESET,
        "blockInstall" to UserManager.DISALLOW_INSTALL_APPS,
        "blockWifiConfig" to UserManager.DISALLOW_CONFIG_WIFI,
        "blockDebugging" to UserManager.DISALLOW_DEBUGGING_FEATURES,
        "blockUninstall" to UserManager.DISALLOW_UNINSTALL_APPS,
        "blockUnknownSources" to UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES_GLOBALLY,
        "blockMicrophone" to UserManager.DISALLOW_UNMUTE_MICROPHONE,
        "blockBluetooth" to UserManager.DISALLOW_BLUETOOTH,
        "blockBluetoothConfig" to UserManager.DISALLOW_CONFIG_BLUETOOTH,
        "blockTethering" to UserManager.DISALLOW_CONFIG_TETHERING,
        "blockMobileConfig" to UserManager.DISALLOW_CONFIG_MOBILE_NETWORKS,
        "blockRoaming" to UserManager.DISALLOW_DATA_ROAMING,
        "blockAirplaneMode" to UserManager.DISALLOW_AIRPLANE_MODE,
        "blockVpnConfig" to UserManager.DISALLOW_CONFIG_VPN,
        "blockExternalMedia" to UserManager.DISALLOW_MOUNT_PHYSICAL_MEDIA,
        "blockAccounts" to UserManager.DISALLOW_MODIFY_ACCOUNTS,
        "blockDateTime" to UserManager.DISALLOW_CONFIG_DATE_TIME,
        "blockLanguage" to UserManager.DISALLOW_CONFIG_LOCALE,
        "blockLocationConfig" to UserManager.DISALLOW_CONFIG_LOCATION,
        "blockAppControl" to UserManager.DISALLOW_APPS_CONTROL,
        "blockCredentials" to UserManager.DISALLOW_CONFIG_CREDENTIALS,
        "blockWallpaper" to UserManager.DISALLOW_SET_WALLPAPER,
        "blockPrinting" to UserManager.DISALLOW_PRINTING,
        "blockBluetoothSharing" to UserManager.DISALLOW_BLUETOOTH_SHARING,
        "blockNfc" to UserManager.DISALLOW_NEAR_FIELD_COMMUNICATION_RADIO,
        "blockCalls" to UserManager.DISALLOW_OUTGOING_CALLS,
        "blockSms" to UserManager.DISALLOW_SMS,
        "block2g" to UserManager.DISALLOW_CELLULAR_2G,
    )

    /** One restriction that a tablet refuses must not hold up the others. */
    @Synchronized
    private fun restrict(dpm: DevicePolicyManager, admin: ComponentName) {
        val active = dpm.getUserRestrictions(admin)
        for ((key, restriction) in restrictions) {
            val want = Prefs.blocked(key)
            try {
                if (want && !active.getBoolean(restriction)) dpm.addUserRestriction(admin, restriction)
                if (!want && active.getBoolean(restriction)) dpm.clearUserRestriction(admin, restriction)
            } catch (e: Exception) {
                Log.w(TAG, "Android refused the restriction $key: ${e.message}")
            }
        }
    }

    /**
     * Android applies "no installing" and "no uninstalling" to the Device Owner as well. It checks them
     * during the call that starts the work, so lifting them for that moment is enough.
     */
    @Synchronized
    fun <T> withoutRestriction(ctx: Context, restriction: String, block: () -> T): T {
        val dpm = dpm(ctx)
        val admin = admin(ctx)
        if (!isOwner(ctx) || !dpm.getUserRestrictions(admin).getBoolean(restriction)) return block()
        dpm.clearUserRestriction(admin, restriction)
        try {
            return block()
        } finally {
            dpm.addUserRestriction(admin, restriction)
        }
    }

    private fun device(ctx: Context, dpm: DevicePolicyManager, admin: ComponentName) {
        restrict(dpm, admin)
        if (dpm.getCameraDisabled(admin) != Prefs.blocked("blockCamera")) dpm.setCameraDisabled(admin, Prefs.blocked("blockCamera"))
        // Prevents force stopping and app standby.
        dpm.setUserControlDisabledPackages(admin, listOf(ctx.packageName))

        try { updates(dpm, admin) } catch (e: Exception) { Log.w(TAG, "Android refused the update policy: ${e.message}") }
        hideApps(ctx, dpm, admin)
        if (Prefs.timeZone.isNotEmpty()) {
            dpm.setAutoTimeZoneEnabled(admin, false)
            if (TimeZone.getDefault().id != Prefs.timeZone) dpm.setTimeZone(admin, Prefs.timeZone)
        }
        dpm.setSystemSetting(admin, Settings.System.SCREEN_BRIGHTNESS_MODE, if (Prefs.autoBrightness) "1" else "0")
        if (Prefs.screenTimeoutSec > 0) dpm.setSystemSetting(admin, Settings.System.SCREEN_OFF_TIMEOUT, (Prefs.screenTimeoutSec * 1000).toString())
    }

    private fun updates(dpm: DevicePolicyManager, admin: ComponentName) {
        fun minutes(time: String) = LocalTime.parse(time).let { it.hour * 60 + it.minute }
        val policy = when (Prefs.systemUpdates) {
            "automatic" -> SystemUpdatePolicy.createAutomaticInstallPolicy()
            "windowed" -> SystemUpdatePolicy.createWindowedInstallPolicy(minutes(Prefs.updateFrom), minutes(Prefs.updateUntil))
            "postpone" -> SystemUpdatePolicy.createPostponeInstallPolicy()
            // A period without updates needs a policy; this one comes closest to normal behaviour.
            else -> if (Prefs.freezeFrom.isEmpty()) null else SystemUpdatePolicy.createAutomaticInstallPolicy()
        }
        if (policy != null && Prefs.freezeFrom.isNotEmpty()) {
            policy.setFreezePeriods(listOf(FreezePeriod(MonthDay.parse("--${Prefs.freezeFrom}"), MonthDay.parse("--${Prefs.freezeUntil}"))))
        }
        // Setting the same policy again would restart the 30 days of a postponement.
        if (policy.toString() != dpm.systemUpdatePolicy.toString()) dpm.setSystemUpdatePolicy(admin, policy)
    }

    private fun hideApps(ctx: Context, dpm: DevicePolicyManager, admin: ComponentName) {
        val want = Prefs.hiddenApps.toSet() - ctx.packageName
        for (pkg in Prefs.hiddenNow - want) dpm.setApplicationHidden(admin, pkg, false)
        for (pkg in want) if (!dpm.isApplicationHidden(admin, pkg)) dpm.setApplicationHidden(admin, pkg, true)
        Prefs.hiddenNow = want
    }

    /** Time at which Android found an update that is waiting, or 0. */
    fun pendingUpdate(ctx: Context) = if (isOwner(ctx)) dpm(ctx).getPendingSystemUpdate(admin(ctx))?.receivedTime ?: 0 else 0

    /** Remote factory reset. Unless [keepProtection], everybody can set up the tablet afterwards. */
    fun wipe(ctx: Context, keepProtection: Boolean) {
        requireOwner(ctx)
        val dpm = dpm(ctx)
        dpm.clearUserRestriction(admin(ctx), UserManager.DISALLOW_FACTORY_RESET)
        val flags = if (keepProtection) 0 else DevicePolicyManager.WIPE_RESET_PROTECTION_DATA
        if (Build.VERSION.SDK_INT >= 34) dpm.wipeDevice(flags) else dpm.wipeData(flags)
    }

    /** Fixes the rotation of the device: many tablets ignore the request of an app and show black bars. */
    @Suppress("DEPRECATION")
    private fun rotate(ctx: Context) {
        if (!Settings.System.canWrite(ctx)) return
        val cr = ctx.contentResolver
        val want = Prefs.orientation
        if (want == "auto") {
            if (Prefs.rotationSet) Settings.System.putInt(cr, Settings.System.ACCELEROMETER_ROTATION, 1)
            Prefs.rotationSet = false
            return
        }
        val mode = ctx.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).mode
        val naturalLandscape = mode.physicalWidth > mode.physicalHeight
        val turn = if (want.startsWith("landscape") == naturalLandscape) 0 else 1
        Settings.System.putInt(cr, Settings.System.ACCELEROMETER_ROTATION, 0)
        Settings.System.putInt(cr, Settings.System.USER_ROTATION, (turn + if (want.endsWith("Flip")) 2 else 0) % 4)
        Prefs.rotationSet = true
    }

    /** After a force stop Android turns the service off; this turns it on again. */
    private fun enableRemote(ctx: Context) {
        if (ctx.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) != PackageManager.PERMISSION_GRANTED) return
        val me = ComponentName(ctx, RemoteService::class.java).flattenToString()
        val key = Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        val current = Settings.Secure.getString(ctx.contentResolver, key).orEmpty().split(':').filter { it.isNotEmpty() }
        if (me !in current) Settings.Secure.putString(ctx.contentResolver, key, (current + me).joinToString(":"))
        Settings.Secure.putInt(ctx.contentResolver, Settings.Secure.ACCESSIBILITY_ENABLED, 1)
        // Prevents the system notice "Viewing full screen", which would otherwise catch all input on top of the kiosk.
        Settings.Secure.putString(ctx.contentResolver, "immersive_mode_confirmations", "confirmed")
    }

    @Suppress("DEPRECATION")
    fun release(ctx: Context) {
        requireOwner(ctx)
        // Undo all restrictions first, otherwise they stay behind without an administrator.
        Prefs.setLost(null)
        Prefs.network = JSONObject()
        Prefs.lockCodeSet = false
        Prefs.config = JSONObject().put("url", Prefs.url).put("pin", Prefs.pin)
        apply(ctx)
        AppPolicy.apply(ctx)
        AndroidSettings.apply(ctx)
        Certificates.release(ctx)
        try { Usage.release(ctx) } catch (e: Exception) { Log.w(TAG, "Mobile data stays blocked: ${e.message}") }
        try { Apn.release(ctx) } catch (e: Exception) { Log.w(TAG, "The APNs stay behind: ${e.message}") }
        try { ScreenLock.forget(ctx) } catch (e: Exception) { Log.w(TAG, "Removing the token for the lock code failed: ${e.message}") }
        dpm(ctx).setUserControlDisabledPackages(admin(ctx), emptyList())
        dpm(ctx).clearDeviceOwnerApp(ctx.packageName)
        Log.i(TAG, "Device Owner was given up")
    }
}
