package com.leebyeongug.kakaoforeven.bridge

import android.app.Notification
import android.app.NotificationManager
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * Reads KakaoTalk notifications (com.kakao.talk) only. Because it never calls
 * cancelNotification(), reading here does not mark messages as read.
 *
 * Silent notifications (muted rooms / muted notification channels) are filtered
 * out before they reach RoomStore. Only clear cases are dropped — importance
 * NONE/MIN/LOW, ambient notifications, a low-importance channel, a channel with
 * neither sound nor vibration, or a group summary — so ordinary KakaoTalk alerts
 * (IMPORTANCE_DEFAULT or higher, with sound/vibration) still get through.
 */
class KakaoNotificationListener : NotificationListenerService() {

    override fun onListenerConnected() {
        super.onListenerConnected()
        connected = true
    }

    override fun onListenerDisconnected() {
        connected = false
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        handleNotificationPosted(sbn, null)
    }

    override fun onNotificationPosted(sbn: StatusBarNotification, rankingMap: NotificationListenerService.RankingMap) {
        handleNotificationPosted(sbn, rankingMap)
    }

    private fun handleNotificationPosted(sbn: StatusBarNotification, rankingMap: NotificationListenerService.RankingMap?) {
        if (sbn.packageName != RoomStore.KAKAO_PACKAGE) return
        if (isSilentNotification(sbn, rankingMap)) return
        // RoomStore notifies the running BridgeService listener, which debounces and syncs.
        RoomStore.onNotificationPosted(applicationContext, sbn)
    }

    private fun isSilentNotification(sbn: StatusBarNotification, rankingMap: NotificationListenerService.RankingMap?): Boolean {
        val notification = sbn.notification ?: return false
        if (notification.flags and Notification.FLAG_GROUP_SUMMARY != 0) return true

        // When the ranking is unavailable, pass through (never drop normal alerts blindly).
        val ranking = lookupRanking(sbn, rankingMap) ?: return false
        if (ranking.isAmbient) return true
        if (ranking.importance <= NotificationManager.IMPORTANCE_LOW) return true

        // API 26+ (minSdk 26): the effective channel reflects per-room/channel mutes.
        val channel = ranking.channel ?: return false
        if (channel.importance <= NotificationManager.IMPORTANCE_LOW) return true
        // A channel kept at DEFAULT or higher but with sound off and vibration off is silent.
        if (channel.sound == null && !channel.shouldVibrate()) return true
        return false
    }

    private fun lookupRanking(
        sbn: StatusBarNotification,
        rankingMap: NotificationListenerService.RankingMap?,
    ): NotificationListenerService.Ranking? {
        val map = rankingMap ?: currentRanking ?: return null
        val ranking = NotificationListenerService.Ranking()
        return if (map.getRanking(sbn.key, ranking)) ranking else null
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        if (sbn.packageName != RoomStore.KAKAO_PACKAGE) return
        RoomStore.onNotificationRemoved(sbn)
    }

    companion object {
        @Volatile
        var connected: Boolean = false
            private set
    }
}
