package com.leebyeongug.kakaoforeven.bridge

import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.annotation.RequiresApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.File
import kotlin.coroutines.resume

class SpeechToTextException(val code: String) : Exception(code)

/**
 * Korean speech recognition of PCM captured on the G2 glasses.
 *
 * The glasses app sends 16 kHz mono signed 16-bit little-endian PCM inside the
 * encrypted `stt` command. Android 13+ (API 33) lets SpeechRecognizer read an
 * already-opened audio source through RecognizerIntent.EXTRA_AUDIO_SOURCE, so
 * we write the PCM to a cache file and pass its ParcelFileDescriptor.
 */
object SpeechToText {
    private const val SAMPLE_RATE = 16_000
    private const val PERMISSION_RETRY_DELAY_MS = 250L

    private sealed class ListenOutcome {
        data class Success(val text: String) : ListenOutcome()
        data class Failure(val error: Int, val usedOnDevice: Boolean) : ListenOutcome()
    }

    suspend fun recognizePcm(
        context: Context,
        pcm: ByteArray,
        sampleRate: Int = SAMPLE_RATE,
        language: String = "ko-KR",
    ): Result<String> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return Result.failure(SpeechToTextException("stt_unavailable"))
        }
        if (!BridgeSettings.isMicPermissionGranted(context)) {
            return Result.failure(SpeechToTextException("stt_permission"))
        }
        if (pcm.isEmpty()) return Result.failure(SpeechToTextException("stt_no_result"))
        return try {
            val text = withTimeout(30_000) {
                withContext(Dispatchers.Main) {
                    recognize(context.applicationContext, pcm, sampleRate, language)
                }
            }.trim()
            if (text.isEmpty()) Result.failure(SpeechToTextException("stt_no_result"))
            else Result.success(text)
        } catch (e: SpeechToTextException) {
            Result.failure(e)
        } catch (e: TimeoutCancellationException) {
            Result.failure(SpeechToTextException("stt_timeout"))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(SpeechToTextException("stt_failed"))
        }
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private suspend fun recognize(
        context: Context,
        pcm: ByteArray,
        sampleRate: Int,
        language: String,
    ): String {
        val onDeviceAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
        if (!onDeviceAvailable && !SpeechRecognizer.isRecognitionAvailable(context)) {
            throw SpeechToTextException("stt_unavailable")
        }
        var preferOnDevice = onDeviceAvailable
        var permissionRetried = false
        while (true) {
            val outcome = listenOnce(context, pcm, sampleRate, language, preferOnDevice)
            when (outcome) {
                is ListenOutcome.Success -> return outcome.text
                is ListenOutcome.Failure -> {
                    val error = outcome.error
                    if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS && !permissionRetried) {
                        // The mic permission is already granted (checked in recognizePcm); background
                        // recognition can report it spuriously, so retry briefly before failing.
                        permissionRetried = true
                        preferOnDevice = outcome.usedOnDevice
                        delay(PERMISSION_RETRY_DELAY_MS)
                        continue
                    }
                    if (outcome.usedOnDevice && shouldFallBackToDefault(error)) {
                        // The on-device engine failed (language/service/audio): use the default recognizer.
                        preferOnDevice = false
                        continue
                    }
                    throw SpeechToTextException(mapError(error))
                }
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private suspend fun listenOnce(
        context: Context,
        pcm: ByteArray,
        sampleRate: Int,
        language: String,
        preferOnDevice: Boolean,
    ): ListenOutcome {
        val tempFile = File(context.cacheDir, "stt_${System.currentTimeMillis()}.pcm")
        tempFile.writeBytes(pcm)
        val pfd = ParcelFileDescriptor.open(tempFile, ParcelFileDescriptor.MODE_READ_ONLY)

        // Android 13+: try the on-device recognizer first, and fall back to the default one if it cannot be created.
        val onDeviceRecognizer = if (preferOnDevice) {
            runCatching { SpeechRecognizer.createOnDeviceSpeechRecognizer(context) }.getOrNull()
        } else {
            null
        }
        val recognizer = onDeviceRecognizer
            ?: runCatching { SpeechRecognizer.createSpeechRecognizer(context) }.getOrNull()
        if (recognizer == null) {
            runCatching { pfd.close() }
            runCatching { tempFile.delete() }
            return ListenOutcome.Failure(SpeechRecognizer.ERROR_CLIENT, usedOnDevice = false)
        }
        val usedOnDevice = onDeviceRecognizer != null

        return suspendCancellableCoroutine { continuation ->
            var finished = false
            var lastPartial: String? = null

            fun cleanup() {
                runCatching { recognizer.destroy() }
                runCatching { pfd.close() }
                runCatching { tempFile.delete() }
            }

            fun finish(outcome: ListenOutcome) {
                if (finished) return
                finished = true
                cleanup()
                continuation.resume(outcome)
            }

            fun finishOk(text: String) = finish(ListenOutcome.Success(text))

            fun finishError(error: Int) = finish(ListenOutcome.Failure(error, usedOnDevice))

            continuation.invokeOnCancellation {
                if (!finished) {
                    finished = true
                    cleanup()
                }
            }

            recognizer.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}

                override fun onError(error: Int) {
                    val partial = lastPartial
                    if (!partial.isNullOrBlank()) {
                        finishOk(partial)
                    } else {
                        finishError(error)
                    }
                }

                override fun onResults(results: Bundle?) {
                    val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val text = list?.firstOrNull()?.trim().orEmpty()
                    if (text.isNotEmpty()) {
                        finishOk(text)
                    } else {
                        val partial = lastPartial
                        if (!partial.isNullOrBlank()) finishOk(partial) else finishError(SpeechRecognizer.ERROR_NO_MATCH)
                    }
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    val list = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val text = list?.firstOrNull()?.trim().orEmpty()
                    if (text.isNotEmpty()) lastPartial = text
                }

                override fun onEvent(eventType: Int, params: Bundle?) {}
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, language)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pfd)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, sampleRate)
            }

            try {
                recognizer.startListening(intent)
            } catch (e: Exception) {
                finishError(SpeechRecognizer.ERROR_CLIENT)
            }
        }
    }

    private fun shouldFallBackToDefault(error: Int): Boolean = when (error) {
        SpeechRecognizer.ERROR_NO_MATCH,
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> false
        else -> true
    }

    private fun mapError(error: Int): String = when (error) {
        SpeechRecognizer.ERROR_NO_MATCH,
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "stt_no_result"
        // Mic permission is verified before listening; never blame permission settings here.
        else -> "stt_failed"
    }
}
