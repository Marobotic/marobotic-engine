package dev.marobotic.vaultfiles

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Half of the key behind the PIN, sealed with a key that never leaves this phone's Keystore: a copy of the app's
 * storage is no use on another machine, where a PIN's million possibilities would be tried in minutes. Ten wrong
 * tries and it is gone; the account password opens Vault-Files again.
 */
class PinHalf(context: Context) {
    private val prefs = context.getSharedPreferences("pin", Context.MODE_PRIVATE)
    private val alias = "vault-files-pin"
    private val tries = 10

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(alias, null) as? SecretKey)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    @Synchronized fun set(verifier: String, share: String) {
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val sealed = c.doFinal(JSONObject().put("verifier", verifier).put("share", share).toString().toByteArray())
        prefs.edit().putString("iv", Base64.encodeToString(c.iv, Base64.NO_WRAP)).putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP)).putInt("tries", 0).commit()
    }

    /** { share } | { left }. The try is written down before the answer is known. */
    @Synchronized fun open(verifier: String): String {
        val iv = prefs.getString("iv", null); val sealed = prefs.getString("sealed", null); val n = prefs.getInt("tries", 0) + 1
        if (iv == null || sealed == null || n > tries || !prefs.edit().putInt("tries", n).commit()) return gone()
        val kept = try {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP))) }
            JSONObject(String(c.doFinal(Base64.decode(sealed, Base64.NO_WRAP))))
        } catch (_: Exception) { return gone() }
        if (MessageDigest.isEqual(kept.getString("verifier").toByteArray(), verifier.toByteArray())) {
            prefs.edit().putInt("tries", 0).commit()
            return JSONObject().put("share", kept.getString("share")).toString()
        }
        return if (n >= tries) gone() else JSONObject().put("left", tries - n).toString()
    }
    private fun gone(): String { clear(); return JSONObject().put("left", 0).toString() }

    @Synchronized fun clear() {
        prefs.edit().clear().commit()
        runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(alias) }
    }
}
