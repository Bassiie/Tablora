package nl.tablora.agent

import android.annotation.SuppressLint
import android.app.admin.DevicePolicyManager.InstallSystemUpdateCallback
import android.content.Context
import android.net.ConnectivityManager
import android.net.Uri
import android.os.PowerManager
import android.util.Log
import okhttp3.Response
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Installs an update file (OTA) of the manufacturer. The file can be gigabytes, so this runs on a thread of its own, goes on where a broken download
 * stopped and tells the server how far it is. Android checks the signature, installs the update and restarts the tablet by itself.
 */
@SuppressLint("StaticFieldLeak")
object SystemUpdate {
    private const val TAG = "Tablora"
    private const val TRIES = 5
    private const val PAUSE = 20_000L
    /** Besides the file itself and the copy that Android makes of it. */
    private const val SPARE = 500_000_000L
    private const val KEEP = 7 * 86400_000L
    private const val AWAKE = 3 * 3600_000L

    private val worker = Executors.newSingleThreadExecutor()
    private var job: String? = null
    private var last = JSONObject()
    @Volatile private var stopped = false

    private fun dir(ctx: Context) = File(ctx.filesDir, "ota")
    private fun installing(ctx: Context) = File(dir(ctx), "installing")

    /** When the app starts: after an installation, successful or not, the file is of no use, and neither is half a download from long ago. */
    fun clean(ctx: Context) {
        val dir = dir(ctx)
        if (installing(ctx).exists()) dir.deleteRecursively()
        else dir.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > KEEP }?.forEach { it.delete() }
    }

    /** [open] asks the server for the file from a position. Returns right away; the rest is told with messages. */
    @Synchronized
    fun start(context: Context, a: JSONObject, open: (String, Long) -> Response) {
        val ctx = context.applicationContext
        Policy.requireOwner(ctx)
        val id = a.getString("id")
        if (job == id && !stopped) return send(last) // the connection was lost in between
        check(job == null) { "The tablet is still busy with another update" }
        val dir = dir(ctx)
        check(dir.isDirectory || dir.mkdirs()) { "The folder cannot be created" }
        val file = File(dir, "$id.zip")
        dir.listFiles()?.filter { it != file }?.forEach { it.delete() }
        val size = a.getLong("size")
        val need = size - file.length() + size + SPARE
        check(dir.usableSpace > need) { "There is not enough free storage: ${need / 1_000_000_000 + 1} GB is needed" }
        check(!ctx.getSystemService(ConnectivityManager::class.java).isActiveNetworkMetered) { "The tablet uses a metered network. An update is only downloaded over wifi without a limit." }
        job = id
        stopped = false
        report("downloading", 0)
        worker.execute {
            val lock = ctx.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tablora:update")
            lock.acquire(AWAKE)
            try {
                download(file, size) { open(id, it) }
                if (Sync.sha256(file) != a.getString("sha256")) {
                    file.delete()
                    error("The checksum of the update is wrong")
                }
                if (stopped) throw IOException("Cancelled")
                install(ctx, file)
            } catch (e: Exception) {
                Log.w(TAG, "Android update: ${e.message}")
                end(if (stopped) null else e.message ?: e.javaClass.simpleName)
                if (stopped) file.delete()
            } finally {
                if (lock.isHeld) lock.release()
            }
        }
    }

    /** Only possible as long as Android is not installing. */
    @Synchronized
    fun cancel(id: String) { if (job == id) stopped = true }

    private fun download(file: File, size: Long, open: (Long) -> Response) {
        var failures = 0
        while (file.length() != size) {
            if (stopped) throw IOException("Cancelled")
            val before = file.length()
            try {
                if (before > size) file.delete()
                open(file.length()).use { r ->
                    check(r.isSuccessful) { "The server answers ${r.code}" }
                    FileOutputStream(file, r.code == 206).use { out ->
                        val buffer = ByteArray(256 * 1024)
                        val body = r.body.byteStream()
                        while (!stopped) {
                            val n = body.read(buffer)
                            if (n < 0) break
                            out.write(buffer, 0, n)
                            progress(file.length() * 100 / size)
                        }
                    }
                }
            } catch (e: IOException) {
                if (stopped) throw e
                failures = if (file.length() > before) 1 else failures + 1
                if (failures >= TRIES) throw e
                repeat((PAUSE / 1000).toInt()) { if (!stopped) Thread.sleep(1000) }
            }
        }
    }

    private fun progress(percent: Long) { if (percent.toInt() >= last.optInt("percent") + 2) report("downloading", percent.toInt()) }

    private fun install(ctx: Context, file: File) {
        installing(ctx).createNewFile()
        report("installing")
        Policy.dpm(ctx).installSystemUpdate(Policy.admin(ctx), Uri.fromFile(file), worker, object : InstallSystemUpdateCallback() {
            override fun onInstallUpdateError(errorCode: Int, errorMessage: String) {
                Log.w(TAG, "Android refused the update: $errorCode $errorMessage")
                dir(ctx).deleteRecursively()
                end(explain(errorCode, errorMessage))
            }
        })
    }

    fun explain(code: Int, message: String) = when (code) {
        InstallSystemUpdateCallback.UPDATE_ERROR_INCORRECT_OS_VERSION -> "This update does not fit the version of Android on this tablet"
        InstallSystemUpdateCallback.UPDATE_ERROR_UPDATE_FILE_INVALID -> "Android does not accept this update file"
        InstallSystemUpdateCallback.UPDATE_ERROR_FILE_NOT_FOUND -> "Android cannot read the update file"
        InstallSystemUpdateCallback.UPDATE_ERROR_BATTERY_LOW -> "The battery is too low. Charge the tablet and try again."
        else -> message.lineSequence().first().trim().ifBlank { "Android refused the update" } // can be a whole stack trace
    }

    @Synchronized
    private fun end(reason: String?) {
        if (reason != null) report("failed", reason = reason)
        job = null
    }

    @Synchronized
    private fun report(status: String, percent: Int? = null, reason: String? = null) {
        last = JSONObject().put("type", "systemUpdate").put("id", job).put("status", status)
        percent?.let { last.put("percent", it) }
        reason?.let { last.put("reason", it) }
        send(last)
    }

    private fun send(m: JSONObject) { MdmService.instance?.sendSoon(m) }
}
