package nl.tablora.agent

import android.content.Context
import android.provider.Settings
import android.util.Log
import org.json.JSONObject

/**
 * Settings that Android keeps in its tables "global" and "system". Remembers the old value of what it changes, and puts that back once the
 * rule disappears. Device Owner may change a few of them; the rest needs a permission that is only given over USB, see provision.ps1.
 */
object AndroidSettings {
    private const val TAG = "Tablora"

    private fun rules() = Prefs.config.optJSONArray("androidSettings")?.let { a -> List(a.length()) { a.getJSONObject(it) } }.orEmpty()
        .associate { "${it.getString("table")} ${it.getString("name")}" to it.getString("value") }

    /** A setting that Android refuses must not hold up the others. [report] gets an English template with parameters. */
    @Synchronized
    fun apply(ctx: Context, report: (String, Array<out Pair<String, String>>) -> Unit = { _, _ -> }) {
        val want = rules()
        val mine = Prefs.androidSettings
        for (key in mine.keys().asSequence().toList()) if (key !in want) {
            val old = mine.getJSONObject(key)
            // Somebody else changed it in the meantime, or the old value was not known: leave it.
            if (old.has("old") && read(ctx, key).getOrNull() == old.getString("set")) write(ctx, key, if (old.isNull("old")) null else old.getString("old"))
            mine.remove(key)
            Prefs.androidSettings = mine
        }
        for ((key, value) in want) {
            val before = read(ctx, key)
            val known = mine.optJSONObject(key)
            if (known == null || known.getString("set") != value) {
                // Written down first, so that the old value also survives a crash.
                val entry = JSONObject().put("set", value)
                if (known != null) { if (known.has("old")) entry.put("old", known.get("old")) }
                else if (before.isSuccess) entry.put("old", before.getOrNull() ?: JSONObject.NULL)
                mine.put(key, entry)
                Prefs.androidSettings = mine
            }
            if (before.getOrNull() == value) continue
            write(ctx, key, value)
            val after = read(ctx, key)
            // Android hides some settings from apps; those cannot be checked.
            if (after.isSuccess && after.getOrNull() != value) report("Android does not let the setting {setting} be changed", arrayOf("setting" to key))
        }
    }

    private fun read(ctx: Context, key: String): Result<String?> = runCatching {
        val (table, name) = key.split(' ')
        if (table == "global") Settings.Global.getString(ctx.contentResolver, name) else Settings.System.getString(ctx.contentResolver, name)
    }

    /** First as Device Owner, then with the permission of the app itself. Android refuses with an exception, or without saying so. */
    private fun write(ctx: Context, key: String, value: String?) {
        val (table, name) = key.split(' ')
        val global = table == "global"
        val ways = listOf<() -> Unit>(
            {
                check(Policy.isOwner(ctx)) { "not Device Owner" }
                if (global) Policy.dpm(ctx).setGlobalSetting(Policy.admin(ctx), name, value) else Policy.dpm(ctx).setSystemSetting(Policy.admin(ctx), name, value)
            },
            { if (global) Settings.Global.putString(ctx.contentResolver, name, value) else Settings.System.putString(ctx.contentResolver, name, value) },
        )
        for (way in ways) try {
            way()
            val now = read(ctx, key)
            if (now.isSuccess && now.getOrNull() == value) return
        } catch (e: Exception) {
            Log.i(TAG, "$key: ${e.message}")
        }
    }
}
