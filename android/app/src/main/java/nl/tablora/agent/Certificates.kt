package nl.tablora.agent

import android.app.admin.DevicePolicyManager
import android.content.Context
import android.net.wifi.WifiEnterpriseConfig
import android.util.Log
import org.json.JSONObject
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64

/** Client certificates with their private keys, for wifi and for apps. Nothing of a key goes into the log or a report. */
object Certificates {
    fun checkSecure(problem: String = "Client certificates and logins for wifi are only accepted over https") = check(Prefs.server.startsWith("https://", ignoreCase = true)) { problem }

    private fun bytes(base64: String) = Base64.getDecoder().decode(base64)

    fun certificate(base64: String) = CertificateFactory.getInstance("X.509").generateCertificate(bytes(base64).inputStream()) as X509Certificate

    /** The key and its certificates, the one of the tablet itself first. */
    fun read(type: String, key: String, chain: List<String>): Pair<PrivateKey, Array<X509Certificate>> =
        KeyFactory.getInstance(type).generatePrivate(PKCS8EncodedKeySpec(bytes(key))) to chain.map(::certificate).toTypedArray()

    private fun read(json: JSONObject) = read(json.getString("type"), json.getString("key"), json.getJSONArray("chain").let { a -> List(a.length()) { a.getString(it) } })

    /** Makes them available to apps, through the credential storage of Android. [mine] holds the ids by name. */
    fun sync(ctx: Context, want: List<JSONObject>, mine: JSONObject, problems: Sync.Problems) {
        val dpm = Policy.dpm(ctx)
        val admin = Policy.admin(ctx)
        val keep = want.map { it.getString("name") }.toSet()
        for (name in mine.keys().asSequence().toList()) if (name !in keep) problems.guard("Certificate $name") {
            check(!dpm.hasKeyPair(name) || dpm.removeKeyPair(admin, name)) { "Android did not remove the certificate" }
            mine.remove(name)
        }
        for (c in want) {
            if (c.optBoolean("withheld")) continue
            val name = c.getString("name")
            problems.guard("Certificate $name") {
                if (mine.optString(name) == c.getString("id") && dpm.hasKeyPair(name)) return@guard
                checkSecure()
                val (key, chain) = read(c)
                check(dpm.installKeyPair(admin, key, chain, name, DevicePolicyManager.INSTALLKEY_SET_USER_SELECTABLE)) { "Android refused the certificate" }
                mine.put(name, c.getString("id"))
            }
        }
    }

    /** Which certificate an app gets that asks for one: the one it wants, or otherwise the only one. Null leaves the choice to the user. */
    fun choose(names: Collection<String>, wanted: String?) = wanted?.takeIf { it in names } ?: names.singleOrNull()

    val names get() = Prefs.managed.optJSONObject("clientCerts")?.keys()?.asSequence()?.toList().orEmpty()

    /** Before Device Owner is given up. */
    fun release(ctx: Context) {
        val managed = Prefs.managed
        val mine = managed.optJSONObject("clientCerts") ?: return
        for (name in mine.keys().asSequence().toList()) try {
            Policy.dpm(ctx).removeKeyPair(Policy.admin(ctx), name)
            mine.remove(name)
        } catch (e: Exception) {
            Log.w("Tablora", "Removing certificate $name failed: ${e.message}")
        }
        Prefs.managed = managed
    }

    /** Fills in the login for a network with 802.1X. Android refuses it without the domain and the CA. */
    fun login(w: JSONObject, config: WifiEnterpriseConfig) {
        checkSecure()
        config.eapMethod = when (w.getString("eap")) {
            "peap" -> WifiEnterpriseConfig.Eap.PEAP
            "ttls" -> WifiEnterpriseConfig.Eap.TTLS
            "tls" -> WifiEnterpriseConfig.Eap.TLS
            else -> error("Unknown login method; update the app")
        }
        config.phase2Method = when (w.optString("phase2")) {
            "mschapv2" -> WifiEnterpriseConfig.Phase2.MSCHAPV2
            "pap" -> WifiEnterpriseConfig.Phase2.PAP
            else -> WifiEnterpriseConfig.Phase2.NONE
        }
        config.identity = w.getString("identity")
        w.optString("anonymous").let { if (it.isNotEmpty()) config.anonymousIdentity = it }
        w.optString("password").let { if (it.isNotEmpty()) config.password = it }
        config.domainSuffixMatch = w.getString("domain")
        config.caCertificate = certificate(w.getString("ca"))
        w.optJSONObject("clientKey")?.let { read(it) }?.let { (key, chain) -> config.setClientKeyEntryWithCertificateChain(key, chain) }
    }
}
