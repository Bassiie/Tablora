package nl.tablora.agent

import android.content.Context
import android.content.pm.PackageManager
import android.security.KeyStoreException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.ProviderException
import java.security.spec.ECGenParameterSpec

/**
 * Lets the hardware of the tablet sign a statement about Android and the bootloader. The server judges it; this app cannot be trusted with that.
 * The key is only made to get the statement, so it is removed right away. Nothing here needs Google Play Services.
 */
object Attestation {
    private const val ALIAS = "tablora-attestation"

    @Synchronized
    fun run(ctx: Context, challenge: String): JSONObject {
        val bytes = Base64.decode(challenge, Base64.DEFAULT)
        val chain = try {
            if (ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) try {
                create(bytes, true)
            } catch (e: ProviderException) {
                // This chip can be busy or have no certificate, while the processor does have one.
                Log.i("Tablora", "No proof from StrongBox: ${e.message}")
                create(bytes, false)
            } else create(bytes, false)
        } catch (e: ProviderException) {
            return refused(e)
        }
        // Without a certificate of the hardware Android signs the key with itself.
        if (chain.size < 2) return unsupported()
        return JSONObject().put("chain", JSONArray(chain.map { Base64.encodeToString(it, Base64.NO_WRAP) }))
    }

    private fun create(challenge: ByteArray, strongBox: Boolean): List<ByteArray> {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        try {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
                initialize(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN).setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).setAttestationChallenge(challenge).setIsStrongBoxBacked(strongBox).build())
                generateKeyPair()
            }
            return store.getCertificateChain(ALIAS).orEmpty().map { it.encoded }
        } finally {
            store.deleteEntry(ALIAS)
        }
    }

    private fun unsupported() = JSONObject().put("unsupported", "This tablet has no hardware that can prove its state")

    /** An error is tried again later; "unsupported" is final. */
    private fun refused(e: ProviderException): JSONObject {
        Log.w("Tablora", "No proof from the hardware", e)
        val cause = generateSequence<Throwable>(e) { it.cause }.filterIsInstance<KeyStoreException>().firstOrNull()
        if (cause?.numericErrorCode == KeyStoreException.ERROR_UNIMPLEMENTED) return unsupported()
        // Newer tablets do not get their certificate in the factory. Android itself fetches it from Google.
        if (cause?.numericErrorCode == KeyStoreException.ERROR_ATTESTATION_KEYS_UNAVAILABLE || cause?.retryPolicy == KeyStoreException.RETRY_WHEN_CONNECTIVITY_AVAILABLE)
            error("Android has no certificate from Google for this yet. The tablet needs internet access to get one")
        error("The hardware of the tablet gave no proof: ${cause ?: e}".take(300))
    }
}
