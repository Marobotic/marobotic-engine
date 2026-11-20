package dev.marobotic.vault

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * "Stay unlocked until the phone restarts": the open vault (its key and the account session, as the
 * page hands them over) is sealed with a key in the phone's Android Keystore, together with the phone's
 * boot count. When Android ends Vault in the background, the next start opens it again without asking;
 * after a restart the boot count differs and the sealed copy is thrown away, so Vault asks once.
 * The Keystore key needs no fingerprint (that would be asking again) but, where the phone supports it,
 * only works while the phone itself is unlocked. Lock now and signing out delete it.
 */
object BootSession {
    private const val ALIAS = "vault-boot-session"
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("vault.boot", Context.MODE_PRIVATE)
    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** Which boot this is: Settings.Global.BOOT_COUNT, or (on a phone without it) when it booted, in ms. */
    private fun bootCount(ctx: Context): Int = try { Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT) } catch (_: Exception) { -1 }
    private fun bootedAt(): Long = System.currentTimeMillis() - SystemClock.elapsedRealtime()

    private fun key(): SecretKey {
        (keystore().getKey(ALIAS, null) as? SecretKey)?.let { return it }
        fun make(unlockedOnly: Boolean): SecretKey {
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .apply { if (unlockedOnly && Build.VERSION.SDK_INT >= 28) setUnlockedDeviceRequired(true) }
                .build()
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
        }
        // Some phones refuse "only while unlocked" without a screen lock: then the plain Keystore key.
        return try { make(true).also { Cipher.getInstance("AES/GCM/NoPadding").init(Cipher.ENCRYPT_MODE, it) } }
            catch (_: Exception) { runCatching { keystore().deleteEntry(ALIAS) }; make(false) }
    }

    fun save(ctx: Context, json: String): Boolean = try {
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val sealed = c.doFinal(json.toByteArray())
        prefs(ctx).edit()
            .putString("iv", Base64.encodeToString(c.iv, Base64.NO_WRAP))
            .putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP))
            .putInt("bootCount", bootCount(ctx))
            .putLong("bootedAt", bootedAt())
            .apply()
        true
    } catch (_: Exception) { false }

    /** The sealed JSON, or null when there is none, it is from an earlier boot, or it can't be opened. */
    fun open(ctx: Context): String? {
        val p = prefs(ctx)
        val iv = p.getString("iv", null) ?: return null
        val sealed = p.getString("sealed", null) ?: return null
        val count = bootCount(ctx)
        val sameBoot = if (count >= 0 && p.getInt("bootCount", -1) >= 0) count == p.getInt("bootCount", -1)
            else Math.abs(bootedAt() - p.getLong("bootedAt", 0)) < 5 * 60_000   // clock changes move this a little
        if (!sameBoot) { clear(ctx); return null }
        // A locked phone can't use the key: try again later instead of throwing the copy away.
        if (ctx.getSystemService(android.app.KeyguardManager::class.java)?.isDeviceLocked == true) return null
        return try {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP))) }
            String(c.doFinal(Base64.decode(sealed, Base64.NO_WRAP)))
        } catch (_: Exception) { clear(ctx); null }
    }

    fun clear(ctx: Context) {
        prefs(ctx).edit().clear().apply()
        runCatching { keystore().deleteEntry(ALIAS) }
    }
}
