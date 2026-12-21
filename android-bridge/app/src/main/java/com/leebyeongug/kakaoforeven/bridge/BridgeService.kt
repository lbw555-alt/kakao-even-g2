package com.leebyeongug.kakaoforeven.bridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Foreground service that:
 *  - long-polls POST-less GET /kakao/poll?role=bridge for glasses commands (send, stt),
 *  - executes them with the stored RemoteInput / SpeechRecognizer,
 *  - posts results to /kakao/event,
 *  - pushes the encrypted room snapshot (/kakao/state) and plaintext widget summary (/kakao/widget)
 *    whenever a KakaoTalk notification changes.
 */
class BridgeService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var http: OkHttpClient
    private var pollJob: Job? = null
    private var syncJob: Job? = null
    private val syncChannel = Channel<Unit>(Channel.CONFLATED)
    private val storeListener: () -> Unit = { syncChannel.trySend(Unit) }

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        http = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(40, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
        createNotificationChannel()
        RoomStore.addListener(storeListener)
        syncJob = scope.launch {
            for (signal in syncChannel) {
                // Coalesce bursts of notifications into one state/widget upload.
                delay(300)
                while (syncChannel.tryReceive().isSuccess) {
                    /* drain */
                }
                syncStateAndWidget()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_SYNC -> {
                if (!isRunning) return START_NOT_STICKY
                syncChannel.trySend(Unit)
            }
            else -> {
                startAsForeground()
                startPolling()
                syncChannel.trySend(Unit)
            }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        isRunning = false
        RoomStore.removeListener(storeListener)
        pollJob?.cancel()
        syncJob?.cancel()
        scope.cancel()
        BridgeStatus.markStopped(applicationContext)
        super.onDestroy()
    }

    private fun startAsForeground() {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setOngoing(true)
            .setContentIntent(contentIntent)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    }

    private fun createNotificationChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.channel_desc)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun startPolling() {
        pollJob?.cancel()
        pollJob = scope.launch { pollLoop() }
    }

    private suspend fun pollLoop() {
        val ctx = applicationContext
        while (currentCoroutineContext().isActive) {
            val config = BridgeSettings.load(ctx)
            if (!config.isValid()) {
                BridgeStatus.markPoll(ctx, false, config.validationError())
                delay(5000)
                continue
            }
            val prefs = ctx.getSharedPreferences(CURSOR_PREFS, Context.MODE_PRIVATE)
            val epoch = prefs.getString(KEY_EPOCH, null)
            var cursor = prefs.getLong(KEY_CURSOR, 0L)
            try {
                val url = buildString {
                    append(config.normalizedUrl())
                    append("/kakao/poll?role=bridge&wait=25000&cursor=")
                    append(cursor)
                }
                val request = Request.Builder()
                    .url(url)
                    .header("x-access-key", config.accessKey.trim())
                    .get()
                    .build()
                http.newCall(request).execute().use { response ->
                    val body = response.body?.string().orEmpty()
                    if (!response.isSuccessful) {
                        val message = when (response.code) {
                            401 -> "서버 비밀번호가 맞지 않습니다 (401)"
                            else -> "HTTP ${response.code}"
                        }
                        throw IOException(message)
                    }
                    val json = JSONObject(body)
                    val serverEpoch = json.optString("epoch", "")
                    if (serverEpoch.isNotEmpty() && epoch != null && serverEpoch != epoch) {
                        // Free hosting restarted: sequence counters reset, so re-poll from 0.
                        prefs.edit().putString(KEY_EPOCH, serverEpoch).putLong(KEY_CURSOR, 0L).apply()
                        return@use
                    }
                    if (serverEpoch.isNotEmpty() && epoch == null) {
                        prefs.edit().putString(KEY_EPOCH, serverEpoch).apply()
                    }

                    val commands = json.optJSONArray("commands") ?: JSONArray()
                    for (i in 0 until commands.length()) {
                        val command = commands.optJSONObject(i) ?: continue
                        handleCommand(config, command)
                    }
                    val nextCursor = json.optLong("nextCursor", cursor)
                    if (nextCursor != cursor) {
                        cursor = nextCursor
                        prefs.edit().putLong(KEY_CURSOR, cursor).apply()
                    }
                    BridgeStatus.markPoll(ctx, true, null)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                BridgeStatus.markPoll(ctx, false, e.message ?: "네트워크 오류")
                delay(3000)
            }
        }
    }

    private suspend fun handleCommand(config: BridgeConfig, command: JSONObject) {
        val cmdId = command.optString("cmdId")
        val type = command.optString("type")
        val blob = command.optString("blob")
        if (cmdId.isEmpty()) return

        val plain: String = try {
            Crypto.decrypt(blob, config.contentPass)
        } catch (e: Exception) {
            val resultType = if (type == "stt") "stt_result" else "send_result"
            postEvent(config, resultType, cmdId, ok = false, error = "decrypt_failed")
            return
        }

        when (type) {
            "send" -> handleSendCommand(config, cmdId, plain)
            "stt" -> handleSttCommand(config, cmdId, plain)
            else -> postEvent(config, "send_result", cmdId, ok = false, error = "unsupported_cmd")
        }
    }

    private fun handleSendCommand(config: BridgeConfig, cmdId: String, plain: String) {
        try {
            val obj = JSONObject(plain)
            val roomId = obj.optString("roomId").ifEmpty { obj.optString("roomName") }
            val text = obj.optString("text")
            if (roomId.isEmpty() || text.isBlank()) {
                postEvent(config, "send_result", cmdId, ok = false, error = "empty_text")
                return
            }
            when (val result = RoomStore.sendReply(applicationContext, roomId, text)) {
                is RoomStore.SendResult.Success -> postEvent(config, "send_result", cmdId, ok = true)
                is RoomStore.SendResult.Failure -> postEvent(config, "send_result", cmdId, ok = false, error = result.code)
            }
        } catch (e: Exception) {
            postEvent(config, "send_result", cmdId, ok = false, error = "send_failed")
        }
    }

    private suspend fun handleSttCommand(config: BridgeConfig, cmdId: String, plain: String) {
        val audio: ByteArray
        val sampleRate: Int
        try {
            val obj = JSONObject(plain)
            if (obj.optString("format") != "pcm_s16le") throw IllegalArgumentException("unsupported_format")
            sampleRate = obj.optInt("sampleRate", 16_000).takeIf { it in 8_000..48_000 } ?: 16_000
            audio = Crypto.base64ToBytes(obj.optString("audioBase64"))
        } catch (e: Exception) {
            postEvent(config, "stt_result", cmdId, ok = false, error = "invalid_audio")
            return
        }
        val result = SpeechToText.recognizePcm(applicationContext, audio, sampleRate)
        result.fold(
            onSuccess = { text -> postEvent(config, "stt_result", cmdId, ok = true, text = text) },
            onFailure = { error ->
                val code = (error as? SpeechToTextException)?.code ?: "stt_failed"
                postEvent(config, "stt_result", cmdId, ok = false, error = code)
            },
        )
    }

    private fun postEvent(
        config: BridgeConfig,
        type: String,
        cmdId: String,
        ok: Boolean,
        text: String? = null,
        error: String? = null,
    ) {
        try {
            val json = JSONObject()
            json.put("type", type)
            json.put("cmdId", cmdId)
            json.put("ok", ok)
            if (text != null) json.put("text", text)
            if (error != null) json.put("error", error)
            postJson(config, "/kakao/event", json.toString())
        } catch (e: Exception) {
            BridgeStatus.markError(applicationContext, "이벤트 전송 실패: ${e.message}")
        }
    }

    private suspend fun syncStateAndWidget() {
        val ctx = applicationContext
        val config = BridgeSettings.load(ctx)
        if (!config.isValid()) return
        try {
            val blob = Crypto.encrypt(RoomStore.stateJson(), config.contentPass)
            val stateBody = JSONObject().apply {
                put("blob", blob)
                put("updatedAt", System.currentTimeMillis())
            }
            postJson(config, "/kakao/state", stateBody.toString())
            postJson(config, "/kakao/widget", RoomStore.widgetJson())
            BridgeStatus.markSync(ctx, null)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            BridgeStatus.markSync(ctx, e.message ?: "동기화 오류")
        }
    }

    private fun postJson(config: BridgeConfig, path: String, body: String): JSONObject? {
        val request = Request.Builder()
            .url(config.normalizedUrl() + path)
            .header("x-access-key", config.accessKey.trim())
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        http.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            return if (text.isBlank()) null else runCatching { JSONObject(text) }.getOrNull()
        }
    }

    companion object {
        private const val CHANNEL_ID = "kakao_bridge_status"
        private const val NOTIFICATION_ID = 1001
        const val ACTION_START = "com.leebyeongug.kakaoforeven.bridge.action.START"
        const val ACTION_STOP = "com.leebyeongug.kakaoforeven.bridge.action.STOP"
        const val ACTION_SYNC = "com.leebyeongug.kakaoforeven.bridge.action.SYNC"
        private const val CURSOR_PREFS = "kakao_bridge_cursor"
        private const val KEY_EPOCH = "epoch"
        private const val KEY_CURSOR = "cursor"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        @Volatile
        var isRunning: Boolean = false
            private set

        fun start(context: Context) {
            val intent = Intent(context, BridgeService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, BridgeService::class.java))
        }

        fun requestSync(context: Context) {
            if (!isRunning) return
            runCatching {
                context.startService(Intent(context, BridgeService::class.java).setAction(ACTION_SYNC))
            }
        }
    }
}
