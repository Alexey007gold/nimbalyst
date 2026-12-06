package com.nimbalyst.app.sync

import com.google.gson.Gson
import com.google.gson.JsonNull
import com.google.gson.JsonParseException
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.nimbalyst.app.crypto.CryptoManager
import java.util.UUID
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.withTimeoutOrNull

const val CATALOG_TIMEOUT_MS = 15_000L

internal class HostCatalogClient(
    private val bus: SessionControlBus,
    private val crypto: () -> CryptoManager?,
    private val localDeviceId: () -> String?,
    private val devices: () -> List<DeviceInfo>,
    private val carrierSessionId: suspend (host: String) -> String?,
    private val send: (SessionControlPayload) -> Result<Unit>,
    private val timeoutMs: Long = CATALOG_TIMEOUT_MS,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newRequestId: () -> String = { UUID.randomUUID().toString() },
) {
    private val gson = Gson()

    suspend fun hostProjects(host: String): Result<List<HostProject>> =
        request(host, "host-projects-request", "host-projects-response", JsonObject()).mapCatching { body ->
            val result = decode(body, HostProjectsResult::class.java)
            result.error?.takeIf { it.isNotEmpty() }?.let { throw IllegalStateException(it) }
            (result.projects as List<HostProject>?).orEmpty()
                .filter { (it.path as String?).isNullOrEmpty().not() && (it.name as String?).isNullOrEmpty().not() }
        }

    suspend fun hostDirectory(host: String, path: String?, includeHidden: Boolean = false): Result<HostDirectoryResult> {
        val fields = JsonObject().apply {
            add("path", path?.let { JsonPrimitive(it) } ?: JsonNull.INSTANCE)
            addProperty("includeHidden", includeHidden)
        }
        return request(host, "host-directory-request", "host-directory-response", fields).mapCatching { body ->
            val result = decode(body, HostDirectoryResult::class.java)
            val entries = (result.entries as List<HostDirectoryEntry>?).orEmpty()
                .filter { (it.path as String?).isNullOrEmpty().not() && (it.name as String?).isNullOrEmpty().not() }
            result.error?.takeIf { it.isNotEmpty() && entries.isEmpty() }?.let { throw IllegalStateException(it) }
            result.copy(entries = entries, roots = (result.roots as List<String>?).orEmpty())
        }
    }

    private suspend fun request(host: String, type: String, responseType: String, fields: JsonObject): Result<JsonObject> {
        val key = crypto() ?: return failure(MISSING_KEY)
        if (devices().none { it.deviceId == host && ExecutionHosts.isHost(it) && ExecutionHosts.isOnline(it) }) return failure(OFFLINE)
        val requestId = newRequestId()
        val payload = fields.deepCopy().apply { addProperty("requestId", requestId) }
        val sessionId = carrierSessionId(host) ?: requestId
        val request = SessionControlPayload(
            sessionId = sessionId,
            messageType = type,
            payload = SealedControl.seal(key, payload),
            timestamp = clock(),
            sentBy = "mobile",
            sentByDeviceId = localDeviceId(),
            targetDeviceId = host,
        )
        val answered = withTimeoutOrNull(timeoutMs) {
            coroutineScope {
                val answer = async(start = CoroutineStart.UNDISPATCHED) {
                    bus.messages
                        .filter { it.messageType == responseType && it.sentByDeviceId == host }
                        .mapNotNull { SealedControl.open(key, it.payload) }
                        .first { it.get("requestId")?.asString == requestId }
                }
                val delivered = send(request)
                if (delivered.isFailure) {
                    answer.cancel()
                    Result.failure(delivered.exceptionOrNull() ?: IllegalStateException(NO_ANSWER))
                } else {
                    Result.success(answer.await())
                }
            }
        }
        return answered ?: failure(NO_ANSWER)
    }

    private fun <T> decode(body: JsonObject, type: Class<T>): T =
        try {
            gson.fromJson(body, type)
        } catch (error: JsonParseException) {
            throw IllegalStateException(UNREADABLE)
        }

    private fun <T> failure(message: String): Result<T> = Result.failure(IllegalStateException(message))

    private companion object {
        const val MISSING_KEY = "Sync encryption key is not available."
        const val OFFLINE = "The selected machine is offline."
        const val NO_ANSWER = "No answer from the machine."
        const val UNREADABLE = "The computer sent an answer the phone could not read."
    }
}
