package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SplitsTest {
    private val arm = listOf("arm64-v8a", "armeabi-v7a", "armeabi")
    private fun choose(vararg names: String, abis: List<String> = arm, density: Int = 240, languages: List<String> = listOf("nl")) = Splits.choose(names.toList(), abis, density, languages)

    @Test fun `only the first processor that all native code supports`() {
        assertEquals(setOf("", "config.arm64_v8a"), choose("", "config.arm64_v8a", "config.armeabi_v7a", "config.x86_64", "config.arm64_v8a_hwasan"))
        assertEquals(setOf("", "config.armeabi_v7a"), choose("", "config.arm64_v8a", "config.armeabi_v7a", abis = listOf("armeabi-v7a", "armeabi")))
        assertEquals(setOf("", "config.armeabi_v7a", "maps.config.armeabi_v7a"), choose("", "config.arm64_v8a", "config.armeabi_v7a", "maps.config.armeabi_v7a"))
        assertThrows(IllegalStateException::class.java) { choose("", "config.x86", "config.x86_64") }
        assertEquals(setOf(""), choose(""))
    }

    @Test fun `the nearest density, per module`() {
        val all = arrayOf("", "config.mdpi", "config.hdpi", "config.xhdpi", "config.xxxhdpi")
        assertEquals(setOf("", "config.hdpi"), choose(*all, density = 240))
        assertEquals(setOf("", "config.xhdpi"), choose(*all, density = 280))
        assertEquals(setOf("", "config.mdpi"), choose(*all, density = 120))
        assertEquals(setOf("", "config.xhdpi"), choose("", "config.xhdpi", "config.mdpi", density = 640))
        assertEquals(setOf("", "config.xhdpi", "maps", "maps.config.mdpi"), choose("", "config.xhdpi", "maps", "maps.config.mdpi", density = 320))
    }

    @Test fun `languages of the tablet`() {
        assertEquals(setOf("", "config.nl", "config.en", "maps.config.nl"), choose("", "config.nl", "config.en", "config.de", "maps.config.nl", "maps.config.fil", languages = listOf("nl", "en")))
        assertEquals(setOf("", "config.iw", "config.pt_BR"), choose("", "config.iw", "config.pt_BR", "config.in", languages = listOf("he", "pt")))
    }

    @Test fun `features and unknown parts are included`() {
        val names = arrayOf("", "camera", "de", "assets.config.astc", "config.nodpi", "config.b_sr_Latn", "vendor_extra")
        assertEquals(names.toSet(), choose(*names))
    }
}
