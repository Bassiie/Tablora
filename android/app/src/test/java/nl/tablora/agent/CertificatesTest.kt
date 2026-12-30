package nl.tablora.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.security.KeyPairGenerator
import java.util.Base64

class CertificatesTest {
    /** Only the public part; its key was thrown away. */
    private val certificate = "MIIBeDCCAR6gAwIBAgIUOTLD+3D5IRNZ9yLq7bJInzRoSaQwCgYIKoZIzj0EAwIwEjEQMA4GA1UEAwwHa2l0Y2hlbjAgFw0yNjEyMzAwODQ0MTNaGA8yMTI2MTIwNjA4NDQxM1owEjEQMA4GA1UEAwwHa2l0Y2hlbjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABBKG70o+RZDrBS0Xcg0p4ygY0K6OxzaMr9g6E/Ii/0qv+qYDmEgVpAwR5ufROjUSyeQrTGuaZ+H3FsUxm8cc1CijUDBOMB0GA1UdDgQWBBQAPYsa6pIsKXL2BxstcHzxUIemeTAfBgNVHSMEGDAWgBQAPYsa6pIsKXL2BxstcHzxUIemeTAMBgNVHRMBAf8EAjAAMAoGCCqGSM49BAMCA0gAMEUCIAKXY8r7rklv22gia0nuUsIZTSAT2yxjQrx3fdeUGI4oAiEAmU7A2WsUot784/LJNP9UidjHQC51+iY73/JFhzPJkZM="

    @Test fun `a key and its certificates are read as the server sends them`() {
        for (type in listOf("RSA", "EC")) {
            val made = KeyPairGenerator.getInstance(type).generateKeyPair().private
            val (key, chain) = Certificates.read(type, Base64.getEncoder().encodeToString(made.encoded), listOf(certificate, certificate))
            assertEquals(made, key)
            assertEquals(listOf("CN=kitchen", "CN=kitchen"), chain.map { it.subjectX500Principal.name })
        }
        assertThrows(Exception::class.java) { Certificates.read("EC", "AAAA", listOf(certificate)) }
    }

    @Test fun `an app gets the certificate it wants, or the only one`() {
        assertEquals("a", Certificates.choose(listOf("a", "b"), "a"))
        assertEquals("a", Certificates.choose(listOf("a"), null))
        assertEquals("a", Certificates.choose(listOf("a"), "x"))
        assertNull(Certificates.choose(listOf("a", "b"), "x"))
        assertNull(Certificates.choose(emptyList(), "x"))
    }
}
