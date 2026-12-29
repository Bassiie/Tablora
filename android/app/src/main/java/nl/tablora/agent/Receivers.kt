package nl.tablora.agent

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log
import java.time.LocalTime
import java.time.ZonedDateTime

class StartReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        MdmService.start(ctx)
        if (Prefs.kiosk) KioskActivity.show(ctx)
    }
}

/** adb shell am broadcast -n nl.tablora.agent/.ProvisionReceiver --es server URL --es token CODE --es name NAME [--es pin FINGERPRINT] */
class ProvisionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val server = intent.getStringExtra("server").orEmpty()
        val token = intent.getStringExtra("token").orEmpty()
        if (!Regex("https?://\\S+").matches(server) || token.isEmpty()) {
            resultData = "ERROR: server or token is missing"
            return
        }
        Prefs.provision(server, token, intent.getStringExtra("name").orEmpty(), intent.getStringExtra("pin").orEmpty())
        MdmService.start(ctx, restart = true)
        KioskActivity.show(ctx)
        resultData = "OK"
    }
}

/** What happens daily at fixed times: turning the screen on and off, and clearing the browsing data. */
class ScheduleReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == "clear") KioskActivity.instance?.clearWebData() ?: WebData.clear(ctx.applicationContext) { }
        else MdmService.instance?.setScreen(intent.action == "on")
        schedule(ctx)
    }

    companion object {
        fun schedule(ctx: Context) {
            val alarms = ctx.getSystemService(AlarmManager::class.java)
            for ((action, time) in listOf("on" to Prefs.screenOnAt, "off" to Prefs.screenOffAt, "clear" to Prefs.clearAt)) {
                val pi = PendingIntent.getBroadcast(
                    ctx, 0, Intent(ctx, ScheduleReceiver::class.java).setAction(action),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                alarms.cancel(pi)
                if (time.isEmpty()) continue
                val now = ZonedDateTime.now()
                var next = now.with(LocalTime.parse(time))
                if (!next.isAfter(now)) next = next.plusDays(1)
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.toInstant().toEpochMilli(), pi)
            }
        }
    }
}

class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val pkg = intent.getStringExtra(PackageInstaller.EXTRA_PACKAGE_NAME) ?: intent.getStringExtra("pkg").orEmpty()
        val reason = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        val status = when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_SUCCESS -> intent.getStringExtra("done") ?: "installed"
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    ?.let { ctx.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                "waiting"
            }
            else -> "failed"
        }
        Log.i("Tablora", "$pkg: $status $reason")
        MdmService.instance?.reportInstall(status, pkg, reason)
    }
}
