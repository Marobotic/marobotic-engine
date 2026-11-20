package dev.marobotic.vault

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * After Vault is updated (and after the phone restarts), check the in-app fill switch. An APK update
 * force-stops the app, and Android removes a force-stopped package's accessibility service from the
 * enabled list: the switch is off without a word. This never turns anything back on behind the user's
 * back - it reads the real state, and if it was on before, puts the one-tap way back.
 */
class PackageUpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_BOOT_COMPLETED -> {
                // A restart ends "stay unlocked" (BootSession also checks the boot count by itself).
                if (intent.action == Intent.ACTION_BOOT_COMPLETED) BootSession.clear(context)
                OverlayState.sync(context)
                OverlayState.notifyOff(context)
            }
        }
    }
}
