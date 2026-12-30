package nl.tablora.agent

import android.app.admin.DevicePolicyManager
import android.content.Context
import android.media.MediaScannerConnection
import android.net.wifi.WifiConfiguration
import android.net.wifi.WifiManager
import android.os.Environment
import android.provider.Settings
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * Brings certificates, wifi networks, APNs, permissions and settings of apps, settings of Android, and files in line with the profile, and runs the
 * scripts of the profile. Remembers what it added itself, so it only removes its own work. Runs on a background thread.
 */
object Sync {
    fun sha256(f: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { s ->
            val buf = ByteArray(65536)
            while (true) { val n = s.read(buf); if (n < 0) break; digest.update(buf, 0, n) }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    class Problems {
        val list = JSONArray()
        /** English template with parameters; the admin page translates it. */
        fun add(msg: String, vararg params: Pair<String, String>) {
            list.put(JSONObject().put("msg", msg).put("params", JSONObject(params.toMap())))
        }
        fun guard(name: String, block: () -> Unit) {
            try { block() } catch (e: Exception) { add("{item}: {reason}", "item" to name, "reason" to (e.message ?: e.javaClass.simpleName)) }
        }
    }

    private fun JSONArray?.objects() = this?.let { a -> List(a.length()) { a.getJSONObject(it) } }.orEmpty()
    private fun JSONObject.group(key: String) = optJSONObject(key) ?: JSONObject().also { put(key, it) }

    /** [fetch] downloads a file by id to the given location. */
    @Synchronized
    fun run(ctx: Context, want: JSONObject, fetch: (String, File) -> Unit): JSONObject {
        val problems = Problems()
        val managed = Prefs.managed
        val certs = want.optJSONArray("certs").objects()
        val wifi = want.optJSONArray("wifi").objects()
        val clientCerts = want.optJSONArray("clientCerts").objects()
        val apns = want.optJSONArray("apns") ?: JSONArray()
        val files = want.optJSONArray("files").objects()
        val scripts = want.optJSONArray("scripts").objects()
        try {
            if (Policy.isOwner(ctx)) {
                certificates(ctx, certs, managed.group("certs"), problems)
                Certificates.sync(ctx, clientCerts, managed.group("clientCerts"), problems)
                networks(ctx, wifi, managed.group("wifi"), problems)
                Apn.sync(ctx, apns)
                AppPolicy.apply(ctx, problems::add)
            } else if (certs.isNotEmpty() || wifi.isNotEmpty() || clientCerts.isNotEmpty() || apns.length() > 0 || AppPolicy.wanted) problems.add("The app is not Device Owner")
            AndroidSettings.apply(ctx, problems::add)
            if (files.isNotEmpty() || managed.group("files").length() > 0) {
                if (Environment.isExternalStorageManager()) files(ctx, files, managed.group("files"), problems, fetch)
                else problems.add("Permission for file management is missing")
            }
            scripts(ctx, scripts, managed.group("scripts"), problems) { Prefs.managed = managed }
        } finally {
            Prefs.managed = managed
        }
        return JSONObject().put("problems", problems.list)
    }

    private fun certificates(ctx: Context, want: List<JSONObject>, mine: JSONObject, problems: Problems) {
        val dpm: DevicePolicyManager = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        for (c in want) problems.guard("CA ${c.getString("id").take(8)}") {
            val der = Base64.decode(c.getString("der"), Base64.DEFAULT)
            if (!dpm.hasCaCertInstalled(admin, der)) {
                check(dpm.installCaCert(admin, der)) { "Android refused the certificate" }
            }
            mine.put(c.getString("id"), c.getString("der"))
        }
        val keep = want.map { it.getString("id") }.toSet()
        for (id in mine.keys().asSequence().toList()) if (id !in keep) {
            dpm.uninstallCaCert(admin, Base64.decode(mine.getString(id), Base64.DEFAULT))
            mine.remove(id)
        }
    }

    @Suppress("DEPRECATION")
    private fun networks(ctx: Context, want: List<JSONObject>, mine: JSONObject, problems: Problems) {
        val wifi = ctx.applicationContext.getSystemService(WifiManager::class.java)
        val present = wifi.callerConfiguredNetworks.associateBy { it.SSID.trim('"') }
        for (w in want) {
            if (w.optBoolean("withheld")) continue
            val ssid = w.getString("ssid")
            problems.guard("Wifi $ssid") {
                val hash = MessageDigest.getInstance("SHA-256").digest(w.toString().toByteArray()).joinToString("") { "%02x".format(it) }
                if (mine.optString(ssid) == hash && ssid in present) return@guard
                val config = WifiConfiguration().apply {
                    SSID = "\"$ssid\""
                    hiddenSSID = w.optBoolean("hidden")
                    setSecurityParams(
                        when (w.getString("security")) {
                            "open" -> WifiConfiguration.SECURITY_TYPE_OPEN
                            "enterprise" -> WifiConfiguration.SECURITY_TYPE_EAP
                            "wpa3" -> WifiConfiguration.SECURITY_TYPE_SAE
                            else -> WifiConfiguration.SECURITY_TYPE_PSK
                        },
                    )
                    if (w.getString("security") == "enterprise") Certificates.login(w, enterpriseConfig)
                    else if (w.getString("security") != "open") preSharedKey = "\"${w.getString("password")}\""
                }
                val r = wifi.addNetworkPrivileged(config)
                check(r.statusCode == WifiManager.AddNetworkResult.STATUS_SUCCESS) { "Android refused the network (code ${r.statusCode})" }
                wifi.enableNetwork(r.networkId, false)
                mine.put(ssid, hash)
            }
        }
        val keep = want.map { it.getString("ssid") }.toSet()
        for (ssid in mine.keys().asSequence().toList()) if (ssid !in keep) {
            val network = present[ssid]
            // Removing the network in use would cut the tablet off. connectionInfo hides its id without the location permission.
            if (network?.status == WifiConfiguration.Status.CURRENT) problems.add("Wifi network {ssid} is in use and was not removed", "ssid" to ssid)
            else {
                if (network != null) wifi.removeNetwork(network.networkId)
                mine.remove(ssid)
            }
        }
    }

    private fun files(ctx: Context, want: List<JSONObject>, mine: JSONObject, problems: Problems, fetch: (String, File) -> Unit) {
        val keep = want.map { it.getString("path") }.toSet()
        // Clean up first, so a new file can use the space or the name.
        for (path in mine.keys().asSequence().toList()) if (path !in keep) problems.guard(path) {
            val f = Files.resolve(path)
            check(!f.exists() || f.delete()) { "The file cannot be deleted" }
            scan(ctx, f)
            mine.remove(path)
        }
        for (w in want) {
            val path = w.getString("path")
            problems.guard(path) {
                val f = Files.resolve(path)
                val hash = w.getString("sha256")
                val known = mine.optJSONObject(path)
                val untouched = f.isFile && known != null && known.getLong("size") == f.length() && known.getLong("modified") == f.lastModified()
                if (untouched && known!!.getString("sha256") == hash) return@guard
                if (!f.isFile || f.length() != w.getLong("size") || sha256(f) != hash) {
                    check(!f.isDirectory) { "There is a folder with this name" }
                    val dir = f.parentFile!!
                    check(dir.isDirectory || dir.mkdirs()) { "The folder cannot be created" }
                    val tmp = File(dir, ".${f.name}.part")
                    try {
                        fetch(w.getString("id"), tmp)
                        check(sha256(tmp) == hash) { "The file arrived damaged" }
                        check(tmp.renameTo(f)) { "The file cannot be saved" }
                    } finally {
                        tmp.delete()
                    }
                    scan(ctx, f)
                }
                mine.put(path, JSONObject().put("sha256", hash).put("size", f.length()).put("modified", f.lastModified()))
            }
        }
    }

    /**
     * Last, so that a script can use the files. "once" runs again when its text changes, "boot" also after every start of the tablet. A script
     * that failed gets another chance next time. One that keeps being cut off, for example because it stops this app, does not: that would go on forever.
     */
    private fun scripts(ctx: Context, want: List<JSONObject>, mine: JSONObject, problems: Problems, save: () -> Unit) {
        val keep = want.map { it.getString("id") }.toSet()
        for (id in mine.keys().asSequence().toList()) if (id !in keep) mine.remove(id)
        val boot = Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, 0)
        for (s in want) {
            val name = s.getString("name")
            val text = s.getString("text")
            val hash = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
            val turn = if (s.getString("when") == "boot") "$hash $boot" else hash
            val known = mine.optJSONObject(s.getString("id"))
            val same = known?.optString("turn") == turn
            if (same && known.optString("state") == "done") continue
            val cutOff = if (same && known.optString("state") == "running") known.optInt("cutOff") + 1 else 0
            if (cutOff >= 3) {
                problems.add("Script {name} did not come to an end", "name" to name)
                continue
            }
            val entry = JSONObject().put("turn", turn).put("state", "running").put("cutOff", cutOff)
            mine.put(s.getString("id"), entry)
            save()
            try {
                val code = Shell.run(ctx, text, SCRIPT_SECONDS).code
                entry.put("state", if (code == 0) "done" else "failed")
                if (code == null) problems.add("Script {name} took longer than {seconds} seconds", "name" to name, "seconds" to "$SCRIPT_SECONDS")
                else if (code != 0) problems.add("Script {name} failed with exit code {code}", "name" to name, "code" to "$code")
            } catch (e: Exception) {
                entry.put("state", "failed")
                problems.add("{item}: {reason}", "item" to name, "reason" to (e.message ?: e.javaClass.simpleName))
            }
            save()
        }
    }

    private const val SCRIPT_SECONDS = 300L

    /** Lets galleries and music apps notice the change. */
    private fun scan(ctx: Context, f: File) = MediaScannerConnection.scanFile(ctx, arrayOf(f.path), null, null)
}
