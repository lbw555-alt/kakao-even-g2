package com.leebyeongug.kakaoforeven.bridge

import android.Manifest
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var tvConnection: TextView
    private lateinit var tvLastComm: TextView
    private lateinit var tvError: TextView
    private lateinit var tvNotificationAccess: TextView
    private lateinit var tvMicPermission: TextView
    private lateinit var tvBattery: TextView
    private lateinit var btnNotificationAccess: Button
    private lateinit var btnMicPermission: Button
    private lateinit var btnBattery: Button
    private lateinit var etServerUrl: EditText
    private lateinit var etAccessKey: EditText
    private lateinit var etContentPass: EditText
    private lateinit var btnSave: Button
    private lateinit var btnStart: Button
    private lateinit var btnStop: Button

    private val handler = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() {
            refreshUi()
            handler.postDelayed(this, 1000)
        }
    }

    private val micPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (!granted) {
                Toast.makeText(this, "음성 답장을 쓰려면 마이크 권한이 필요합니다.", Toast.LENGTH_LONG).show()
            }
            refreshUi()
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { refreshUi() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvConnection = findViewById(R.id.tvConnection)
        tvLastComm = findViewById(R.id.tvLastComm)
        tvError = findViewById(R.id.tvError)
        tvNotificationAccess = findViewById(R.id.tvNotificationAccess)
        tvMicPermission = findViewById(R.id.tvMicPermission)
        tvBattery = findViewById(R.id.tvBattery)
        btnNotificationAccess = findViewById(R.id.btnNotificationAccess)
        btnMicPermission = findViewById(R.id.btnMicPermission)
        btnBattery = findViewById(R.id.btnBattery)
        etServerUrl = findViewById(R.id.etServerUrl)
        etAccessKey = findViewById(R.id.etAccessKey)
        etContentPass = findViewById(R.id.etContentPass)
        btnSave = findViewById(R.id.btnSave)
        btnStart = findViewById(R.id.btnStart)
        btnStop = findViewById(R.id.btnStop)

        val config = BridgeSettings.load(this)
        etServerUrl.setText(config.serverUrl.ifBlank { BridgeSettings.DEFAULT_SERVER_URL })
        etAccessKey.setText(config.accessKey)
        etContentPass.setText(config.contentPass)

        btnNotificationAccess.setOnClickListener { openNotificationListenerSettings() }
        btnMicPermission.setOnClickListener { onMicButton() }
        btnBattery.setOnClickListener { onBatteryButton() }
        btnSave.setOnClickListener {
            if (saveConfigFromForm(showToast = true)) {
                if (BridgeService.isRunning) BridgeService.start(this)
                refreshUi()
            }
        }
        btnStart.setOnClickListener { onStartButton() }
        btnStop.setOnClickListener {
            BridgeService.stop(this)
            Toast.makeText(this, R.string.toast_stopped, Toast.LENGTH_SHORT).show()
            refreshUi()
        }
    }

    override fun onResume() {
        super.onResume()
        handler.removeCallbacks(ticker)
        handler.post(ticker)
    }

    override fun onPause() {
        handler.removeCallbacks(ticker)
        super.onPause()
    }

    private fun readForm(): BridgeConfig = BridgeConfig(
        serverUrl = etServerUrl.text.toString().trim(),
        accessKey = etAccessKey.text.toString().trim(),
        contentPass = etContentPass.text.toString(),
    )

    private fun saveConfigFromForm(showToast: Boolean): Boolean {
        val config = readForm()
        val error = config.validationError()
        if (error != null) {
            if (error.contains("서버 주소")) etServerUrl.error = error
            if (error.contains("서버 비밀번호")) etAccessKey.error = error
            if (error.contains("내용 암호")) etContentPass.error = error
            Toast.makeText(this, error, Toast.LENGTH_LONG).show()
            return false
        }
        etServerUrl.error = null
        etAccessKey.error = null
        etContentPass.error = null
        BridgeSettings.save(this, config)
        if (showToast) Toast.makeText(this, R.string.toast_saved, Toast.LENGTH_SHORT).show()
        return true
    }

    private fun openNotificationListenerSettings() {
        try {
            startActivity(BridgeSettings.notificationListenerSettingsIntent(this))
        } catch (e: Exception) {
            runCatching { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
                .onFailure { Toast.makeText(this, "알림 접근 설정 화면을 열 수 없습니다.", Toast.LENGTH_LONG).show() }
        }
    }

    private fun onMicButton() {
        if (BridgeSettings.isMicPermissionGranted(this)) {
            openAppDetailsSettings()
        } else {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun openAppDetailsSettings() {
        runCatching {
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                ),
            )
        }
    }

    private fun onBatteryButton() {
        try {
            if (BridgeSettings.isIgnoringBatteryOptimizations(this)) {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } else {
                startActivity(
                    Intent(
                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:$packageName"),
                    ),
                )
            }
        } catch (e: Exception) {
            runCatching { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
                .onFailure { Toast.makeText(this, "배터리 최적화 설정 화면을 열 수 없습니다.", Toast.LENGTH_LONG).show() }
        }
    }

    private fun onStartButton() {
        if (!saveConfigFromForm(showToast = false)) return
        if (!BridgeSettings.isNotificationAccessGranted(this)) {
            Toast.makeText(this, R.string.toast_need_notification_access, Toast.LENGTH_LONG).show()
            openNotificationListenerSettings()
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (!BridgeSettings.isMicPermissionGranted(this)) {
            Toast.makeText(this, "마이크 권한이 없으면 음성 답장은 동작하지 않습니다.", Toast.LENGTH_LONG).show()
        }
        BridgeService.start(this)
        Toast.makeText(this, R.string.toast_started, Toast.LENGTH_SHORT).show()
        refreshUi()
    }

    private fun refreshUi(): Unit = runOnUiThread {
        // Permission rows
        val notificationGranted = BridgeSettings.isNotificationAccessGranted(this)
        tvNotificationAccess.text = getString(if (notificationGranted) R.string.status_granted else R.string.status_denied)
        tvNotificationAccess.setTextColor(if (notificationGranted) COLOR_OK else COLOR_WARN)

        val micGranted = BridgeSettings.isMicPermissionGranted(this)
        tvMicPermission.text = getString(if (micGranted) R.string.status_granted else R.string.status_denied)
        tvMicPermission.setTextColor(if (micGranted) COLOR_OK else COLOR_WARN)
        btnMicPermission.text = getString(if (micGranted) R.string.btn_open_settings else R.string.btn_grant)

        val batteryIgnored = BridgeSettings.isIgnoringBatteryOptimizations(this)
        tvBattery.text = getString(if (batteryIgnored) R.string.status_granted else R.string.status_denied)
        tvBattery.setTextColor(if (batteryIgnored) COLOR_OK else COLOR_WARN)
        btnBattery.text = getString(if (batteryIgnored) R.string.btn_battery_done else R.string.btn_battery)
        btnBattery.isEnabled = !batteryIgnored

        // Connection status
        val snapshot = BridgeStatus.load(this)
        val now = System.currentTimeMillis()
        when {
            !BridgeService.isRunning -> {
                tvConnection.text = getString(R.string.status_service_stopped)
                tvConnection.setTextColor(COLOR_TEXT)
            }
            snapshot.connected && snapshot.lastPollAt > 0 && now - snapshot.lastPollAt < 40_000 -> {
                tvConnection.text = getString(R.string.status_service_running)
                tvConnection.setTextColor(COLOR_OK)
            }
            !snapshot.lastError.isNullOrBlank() -> {
                tvConnection.text = getString(R.string.status_service_error)
                tvConnection.setTextColor(COLOR_ERR)
            }
            else -> {
                tvConnection.text = getString(R.string.status_service_starting)
                tvConnection.setTextColor(COLOR_WARN)
            }
        }

        val lastComm = maxOf(snapshot.lastPollAt, snapshot.lastSyncAt)
        tvLastComm.text = if (lastComm > 0) {
            val fmt = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.KOREA)
            "마지막 서버 통신: ${fmt.format(Date(lastComm))} · 방 ${RoomStore.roomCount()}개"
        } else {
            getString(R.string.status_never)
        }

        val error = snapshot.lastError
        if (!error.isNullOrBlank() && BridgeService.isRunning) {
            tvError.visibility = TextView.VISIBLE
            tvError.text = "최근 오류: $error"
        } else {
            tvError.visibility = TextView.GONE
        }
    }

    companion object {
        private val COLOR_OK = Color.parseColor("#8FE388")
        private val COLOR_WARN = Color.parseColor("#F2C14E")
        private val COLOR_ERR = Color.parseColor("#FF8A80")
        private val COLOR_TEXT = Color.parseColor("#F2F2F2")
    }
}
