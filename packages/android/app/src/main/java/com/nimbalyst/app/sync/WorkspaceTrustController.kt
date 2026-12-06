package com.nimbalyst.app.sync

import com.google.gson.JsonObject
import com.nimbalyst.app.crypto.CryptoManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

const val WORKSPACE_TRUST_TIMEOUT_MS = 5 * 60 * 1000L
const val WORKSPACE_TRUST_CREATE_EXTENSION_MS = 30_000L

data class WorkspaceTrustPrompt(
    val requestId: String,
    val hostDeviceId: String,
    val workspacePath: String,
    val workspaceName: String,
)

internal class WorkspaceTrustController(
    private val scope: CoroutineScope,
    bus: SessionControlBus,
    completions: SharedFlow<SessionCreationOutcome>,
    private val crypto: () -> CryptoManager?,
    private val localDeviceId: () -> String?,
    private val pendingHost: (requestId: String) -> String?,
    private val extendCreate: (requestId: String, timeoutMs: Long) -> Unit,
    private val carrierSessionId: suspend (host: String) -> String?,
    private val send: (SessionControlPayload) -> Result<Unit>,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val lock = Any()
    private var prompts = emptyList<WorkspaceTrustPrompt>()
    private val expiries = mutableMapOf<String, Job>()
    private val _pending = MutableStateFlow<WorkspaceTrustPrompt?>(null)
    val pending: StateFlow<WorkspaceTrustPrompt?> = _pending.asStateFlow()

    init {
        scope.launch { bus.messages.collect { receive(it) } }
        scope.launch { completions.collect { remove(it.requestId) } }
    }

    suspend fun respond(requestId: String, choice: String?): Result<Unit> {
        val prompt = synchronized(lock) { prompts.firstOrNull { it.requestId == requestId } }
            ?: return Result.failure(IllegalStateException(NOT_PENDING))
        if (choice != null && choice !in WORKSPACE_TRUST_CHOICES) {
            return Result.failure(IllegalArgumentException("Choose a valid trust mode for the folder."))
        }
        val key = crypto() ?: return Result.failure(IllegalStateException("Sync encryption key is not available."))
        val body = JsonObject().apply {
            addProperty("requestId", requestId)
            addProperty("decision", if (choice == null) "decline" else "trust")
            choice?.let { addProperty("choice", it) }
        }
        val carrier = carrierSessionId(prompt.hostDeviceId)
        val sent = send(message(prompt, "workspace-trust-response", SealedControl.seal(key, body), carrier))
        if (sent.isSuccess) {
            remove(requestId)
            extendCreate(requestId, SessionCreationTracker.TIMEOUT_MS)
        }
        return sent
    }

    private suspend fun receive(message: SessionControlPayload) {
        if (message.messageType != "workspace-trust-request") return
        val key = crypto() ?: return
        val body = SealedControl.open(key, message.payload) ?: return
        val requestId = body.string("requestId") ?: return
        val path = body.string("workspacePath") ?: return
        val name = body.string("workspaceName") ?: return
        val host = pendingHost(requestId) ?: return
        if (message.sentByDeviceId != host) return

        val prompt = WorkspaceTrustPrompt(requestId, host, path, name)
        val added = synchronized(lock) {
            if (prompts.any { it.requestId == requestId }) {
                false
            } else {
                expiries[requestId] = scope.launch {
                    delay(WORKSPACE_TRUST_TIMEOUT_MS)
                    remove(requestId)
                }
                publish(prompts + prompt)
                true
            }
        }
        if (!added) return
        extendCreate(requestId, WORKSPACE_TRUST_TIMEOUT_MS + WORKSPACE_TRUST_CREATE_EXTENSION_MS)
        val ack = JsonObject().apply { addProperty("requestId", requestId) }
        if (send(message(prompt, "workspace-trust-ack", SealedControl.seal(key, ack), carrierSessionId(host))).isFailure) {
            remove(requestId)
        }
    }

    private fun message(prompt: WorkspaceTrustPrompt, type: String, payload: JsonObject, carrier: String? = null) =
        SessionControlPayload(
            sessionId = carrier ?: prompt.requestId,
            messageType = type,
            payload = payload,
            timestamp = clock(),
            sentBy = "mobile",
            sentByDeviceId = localDeviceId(),
            targetDeviceId = prompt.hostDeviceId,
        )

    private fun remove(requestId: String) = synchronized(lock) {
        expiries.remove(requestId)?.cancel()
        publish(prompts.filterNot { it.requestId == requestId })
    }

    private fun publish(next: List<WorkspaceTrustPrompt>) {
        prompts = next
        _pending.value = next.firstOrNull()
    }

    private fun JsonObject.string(name: String): String? =
        get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString

    private companion object {
        const val NOT_PENDING = "This trust request is no longer pending."
    }
}
