package com.leebyeongug.kakaoforeven.bridge

import android.content.Context

/** Small SharedPreferences status store shown by MainActivity. */
object BridgeStatus {
    private const val PREFS = "kakao_bridge_status"
    private const val KEY_LAST_POLL = "lastPollAt"
    private const val KEY_LAST_SYNC = "lastSyncAt"
    private const val KEY_LAST_ERROR = "lastError"
    private const val KEY_CONNECTED = "connected"

    data class Snapshot(
        val lastPollAt: Long,
        val lastSyncAt: Long,
        val lastError: String?,
        val connected: Boolean,
    )

    fun markPoll(context: Context, success: Boolean, error: String?) {
        val now = System.currentTimeMillis()
        val edit = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_LAST_POLL, now)
            .putBoolean(KEY_CONNECTED, success)
        if (error != null) edit.putString(KEY_LAST_ERROR, error) else edit.remove(KEY_LAST_ERROR)
        edit.apply()
    }

    fun markSync(context: Context, error: String?) {
        val now = System.currentTimeMillis()
        val edit = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_LAST_SYNC, now)
        if (error != null) edit.putString(KEY_LAST_ERROR, error)
        edit.apply()
    }

    fun markError(context: Context, error: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_LAST_ERROR, error)
            .apply()
    }

    fun markStopped(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_CONNECTED, false)
            .apply()
    }

    fun load(context: Context): Snapshot {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return Snapshot(
            lastPollAt = prefs.getLong(KEY_LAST_POLL, 0L),
            lastSyncAt = prefs.getLong(KEY_LAST_SYNC, 0L),
            lastError = prefs.getString(KEY_LAST_ERROR, null),
            connected = prefs.getBoolean(KEY_CONNECTED, false),
        )
    }
}
