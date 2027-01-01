package dev.marobotic.vaultfiles

import android.content.ContentValues
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.OutputStream

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private val bio by lazy { BiometricUnlock(this) }
  private val pin by lazy { PinHalf(this) }
  private val uploads by lazy { SealedUploads(applicationContext) }

  // Back is the page's: it closes what is on top (window.vaultFilesBack in main.ts); with nothing on top the app goes to the back.
  override val handleBackNavigation: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    val dark = SystemBarStyle.dark(Color.TRANSPARENT)   // the app is always dark: a light clock, also on a phone set to light
    enableEdgeToEdge(dark, dark)
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)   // the list of open apps shows no files
    // Edge to edge, but the page stays clear of the status bar, the navigation bar and the keyboard. Not under a photo or a
    // video: that has the whole screen, and the page keeps its buttons clear of the bars itself (--top and the others).
    window.decorView.setBackgroundColor(Color.parseColor("#121212"))
    ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content)) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      if (wide) v.setPadding(0, 0, 0, 0) else v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      edges = insets.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      tellEdges()
      WindowInsetsCompat.CONSUMED
    }
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = webView ?: return leave()
        wv.evaluateJavascript("!!(window.vaultFilesBack && window.vaultFilesBack())") { handled -> if (handled != "true") leave() }
      }
    })
  }
  private fun leave() { moveTaskToBack(true) }

  private var wide = false
  private var edges = Insets.NONE
  private fun tellEdges() {
    val px = resources.displayMetrics.density
    val e = if (wide) edges else Insets.NONE
    webView?.evaluateJavascript(listOf("top" to e.top, "right" to e.right, "bottom" to e.bottom, "left" to e.left)
      .joinToString(";") { (side, n) -> "document.documentElement.style.setProperty('--$side','${n / px}px')" }, null)
  }
  /** The whole screen for a photo or a video (`on`), and nothing of Android's on it while the controls are hidden (`bare`). */
  private fun screen(on: Boolean, bare: Boolean) {
    val bars = WindowCompat.getInsetsController(window, window.decorView)
    bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    if (on && bare) bars.hide(WindowInsetsCompat.Type.systemBars()) else bars.show(WindowInsetsCompat.Type.systemBars())
    if (wide == on) return
    wide = on
    ViewCompat.requestApplyInsets(findViewById(android.R.id.content))
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    webView.settings.setSupportZoom(false)   // an app, not a web page
    webView.settings.builtInZoomControls = false
    webView.settings.mediaPlaybackRequiresUserGesture = false
    webView.addJavascriptInterface(Bridge(), "VaultFilesAndroid")
  }

  /** An answer for the page, as a `vf-native` event: { id, ok | error }. */
  private fun answer(id: Int, ok: String?, error: String?) = runOnUiThread {
    val d = JSONObject().put("id", id)
    if (ok != null) d.put("ok", ok) else d.put("error", error?.ifEmpty { null } ?: "That didn't work.")
    webView?.evaluateJavascript("dispatchEvent(new CustomEvent('vf-native', { detail: $d }))", null)
  }

  private var saving: Pair<Uri, OutputStream>? = null

  /** What the page can ask of Android. Only the app's own page is ever loaded in this WebView. */
  inner class Bridge {
    @JavascriptInterface fun pinSet(verifier: String, share: String) = pin.set(verifier, share)
    @JavascriptInterface fun pinOpen(verifier: String): String = pin.open(verifier)
    @JavascriptInterface fun pinClear() = pin.clear()
    @JavascriptInterface fun screen(on: Boolean, bare: Boolean) = runOnUiThread { this@MainActivity.screen(on, bare) }

    @JavascriptInterface fun bioState(): String = bio.state()
    @JavascriptInterface fun bioClear() = bio.clear()
    @JavascriptInterface fun bioSave(id: Int, secret: String) = runOnUiThread { bio.save(secret) { ok, err -> answer(id, if (ok) "" else null, err) } }
    @JavascriptInterface fun bioOpen(id: Int) = runOnUiThread { bio.open { secret, err -> answer(id, secret, err) } }
    @JavascriptInterface fun uploadWrite(id: String, offset: Double, data: String): Boolean =
      runCatching { uploads.write(id, offset.toLong(), Base64.decode(data, Base64.URL_SAFE)) }.getOrDefault(false)
    @JavascriptInterface fun uploadFinish(id: String): Boolean = uploads.finish(id)
    @JavascriptInterface fun uploadConfig(session: String, paused: Boolean, rate: Int) = uploads.config(session, paused, rate)
    @JavascriptInterface fun uploadRemove(id: String) = uploads.remove(id)
    @JavascriptInterface fun uploadResults(): String = uploads.results()
    @JavascriptInterface fun uploadHold(id: String, on: Boolean) = uploads.hold(id, on)
    @JavascriptInterface fun onMobile(): Boolean = uploads.onMobile()

    // ---- a readable copy in Downloads, piece by piece
    @JavascriptInterface fun saveBegin(name: String, type: String): String {
      if (Build.VERSION.SDK_INT < 29) return "Saving outside the app needs Android 10."
      return try {
        val at = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
          put(MediaStore.Downloads.DISPLAY_NAME, name); put(MediaStore.Downloads.MIME_TYPE, type); put(MediaStore.Downloads.IS_PENDING, 1)
        })!!
        saving = at to contentResolver.openOutputStream(at)!!
        ""
      } catch (e: Exception) { "The phone couldn't save it." }
    }
    @JavascriptInterface fun saveChunk(b64: String): Boolean = try { saving!!.second.write(Base64.decode(b64, Base64.DEFAULT)); true } catch (_: Exception) { false }
    @JavascriptInterface fun saveEnd(ok: Boolean) {
      val (at, out) = saving ?: return
      saving = null
      runCatching { out.close() }
      if (ok) contentResolver.update(at, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null) else contentResolver.delete(at, null, null)
    }
  }
}
