package nl.tablora.agent

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.telephony.TelephonyManager
import android.util.Log
import org.json.JSONObject

/** What identifies the tablet itself. Android only tells this to the Device Owner, and not every tablet has all of it. */
object Hardware {
    fun describe(ctx: Context) = JSONObject().apply {
        if (!Policy.isOwner(ctx)) return@apply
        read("serial") { serial() }
        read("wifiMac") { wifiMac(ctx) }
        read("imei") { imei(ctx) }
    }

    private fun JSONObject.read(name: String, value: () -> String?) {
        try {
            value()?.takeIf { it.isNotBlank() }?.let { put(name, it) }
        } catch (e: Exception) {
            Log.w("Tablora", "$name: ${e.message}")
        }
    }

    @SuppressLint("MissingPermission", "HardwareIds") // Policy.apply grants it
    private fun serial() = Build.getSerial().takeIf { it != Build.UNKNOWN }

    /** The address of the hardware. A wifi network can see another one, because Android makes one up per network unless that is turned off. */
    private fun wifiMac(ctx: Context): String {
        Policy.dpm(ctx).getWifiMacAddress(Policy.admin(ctx))?.takeIf { it != Prefs.wifiMac }?.let { Prefs.wifiMac = it }
        return Prefs.wifiMac
    }

    /** One per SIM slot. */
    @SuppressLint("MissingPermission", "HardwareIds")
    private fun imei(ctx: Context): String {
        val phone = ctx.getSystemService(TelephonyManager::class.java) ?: return ""
        return (0 until phone.activeModemCount).mapNotNull { slot -> runCatching { phone.getImei(slot) }.getOrNull() }.filter { it.isNotBlank() }.distinct().joinToString(", ")
    }
}
