package com.leebyeongug.kakaoforeven.bridge

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Encryption shared with the Even G2 glasses app (even-g2-app/src/lib/crypto.ts):
 *
 *   envelope = "v1." + b64url(salt[16]) + "." + b64url(iv[12]) + "." + b64url(ciphertext || tag[16])
 *   key      = PBKDF2-HMAC-SHA256(password UTF-8, salt, 150000, 32 bytes)
 *   cipher   = AES-256-GCM, 128-bit tag, no AAD
 *   b64url   = RFC 4648 base64url without padding
 *
 * The cross-platform test vector lives in CryptoTest.kt and SHARED_SPEC.md.
 */
object Crypto {
    private const val ITERATIONS = 150_000
    private const val SALT_BYTES = 16
    private const val IV_BYTES = 12
    private const val KEY_BITS = 256
    private const val TAG_BITS = 128

    private val urlEncoder: Base64.Encoder = Base64.getUrlEncoder().withoutPadding()
    private val urlDecoder: Base64.Decoder = Base64.getUrlDecoder()
    private val standardEncoder: Base64.Encoder = Base64.getEncoder()
    private val standardDecoder: Base64.Decoder = Base64.getDecoder()
    private val random = SecureRandom()

    fun encrypt(plaintext: String, password: String): String {
        val salt = ByteArray(SALT_BYTES).also { random.nextBytes(it) }
        val iv = ByteArray(IV_BYTES).also { random.nextBytes(it) }
        return encryptWith(plaintext, password, salt, iv)
    }

    fun encryptWith(plaintext: String, password: String, salt: ByteArray, iv: ByteArray): String {
        require(salt.size == SALT_BYTES) { "salt must be 16 bytes" }
        require(iv.size == IV_BYTES) { "iv must be 12 bytes" }
        val key = deriveKey(password, salt)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, iv))
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        return "v1.${urlEncoder.encodeToString(salt)}.${urlEncoder.encodeToString(iv)}.${urlEncoder.encodeToString(ciphertext)}"
    }

    fun decrypt(envelope: String, password: String): String {
        val parts = envelope.split('.')
        if (parts.size != 4 || parts[0] != "v1") {
            throw IllegalArgumentException("지원하지 않는 암호 형식입니다")
        }
        val salt = try {
            urlDecoder.decode(parts[1])
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("암호 헤더가 손상되었습니다", e)
        }
        val iv = try {
            urlDecoder.decode(parts[2])
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("암호 헤더가 손상되었습니다", e)
        }
        val ciphertext = try {
            urlDecoder.decode(parts[3])
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("암호 본문이 손상되었습니다", e)
        }
        if (salt.size != SALT_BYTES || iv.size != IV_BYTES) {
            throw IllegalArgumentException("암호 헤더가 손상되었습니다")
        }
        val key = deriveKey(password, salt)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, iv))
        return try {
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (e: Exception) {
            throw SecurityException("복호화 실패: 내용 암호가 맞지 않거나 데이터가 손상되었습니다", e)
        }
    }

    private fun deriveKey(password: String, salt: ByteArray): ByteArray {
        val spec = PBEKeySpec(password.toCharArray(), salt, ITERATIONS, KEY_BITS)
        return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
    }

    /** Audio bytes travel as standard base64 inside the encrypted JSON payload. */
    fun bytesToBase64(bytes: ByteArray): String = standardEncoder.encodeToString(bytes)

    fun base64ToBytes(value: String): ByteArray = standardDecoder.decode(value)
}
