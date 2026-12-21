package com.leebyeongug.kakaoforeven.bridge

import android.app.Notification
import android.app.PendingIntent
import android.app.Person
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.notification.StatusBarNotification
import androidx.core.os.BundleCompat
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList

/**
 * In-memory store of KakaoTalk notifications (package com.kakao.talk).
 * Nothing in this store is written to disk: the encrypted snapshot is pushed
 * to the relay server and kept only in memory there as well.
 */
object RoomStore {
    const val KAKAO_PACKAGE = "com.kakao.talk"
    private const val SELF_SENDER = "나"
    private const val MAX_MESSAGES_PER_ROOM = 100
    private const val MAX_ROOMS = 30

    data class StoredMessage(val sender: String?, val text: String, val time: Long)

    private class RoomRecord(
        val id: String,
        var name: String,
        var memberCount: Int?,
        var unread: Int = 0,
        var updatedAt: Long = 0L,
        val messages: ArrayDeque<StoredMessage> = ArrayDeque(),
        var lastNotificationKey: String? = null,
        var lastMessageText: String? = null,
    )

    private class ReplyHandle(
        val notificationKey: String,
        val roomId: String,
        val remoteInput: RemoteInput,
        val resultKey: String,
        val actionIntent: PendingIntent,
        val updatedAt: Long,
    )

    sealed class SendResult {
        data object Success : SendResult()
        data class Failure(val code: String) : SendResult()
    }

    private val lock = Any()
    private val rooms = LinkedHashMap<String, RoomRecord>()
    private val replies = HashMap<String, ReplyHandle>()
    private val listeners = CopyOnWriteArrayList<() -> Unit>()

    fun addListener(listener: () -> Unit) {
        if (!listeners.contains(listener)) listeners.add(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    private fun notifyChanged() {
        for (listener in listeners) {
            runCatching { listener() }
        }
    }

    private fun rawTitle(extras: Bundle): String? {
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim()
        if (!title.isNullOrEmpty()) return title
        val conversation = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString()?.trim()
        return conversation?.takeIf { it.isNotEmpty() }
    }

    @Suppress("DEPRECATION")
    private fun extractLastMessage(extras: Bundle): StoredMessage? {
        val rawMessages = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
        if (rawMessages != null) {
            var sender: String? = null
            var text: String? = null
            var time: Long = 0L
            for (item in rawMessages) {
                val bundle = item as? Bundle ?: continue
                val candidate = bundle.getCharSequence("text")?.toString()?.trim().orEmpty()
                if (candidate.isEmpty()) continue
                text = candidate
                time = bundle.getLong("time", 0L)
                val person: Person? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    BundleCompat.getParcelable(bundle, "sender_person", Person::class.java)
                } else {
                    null
                }
                sender = person?.name?.toString()?.takeIf { it.isNotBlank() }
                    ?: bundle.getCharSequence("sender")?.toString()?.takeIf { it.isNotBlank() }
            }
            if (text != null) return StoredMessage(sender, text, time)
        }
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim()
            ?: extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim()
        if (text.isNullOrEmpty()) return null
        return StoredMessage(sender = null, text = text, time = 0L)
    }

    @Suppress("DEPRECATION")
    private fun findReplyAction(notification: Notification): Pair<RemoteInput, PendingIntent>? {
        val actions = notification.actions ?: return null
        for (action in actions) {
            val inputs = action.remoteInputs ?: continue
            if (inputs.isEmpty()) continue
            val remoteInput = inputs.firstOrNull { !it.resultKey.isNullOrBlank() } ?: inputs.first()
            val intent = action.actionIntent ?: continue
            return remoteInput to intent
        }
        return null
    }

    /** Returns true when the room store changed (so the bridge should sync). */
    fun onNotificationPosted(context: Context, sbn: StatusBarNotification): Boolean {
        if (sbn.packageName != KAKAO_PACKAGE) return false
        val notification = sbn.notification ?: return false
        if (notification.flags and Notification.FLAG_GROUP_SUMMARY != 0) return false
        val extras = notification.extras ?: return false
        val rawTitle = rawTitle(extras) ?: return false
        val normalized = RoomNameNormalizer.split(rawTitle)
        if (normalized.name.isEmpty()) return false

        val roomId = normalized.name
        val now = System.currentTimeMillis()
        val message = extractLastMessage(extras)
        val replyAction = findReplyAction(notification)
        if (message == null && replyAction == null) return false
        val messageTime = message?.time?.takeIf { it > 0L } ?: sbn.postTime.takeIf { it > 0L } ?: now

        synchronized(lock) {
            val room = rooms.getOrPut(roomId) {
                RoomRecord(id = roomId, name = normalized.name, memberCount = normalized.memberCount)
            }
            room.name = normalized.name
            if (normalized.memberCount != null) room.memberCount = normalized.memberCount
            room.updatedAt = maxOf(room.updatedAt, messageTime)

            if (message != null) {
                val duplicate = room.lastNotificationKey == sbn.key && room.lastMessageText == message.text
                if (!duplicate) {
                    room.messages.addLast(message.copy(time = messageTime))
                    while (room.messages.size > MAX_MESSAGES_PER_ROOM) room.messages.removeFirst()
                    room.lastMessageText = message.text
                    val number = notification.number
                    room.unread = if (number > 0) {
                        number.coerceAtMost(999)
                    } else {
                        (room.unread + 1).coerceAtMost(999)
                    }
                } else if (notification.number > 0) {
                    room.unread = notification.number.coerceAtMost(999)
                }
            }
            room.lastNotificationKey = sbn.key

            if (replyAction != null) {
                val (remoteInput, actionIntent) = replyAction
                replies[roomId] = ReplyHandle(
                    notificationKey = sbn.key,
                    roomId = roomId,
                    remoteInput = remoteInput,
                    resultKey = remoteInput.resultKey?.takeIf { it.isNotBlank() } ?: "reply",
                    actionIntent = actionIntent,
                    updatedAt = now,
                )
            }

            if (rooms.size > MAX_ROOMS) {
                val excess = rooms.values.sortedBy { it.updatedAt }.take(rooms.size - MAX_ROOMS)
                for (old in excess) {
                    rooms.remove(old.id)
                    replies.remove(old.id)
                }
            }
        }
        notifyChanged()
        return true
    }

    /** Removing a KakaoTalk notification usually means the user read the room on the phone. */
    fun onNotificationRemoved(sbn: StatusBarNotification): Boolean {
        if (sbn.packageName != KAKAO_PACKAGE) return false
        val extras = sbn.notification?.extras
        val rawTitle = extras?.let { rawTitle(it) }
        val roomId = rawTitle?.let { RoomNameNormalizer.normalize(it) }?.takeIf { it.isNotBlank() }
        var changed = false
        synchronized(lock) {
            val targetIds = mutableSetOf<String>()
            if (roomId != null) targetIds.add(roomId)
            // Even without title extras, match the room that owns this notification key.
            for ((id, room) in rooms) {
                if (room.lastNotificationKey == sbn.key) targetIds.add(id)
            }
            for (id in targetIds) {
                val room = rooms[id] ?: continue
                if (room.unread != 0) {
                    room.unread = 0
                    changed = true
                }
                // Keep the last ReplyHandle even after the notification is removed so
                // consecutive replies can still be attempted. A stale handle is evicted
                // only when sending it raises PendingIntent.CanceledException (see sendReply).
            }
        }
        if (changed) notifyChanged()
        return changed
    }

    fun sendReply(context: Context, roomId: String, text: String): SendResult {
        val handle: ReplyHandle
        synchronized(lock) {
            handle = replies[roomId] ?: return SendResult.Failure("no_remote_input")
        }
        return try {
            val fillInIntent = Intent()
            val results = Bundle().apply { putCharSequence(handle.resultKey, text) }
            RemoteInput.addResultsToIntent(arrayOf(handle.remoteInput), fillInIntent, results)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                RemoteInput.setResultsSource(fillInIntent, RemoteInput.SOURCE_FREE_FORM_INPUT)
            }
            handle.actionIntent.send(context, 0, fillInIntent)
            val now = System.currentTimeMillis()
            val changed = synchronized(lock) {
                val room = rooms[roomId]
                if (room == null) {
                    false
                } else {
                    room.messages.addLast(StoredMessage(sender = SELF_SENDER, text = text, time = now))
                    while (room.messages.size > MAX_MESSAGES_PER_ROOM) room.messages.removeFirst()
                    room.updatedAt = now
                    room.unread = 0
                    true
                }
            }
            if (changed) notifyChanged()
            SendResult.Success
        } catch (e: PendingIntent.CanceledException) {
            synchronized(lock) { replies.remove(roomId) }
            SendResult.Failure("send_failed")
        } catch (e: Exception) {
            SendResult.Failure("send_failed")
        }
    }

    /** Encrypted state plaintext (§7 of SHARED_SPEC.md). */
    fun stateJson(): String {
        val root = JSONObject()
        root.put("v", 1)
        root.put("updatedAt", System.currentTimeMillis())
        val roomsArray = JSONArray()
        synchronized(lock) {
            val sorted = rooms.values.sortedByDescending { it.updatedAt }
            for (room in sorted) {
                val obj = JSONObject()
                obj.put("id", room.id)
                obj.put("name", room.name)
                obj.put("memberCount", room.memberCount ?: JSONObject.NULL)
                obj.put("unread", room.unread)
                obj.put("updatedAt", room.updatedAt)
                obj.put("canReply", replies.containsKey(room.id))
                val messagesArray = JSONArray()
                for (message in room.messages) {
                    val m = JSONObject()
                    message.sender?.let { m.put("sender", it) }
                    m.put("text", message.text)
                    m.put("time", message.time)
                    messagesArray.put(m)
                }
                obj.put("messages", messagesArray)
                roomsArray.put(obj)
            }
        }
        root.put("rooms", roomsArray)
        return root.toString()
    }

    /**
     * Plaintext widget summary: room name, unread count and time ONLY.
     * Never add message text here — the relay stores and serves it unencrypted.
     */
    fun widgetJson(): String {
        val root = JSONObject()
        root.put("title", "카카오톡")
        val roomsArray = JSONArray()
        val timeFormat = SimpleDateFormat("HH:mm", Locale.KOREA)
        var totalUnread = 0
        synchronized(lock) {
            val sorted = rooms.values.sortedByDescending { it.updatedAt }.take(8)
            for (room in sorted) {
                totalUnread += room.unread
                val obj = JSONObject()
                obj.put("name", room.name)
                obj.put("unread", room.unread)
                obj.put(
                    "time",
                    if (room.updatedAt > 0L) timeFormat.format(Date(room.updatedAt)) else "",
                )
                obj.put("memberCount", room.memberCount ?: JSONObject.NULL)
                roomsArray.put(obj)
            }
        }
        root.put("totalUnread", totalUnread)
        root.put("rooms", roomsArray)
        root.put("updatedAt", System.currentTimeMillis())
        return root.toString()
    }

    fun roomCount(): Int = synchronized(lock) { rooms.size }
}
