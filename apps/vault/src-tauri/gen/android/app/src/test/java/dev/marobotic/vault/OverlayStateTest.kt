package dev.marobotic.vault

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The part of the in-app fill switch that Android lets us reason about: reading the enabled services
 * setting. An update force-stops the app and Android rewrites that setting; the same service must be
 * recognized whether the system stored "pkg/.Service" or "pkg/pkg.Service", and never a look-alike.
 */
class OverlayStateTest {
    private val self = "dev.marobotic.vault/dev.marobotic.vault.VaultAccessibilityService"

    @Test
    fun `short and long component names are the same service`() {
        assertEquals("dev.marobotic.vault/dev.marobotic.vault.vaultaccessibilityservice", OverlayState.normalize("dev.marobotic.vault/.VaultAccessibilityService"))
        assertTrue(OverlayState.contains("dev.marobotic.vault/.VaultAccessibilityService", self))
        assertTrue(OverlayState.contains("dev.marobotic.vault/dev.marobotic.vault.VaultAccessibilityService", self))
        assertTrue(OverlayState.contains("com.other.app/com.other.app.Svc:dev.marobotic.vault/.VaultAccessibilityService", self))
    }

    @Test
    fun `another app is never mistaken for Vault`() {
        assertFalse(OverlayState.contains("dev.marobotic.vault.evil/.VaultAccessibilityService", self))
        assertFalse(OverlayState.contains("dev.marobotic.vault/dev.marobotic.vault.OtherService", self))
        assertFalse(OverlayState.contains("", self))
        assertFalse(OverlayState.contains(null, self))
    }

    @Test
    fun `adding Vault keeps every other enabled service`() {
        val before = "com.android.talkback/com.android.talkback.TalkBackService"
        val after = OverlayState.add(before, self)
        assertTrue(OverlayState.contains(after, "com.android.talkback/com.android.talkback.TalkBackService"))
        assertTrue(OverlayState.contains(after, self))
        // Adding twice changes nothing.
        assertEquals(after, OverlayState.add(after, self))
        assertEquals(after, OverlayState.add(after, "dev.marobotic.vault/.VaultAccessibilityService"))
    }

    @Test
    fun `removing Vault keeps the others and is idempotent`() {
        val before = "com.android.talkback/com.android.talkback.TalkBackService:dev.marobotic.vault/.VaultAccessibilityService"
        val after = OverlayState.remove(before, self)
        assertFalse(OverlayState.contains(after, self))
        assertTrue(OverlayState.contains(after, "com.android.talkback/com.android.talkback.TalkBackService"))
        assertEquals(after, OverlayState.remove(after, self))
    }
}
