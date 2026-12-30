package nl.tablora.agent

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.RestrictionEntry
import android.content.RestrictionsManager
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.PermissionInfo
import android.os.Build
import android.os.Bundle
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * Permissions and managed settings of other apps. Remembers what it set itself, so it only gives back its own work.
 * Values of settings can be secrets, so they never go into the log or a report. Can take a while: not for the main thread.
 */
object AppPolicy {
    private const val TAG = "Tablora"
    private const val GRANTED = DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED
    private const val DENIED = DevicePolicyManager.PERMISSION_GRANT_STATE_DENIED
    private const val DEFAULT = DevicePolicyManager.PERMISSION_GRANT_STATE_DEFAULT

    private fun rules(ctx: Context, key: String) = Prefs.config.optJSONArray(key)
        ?.let { a -> List(a.length()) { a.getJSONObject(it) } }.orEmpty().filter { it.getString("package") != ctx.packageName }

    val wanted get() = listOf("appPermissions", "appSettings").any { (Prefs.config.optJSONArray(it)?.length() ?: 0) > 0 }

    /** One app or permission that Android refuses must not hold up the others. [report] gets an English template with parameters. */
    @Synchronized
    fun apply(ctx: Context, report: (String, Array<out Pair<String, String>>) -> Unit = { _, _ -> }) {
        if (!Policy.isOwner(ctx)) return
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val steps = listOf(
            "The default for new permissions" to { default(dpm, admin) },
            "Permissions per app" to { permissions(ctx, dpm, admin, report) },
            "Settings of apps" to { settings(ctx, dpm, admin, report) },
        )
        for ((name, step) in steps) try {
            step()
        } catch (e: Exception) {
            Log.w(TAG, "$name: ${e.javaClass.simpleName}")
            report("{\$part}: Android refused this ({reason})", arrayOf("\$part" to name, "reason" to e.javaClass.simpleName))
        }
    }

    private fun default(dpm: DevicePolicyManager, admin: ComponentName) {
        val want = when (Prefs.config.optString("permissionPolicy")) {
            "grant" -> DevicePolicyManager.PERMISSION_POLICY_AUTO_GRANT
            "deny" -> DevicePolicyManager.PERMISSION_POLICY_AUTO_DENY
            else -> DevicePolicyManager.PERMISSION_POLICY_PROMPT
        }
        if (dpm.getPermissionPolicy(admin) != want) dpm.setPermissionPolicy(admin, want)
    }

    private fun packageInfo(ctx: Context, pkg: String): PackageInfo? = try {
        ctx.packageManager.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong()))
    } catch (e: PackageManager.NameNotFoundException) {
        null
    }

    private fun permissions(ctx: Context, dpm: DevicePolicyManager, admin: ComponentName, report: (String, Array<out Pair<String, String>>) -> Unit) {
        val want = rules(ctx, "appPermissions").filter { it.getString("state") != "ask" }
            .associate { "${it.getString("package")} ${it.getString("permission")}" to (it.getString("state") == "grant") }
        for (rule in Prefs.permissionsSet - want.keys) {
            val (pkg, permission) = rule.split(' ')
            if (pkg in Prefs.hiddenNow) continue // Android does not see it now; follows once it is visible again
            // An app that is gone has lost its permissions by itself. Otherwise this is tried again next time.
            val done = packageInfo(ctx, pkg) == null || try {
                dpm.setPermissionGrantState(admin, pkg, permission, DEFAULT)
            } catch (e: Exception) {
                Log.w(TAG, "$rule: ${e.message}")
                false
            }
            if (done) Prefs.permissionsSet -= rule
        }
        val apps = want.keys.map { it.substringBefore(' ') }.toSet().associateWith { packageInfo(ctx, it) }
        // Android only allows access in the background after access itself.
        for ((rule, grant) in want.entries.sortedBy { "BACKGROUND" in it.key }) {
            val (pkg, permission) = rule.split(' ')
            val app = apps[pkg] ?: continue // follows once it is installed
            val names = arrayOf("package" to pkg, "permission" to permission.removePrefix("android.permission."))
            if (permission !in app.requestedPermissions.orEmpty()) {
                if (grant) report("{package} does not use the permission {permission}", names)
                continue
            }
            Prefs.permissionsSet += rule
            val state = if (grant) GRANTED else DENIED
            val done = try {
                (dpm.getPermissionGrantState(admin, pkg, permission) == state || dpm.setPermissionGrantState(admin, pkg, permission, state)) &&
                    // Android does not always say so when it refuses. Apps for Android 5 and older always seem to have the permission.
                    ((ctx.packageManager.checkPermission(permission, pkg) == PackageManager.PERMISSION_GRANTED) == grant ||
                        (!grant && app.applicationInfo!!.targetSdkVersion < Build.VERSION_CODES.M))
            } catch (e: Exception) {
                Log.w(TAG, "$rule: ${e.message}")
                false
            }
            if (!done) report(if (grant) "Android does not let {package} have the permission {permission}" else "Android does not let {package} lose the permission {permission}", names)
        }
    }

    private fun settings(ctx: Context, dpm: DevicePolicyManager, admin: ComponentName, report: (String, Array<out Pair<String, String>>) -> Unit) {
        val want = rules(ctx, "appSettings").groupBy { it.getString("package") }
        val mine = Prefs.settingsSet
        Prefs.settingsSet = mine + want.keys
        // Also for an app that is not installed yet: it then finds its settings at the first start.
        for (pkg in mine + want.keys) try {
            val bundle = bundle(want[pkg].orEmpty())
            // Setting them again would tell the app that something changed.
            if (plain(bundle) != plain(dpm.getApplicationRestrictions(admin, pkg))) dpm.setApplicationRestrictions(admin, pkg, bundle)
            if (pkg !in want) Prefs.settingsSet -= pkg
        } catch (e: Exception) {
            // The message of the exception could contain a value.
            Log.w(TAG, "Settings of $pkg: ${e.javaClass.simpleName}")
            report("Android refused the settings of {package} ({reason})", arrayOf("package" to pkg, "reason" to e.javaClass.simpleName))
        }
    }

    private fun objects(a: JSONArray) = List(a.length()) { a.getJSONObject(it) }

    private fun bundle(items: List<JSONObject>): Bundle = Bundle().apply {
        for (s in items) {
            val key = s.getString("key")
            when (s.getString("type")) {
                "bool" -> putBoolean(key, s.getBoolean("value"))
                "int" -> putInt(key, s.getInt("value"))
                "list" -> putStringArray(key, s.getJSONArray("value").let { a -> Array(a.length()) { a.getString(it) } })
                "bundle" -> putBundle(key, bundle(objects(s.getJSONArray("value"))))
                "bundles" -> putParcelableArray(key, s.getJSONArray("value").let { a -> Array(a.length()) { bundle(objects(a.getJSONArray(it))) } })
                else -> putString(key, s.getString("value"))
            }
        }
    }

    /** To compare; Android removes white space around texts. */
    @Suppress("DEPRECATION")
    private fun plain(b: Bundle): Map<String, Any?> = b.keySet().associateWith { key ->
        when (val v = b.get(key)) {
            is Array<*> -> v.map { if (it is Bundle) plain(it) else it.toString().trim() }
            is Bundle -> plain(v)
            is String -> v.trim()
            else -> v
        }
    }

    // ---------- for the forms of the admin page ----------
    /** Apps to choose from, without the parts of Android itself that nobody knows. */
    fun apps(ctx: Context): JSONArray {
        val pm = ctx.packageManager
        val launchable = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0).map { it.activityInfo.packageName }.toSet()
        return JSONArray(pm.getInstalledPackages(0).filter {
            it.packageName != ctx.packageName && (it.packageName in launchable || it.applicationInfo!!.flags and ApplicationInfo.FLAG_SYSTEM == 0)
        }.map { JSONObject().put("package", it.packageName).put("label", it.applicationInfo!!.loadLabel(pm).toString()) })
    }

    /** The permissions that an app asks the user for, and the settings that it offers to organizations. */
    fun describe(ctx: Context, pkg: String): JSONObject {
        val pm = ctx.packageManager
        val app = packageInfo(ctx, pkg) ?: error("The app is not installed")
        val permissions = app.requestedPermissions.orEmpty().mapNotNull { name ->
            val p = try { pm.getPermissionInfo(name, 0) } catch (e: PackageManager.NameNotFoundException) { return@mapNotNull null }
            if (p.protection != PermissionInfo.PROTECTION_DANGEROUS) null
            else JSONObject().put("name", name).put("label", p.loadLabel(pm).toString())
        }
        val entries = ctx.getSystemService(RestrictionsManager::class.java).getManifestRestrictions(pkg).orEmpty()
        return JSONObject().put("package", pkg).put("label", app.applicationInfo!!.loadLabel(pm).toString()).put("permissions", JSONArray(permissions))
            .put("settings", JSONArray(entries.mapNotNull(::setting)))
            .put("nested", entries.count(::isNested)).put("bundles", JSONArray(entries.filter(::isNested).mapNotNull { nested(it, 1) }))
    }

    private fun isNested(e: RestrictionEntry) = e.type == RestrictionEntry.TYPE_BUNDLE || e.type == RestrictionEntry.TYPE_BUNDLE_ARRAY

    /** A setting with "parts" of its own; the server accepts them up to the same depth. The parts of a list of groups are described by the groups in it. */
    private fun nested(e: RestrictionEntry, depth: Int): JSONObject? {
        if (depth > 8) return null
        val array = e.type == RestrictionEntry.TYPE_BUNDLE_ARRAY
        val inside = e.restrictions.orEmpty().toList().let { l -> if (array) l.flatMap { it.restrictions.orEmpty().toList() }.distinctBy { it.key } else l }
        return about(e).put("type", if (array) "bundles" else "bundle").put("value", JSONArray()).put("choices", JSONArray())
            .put("parts", JSONArray(inside.mapNotNull { if (isNested(it)) nested(it, depth + 1) else setting(it) }))
    }

    private fun about(e: RestrictionEntry) = JSONObject().put("key", e.key)
        .put("title", e.title.orEmpty().take(200)).put("description", e.description.orEmpty().take(500))

    private fun setting(e: RestrictionEntry): JSONObject? {
        val (type, value) = when (e.type) {
            RestrictionEntry.TYPE_BOOLEAN -> "bool" to e.selectedState
            RestrictionEntry.TYPE_INTEGER -> "int" to e.intValue
            RestrictionEntry.TYPE_STRING, RestrictionEntry.TYPE_CHOICE -> "string" to e.selectedString.orEmpty()
            RestrictionEntry.TYPE_MULTI_SELECT -> "list" to JSONArray(e.allSelectedStrings.orEmpty().toList())
            else -> return null
        }
        val values = e.choiceValues.orEmpty()
        val names = e.choiceEntries.orEmpty()
        return about(e).put("type", type).put("value", value)
            .put("choices", JSONArray(values.mapIndexed { i, v -> JSONArray(listOf(v, names.getOrElse(i) { v })) }))
    }
}
