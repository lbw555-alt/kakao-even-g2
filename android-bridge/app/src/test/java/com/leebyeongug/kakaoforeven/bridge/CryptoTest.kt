package com.leebyeongug.kakaoforeven.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/**
 * Cross-platform vector shared with even-g2-app/src/lib/crypto.test.ts and SHARED_SPEC.md.
 * If this test fails, the tablet cannot decrypt what the glasses app (or vice versa) sends.
 */
class CryptoTest {

    private fun hexToBytes(hex: String): ByteArray =
        ByteArray(hex.length / 2) { i ->
            hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }

    @Test
    fun reproducesSharedPbkdf2AesGcmVector() {
        val salt = hexToBytes("000102030405060708090a0b0c0d0e0f")
        val iv = hexToBytes("101112131415161718191a1b")
        val out = Crypto.encryptWith("안녕 G2 카카오톡!", "test-password-123", salt, iv)
        assertEquals(
            "v1.AAECAwQFBgcICQoLDA0ODw.EBESExQVFhcYGRob.EoEoEEm4y2jyyHsta2qpIZm9N_6VHcNWBoDtCH2dvRxq8dCrNVNm",
            out,
        )
    }

    @Test
    fun decryptsSharedVector() {
        val plain = Crypto.decrypt(
            "v1.AAECAwQFBgcICQoLDA0ODw.EBESExQVFhcYGRob.EoEoEEm4y2jyyHsta2qpIZm9N_6VHcNWBoDtCH2dvRxq8dCrNVNm",
            "test-password-123",
        )
        assertEquals("안녕 G2 카카오톡!", plain)
    }

    @Test
    fun randomSaltAndIvRoundTripKoreanJson() {
        val text = "{\"roomId\":\"모임방\",\"text\":\"내일 10시에 봐요\"}"
        val env1 = Crypto.encrypt(text, "correct horse battery")
        val env2 = Crypto.encrypt(text, "correct horse battery")
        assertNotEquals("random salt/iv must produce different envelopes", env1, env2)
        assertEquals(text, Crypto.decrypt(env1, "correct horse battery"))
        assertEquals(text, Crypto.decrypt(env2, "correct horse battery"))
    }

    @Test
    fun wrongPasswordFails() {
        val env = Crypto.encrypt("secret", "password-one")
        assertThrows(SecurityException::class.java) {
            Crypto.decrypt(env, "password-two")
        }
    }

    @Test
    fun malformedEnvelopeFails() {
        assertThrows(IllegalArgumentException::class.java) {
            Crypto.decrypt("v2.a.b.c", "whatever")
        }
        assertThrows(IllegalArgumentException::class.java) {
            Crypto.decrypt("plain text", "whatever")
        }
    }

    @Test
    fun base64RoundTripForAudio() {
        val bytes = ByteArray(4096) { i -> ((i * 31 + 7) and 0xff).toByte() }
        val decoded = Crypto.base64ToBytes(Crypto.bytesToBase64(bytes))
        assertEquals(bytes.toList(), decoded.toList())
    }
}
