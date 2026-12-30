package nl.tablora.agent

import android.app.admin.DevicePolicyManager
import org.junit.Assert.assertEquals
import org.junit.Test

class ScreenLockTest {
    @Test fun `a stronger lock code has a higher level, and an unknown one asks for nothing`() {
        val levels = listOf("none", "low", "medium", "high").map(ScreenLock::level)
        assertEquals(levels.sorted().distinct(), levels)
        assertEquals(DevicePolicyManager.PASSWORD_COMPLEXITY_NONE, ScreenLock.level("other"))
    }

    @Test fun `only the chosen parts of the lock screen are turned off`() {
        assertEquals(0, ScreenLock.disabled(camera = false, notifications = false, biometrics = false, trust = false))
        assertEquals(DevicePolicyManager.KEYGUARD_DISABLE_SECURE_CAMERA, ScreenLock.disabled(camera = true, notifications = false, biometrics = false, trust = false))
        assertEquals(
            DevicePolicyManager.KEYGUARD_DISABLE_BIOMETRICS or DevicePolicyManager.KEYGUARD_DISABLE_TRUST_AGENTS or DevicePolicyManager.KEYGUARD_DISABLE_SECURE_NOTIFICATIONS,
            ScreenLock.disabled(camera = false, notifications = true, biometrics = true, trust = true),
        )
    }
}
