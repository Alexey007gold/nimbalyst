package com.nimbalyst.app.sync

import com.google.gson.JsonObject
import com.nimbalyst.app.crypto.CryptoManager
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceTrustControllerTest {
    private val crypto = CryptoManager.fromSeed("test-seed", "user-1")
    private val bus = SessionControlBus()
    private val completions = MutableSharedFlow<SessionCreationOutcome>(extraBufferCapacity = 8)
    private val sent = mutableListOf<SessionControlPayload>()
    private val extended = mutableListOf<Pair<String, Long>>()
    private val pendingHosts = mutableMapOf("req-1" to "mac")
    private var sendResult: Result<Unit> = Result.success(Unit)
    private var carrier: String? = "carrier-1"

    private fun TestScope.controller() = WorkspaceTrustController(
        scope = backgroundScope,
        bus = bus,
        completions = completions,
        crypto = { crypto },
        localDeviceId = { "phone-1" },
        pendingHost = { pendingHosts[it] },
        extendCreate = { id, ms -> extended += id to ms },
        carrierSessionId = { carrier },
        send = { message -> sent += message; sendResult },
    )

    private fun body(requestId: String = "req-1", path: String? = "C:\\Users\\me\\app") = JsonObject().apply {
        addProperty("requestId", requestId)
        path?.let { addProperty("workspacePath", it) }
        addProperty("workspaceName", "app")
    }

    private fun request(
        payload: JsonObject = body(),
        from: String = "mac",
        key: CryptoManager = crypto,
        sealed: Boolean = true,
        type: String = "workspace-trust-request",
    ) = SessionControlPayload(
        sessionId = "req-1",
        messageType = type,
        payload = if (sealed) SealedControl.seal(key, payload) else payload,
        timestamp = 1,
        sentBy = "desktop",
        sentByDeviceId = from,
    )

    private fun opened(message: SessionControlPayload): JsonObject = SealedControl.open(crypto, message.payload)!!

    @Test
    fun `a request from the create's host acks it once, extends the create and raises the prompt`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())
        bus.publish(request())

        val prompt = controller.pending.value!!
        assertEquals("req-1", prompt.requestId)
        assertEquals("mac", prompt.hostDeviceId)
        assertEquals("C:\\Users\\me\\app", prompt.workspacePath)
        assertEquals("app", prompt.workspaceName)
        val ack = sent.single()
        assertEquals("workspace-trust-ack", ack.messageType)
        assertEquals("mac", ack.targetDeviceId)
        assertEquals("phone-1", ack.sentByDeviceId)
        assertEquals("mobile", ack.sentBy)
        assertEquals("carrier-1", ack.sessionId)
        assertEquals("req-1", opened(ack).get("requestId").asString)
        assertEquals(listOf("req-1" to 330_000L), extended)
    }

    @Test
    fun `without a synced session the ack is carried by the request id`() = runTest(UnconfinedTestDispatcher()) {
        carrier = null
        controller()
        bus.publish(request())
        assertEquals("req-1", sent.single().sessionId)
    }

    private fun TestScope.assertIgnored(label: String, message: SessionControlPayload) {
        val controller = controller()
        bus.publish(message)
        assertNull(label, controller.pending.value)
        assertTrue(label, sent.isEmpty())
        assertTrue(label, extended.isEmpty())
    }

    @Test
    fun `a request from another device is ignored`() = runTest(UnconfinedTestDispatcher()) { assertIgnored("other device", request(from = "pc")) }

    @Test
    fun `a request for a create this phone does not have pending is ignored`() = runTest(UnconfinedTestDispatcher()) {
        assertIgnored("unknown create", request(payload = body(requestId = "req-other")))
    }

    @Test
    fun `a request sealed with another key is ignored`() = runTest(UnconfinedTestDispatcher()) {
        assertIgnored("other key", request(key = CryptoManager.fromSeed("another", "user-2")))
    }

    @Test
    fun `a request that is not sealed is ignored`() = runTest(UnconfinedTestDispatcher()) { assertIgnored("plaintext", request(sealed = false)) }

    @Test
    fun `a request without a workspace path is ignored`() = runTest(UnconfinedTestDispatcher()) {
        assertIgnored("no path", request(payload = body(path = null)))
    }

    @Test
    fun `a message of another type is ignored`() = runTest(UnconfinedTestDispatcher()) {
        assertIgnored("other type", request(type = "host-projects-response"))
    }

    @Test
    fun `a request for a create that already finished is ignored`() = runTest(UnconfinedTestDispatcher()) {
        pendingHosts.clear()
        assertIgnored("finished create", request())
    }

    @Test
    fun `trusting sends the chosen mode to the host and returns the create to its normal timeout`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())
        sent.clear()
        extended.clear()

        assertTrue(controller.respond("req-1", "ask-every-time").isSuccess)

        val response = sent.single()
        assertEquals("workspace-trust-response", response.messageType)
        assertEquals("mac", response.targetDeviceId)
        assertEquals("carrier-1", response.sessionId)
        val payload = opened(response)
        assertEquals("req-1", payload.get("requestId").asString)
        assertEquals("trust", payload.get("decision").asString)
        assertEquals("ask-every-time", payload.get("choice").asString)
        assertNull(controller.pending.value)
        assertEquals(listOf("req-1" to SessionCreationTracker.TIMEOUT_MS), extended)
    }

    @Test
    fun `declining sends no mode`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())
        sent.clear()

        assertTrue(controller.respond("req-1", null).isSuccess)

        val payload = opened(sent.single())
        assertEquals("decline", payload.get("decision").asString)
        assertFalse(payload.has("choice"))
    }

    @Test
    fun `an unknown mode is refused without sending and keeps the prompt`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())
        sent.clear()

        assertTrue(controller.respond("req-1", "do-anything").isFailure)

        assertTrue(sent.isEmpty())
        assertNotNull(controller.pending.value)
    }

    @Test
    fun `a response that does not send fails and keeps the prompt so it can be retried`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())
        sent.clear()
        sendResult = Result.failure(IllegalStateException("The desktop is not connected."))

        val failed = controller.respond("req-1", "allow-edits-only")
        assertEquals("The desktop is not connected.", failed.exceptionOrNull()?.message)
        assertNotNull(controller.pending.value)

        sendResult = Result.success(Unit)
        assertTrue(controller.respond("req-1", "allow-edits-only").isSuccess)
        assertNull(controller.pending.value)
    }

    @Test
    fun `a second create's prompt waits behind the first and neither is lost`() = runTest(UnconfinedTestDispatcher()) {
        pendingHosts["req-2"] = "mac"
        val controller = controller()
        bus.publish(request())
        bus.publish(request(payload = body(requestId = "req-2")))

        assertEquals("req-1", controller.pending.value!!.requestId)
        assertEquals(2, sent.count { it.messageType == "workspace-trust-ack" })

        assertTrue(controller.respond("req-1", "ask-every-time").isSuccess)
        assertEquals("req-2", controller.pending.value!!.requestId)

        assertTrue(controller.respond("req-2", null).isSuccess)
        assertNull(controller.pending.value)
    }

    @Test
    fun `a failed ack drops the prompt because the host will fail the create itself`() = runTest(UnconfinedTestDispatcher()) {
        sendResult = Result.failure(IllegalStateException("The desktop is not connected."))
        val controller = controller()
        bus.publish(request())

        assertNull(controller.pending.value)
    }

    @Test
    fun `a prompt expires with the host's five minute window`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())

        advanceTimeBy(299_000)
        assertNotNull(controller.pending.value)
        advanceTimeBy(2_000)
        assertNull(controller.pending.value)
        assertTrue(controller.respond("req-1", "ask-every-time").isFailure)
    }

    @Test
    fun `the prompt closes when its create finishes, and only then`() = runTest(UnconfinedTestDispatcher()) {
        val controller = controller()
        bus.publish(request())

        completions.emit(SessionCreationOutcome.Failed("req-other", "x"))
        assertNotNull(controller.pending.value)
        completions.emit(SessionCreationOutcome.Failed("req-1", "declined"))
        assertNull(controller.pending.value)
    }
}
