package nl.tablora.agent

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64

/**
 * The rules for the lock screen, and the lock code that an administrator sets from a distance. Android needs a token for that, which it only
 * trusts right away on a tablet without a lock code; otherwise somebody has to enter the current code once. The code itself is never stored or logged.
 */
object ScreenLock {
    private const val TAG = "Tablora"
    private const val NOTIFICATION = "lock"

    fun level(name: String) = when (name) {
        "low" -> DevicePolicyManager.PASSWORD_COMPLEXITY_LOW
        "medium" -> DevicePolicyManager.PASSWORD_COMPLEXITY_MEDIUM
        "high" -> DevicePolicyManager.PASSWORD_COMPLEXITY_HIGH
        else -> DevicePolicyManager.PASSWORD_COMPLEXITY_NONE
    }

    fun disabled(camera: Boolean, notifications: Boolean, biometrics: Boolean, trust: Boolean): Int {
        var out = DevicePolicyManager.KEYGUARD_DISABLE_FEATURES_NONE
        if (camera) out = out or DevicePolicyManager.KEYGUARD_DISABLE_SECURE_CAMERA
        if (notifications) out = out or DevicePolicyManager.KEYGUARD_DISABLE_SECURE_NOTIFICATIONS
        if (biometrics) out = out or DevicePolicyManager.KEYGUARD_DISABLE_BIOMETRICS
        if (trust) out = out or DevicePolicyManager.KEYGUARD_DISABLE_TRUST_AGENTS
        return out
    }

    private val required get() = level(Prefs.lockComplexity)

    /** The lock screen has to protect something, so Tablora does not show itself on top of it. */
    val wanted get() = required != DevicePolicyManager.PASSWORD_COMPLEXITY_NONE || Prefs.lockCodeSet

    @Volatile private var refused = emptyList<JSONObject>()

    /** One rule that a tablet refuses must not hold up the others. After an update of this app Android can refuse some until a restart. */
    private fun attempt(name: String, block: () -> Unit) {
        try { block() } catch (e: Exception) {
            Log.w(TAG, "Android refused a rule for the lock screen ($name): ${e.message}")
            refused += JSONObject().put("msg", if (e is SecurityException) "Android refused a setting under Screen lock ({name}). Restart the tablet to try again." else "Android refused a setting under Screen lock ({name}): {reason}")
                .put("params", JSONObject().put("name", name).put("reason", e.message ?: e.javaClass.simpleName))
        }
    }

    /** Follows the settings; calling it often is harmless. For the Device Owner only. */
    fun sync(ctx: Context) {
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        refused = emptyList()
        attempt("lock code") { if (dpm.requiredPasswordComplexity != required) dpm.requiredPasswordComplexity = required }
        val timeout = Prefs.lockTimeoutSec.let { if (it > 0) it.coerceAtLeast(10) * 1000 else 0L }
        attempt("time") { if (dpm.getMaximumTimeToLock(admin) != timeout) dpm.setMaximumTimeToLock(admin, timeout) }
        val fails = Prefs.lockWipeFails.let { if (it > 0) it.coerceAtLeast(5) else 0 }
        attempt("erasing") { if (dpm.getMaximumFailedPasswordsForWipe(admin) != fails) dpm.setMaximumFailedPasswordsForWipe(admin, fails) }
        val off = Prefs.run { disabled(lockNoCamera, lockNoNotifications, lockNoBiometrics, lockNoTrust) }
        attempt("lock screen") { if (dpm.getKeyguardDisabledFeatures(admin) != off) dpm.setKeyguardDisabledFeatures(admin, off) }
        attempt("token") {
            // A token that waits for the current code has to stay, or entering that code would not help.
            if (wanted) token(ctx) else if (!secure(ctx)) forget(ctx)
        }
        notice(ctx)
    }

    private fun secure(ctx: Context) = ctx.getSystemService(KeyguardManager::class.java).isDeviceSecure

    /** Null if Android does not tell. */
    private fun sufficient(ctx: Context) = try { Policy.dpm(ctx).passwordComplexity >= required } catch (e: Exception) { null }

    /** For the state that goes to the server. */
    fun report(ctx: Context, state: JSONObject) {
        state.put("lockSecure", secure(ctx))
        if (!Policy.isOwner(ctx)) return
        state.put("lockSufficient", sufficient(ctx)).put("lockProblems", JSONArray(refused))
        try { state.put("lockToken", Policy.dpm(ctx).isResetPasswordTokenActive(Policy.admin(ctx))) } catch (e: Exception) { Log.w(TAG, "The state of the lock token is unknown: ${e.message}") }
        notice(ctx)
    }

    /** Asks whoever uses the tablet for a lock code as long as the required one is missing. Never throws, because locking matters more. */
    private fun notice(ctx: Context) = try { ask(ctx) } catch (e: Exception) { Log.w(TAG, "Asking for a lock code failed: ${e.message}") }

    private fun ask(ctx: Context) {
        val manager = ctx.getSystemService(NotificationManager::class.java)
        val needed = Policy.isOwner(ctx) && !Prefs.kiosk && sufficient(ctx) == false
        val shown = manager.activeNotifications.any { it.tag == NOTIFICATION }
        if (!needed && shown) manager.cancel(NOTIFICATION, 1)
        if (!needed || shown) return
        val open = PendingIntent.getActivity(ctx, 0, Intent(DevicePolicyManager.ACTION_SET_NEW_PASSWORD).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
        manager.notify(NOTIFICATION, 1, Notification.Builder(ctx, "mdm").setSmallIcon(R.drawable.ic_notification).setContentTitle(ctx.getString(R.string.lock_needed))
            .setContentText(ctx.getString(R.string.lock_needed_tap)).setContentIntent(open).setOngoing(true).build())
    }

    // ---------- the lock code ----------
    /** The token with which Android accepts a new code, encrypted by the hardware. If it cannot be read back there will be a new one. */
    @Synchronized
    private fun token(ctx: Context): ByteArray {
        if (Prefs.lockToken.isNotEmpty()) try {
            return Base64.getDecoder().decode(TabletKey.open(Prefs.lockToken))
        } catch (e: Exception) {
            Log.w(TAG, "The token for the lock code cannot be read: ${e.javaClass.simpleName}")
        }
        val fresh = ByteArray(32).also(SecureRandom()::nextBytes)
        val sealed = TabletKey.seal(Base64.getEncoder().encodeToString(fresh))
        check(Policy.dpm(ctx).setResetPasswordToken(Policy.admin(ctx), fresh)) { "Android does not allow changing the lock code from a distance on this tablet" }
        Prefs.lockToken = sealed
        return fresh
    }

    /** From then on the lock code cannot be changed from a distance. */
    fun forget(ctx: Context) {
        val admin = Policy.admin(ctx)
        if (Prefs.lockToken.isNotEmpty() || Policy.dpm(ctx).isResetPasswordTokenActive(admin)) Policy.dpm(ctx).clearResetPasswordToken(admin)
        Prefs.lockToken = ""
    }

    /** Sets the lock code, or removes it with null. */
    @Synchronized
    fun setCode(ctx: Context, code: String?) {
        Policy.requireOwner(ctx)
        if (code != null) {
            // After a restart nothing of this app runs until somebody enters the code.
            check(!Prefs.kioskWanted) { "A tablet in kiosk mode cannot get a lock code" }
            check(Prefs.lost == null) { "The tablet is in lost mode" }
            Certificates.checkSecure("A lock code is only accepted over https")
        }
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val token = token(ctx)
        check(dpm.isResetPasswordTokenActive(admin)) { "The tablet already has a lock code. Enter it on the tablet once, and then try again." }
        check(dpm.resetPasswordWithToken(admin, code, token, 0)) { if (code == null) "Android refused to remove the lock code" else "Android refused this lock code; it may be too simple" }
        Prefs.lockCodeSet = code != null
    }
}
