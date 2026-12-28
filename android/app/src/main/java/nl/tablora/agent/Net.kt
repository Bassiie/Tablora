package nl.tablora.agent

import android.annotation.SuppressLint
import android.util.Base64
import okhttp3.OkHttpClient
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

object Net {
    /** With a fingerprint only our own server is trusted; without one the normal rules of Android apply. */
    fun client(pin: String): OkHttpClient {
        val b = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS)
        if (pin.isNotEmpty()) {
            val trust = PinnedTrust(pin)
            val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
            // The CA belongs to exactly one server, so the connection keeps working when the IP address changes.
            b.sslSocketFactory(ssl.socketFactory, trust).hostnameVerifier { _, _ -> true }
        }
        return b.build()
    }
}

/** Trusts only a certificate signed by the CA with this fingerprint (SHA-256 of the public key). */
@SuppressLint("CustomX509TrustManager")
class PinnedTrust(private val pin: String) : X509TrustManager {
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        if (chain.size != 2) throw CertificateException("Unexpected certificate")
        val (leaf, ca) = chain
        val hash = MessageDigest.getInstance("SHA-256").digest(ca.publicKey.encoded)
        val seen = Base64.encodeToString(hash, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        if (seen != pin) throw CertificateException("This is not the server the tablet was set up with")
        try {
            leaf.verify(ca.publicKey)
        } catch (e: Exception) {
            throw CertificateException("The certificate was not signed by our own server", e)
        }
        // No date check on purpose: after a power cut the clock of a tablet can be wrong.
    }

    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("Not supported")
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}
