package com.leebyeongug.kakaoforeven.bridge

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.text.TextUtils
import androidx.core.content.ContextCompat
import java.net.URI

data class BridgeConfig(
    val serverUrl: String,
    val accessKey: String,
    val contentPass: String,
) {
    fun normalizedUrl(): String = serverUrl.trim().trimEnd('/')

    fun validationError(): String? {
        val url = normalizedUrl()
        if (url.isEmpty()) return "서버 주소를 입력하세요."
        val uri = try {
            URI(url)
        } catch (e: Exception) {
            return "서버 주소 형식이 올바르지 않습니다."
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") return "http(s) 주소만 사용할 수 있습니다."
        if (scheme == "http" && uri.host !in listOf("localhost", "127.0.0.1")) {
            return "실제 배포 서버는 https:// 주소를 사용하세요."
        }
        if (accessKey.trim().length < 12) return "서버 비밀번호는 12자 이상이어야 합니다."
        if (contentPass.length < 8) return "내용 암호는 8자 이상이어야 합니다."
        return null
    }

    fun isValid(): Boolean = validationError() == null
}

object BridgeSettings {
    private const val PREFS = "kakao_bridge_settings"
    private const val KEY_SERVER_URL = "serverUrl"
    private const val KEY_ACCESS_KEY = "accessKey"
    private const val KEY_CONTENT_PASS = "contentPass"
    private const val KEY_AUTO_START = "autoStart"

    const val DEFAULT_SERVER_URL = "https://kakao-even-g2-relay.onrender.com"

    fun load(context: Context): BridgeConfig {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return BridgeConfig(
            serverUrl = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL,
            accessKey = prefs.getString(KEY_ACCESS_KEY, "") ?: "",
            contentPass = prefs.getString(KEY_CONTENT_PASS, "") ?: "",
        )
    }

    fun save(context: Context, config: BridgeConfig) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_SERVER_URL, config.normalizedUrl())
            .putString(KEY_ACCESS_KEY, config.accessKey.trim())
            .putString(KEY_CONTENT_PASS, config.contentPass)
            .apply()
    }

    fun isAutoStartEnabled(context: Context): Boolean =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_AUTO_START, true)

    fun setAutoStartEnabled(context: Context, enabled: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_AUTO_START, enabled).apply()
    }

    fun isNotificationAccessGranted(context: Context): Boolean {
        val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: return false
        val expected = ComponentName(context, KakaoNotificationListener::class.java)
        val splitter = TextUtils.SimpleStringSplitter(':')
        splitter.setString(flat)
        for (entry in splitter) {
            if (entry.isNullOrBlank()) continue
            val cn = ComponentName.unflattenFromString(entry)
            if (cn != null && cn.packageName == expected.packageName && cn.className == expected.className) return true
        }
        // Some OEMs store a shortened component name; fall back to package match.
        return flat.contains(context.packageName)
    }

    fun isMicPermissionGranted(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    @Suppress("DEPRECATION")
    fun notificationListenerSettingsIntent(context: Context): Intent {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val component = ComponentName(context, KakaoNotificationListener::class.java).flattenToString()
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, component)
        } else {
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
        }
    }
}
