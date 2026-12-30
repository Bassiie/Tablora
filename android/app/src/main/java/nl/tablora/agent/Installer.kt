package nl.tablora.agent

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.content.pm.PackageInstaller
import android.os.UserManager
import java.io.File

object Installer {
    private fun callback(ctx: Context, id: Int, pkg: String, done: String): IntentSender = PendingIntent.getBroadcast(
        ctx, id, Intent(ctx, InstallReceiver::class.java).putExtra("pkg", pkg).putExtra("done", done),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
    ).intentSender

    /** [apks] with their hash, the base first. Checks the hashes and package name; Android itself checks the version and signature. */
    fun install(ctx: Context, apks: List<Pair<File, String>>, pkg: String) {
        for ((apk, sha256) in apks) check(Sync.sha256(apk) == sha256) { "The checksum of the APK is wrong" }

        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(pkg)
            setSize(apks.sumOf { it.first.length() })
            setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = Policy.withoutRestriction(ctx, UserManager.DISALLOW_INSTALL_APPS) { installer.createSession(params) }
        installer.openSession(id).use { session ->
            for ((i, apk) in apks.map { it.first }.withIndex()) session.openWrite(if (i == 0) "base.apk" else "split$i.apk", 0, apk.length()).use { out ->
                apk.inputStream().use { it.copyTo(out) }
                session.fsync(out)
            }
            session.commit(callback(ctx, id, pkg, "installed"))
        }
    }

    fun uninstall(ctx: Context, pkg: String) {
        require(pkg != ctx.packageName) { "The MDM app cannot remove itself" }
        Policy.withoutRestriction(ctx, UserManager.DISALLOW_UNINSTALL_APPS) {
            ctx.packageManager.packageInstaller.uninstall(pkg, callback(ctx, pkg.hashCode(), pkg, "removed"))
        }
    }
}
