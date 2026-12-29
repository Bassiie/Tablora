package nl.tablora.agent

import java.net.URLDecoder

/** The parts of a web address that the rules look at. */
class Address private constructor(val host: String, val port: Int, val path: String) {
    companion object {
        private val WEB = Regex("""(https?)://(?:[^/?#]*@)?(\[[^\]/]*]|[^:/?#]+)(?::(\d*))?([^?#]*).*""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))

        fun of(url: String): Address? {
            val (scheme, host, port, path) = WEB.matchEntire(url)?.destructured ?: return null
            return Address(host(host), port.toIntOrNull() ?: if (scheme.length == 5) 443 else 80, path(path))
        }

        /** "example.com." is the same website. */
        fun host(text: String) = text.lowercase().trimEnd('.')

        /** Different spellings of the same page have to look the same, otherwise a rule is easy to avoid. Ends without a slash. */
        fun path(text: String): String {
            val plain = try { URLDecoder.decode(text.replace("+", "%2B"), "UTF-8") } catch (e: IllegalArgumentException) { text }
            val parts = ArrayList<String>()
            for (p in plain.replace('\\', '/').split('/')) when (p) {
                "", "." -> {}
                ".." -> parts.removeLastOrNull()
                else -> parts.add(p.lowercase())
            }
            return parts.joinToString("") { "/$it" }
        }
    }
}

/** "example.com", "example.com:8123" or "example.com/shop": this website with its subdomains, from this path on. Same rules as webrules.js on the server. */
class WebRule(text: String) {
    private val host = Address.host(text.substringBefore('/').substringBefore(':'))
    private val port = text.substringBefore('/').substringAfter(':', "").toIntOrNull()
    val path = Address.path("/" + text.substringAfter('/', ""))

    fun site(a: Address) = (a.host == host || a.host.endsWith(".$host")) && (port == null || port == a.port)
    fun covers(a: Address) = site(a) && (a.path == path || a.path.startsWith("$path/"))
}

/** Which pages the browser may open. [own] are the start page and the pages in the menu, [hosts] the list with exact names. */
class WebRules(allow: List<String>, block: List<String>, private val hosts: List<String>, private val own: List<String>) {
    private val allow = allow.map(::WebRule)
    private val block = block.map(::WebRule)

    /** Without these rules everything stays as it was before they existed; see KioskActivity.hostAllowed. */
    val active = allow.isNotEmpty() || block.isNotEmpty()

    fun allows(url: String): Boolean {
        val a = Address.of(url) ?: return false
        if (block.any { it.covers(a) }) return false
        if (allow.isEmpty() && hosts.isEmpty()) return true
        return allow.any { it.covers(a) } || hosts.any { Address.host(it) == a.host } || own.mapNotNull(Address::of).any { covers(it, a) }
    }

    /** The whole website of an own page, unless a rule limits that website to a path; then only the page itself. */
    private fun covers(page: Address, a: Address) =
        page.host == a.host && (allow.none { it.path.isNotEmpty() && it.site(page) } || (page.port == a.port && page.path == a.path))
}
