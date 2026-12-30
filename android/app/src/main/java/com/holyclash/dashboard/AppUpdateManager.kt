package com.holyclash.dashboard

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.content.pm.PackageInfoCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class AppUpdateManager(
    private val context: Context,
    private val store: AppConfigStore,
) {
    companion object {
        private const val AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L // 6 hours
        private const val ACTION_INSTALL_RESULT = "com.holyclash.dashboard.INSTALL_RESULT"
    }

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private val cancelFlag = AtomicBoolean(false)

    data class ReleaseInfo(
        val currentVersion: String,
        val currentCode: Int,
        val latestVersion: String?,
        val latestCode: Int,
        val releaseNotes: String,
        val htmlUrl: String,
        val apkUrl: String?,
        val sha256Url: String?,
        val sizeBytes: Long,
        val lastCheckedAt: Long,
        val updateAvailable: Boolean,
        val canInstall: Boolean,
        val error: String? = null,
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("currentVersion", currentVersion)
            put("currentCode", currentCode)
            put("latestVersion", latestVersion ?: "")
            put("latestCode", latestCode)
            put("releaseNotes", releaseNotes)
            put("htmlUrl", htmlUrl)
            put("apkUrl", apkUrl ?: "")
            put("sha256Url", sha256Url ?: "")
            put("sizeBytes", sizeBytes)
            put("lastCheckedAt", lastCheckedAt)
            put("updateAvailable", updateAvailable)
            put("canInstall", canInstall)
            if (error != null) put("error", error)
        }
    }

    fun cleanupStalePendingApk() {
        val path = store.pendingApkPath
        if (path.isBlank()) return
        val pendingCode = store.pendingApkVersionCode
        if (BuildConfig.VERSION_CODE >= pendingCode) {
            runCatching { File(path).delete() }
            store.pendingApkPath = ""
            store.pendingApkVersionCode = 0L
        }
    }

    fun canRequestPackageInstalls(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else true
    }

    fun openInstallPermissionSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }
    }

    fun getReleasesPageUrl(): String {
        return "https://github.com/${BuildConfig.GITHUB_OWNER}/${BuildConfig.GITHUB_REPO}/releases"
    }

    fun checkLatest(force: Boolean): ReleaseInfo {
        val now = System.currentTimeMillis()
        val cached = store.cachedReleaseJson
        if (!force && cached.isNotBlank() && (now - store.lastUpdateCheckMs) < AUTO_CHECK_INTERVAL_MS) {
            return parseReleaseJson(JSONObject(cached), store.lastUpdateCheckMs)
        }

        val apiUrl = "https://api.github.com/repos/${BuildConfig.GITHUB_OWNER}/${BuildConfig.GITHUB_REPO}/releases/latest"
        val reqBuilder = Request.Builder()
            .url(apiUrl)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "HolyClash-Android/${BuildConfig.VERSION_NAME}")

        if (store.cachedReleaseEtag.isNotBlank()) {
            reqBuilder.header("If-None-Match", store.cachedReleaseEtag)
        }

        return try {
            client.newCall(reqBuilder.build()).execute().use { resp ->
                if (resp.code == 304 && cached.isNotBlank()) {
                    store.lastUpdateCheckMs = now
                    return parseReleaseJson(JSONObject(cached), now)
                }
                if (!resp.isSuccessful) {
                    return fallbackError("GitHub returned HTTP ${resp.code}")
                }
                val bodyStr = resp.body?.string().orEmpty()
                val etag = resp.header("ETag").orEmpty()
                store.cachedReleaseJson = bodyStr
                if (etag.isNotBlank()) store.cachedReleaseEtag = etag
                store.lastUpdateCheckMs = now
                parseReleaseJson(JSONObject(bodyStr), now)
            }
        } catch (e: Exception) {
            if (cached.isNotBlank()) {
                parseReleaseJson(JSONObject(cached), store.lastUpdateCheckMs)
            } else {
                fallbackError(e.message ?: "Network error")
            }
        }
    }

    fun cancelDownload() {
        cancelFlag.set(true)
    }

    fun downloadAndInstall(
        onProgress: (status: String, percent: Int, done: Long, total: Long, speedText: String, canCancel: Boolean, canRetry: Boolean) -> Unit,
        onError: (String) -> Unit,
    ) {
        if (!canRequestPackageInstalls()) {
            onError("Install unknown apps permission is required first.")
            return
        }

        cancelFlag.set(false)
        val info = checkLatest(false)
        val apkUrl = info.apkUrl
        if (apkUrl.isNullOrBlank()) {
            onError("No APK asset found in the latest release.")
            return
        }

        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val partFile = File(dir, "holy-clash-${info.latestVersion}.apk.part")
        val finalFile = File(dir, "holy-clash-${info.latestVersion}.apk")

        try {
            // 1. Fetch expected SHA-256
            onProgress("Verifying release checksum...", 0, 0, info.sizeBytes, "", true, false)
            val expectedSha = fetchExpectedSha256(info)
                ?: throw SecurityException("Release is missing .sha256 checksum file.")

            // 2. Resumable APK download
            var existingLen = if (partFile.exists()) partFile.length() else 0L
            val reqBuilder = Request.Builder()
                .url(apkUrl)
                .header("User-Agent", "HolyClash-Android/${BuildConfig.VERSION_NAME}")
            if (existingLen > 0L) {
                reqBuilder.header("Range", "bytes=$existingLen-")
            }

            client.newCall(reqBuilder.build()).execute().use { resp ->
                val append = resp.code == 206
                if (!append) existingLen = 0L
                if (!resp.isSuccessful && resp.code != 206) {
                    throw IllegalStateException("Download failed: HTTP ${resp.code}")
                }
                val contentLen = resp.body?.contentLength() ?: -1L
                val totalBytes = if (contentLen > 0) existingLen + contentLen else info.sizeBytes
                val bodyStream = resp.body?.byteStream() ?: throw IllegalStateException("Empty download stream")

                FileOutputStream(partFile, append).use { out ->
                    val buf = ByteArray(32 * 1024)
                    var downloaded = existingLen
                    var lastReportTs = System.currentTimeMillis()
                    var lastBytes = downloaded
                    while (true) {
                        if (cancelFlag.get()) {
                            onProgress("Download cancelled", ((downloaded * 100) / totalBytes.coerceAtLeast(1)).toInt(), downloaded, totalBytes, "", false, true)
                            return
                        }
                        val n = bodyStream.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        downloaded += n
                        val now = System.currentTimeMillis()
                        if (now - lastReportTs >= 250 || downloaded == totalBytes) {
                            val dtSec = ((now - lastReportTs).coerceAtLeast(1)) / 1000.0
                            val bps = (downloaded - lastBytes) / dtSec
                            val speed = if (bps >= 1048576) String.format("%.2f MB/s", bps / 1048576.0)
                                else String.format("%.0f KB/s", bps / 1024.0)
                            val pct = ((downloaded * 100) / totalBytes.coerceAtLeast(1)).toInt().coerceIn(0, 100)
                            onProgress("Downloading update...", pct, downloaded, totalBytes, speed, true, false)
                            lastReportTs = now
                            lastBytes = downloaded
                        }
                    }
                }
            }

            if (finalFile.exists()) finalFile.delete()
            if (!partFile.renameTo(finalFile)) {
                partFile.copyTo(finalFile, overwrite = true)
                partFile.delete()
            }

            // 3. Verify SHA-256, packageName, higher versionCode, and matching signing certificate
            onProgress("Verifying signature & SHA-256...", 100, finalFile.length(), finalFile.length(), "", false, false)
            verifyDownloadedApk(finalFile, expectedSha)

            store.pendingApkPath = finalFile.absolutePath
            store.pendingApkVersionCode = info.latestCode.toLong()

            // 4. Install via PackageInstaller
            onProgress("Starting Android installer...", 100, finalFile.length(), finalFile.length(), "", false, false)
            installWithPackageInstaller(finalFile)
        } catch (e: Exception) {
            onProgress("Update failed: ${e.message}", 0, 0, info.sizeBytes, "", false, true)
            onError(e.message ?: "Update failed")
        }
    }

    private fun fetchExpectedSha256(info: ReleaseInfo): String? {
        val url = info.sha256Url
        if (!url.isNullOrBlank()) {
            client.newCall(Request.Builder().url(url).build()).execute().use { r ->
                if (r.isSuccessful) {
                    val token = r.body?.string().orEmpty().trim().split(Regex("\\s+")).firstOrNull()?.lowercase()
                    if (token != null && token.matches(Regex("^[a-f0-9]{64}$"))) return token
                }
            }
        }
        val match = Regex("SHA-?256[:\\s`]+([a-fA-F0-9]{64})").find(info.releaseNotes)
        return match?.groupValues?.getOrNull(1)?.lowercase()
    }

    private fun verifyDownloadedApk(apkFile: File, expectedSha256: String) {
        val actualSha = sha256File(apkFile)
        if (!actualSha.equals(expectedSha256, ignoreCase = true)) {
            apkFile.delete()
            throw SecurityException("SHA-256 verification failed.")
        }

        val pm = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }

        val archiveInfo: PackageInfo? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkFile.absolutePath, flags)
        }

        if (archiveInfo == null || archiveInfo.packageName != context.packageName) {
            apkFile.delete()
            throw SecurityException("Package name mismatch.")
        }

        val archiveCode = PackageInfoCompat.getLongVersionCode(archiveInfo)
        if (archiveCode <= BuildConfig.VERSION_CODE) {
            apkFile.delete()
            throw SecurityException("Downloaded APK version ($archiveCode) is not newer than installed (${BuildConfig.VERSION_CODE}).")
        }

        val installedCerts = getCertDigests(pm, context.packageName, null)
        val archiveCerts = getCertDigests(pm, null, archiveInfo)
        if (installedCerts.isEmpty() || archiveCerts.isEmpty() || installedCerts.intersect(archiveCerts).isEmpty()) {
            apkFile.delete()
            throw SecurityException("Signing certificate does not match the installed app.")
        }
    }

    private fun getCertDigests(pm: PackageManager, pkgName: String?, archiveInfo: PackageInfo?): Set<String> {
        val info: PackageInfo = archiveInfo ?: if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkgName!!, PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()))
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkgName!!, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkgName!!, PackageManager.GET_SIGNATURES)
        }

        val sigs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val si = info.signingInfo
            if (si == null) emptyArray()
            else if (si.hasMultipleSigners()) si.apkContentsSigners
            else si.signingCertificateHistory
        } else {
            @Suppress("DEPRECATION")
            info.signatures ?: emptyArray()
        }

        return sigs.map { sig ->
            val digest = MessageDigest.getInstance("SHA-256").digest(sig.toByteArray())
            digest.joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    private fun installWithPackageInstaller(apkFile: File) {
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
        }
        val sessionId = installer.createSession(params)
        installer.openSession(sessionId).use { session ->
            session.openWrite("holy-clash-update", 0, apkFile.length()).use { out ->
                apkFile.inputStream().use { input -> input.copyTo(out) }
                session.fsync(out)
            }
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(ctx: Context, intent: Intent) {
                    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                        val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                        } else {
                            @Suppress("DEPRECATION")
                            intent.getParcelableExtra(Intent.EXTRA_INTENT)
                        }
                        if (confirmIntent != null) {
                            confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            context.startActivity(confirmIntent)
                        }
                    } else {
                        runCatching { context.unregisterReceiver(this) }
                    }
                }
            }
            ContextCompat.registerReceiver(
                context,
                receiver,
                IntentFilter(ACTION_INSTALL_RESULT),
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val pendingIntent = PendingIntent.getBroadcast(
                context,
                sessionId,
                Intent(ACTION_INSTALL_RESULT).setPackage(context.packageName),
                piFlags
            )
            session.commit(pendingIntent.intentSender)
        }
    }

    private fun sha256File(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun parseReleaseJson(json: JSONObject, checkedAt: Long): ReleaseInfo {
        val tag = json.optString("tag_name", "").removePrefix("v")
        val latestCode = parseVersionCode(tag)
        val notes = json.optString("body", "")
        val htmlUrl = json.optString("html_url", getReleasesPageUrl())
        val assets = json.optJSONArray("assets")
        var apkUrl: String? = null
        var shaUrl: String? = null
        var size = 0L
        if (assets != null) {
            for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i)
                val name = a.optString("name", "")
                val dl = a.optString("browser_download_url", "")
                if (name.endsWith(".apk", ignoreCase = true) && apkUrl == null) {
                    apkUrl = dl
                    size = a.optLong("size", 0L)
                } else if (name.endsWith(".sha256", ignoreCase = true) && shaUrl == null) {
                    shaUrl = dl
                }
            }
        }
        return ReleaseInfo(
            currentVersion = BuildConfig.VERSION_NAME,
            currentCode = BuildConfig.VERSION_CODE,
            latestVersion = tag.ifBlank { null },
            latestCode = latestCode,
            releaseNotes = notes,
            htmlUrl = htmlUrl,
            apkUrl = apkUrl,
            sha256Url = shaUrl,
            sizeBytes = size,
            lastCheckedAt = checkedAt,
            updateAvailable = latestCode > BuildConfig.VERSION_CODE && !apkUrl.isNullOrBlank(),
            canInstall = canRequestPackageInstalls(),
        )
    }

    private fun fallbackError(err: String) = ReleaseInfo(
        currentVersion = BuildConfig.VERSION_NAME,
        currentCode = BuildConfig.VERSION_CODE,
        latestVersion = null,
        latestCode = 0,
        releaseNotes = "",
        htmlUrl = getReleasesPageUrl(),
        apkUrl = null,
        sha256Url = null,
        sizeBytes = 0L,
        lastCheckedAt = store.lastUpdateCheckMs,
        updateAvailable = false,
        canInstall = canRequestPackageInstalls(),
        error = err,
    )

    private fun parseVersionCode(version: String): Int {
        if (version.isBlank()) return 0
        val parts = version.trim().removePrefix("v").split(".")
        val major = parts.getOrNull(0)?.toIntOrNull() ?: return 0
        val minor = parts.getOrNull(1)?.toIntOrNull() ?: 0
        val patch = parts.getOrNull(2)?.substringBefore("-")?.toIntOrNull() ?: 0
        return major * 10000 + minor * 100 + patch
    }
}
