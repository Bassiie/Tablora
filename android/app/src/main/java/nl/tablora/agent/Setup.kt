package nl.tablora.agent

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.PersistableBundle
import android.os.PowerManager
import android.provider.Settings
import org.json.JSONObject

/** Permissions that Android does not grant automatically with QR setup; over USB provision.ps1 takes care of them. */
object Setup {
    class Step(val label: String, val intent: Intent)

    private fun remoteAllowed(ctx: Context) =
        ctx.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED ||
            Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty().split(':')
                .any { ComponentName.unflattenFromString(it) == ComponentName(ctx, RemoteService::class.java) }

    @SuppressLint("BatteryLife")
    fun missing(ctx: Context): List<Step> = buildList {
        val pkg = Uri.parse("package:${ctx.packageName}")
        if (Prefs.remoteEnabled && !remoteAllowed(ctx)) {
            add(Step(ctx.getString(R.string.step_remote), Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)))
        }
        if (Prefs.filesEnabled && !Environment.isExternalStorageManager()) {
            add(Step(ctx.getString(R.string.step_files), Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, pkg)))
        }
        if (Prefs.orientation != "auto" && !Settings.System.canWrite(ctx)) {
            add(Step(ctx.getString(R.string.step_orientation), Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, pkg)))
        }
        if (!ctx.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName)) {
            add(Step(ctx.getString(R.string.step_background), Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg)))
        }
    }

    /** Only offered in the admin menu: the setup never waits for this. */
    fun optional(ctx: Context) = if (!Prefs.usageScreen || Usage.allowed(ctx)) emptyList()
    else listOf(Step(ctx.getString(R.string.step_usage), Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS, Uri.parse("package:${ctx.packageName}"))))

    /** Completes the setup by itself once everything has been arranged. */
    fun check(ctx: Context) {
        if (!Prefs.setupDone && Prefs.enrolled && missing(ctx).isEmpty()) Prefs.setupDone = true
    }

    /** Keeps the data of the QR code until somebody agrees in [PolicyComplianceActivity]; nothing goes to the server before that. */
    fun offer(extras: PersistableBundle?) {
        val server = extras?.getString("server").orEmpty()
        val token = extras?.getString("token").orEmpty()
        // The data arrives in two ways; do not start over if it was already processed.
        if (server.isEmpty() || token.isEmpty() || Prefs.server.isNotEmpty()) return
        Prefs.offer = JSONObject().put("server", server).put("token", token).put("pin", extras?.getString("pin").orEmpty())
    }

    /** Enrolls with the server of the [offer]. */
    fun agree(ctx: Context) {
        val offer = Prefs.offer ?: return
        // Also removes the offer.
        Prefs.provision(offer.getString("server"), offer.getString("token"), "", offer.getString("pin"))
        MdmService.start(ctx, restart = true)
    }

    fun extras(intent: Intent): PersistableBundle? =
        intent.getParcelableExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE, PersistableBundle::class.java)
}

/** The setup wizard asks how the tablet will be managed: fully. */
class ProvisioningModeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(
            RESULT_OK,
            Intent().putExtra(DevicePolicyManager.EXTRA_PROVISIONING_MODE, DevicePolicyManager.PROVISIONING_MODE_FULLY_MANAGED_DEVICE)
                .putExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE, Setup.extras(intent)),
        )
        finish()
    }
}
