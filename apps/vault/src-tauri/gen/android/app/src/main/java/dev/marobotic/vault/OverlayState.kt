package dev.marobotic.vault

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.view.accessibility.AccessibilityManager

/**
 * Whether Vault may draw its own list under sign-in fields, and what to do when Android takes that
 * away. The enabled accessibility service list is a system setting: Vault cannot write it (that needs
 * a signature permission), but an app update - and Samsung's device care - force-stop the app, and
 * Android's AccessibilityManagerService drops a force-stopped package from that list for good
 * (AccessibilityManagerService.onPackagesForceStoppedLocked). So after an update the switch is off,
 * silently. This remembers that it was on, reads the real state through the public API (not by
 * parsing the setting's string), and right after MY_PACKAGE_REPLACED puts a one-tap notification
 * back to the switch.
 */
object OverlayState {
    private const val PREFS = "vault.overlay"
    private const val WANTED = "wanted"
    private const val CHANNEL = "vault.fill"
    private const val NOTICE = 0x0FA1

    /** Vault's service as the system names it: "dev.marobotic.vault/dev.marobotic.vault.VaultAccessibilityService". */
    fun self(ctx: Context): String = ComponentName(ctx, VaultAccessibilityService::class.java).flattenToString()

    /** "pkg/.Cls" and "pkg/pkg.Cls" are the same service; everything is compared in the long form. */
    fun normalize(entry: String): String? {
        val s = entry.trim().lowercase()
        val slash = s.indexOf('/')
        if (slash <= 0 || slash == s.length - 1) return null
        val pkg = s.substring(0, slash)
        val cls = s.substring(slash + 1).let { if (it.startsWith(".")) pkg + it else it }
        return "$pkg/$cls"
    }

    fun parse(setting: String?): List<String> =
        setting.orEmpty().split(':').mapNotNull(::normalize).distinct()

    fun contains(setting: String?, self: String): Boolean {
        val me = normalize(self) ?: return false
        return parse(setting).contains(me)
    }

    /** The setting with Vault's service added, the others left exactly as they were. */
    fun add(setting: String?, self: String): String {
        val me = normalize(self) ?: return setting.orEmpty()
        val all = parse(setting).toMutableList()
        if (!all.contains(me)) all.add(me)
        return all.joinToString(":")
    }

    /** The setting with Vault's service taken out (the user turned it off). */
    fun remove(setting: String?, self: String): String {
        val me = normalize(self) ?: return setting.orEmpty()
        return parse(setting).filter { it != me }.joinToString(":")
    }

    private fun rawSetting(ctx: Context): String? =
        Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)

    /** Whether Android really has the service enabled right now. The public list is authoritative;
     *  the setting is the durable record (the list is empty for a moment while a new version binds). */
    fun enabled(ctx: Context): Boolean {
        val me = normalize(self(ctx)) ?: return false
        val am = ctx.getSystemService(AccessibilityManager::class.java)
        val listed = am?.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
            ?.any { info ->
                val si = info.resolveInfo.serviceInfo
                normalize("${si.packageName}/${si.name}") == me
            } == true
        return listed || contains(rawSetting(ctx), me)
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Was it on at some point? Never cleared by an update (the app's own storage survives one). */
    fun wasOn(ctx: Context): Boolean = prefs(ctx).getBoolean(WANTED, false)

    fun remember(ctx: Context, on: Boolean) {
        if (on && !wasOn(ctx)) prefs(ctx).edit().putBoolean(WANTED, true).apply()
    }

    /** Called when Vault starts, comes back, and after an update: keep the memory current, and drop
     *  the "turn it back on" note once it is on again. Never records "off" - that is what makes the
     *  next update recoverable. */
    fun sync(ctx: Context) {
        if (enabled(ctx)) {
            remember(ctx, true)
            clearNotice(ctx)
        }
    }

    /** It was on, and Android turned it off (an update or a force-stop). */
    fun restoreNeeded(ctx: Context): Boolean = wasOn(ctx) && !enabled(ctx)

    /** Android's page for this one service, where the switch is. */
    fun settingsIntent(ctx: Context): Intent =
        Intent("android.settings.ACCESSIBILITY_DETAILS_SETTINGS")
            .putExtra(Intent.EXTRA_COMPONENT_NAME, self(ctx))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    /** One tap, straight to the switch, right after an update took it away. */
    fun notifyOff(ctx: Context) {
        if (!restoreNeeded(ctx)) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Autofill in apps", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Tells you when Android turned Vault's in-app fill off"
            })
        }
        val open = PendingIntent.getActivity(ctx, NOTICE, settingsIntent(ctx),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        @Suppress("DEPRECATION")
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(ctx, CHANNEL) else Notification.Builder(ctx)
        val note = builder
            .setSmallIcon(R.drawable.ic_vault_chip)
            .setContentTitle("Turn Vault's in-app fill back on")
            .setContentText("Android turned it off when Vault updated. One tap, then the switch.")
            .setContentIntent(open)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .build()
        runCatching { nm.notify(NOTICE, note) }
    }

    fun clearNotice(ctx: Context) {
        runCatching { ctx.getSystemService(NotificationManager::class.java)?.cancel(NOTICE) }
    }
}
