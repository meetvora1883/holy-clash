package com.holyclash.dashboard

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import java.io.File

class PackageReplacedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val store = AppConfigStore(context)
        val path = store.pendingApkPath
        if (path.isNotBlank()) {
            runCatching { File(path).delete() }
            store.pendingApkPath = ""
            store.pendingApkVersionCode = 0L
        }
    }
}
