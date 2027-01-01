package dev.marobotic.vaultfiles

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

// Only encrypted envelopes live here. The WebView keeps the vault's own copy.
internal class SealedUploads(private val context: Context) {
    val folder = File(context.noBackupFilesDir, "vault-uploads").apply { mkdirs() }
    val prefs = context.getSharedPreferences("vault-uploads", Context.MODE_PRIVATE)
    private val work = WorkManager.getInstance(context)
    private val valid = Regex("[0-9a-f]{32}")

    fun write(id: String, offset: Long, bytes: ByteArray): Boolean = runCatching {
        require(valid.matches(id) && offset >= 0 && bytes.size <= 1024 * 1024)
        RandomAccessFile(File(folder, "$id.part"), "rw").use { file ->
            if (offset == 0L) file.setLength(0)
            check(file.length() == offset)
            file.seek(offset)
            file.write(bytes)
        }
    }.isSuccess

    fun finish(id: String): Boolean = runCatching {
        require(valid.matches(id))
        val part = File(folder, "$id.part")
        RandomAccessFile(part, "rw").use { it.fd.sync() }
        File(folder, "$id.status").delete()
        check(part.renameTo(File(folder, "$id.upload")))
        wake()
    }.isSuccess

    fun config(session: String, paused: Boolean, rate: Int) {
        val changed = session != prefs.getString("session", "") || paused != prefs.getBoolean("paused", true) || rate != prefs.getInt("rate", 0)
        // Who is uploading sees the change within a moment and stops by itself (enabled, below).
        if (changed) check(prefs.edit().putString("session", session).putBoolean("paused", paused).putInt("rate", rate).commit())
        if (session.isEmpty()) folder.listFiles()?.forEach { it.delete() }
        else if (!paused) wake(if (changed) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.KEEP)   // also when nothing changed: Android may have given up on it
    }

    fun remove(id: String) {
        require(valid.matches(id))
        for (ext in listOf("part", "upload", "status", "hold")) File(folder, "$id.$ext").delete()
    }

    /** Paused by hand: the file stays, the uploader passes it by. */
    fun hold(id: String, on: Boolean) {
        require(valid.matches(id))
        val mark = File(folder, "$id.hold")
        if (on) mark.createNewFile() else { mark.delete(); wake() }
    }
    fun held(file: File) = File(folder, "${file.nameWithoutExtension}.hold").exists()

    /** On mobile data, where there is no upload limit. Not sure: no. */
    fun onMobile(): Boolean = runCatching {
        val net = context.getSystemService(ConnectivityManager::class.java)
        net.getNetworkCapabilities(net.activeNetwork)!!.let { it.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) && !it.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) }
    }.getOrDefault(false)

    fun results(): String {
        val out = JSONObject()
        val files = folder.listFiles().orEmpty()
        files.filter { it.extension == "upload" }.forEach { out.put(it.nameWithoutExtension, 0) }
        files.filter { it.extension == "status" }.forEach {
            val status = runCatching { it.readText().toInt() }.getOrNull()
            if (status != null) out.put(it.nameWithoutExtension, status)
        }
        return out.toString()
    }

    private fun wake(policy: ExistingWorkPolicy = ExistingWorkPolicy.APPEND_OR_REPLACE) {
        if (prefs.getBoolean("paused", true) || folder.listFiles()?.none { it.extension == "upload" && !held(it) } != false) return
        val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        work.enqueueUniqueWork(NAME, policy, OneTimeWorkRequestBuilder<SealedUploadWorker>().setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS).build())
    }

    companion object { private const val NAME = "vault-sealed-uploads" }
}

class SealedUploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val queue = SealedUploads(context)
    @Volatile private var request: HttpURLConnection? = null
    override fun doWork(): Result {
        val session = queue.prefs.getString("session", "").orEmpty()
        val rate = queue.prefs.getInt("rate", 0)
        if (session.isEmpty() || queue.prefs.getBoolean("paused", true)) return Result.success()
        // With the app on the screen it may become a service, which goes on for hours without the app. Started again by Android
        // in the background it may not: asking all the same ends the app. Then it is an ordinary job, some minutes at a time.
        val began = SystemClock.elapsedRealtime()
        val service = onScreen() && next() != null && runCatching { setForegroundAsync(notification()).get() }.isSuccess
        return try {
            while (true) {
                val file = next() ?: break
                if (isStopped || !enabled(session, rate)) break
                val code = try { send(file, session, rate) } catch (e: Exception) {
                    // paused by hand or deleted while it was going out: on with the next, not a dropped line to wait for
                    if (!isStopped && enabled(session, rate) && (!file.exists() || queue.held(file))) continue
                    throw e
                }
                if (!file.exists() || queue.held(file) || !enabled(session, rate)) continue
                if (code == 408 || code == 409 || code == 429 || (code >= 500 && code != 507)) return Result.retry()
                val status = File(queue.folder, "${file.nameWithoutExtension}.status")
                val tmp = File(queue.folder, "${file.nameWithoutExtension}.result")
                tmp.writeText(code.toString())
                check(tmp.renameTo(status))
                check(file.delete())
                if (code == 401) break
            }
            Result.success()
        } catch (_: Exception) { if (isStopped || !enabled(session, rate)) Result.success() else Result.retry() }
        finally {
            // A service that ends before Android has seen it begin ends the app too.
            val left = 3000 - (SystemClock.elapsedRealtime() - began)
            if (service && left > 0) Thread.sleep(left)
        }
    }

    private fun next() = queue.folder.listFiles().orEmpty().filter { it.extension == "upload" && !queue.held(it) }.minByOrNull { it.lastModified() }
    private fun onScreen() = ActivityManager.RunningAppProcessInfo().also { ActivityManager.getMyMemoryState(it) }.importance <=
        ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND

    override fun onStopped() { request?.disconnect() }

    private fun enabled(session: String, rate: Int) = !queue.prefs.getBoolean("paused", true) &&
        queue.prefs.getString("session", "") == session && queue.prefs.getInt("rate", 0) == rate

    /** The file as ui/native-upload.ts wrote it: four bytes for the length of its head { id, size, meta, thumb }, the head, the sealed bytes. */
    private fun send(file: File, session: String, rate: Int): Int = RandomAccessFile(file, "r").use { input ->
        val head = ByteArray(input.readInt()).also { input.readFully(it) }
        val start = input.filePointer
        val info = JSONObject(String(head))
        val path = "/api/files/${info.getString("id")}"
        val size = info.getLong("size")
        val open = { !isStopped && file.exists() && !queue.held(file) && enabled(session, rate) }
        fun begin(): Pair<Int, JSONObject> = ask("POST", "/api/files", session, "application/json",
            JSONObject().put("id", info.getString("id")).put("size", size).put("meta", info.getString("meta")).toString().toByteArray())
        var (code, said) = begin()
        var misses = 0
        while (code == 200 && !said.getBoolean("done") && open()) {
            val at = said.getLong("got")
            val piece = ByteArray(minOf(PIECE, size - at).toInt())
            input.seek(start + at)
            input.readFully(piece)
            // A dropped line costs this piece, not the file: wait a little, ask where the server is, go on from there.
            val (c, s) = try { ask("PUT", "$path/data", session, "application/octet-stream", piece, at, if (queue.onMobile()) 0 else rate, open) }
                catch (e: java.io.IOException) { if (!open() || ++misses > 8) throw e; Thread.sleep(3000L * misses); begin() }
            if (c == 409) { val (c2, s2) = begin(); code = c2; said = s2; if (++misses > 8) return 409 }
            else { code = c; said = s; if (s.optLong("got") > at) misses = 0 }
        }
        val thumb = info.optString("thumb")
        if (code == 200 && open() && thumb.isNotEmpty() && thumb != "null")
            code = ask("PUT", "$path/thumb", session, "application/octet-stream", Base64.decode(thumb, Base64.URL_SAFE)).first
        code
    }

    private fun ask(method: String, path: String, session: String, type: String, body: ByteArray, at: Long? = null, rate: Int = 0, open: () -> Boolean = { true }): Pair<Int, JSONObject> {
        val conn = URL("${BuildConfig.FILES_BASE}$path").openConnection() as HttpURLConnection
        request = conn
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 30_000
            conn.readTimeout = 120_000
            conn.requestMethod = method
            conn.doOutput = true
            conn.setFixedLengthStreamingMode(body.size)
            conn.setRequestProperty("Authorization", "Bearer $session")
            conn.setRequestProperty("Content-Type", type)
            if (at != null) conn.setRequestProperty("X-At", at.toString())
            conn.outputStream.use { out ->
                var next = System.nanoTime()
                for (from in body.indices step 8192) {
                    if (!open()) throw java.io.IOException("stopped")
                    val n = minOf(8192, body.size - from)
                    out.write(body, from, n)
                    if (rate <= 0) continue
                    out.flush()   // small and evenly spaced, so the limit leaves room for everything else on the line
                    next = maxOf(next, System.nanoTime()) + n * 8_000_000L / rate
                    val wait = (next - System.nanoTime()) / 1_000_000
                    if (wait > 0) Thread.sleep(wait)
                }
            }
            val code = conn.responseCode
            if (code < 100) throw java.io.IOException("Missing server response")
            val text = (if (code < 400) conn.inputStream else conn.errorStream)?.use { it.readBytes() } ?: ByteArray(0)
            return code to (runCatching { JSONObject(String(text)) }.getOrDefault(JSONObject()))
        } catch (e: java.io.IOException) { conn.disconnect(); throw e }
        finally { request = null }
    }

    private companion object { const val PIECE = 1024L * 1024 }

    private fun notification(): ForegroundInfo {
        val channel = "vault-files-uploads"
        val manager = applicationContext.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(NotificationChannel(channel, "Vault Files uploads", NotificationManager.IMPORTANCE_LOW))
        val notice = NotificationCompat.Builder(applicationContext, channel)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("Vault Files")
            .setContentText("Uploading encrypted files")
            .setProgress(0, 0, true)
            .setOngoing(true).build()
        return if (Build.VERSION.SDK_INT >= 29) ForegroundInfo(615, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else ForegroundInfo(615, notice)
    }
}
