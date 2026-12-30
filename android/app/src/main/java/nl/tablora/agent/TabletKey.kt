package nl.tablora.agent

import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.ProviderException
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Logs in at the server with a private key that cannot leave the security hardware of the tablet; see tabletKeys.js of the server. The answer is a
 * token for a day, which only exists in memory. The token from the enrollment is still needed with an older server or after a restored backup, so it
 * stays, encrypted with another key of the hardware.
 */
object TabletKey {
    private const val TAG = "Tablora"
    private const val STORE = "AndroidKeyStore"
    private const val ALIAS = "tablora-login"
    private const val SEAL = "tablora-token"
    private const val RENEW_MS = 3600_000L

    private class Session(val header: String, val until: Long)
    @Volatile private var session: Session? = null

    private val keys get() = KeyStore.getInstance(STORE).apply { load(null) }

    /** For the Authorization header. Asks the server for a new token if needed, so not on the main thread. */
    @Synchronized
    fun credentials(http: OkHttpClient): String {
        // Not the clock: that can jump when the tablet gets the right time.
        session?.let { if (it.until - SystemClock.elapsedRealtime() > RENEW_MS) return it.header }
        val id = Prefs.deviceId
        val token by lazy { "Bearer $id:${Prefs.deviceToken}" }
        val challenge = post(http, "challenge", JSONObject().put("id", id), null) ?: return token // an older server
        var nonce = challenge.getString("nonce")
        if (!challenge.getBoolean("known")) {
            // A tablet whose security hardware does not work can still be managed.
            val signed = try { firstKey(id, nonce) } catch (e: Exception) {
                Log.w(TAG, "No key from the security hardware, so the tablet keeps its token", e)
                return token
            }
            post(http, "key", signed.put("key", encode(keys.getCertificate(ALIAS).publicKey.encoded)), token)
            nonce = post(http, "challenge", JSONObject().put("id", id), null)!!.getString("nonce")
        }
        val r = post(http, "session", sign("tablora-session", id, nonce), null)!!
        sealToken()
        return "Bearer $id:${r.getString("token")}".also { session = Session(it, SystemClock.elapsedRealtime() + r.getLong("seconds") * 1000) }
    }

    /** The server does not know the token any more, for example after a restart. */
    fun forget() { session = null }

    /** For a new enrollment, which gets keys of its own. */
    @Synchronized
    fun reset() {
        session = null
        try { keys.run { deleteEntry(ALIAS); deleteEntry(SEAL) } } catch (e: Exception) { Log.w(TAG, "Removing the old key failed", e) }
    }

    /** Null means that the server does not know this address, so it is older than this app. */
    private fun post(http: OkHttpClient, path: String, body: JSONObject, auth: String?): JSONObject? {
        val request = Request.Builder().url("${Prefs.server}/device/$path").post(body.toString().toRequestBody("application/json".toMediaType()))
            .apply { if (auth != null) header("Authorization", auth) }.build()
        return http.newCall(request).execute().use { r ->
            if (r.code == 404) return null
            check(r.isSuccessful) { "The server answers ${r.code}" }
            JSONObject(r.body!!.string())
        }
    }

    /**
     * Shows the server the key. The certificates of a new key prove that it was made in the security hardware for this nonce. A key that is already
     * there stays, because a backup of the server can know it; its certificates are about an earlier nonce, so they prove nothing now.
     */
    private fun firstKey(id: String, nonce: String): JSONObject {
        val fresh = !keys.containsAlias(ALIAS)
        if (fresh) {
            val challenge = MessageDigest.getInstance("SHA-256").digest("tablora-key\n$id\n$nonce".toByteArray())
            try { create(challenge) } catch (e: ProviderException) {
                Log.i(TAG, "The hardware does not vouch for the key: ${e.message}")
                create(null)
            }
        }
        val signed = sign("tablora-key", id, nonce)
        val chain = keys.getCertificateChain(ALIAS).orEmpty()
        // Without a certificate of the hardware Android signs the key with itself.
        if (fresh && chain.size > 1) signed.put("chain", JSONArray(chain.map { encode(it.encoded) }))
        return signed
    }

    private fun sign(purpose: String, id: String, nonce: String): JSONObject {
        val key = keys.getKey(ALIAS, null) as PrivateKey? ?: error("The key of this tablet is gone")
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(key)
            update("$purpose\n$id\n$nonce".toByteArray())
            sign()
        }
        return JSONObject().put("id", id).put("nonce", nonce).put("signature", encode(signature))
    }

    private fun create(challenge: ByteArray?) = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
        initialize(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN).setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256).setAttestationChallenge(challenge).build())
        generateKeyPair()
    }

    /** Where the key is, for the page of the tablet; null if the tablet does not log in with one. */
    val level: String?
        get() = if (session == null) null else try {
            val key = keys.getKey(ALIAS, null) as PrivateKey
            when (KeyFactory.getInstance(key.algorithm, STORE).getKeySpec(key, KeyInfo::class.java).securityLevel) {
                KeyProperties.SECURITY_LEVEL_STRONGBOX -> "strongbox"
                KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT, KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> "tee"
                else -> "software"
            }
        } catch (e: Exception) {
            Log.w(TAG, "Where the key is stored is unknown", e)
            null
        }

    // ---------- the token from the enrollment ----------
    private fun sealToken() {
        if (!Prefs.tokenPlain) return
        try {
            val token = Prefs.deviceToken
            val sealed = seal(token)
            check(open(sealed) == token) { "The token cannot be read back" }
            Prefs.sealToken(sealed)
        } catch (e: Exception) {
            Log.w(TAG, "The token could not be encrypted", e)
        }
    }

    /** Encrypts a secret with a key that cannot leave the hardware. */
    @Synchronized
    fun seal(text: String): String {
        val key = keys.getKey(SEAL, null) as SecretKey? ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
            init(KeyGenParameterSpec.Builder(SEAL, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
        return Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.ENCRYPT_MODE, key); "${encode(iv)}.${encode(doFinal(text.toByteArray()))}" }
    }

    fun open(sealed: String): String {
        val (iv, data) = sealed.split('.').map { Base64.decode(it, Base64.NO_WRAP) }
        return String(Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.DECRYPT_MODE, keys.getKey(SEAL, null), GCMParameterSpec(128, iv)); doFinal(data) })
    }

    private fun encode(b: ByteArray) = Base64.encodeToString(b, Base64.NO_WRAP)
}
