package com.leebyeongug.kakaoforeven.bridge

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * Reads KakaoTalk notifications (com.kakao.talk) only. Because it never calls
 * cancelNotification(), reading here does not mark messages as read.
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
        if (sbn.packageName != RoomStore.KAKAO_PACKAGE) return
        // RoomStore notifies the running BridgeService listener, which debounces and syncs.
        RoomStore.onNotificationPosted(applicationContext, sbn)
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
