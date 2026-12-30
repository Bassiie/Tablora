package nl.tablora.agent

import android.app.admin.DevicePolicyManager
import android.app.admin.FactoryResetProtectionPolicy
import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/** Factory reset protection, the texts that Android shows for the organization, and taking screenshots. */
object Protection {
    private const val TAG = "Tablora"
    private var refused = emptyList<JSONObject>()

    /** What Android refused; English templates with parameters, which the admin page translates. */
    @Synchronized
    fun problems() = JSONArray(refused)

    @Synchronized
    fun apply(ctx: Context) {
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val found = mutableListOf<JSONObject>()
        fun attempt(msg: String, wanted: Boolean, block: () -> Unit) {
            try { block() } catch (e: Exception) {
                // Failing to clear something that was never set is no reason to bother anyone.
                if (!wanted) return
                Log.w(TAG, "$msg: ${e.message}")
                found += JSONObject().put("msg", msg).put("params", JSONObject().put("reason", e.message ?: e.javaClass.simpleName))
            }
        }
        attempt("Android refused factory reset protection: {reason}", Prefs.frpMode == "accounts") { resetProtection(dpm, ctx) }
        attempt("Android refused the texts for the user: {reason}", Prefs.supportMessage.isNotEmpty() || Prefs.supportDetails.isNotEmpty() || Prefs.lockMessage.isNotEmpty()) {
            fun CharSequence?.differs(want: String) = this?.toString().orEmpty() != want
            if (dpm.getShortSupportMessage(admin).differs(Prefs.supportMessage)) dpm.setShortSupportMessage(admin, Prefs.supportMessage.ifEmpty { null })
            if (dpm.getLongSupportMessage(admin).differs(Prefs.supportDetails)) dpm.setLongSupportMessage(admin, Prefs.supportDetails.ifEmpty { null })
            if (dpm.deviceOwnerLockScreenInfo.differs(Prefs.lockMessage)) dpm.setDeviceOwnerLockScreenInfo(admin, Prefs.lockMessage.ifEmpty { null })
        }
        attempt("Android refused to block screenshots: {reason}", Prefs.blocked("blockScreenshots")) { screenshots(ctx) }
        refused = found
    }

    private fun resetProtection(dpm: DevicePolicyManager, ctx: Context) {
        val admin = Policy.admin(ctx)
        val want = when (Prefs.frpMode) {
            "accounts" -> FactoryResetProtectionPolicy.Builder().setFactoryResetProtectionAccounts(Prefs.frpAccounts).build()
            "off" -> FactoryResetProtectionPolicy.Builder().setFactoryResetProtectionAccounts(emptyList()).setFactoryResetProtectionEnabled(false).build()
            else -> null
        }
        // Setting it makes Google Play Services write it down again.
        if (want?.toString() != dpm.getFactoryResetProtectionPolicy(admin)?.toString()) dpm.setFactoryResetProtectionPolicy(admin, want)
    }

    /** The remote screen consists of screenshots, so they are allowed as long as someone is watching. */
    fun screenshots(ctx: Context) {
        if (!Policy.isOwner(ctx)) return
        val block = Prefs.blocked("blockScreenshots") && MdmService.instance?.isWatched != true
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        if (dpm.getScreenCaptureDisabled(admin) != block) dpm.setScreenCaptureDisabled(admin, block)
    }
}
