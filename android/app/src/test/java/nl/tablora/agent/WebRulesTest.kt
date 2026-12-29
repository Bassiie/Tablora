package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRulesTest {
    private fun rules(allow: List<String> = emptyList(), block: List<String> = emptyList(), hosts: List<String> = emptyList(), own: List<String> = emptyList()) = WebRules(allow, block, hosts, own)

    @Test fun `different spellings are the same address`() {
        assertEquals("/shop/a b", Address.path("/x/../Shop//./a%20b/"))
        assertEquals("/etc", Address.path("/../../etc"))
        assertEquals("/a/b", Address.path("/a\\b"))
        assertEquals("example.com", Address.host("Example.COM."))
        val a = Address.of("https://user:pw@Example.com/Page?q=1#x")!!
        assertEquals(listOf("example.com", 443, "/page"), listOf(a.host, a.port, a.path))
        assertEquals(80, Address.of("http://example.com")!!.port)
        assertEquals("[::1]", Address.of("http://[::1]:8123/")!!.host)
    }

    @Test fun `only web addresses count`() {
        for (url in listOf("javascript:alert(1)", "file:///sdcard/x", "intent://x", "about:blank", "")) {
            assertNull(url, Address.of(url))
            assertFalse(url, rules().allows(url))
        }
    }

    @Test fun `an allowed website includes its subdomains and nothing that looks like it`() {
        val r = rules(allow = listOf("example.com"))
        for (url in listOf("https://example.com/", "http://www.example.com/a", "https://example.com:8443")) assertTrue(url, r.allows(url))
        for (url in listOf("https://notexample.com", "https://example.com.evil.org", "https://evil.org/example.com", "https://example.com@evil.org/")) assertFalse(url, r.allows(url))
    }

    @Test fun `a path and a port limit a rule`() {
        val path = rules(allow = listOf("example.com/shop"))
        assertTrue(path.allows("https://example.com/shop/cart"))
        for (url in listOf("https://example.com/", "https://example.com/shopping", "https://example.com/shop/../admin", "https://example.com/shop/%2e%2e/admin")) assertFalse(url, path.allows(url))
        val port = rules(allow = listOf("example.com:8123"))
        assertTrue(port.allows("http://example.com:8123/x"))
        assertFalse(port.allows("http://example.com/x"))
    }

    @Test fun `blocking wins`() {
        val r = rules(allow = listOf("example.com"), block = listOf("example.com/admin"))
        assertTrue(r.allows("https://example.com/"))
        for (url in listOf("https://example.com/admin", "https://example.com/ADMIN/x", "https://www.example.com//admin")) assertFalse(url, r.allows(url))
        assertTrue("without a list of allowed websites the rest is open", rules(block = listOf("evil.org")).allows("https://example.com/"))
    }

    @Test fun `the start page always opens unless it is blocked`() {
        val own = listOf("https://home.local/dash")
        assertTrue(rules(allow = listOf("example.com"), own = own).allows("https://home.local/other"))
        assertFalse(rules(allow = listOf("example.com"), block = listOf("home.local"), own = own).allows("https://home.local/dash"))
        val limited = rules(allow = listOf("home.local/public"), own = own)
        assertTrue(limited.allows("https://home.local/dash"))
        assertFalse(limited.allows("https://home.local/other"))
    }
}
