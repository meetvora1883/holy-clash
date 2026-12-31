package com.holyclash.dashboard

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.util.Log
import android.view.HapticFeedbackConstants
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

class MainActivity : AppCompatActivity() {

    private lateinit var store: AppConfigStore
    private lateinit var interceptor: AssetInterceptor
    private lateinit var authPkce: AuthPkceManager
    private lateinit var updater: AppUpdateManager
    private lateinit var webView: WebView
    private lateinit var swipeRefresh: SwipeRefreshLayout

    private val ioExecutor = Executors.newCachedThreadPool()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = fileChooserCallback
        fileChooserCallback = null
        if (cb == null) return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                uris.add(clip.getItemAt(i).uri)
            }
        } else if (data.data != null) {
            uris.add(data.data!!)
        }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val code = result.contents ?: return@registerForActivityResult
        val escaped = JSONObject.quote(code)
        webView.post {
            webView.evaluateJavascript("window.__onQrScanned && window.__onQrScanned($escaped);", null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        setTheme(R.style.Theme_HolyClash)
        super.onCreate(savedInstanceState)

        store = AppConfigStore(this)
        interceptor = AssetInterceptor(this, store)
        authPkce = AuthPkceManager(this, store)
        updater = AppUpdateManager(this, store)
        updater.cleanupStalePendingApk()

        swipeRefresh = SwipeRefreshLayout(this).apply {
            setColorSchemeColors(0xFFF5C451.toInt(), 0xFF5865F2.toInt())
            setProgressBackgroundColorSchemeColor(0xFF130F2C.toInt())
        }

        webView = WebView(this).apply {
            setBackgroundColor(0xFF07050F.toInt())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.userAgentString = settings.userAgentString + " HolyClashApp/${BuildConfig.VERSION_NAME}"
            addJavascriptInterface(AndroidBridge(), "AndroidBridge")
        }

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        swipeRefresh.addView(webView)
        setContentView(swipeRefresh)

        swipeRefresh.setOnChildScrollUpCallback { _, _ -> webView.scrollY > 0 }
        swipeRefresh.setOnRefreshListener {
            webView.evaluateJavascript("window.__onAppResume ? window.__onAppResume() : location.reload();", null)
            swipeRefresh.postDelayed({ swipeRefresh.isRefreshing = false }, 700)
        }

        webView.webViewClient = createMainWebViewClient()

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                return try {
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        type = "*/*"
                        addCategory(Intent.CATEGORY_OPENABLE)
                    }
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    false
                }
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            try {
                val req = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimetype)
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                    addRequestHeader("User-Agent", userAgent)
                    setTitle(URLUtil.guessFileName(url, contentDisposition, mimetype))
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS,
                        URLUtil.guessFileName(url, contentDisposition, mimetype)
                    )
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(req)
            } catch (_: Exception) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        val deepLink = intent?.data
        if (deepLink != null && deepLink.scheme == "holyclash" && deepLink.host == "auth") {
            handleAuthDeepLink(deepLink)
        } else {
            loadInitialEntry()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val data = intent.data
        if (data != null && data.scheme == "holyclash" && data.host == "auth") {
            handleAuthDeepLink(data)
        }
    }

    override fun onResume() {
        super.onResume()
        webView.evaluateJavascript("window.__onAppResume && window.__onAppResume();", null)
        // Re-notify Updates tab if returning from Install Unknown Apps permission screen
        if (webView.url?.contains("updates.html") == true) {
            AndroidBridge().checkForUpdates(false)
        }
    }

    private fun loadInitialEntry() {
        val base = store.serverUrl
        val entryUrl = if (base.isBlank()) {
            "https://${AssetInterceptor.LOCAL_HOST}/__app/entry"
        } else {
            "$base/__app/entry"
        }
        webView.loadUrl(entryUrl)
    }

    private fun handleAuthDeepLink(uri: Uri) {
        val code = uri.getQueryParameter("code")
        val error = uri.getQueryParameter("error")
        val base = store.serverUrl
        if (base.isBlank()) {
            loadInitialEntry()
            return
        }
        if (!error.isNullOrBlank() || code.isNullOrBlank()) {
            webView.loadUrl("$base/?login=failed")
            return
        }
        val verifier = authPkce.consumeVerifier()
        if (verifier.isBlank()) {
            webView.loadUrl("$base/?login=failed")
            return
        }

        val basePath = (Uri.parse(base).path ?: "").trimEnd('/')
        val exchangeUrl = "$basePath/auth/app/exchange"
        val dashboardUrl = "$basePath/dashboard"
        val failedUrl = "$basePath/?login=failed"

        val exchangeJs = """
            (async function(){
              try {
                const res = await fetch(${JSONObject.quote(exchangeUrl)}, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  credentials: 'include',
                  body: JSON.stringify({ code: ${JSONObject.quote(code)}, verifier: ${JSONObject.quote(verifier)} })
                });
                if (res.ok) {
                  const data = await res.json();
                  if (data.csrfToken) window.__CSRF_TOKEN__ = data.csrfToken;
                  try { window.AndroidBridge && window.AndroidBridge.setLastAuthenticated(true, String(data.user?.id || 'anon')); } catch(_) {}
                  location.replace(${JSONObject.quote(dashboardUrl)});
                } else {
                  location.replace(${JSONObject.quote(failedUrl)});
                }
              } catch(e) {
                location.replace(${JSONObject.quote(failedUrl)});
              }
            })();
        """.trimIndent()

        // Ensure WebView is on the server's origin before executing same-origin cookie exchange
        val currentOrigin = webView.url?.let { Uri.parse(it).host }
        val targetHost = Uri.parse(base).host
        if (currentOrigin == targetHost) {
            webView.evaluateJavascript(exchangeJs, null)
        } else {
            webView.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    interceptor.shouldIntercept(request)

                override fun onPageFinished(view: WebView, url: String) {
                    webView.webViewClient = createMainWebViewClient()
                    view.evaluateJavascript(exchangeJs, null)
                }
            }
            webView.loadUrl("$base/")
        }
    }

    private fun createMainWebViewClient(): WebViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            return interceptor.shouldIntercept(request)
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url ?: return false
            if (url.scheme == "holyclash" && url.host == "auth") {
                handleAuthDeepLink(url)
                return true
            }
            val host = url.host?.lowercase() ?: ""
            val savedHost = store.serverUrl.takeIf { it.isNotBlank() }?.let { Uri.parse(it).host?.lowercase() }
            if (host != AssetInterceptor.LOCAL_HOST && (savedHost == null || host != savedHost)) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }
            return false
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: android.webkit.WebResourceError,
        ) {
            if (!request.isForMainFrame) return
            val failedUrl = request.url?.toString() ?: ""
            if (failedUrl.contains("/__app/")) return
            val desc = error.description?.toString()?.ifBlank { "Network error" } ?: "Network error"
            val html = """
                <!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
                <style>body{margin:0;min-height:100vh;background:#07050f;color:#f2efff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;padding:20px;}
                .card{max-width:380px;width:100%;background:#14102c;border:1px solid rgba(245,196,81,.32);border-radius:18px;padding:22px;text-align:center;}
                h2{margin:0 0 8px;font-size:1.15rem;}p{color:#b8b0d8;font-size:.9rem;margin:0 0 18px;}
                .row{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;}
                button{border:none;border-radius:10px;padding:10px 16px;font-weight:700;cursor:pointer;}
                .p{background:#f5c451;color:#161024;}.s{background:rgba(255,255,255,.1);color:#f2efff;}
                </style></head><body><div class="card"><h2>Connection Interrupted</h2>
                <p>${android.text.TextUtils.htmlEncode(desc)}</p>
                <div class="row">
                  <button class="p" onclick="location.replace(${JSONObject.quote(store.serverUrl.ifBlank { "https://${AssetInterceptor.LOCAL_HOST}/__app/connect.html" } + "/")})">Retry</button>
                  <button class="s" onclick="window.AndroidBridge && window.AndroidBridge.changeServer()">Change Server</button>
                </div></div></body></html>
            """.trimIndent()
            view.loadDataWithBaseURL("https://${AssetInterceptor.LOCAL_HOST}/__app/error.html", html, "text/html", "UTF-8", null)
        }
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun getBootState(): String {
            val json = store.toBootJson(BuildConfig.DEBUG)
            // After reading boot state once, mark intro played for future launches
            if (!store.introPlayedOnce && store.serverUrl.isNotBlank()) {
                store.introPlayedOnce = true
            }
            return json
        }

        @JavascriptInterface
        fun updateSavedBrand(jsonStr: String) {
            runCatching { store.saveServerBrand(JSONObject(jsonStr)) }
        }

        @JavascriptInterface
        fun setIntroPreferences(enabled: Boolean, muted: Boolean) {
            store.introEnabled = enabled
            store.introMuted = muted
        }

        @JavascriptInterface
        fun setLastAuthenticated(authenticated: Boolean, userId: String) {
            store.lastAuthenticated = authenticated
            if (userId.isNotBlank()) store.lastUserId = userId
        }

        @JavascriptInterface
        fun setLastAuthenticated(authenticated: Boolean) {
            store.lastAuthenticated = authenticated
        }

        @JavascriptInterface
        fun readClipboard(): String {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            return cm.primaryClip?.getItemAt(0)?.coerceToText(this@MainActivity)?.toString() ?: ""
        }

        @JavascriptInterface
        fun startQrScan() {
            runOnUiThread {
                val options = ScanOptions().apply {
                    setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    setPrompt("Scan HOLY CLASH server QR code")
                    setBeepEnabled(false)
                    setOrientationLocked(true)
                }
                qrLauncher.launch(options)
            }
        }

        @JavascriptInterface
        fun connectServer(normalizedUrl: String): String {
            return try {
                val req = Request.Builder()
                    .url("$normalizedUrl/app/config")
                    .header("Accept", "application/json")
                    .build()
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        return JSONObject().put("ok", false)
                            .put("error", "Server returned HTTP ${resp.code}. Verify the server link.")
                            .toString()
                    }
                    val body = resp.body?.string().orEmpty()
                    val json = JSONObject(body)
                    if (json.optString("app") != "holy-clash-dashboard") {
                        return JSONObject().put("ok", false)
                            .put("error", "This server is not a HOLY CLASH dashboard.")
                            .toString()
                    }
                    val apiVersion = json.optInt("apiVersion", 1)
                    if (apiVersion < 1) {
                        return JSONObject().put("ok", false)
                            .put("error", "Server is too old for this app version.")
                            .toString()
                    }
                    store.serverUrl = normalizedUrl
                    store.saveServerBrand(json)
                    store.introPlayedOnce = false // show full intro on first connect!
                    JSONObject().put("ok", true).put("config", json).toString()
                }
            } catch (_: UnknownHostException) {
                JSONObject().put("ok", false).put("error", "No internet connection or unknown server domain.").toString()
            } catch (_: SocketTimeoutException) {
                JSONObject().put("ok", false).put("error", "Connection timed out. Check if the server is online.").toString()
            } catch (e: SSLException) {
                JSONObject().put("ok", false).put("error", "SSL certificate error: ${e.localizedMessage}").toString()
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", "Invalid server response: ${e.localizedMessage}").toString()
            }
        }

        @JavascriptInterface
        fun changeServer() {
            runOnUiThread {
                CookieManager.getInstance().removeAllCookies(null)
                CookieManager.getInstance().flush()
                store.clearServerConnection()
                webView.loadUrl("https://${AssetInterceptor.LOCAL_HOST}/__app/connect.html")
            }
        }

        @JavascriptInterface
        fun startDiscordLogin(remember: Boolean) {
            runOnUiThread { authPkce.launchDiscordCustomTab(remember) }
        }

        @JavascriptInterface
        fun hapticTap() {
            runOnUiThread {
                webView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            }
        }

        @JavascriptInterface
        fun logError(msg: String) {
            Log.e("HolyClashWebView", msg)
        }

        @JavascriptInterface
        fun checkForUpdates(force: Boolean) {
            ioExecutor.execute {
                val info = updater.checkLatest(force)
                val payload = info.toJson().toString()
                runOnUiThread {
                    webView.evaluateJavascript("window.__onUpdateState && window.__onUpdateState($payload);", null)
                }
            }
        }

        @JavascriptInterface
        fun requestInstallPermission() {
            runOnUiThread { updater.openInstallPermissionSettings() }
        }

        @JavascriptInterface
        fun openReleasesPage(url: String) {
            val target = url.ifBlank { updater.getReleasesPageUrl() }
            runOnUiThread {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target))) }
            }
        }

        @JavascriptInterface
        fun startApkUpdate() {
            ioExecutor.execute {
                updater.downloadAndInstall(
                    onProgress = { status, percent, done, total, speed, canCancel, canRetry ->
                        val j = JSONObject().apply {
                            put("status", status)
                            put("percent", percent)
                            put("downloadedBytes", done)
                            put("totalBytes", total)
                            put("speedText", speed)
                            put("canCancel", canCancel)
                            put("canRetry", canRetry)
                        }.toString()
                        runOnUiThread {
                            webView.evaluateJavascript("window.__onUpdateProgress && window.__onUpdateProgress($j);", null)
                        }
                    },
                    onError = { err ->
                        val j = JSONObject().apply {
                            put("status", err)
                            put("percent", 0)
                            put("downloadedBytes", 0)
                            put("totalBytes", 0)
                            put("speedText", "")
                            put("canCancel", false)
                            put("canRetry", true)
                        }.toString()
                        runOnUiThread {
                            webView.evaluateJavascript("window.__onUpdateProgress && window.__onUpdateProgress($j);", null)
                        }
                    }
                )
            }
        }

        @JavascriptInterface
        fun cancelApkUpdate() {
            updater.cancelDownload()
        }
    }
}
