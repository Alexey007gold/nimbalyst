package com.nimbalyst.app.sync

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.nimbalyst.app.crypto.CryptoManager
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HostCatalogClientTest {
    private val gson = Gson()
    private val crypto = CryptoManager.fromSeed("test-seed", "user-1")
    private val bus = SessionControlBus()
    private val sent = mutableListOf<SessionControlPayload>()
    private var counter = 0

    private fun device(id: String, type: String = "desktop", online: Boolean? = true) =
        DeviceInfo(deviceId = id, name = id, type = type, platform = "test", connectedAt = 0, lastActiveAt = 0, isOnline = online)

    private fun opened(message: SessionControlPayload): JsonObject = SealedControl.open(crypto, message.payload)!!

    private fun reply(
        request: SessionControlPayload,
        type: String,
        body: JsonObject,
        from: String = "mac",
        key: CryptoManager = crypto,
        requestId: String = opened(request).get("requestId").asString,
    ): SessionControlPayload {
        val sealedBody = body.deepCopy().apply { addProperty("requestId", requestId) }
        return SessionControlPayload(
            sessionId = request.sessionId,
            messageType = type,
            payload = SealedControl.seal(key, sealedBody),
            timestamp = 1,
            sentBy = "desktop",
            sentByDeviceId = from,
            targetDeviceId = "phone-1",
        )
    }

    private fun client(
        devices: List<DeviceInfo> = listOf(device("mac")),
        carrier: String? = "carrier-1",
        key: CryptoManager? = crypto,
        timeoutMs: Long = 2_000,
        send: (SessionControlPayload) -> Result<Unit> = { sent += it; Result.success(Unit) },
    ) = HostCatalogClient(
        bus = bus,
        crypto = { key },
        localDeviceId = { "phone-1" },
        devices = { devices },
        carrierSessionId = { carrier },
        send = send,
        timeoutMs = timeoutMs,
        newRequestId = { "req-${++counter}" },
    )

    private fun answering(type: String, body: JsonObject, from: String = "mac", requestId: String? = null): (SessionControlPayload) -> Result<Unit> = { request ->
        sent += request
        bus.publish(if (requestId == null) reply(request, type, body, from) else reply(request, type, body, from, requestId = requestId))
        Result.success(Unit)
    }

    private fun projectsBody(vararg projects: HostProject) = gson.toJsonTree(HostProjectsResult(requestId = "ignored", projects = projects.toList())).asJsonObject

    @Test
    fun `host projects resolves with the host's sealed answer and is addressed to that host`() = runBlocking<Unit> {
        val body = projectsBody(
            HostProject("C:\\Users\\me\\app", "app", isOpen = true, lastActivityAt = 5),
            HostProject("/Users/me/notes", "notes", isOpen = false),
        )
        val result = client(send = answering("host-projects-response", body)).hostProjects("mac")

        assertEquals(listOf("app", "notes"), result.getOrThrow().map { it.name })
        assertEquals("C:\\Users\\me\\app", result.getOrThrow().first().path)
        val request = sent.single()
        assertEquals("host-projects-request", request.messageType)
        assertEquals("carrier-1", request.sessionId)
        assertEquals("mac", request.targetDeviceId)
        assertEquals("phone-1", request.sentByDeviceId)
        assertEquals("mobile", request.sentBy)
        assertEquals("req-1", opened(request).get("requestId").asString)
    }

    @Test
    fun `host projects drops entries the host sent without a path or name`() = runBlocking<Unit> {
        val body = projectsBody(HostProject("", "blank path", isOpen = false), HostProject("/ok", "ok", isOpen = false))
        val result = client(send = answering("host-projects-response", body)).hostProjects("mac")
        assertEquals(listOf("ok"), result.getOrThrow().map { it.name })
    }

    @Test
    fun `host directory sends the path and hidden flag and returns the listing as sent`() = runBlocking<Unit> {
        val listing = HostDirectoryResult(
            requestId = "ignored",
            path = "C:\\Users\\me",
            parent = "C:\\Users",
            roots = listOf("C:\\", "D:\\"),
            entries = listOf(HostDirectoryEntry("app", "C:\\Users\\me\\app")),
            truncated = true,
        )
        val result = client(send = answering("host-directory-response", gson.toJsonTree(listing).asJsonObject))
            .hostDirectory("mac", "C:\\Users\\me", includeHidden = true)

        val directory = result.getOrThrow()
        assertEquals("C:\\Users", directory.parent)
        assertEquals(listOf("C:\\", "D:\\"), directory.roots)
        assertEquals(listOf("app"), directory.entries.map { it.name })
        assertTrue(directory.truncated)
        val payload = opened(sent.single())
        assertEquals("host-directory-request", sent.single().messageType)
        assertEquals("C:\\Users\\me", payload.get("path").asString)
        assertTrue(payload.get("includeHidden").asBoolean)
    }

    @Test
    fun `host directory asks for the roots when no path is given`() = runBlocking<Unit> {
        val listing = HostDirectoryResult(requestId = "ignored", roots = listOf("/"))
        client(send = answering("host-directory-response", gson.toJsonTree(listing).asJsonObject)).hostDirectory("mac", null).getOrThrow()
        val payload = opened(sent.single())
        assertTrue("the host rejects a roots request without an explicit null path", payload.has("path") && payload.get("path").isJsonNull)
        assertEquals(false, payload.get("includeHidden").asBoolean)
        val witness = JsonParser.parseString(File("../../collab-protocol/fixtures/sealedControl/hostDirectoryRootsRequest.json").readText())
            .asJsonObject.getAsJsonObject("plaintext")
        witness.addProperty("requestId", payload.get("requestId").asString)
        assertEquals(witness, payload)
    }

    private fun assertNoAnswer(label: String, send: (SessionControlPayload) -> Result<Unit>) = runBlocking<Unit> {
        val result = client(timeoutMs = 150, send = send).hostProjects("mac")
        assertEquals(label, "No answer from the machine.", result.exceptionOrNull()?.message)
    }

    @Test
    fun `an answer from another device is ignored`() =
        assertNoAnswer("another device") { request -> sent += request; bus.publish(reply(request, "host-projects-response", projectsBody(), from = "pc")); Result.success(Unit) }

    @Test
    fun `an answer for another request is ignored`() =
        assertNoAnswer("another request") { request -> sent += request; bus.publish(reply(request, "host-projects-response", projectsBody(), requestId = "req-other")); Result.success(Unit) }

    @Test
    fun `an answer of the other catalog type is ignored`() =
        assertNoAnswer("other type") { request -> sent += request; bus.publish(reply(request, "host-directory-response", projectsBody())); Result.success(Unit) }

    @Test
    fun `an answer sealed with another key is ignored`() =
        assertNoAnswer("other key") { request ->
            sent += request
            bus.publish(reply(request, "host-projects-response", projectsBody(), key = CryptoManager.fromSeed("another", "user-2")))
            Result.success(Unit)
        }

    @Test
    fun `an unanswered request fails after the timeout instead of returning an empty list`() =
        assertNoAnswer("silence") { request -> sent += request; Result.success(Unit) }

    @Test
    fun `an offline or non-host device fails at once without sending`() = runBlocking<Unit> {
        for (devices in listOf(listOf(device("mac", online = false)), listOf(device("mac", type = "ios")), emptyList())) {
            val result = client(devices = devices).hostProjects("mac")
            assertEquals("The selected machine is offline.", result.exceptionOrNull()?.message)
        }
        assertTrue(sent.isEmpty())
    }

    @Test
    fun `without a synced session the request id carries the request`() = runBlocking<Unit> {
        client(carrier = null, send = answering("host-projects-response", projectsBody())).hostProjects("mac").getOrThrow()
        assertEquals("req-1", sent.single().sessionId)
    }

    @Test
    fun `an error from the host becomes the failure message`() = runBlocking<Unit> {
        val body = gson.toJsonTree(HostProjectsResult(requestId = "ignored", error = "Could not read recent projects")).asJsonObject
        val result = client(send = answering("host-projects-response", body)).hostProjects("mac")
        assertEquals("Could not read recent projects", result.exceptionOrNull()?.message)
    }

    @Test
    fun `a directory error with no entries becomes the failure message`() = runBlocking<Unit> {
        val listing = HostDirectoryResult(requestId = "ignored", error = "Invalid request")
        val result = client(send = answering("host-directory-response", gson.toJsonTree(listing).asJsonObject)).hostDirectory("mac", null)
        assertEquals("Invalid request", result.exceptionOrNull()?.message)
    }

    @Test
    fun `a directory error next to some entries is kept as a warning with the entries`() = runBlocking<Unit> {
        val listing = HostDirectoryResult(
            requestId = "ignored",
            path = "/home",
            entries = listOf(HostDirectoryEntry("a", "/home/a")),
            error = "Some folders could not be read",
        )
        val directory = client(send = answering("host-directory-response", gson.toJsonTree(listing).asJsonObject)).hostDirectory("mac", "/home").getOrThrow()
        assertEquals("Some folders could not be read", directory.error)
        assertEquals(listOf("a"), directory.entries.map { it.name })
    }

    @Test
    fun `an answer the phone cannot read fails with a message instead of looking empty`() = runBlocking<Unit> {
        val malformed = JsonObject().apply { addProperty("projects", "not a list") }
        val result = client(send = answering("host-projects-response", malformed)).hostProjects("mac")
        assertEquals("The computer sent an answer the phone could not read.", result.exceptionOrNull()?.message)
    }

    @Test
    fun `a missing encryption key fails without sending`() = runBlocking<Unit> {
        val result = client(key = null).hostProjects("mac")
        assertEquals("Sync encryption key is not available.", result.exceptionOrNull()?.message)
        assertTrue(sent.isEmpty())
    }

    @Test
    fun `a send that does not land fails with its reason and does not wait for the timeout`() = runBlocking<Unit> {
        val started = System.currentTimeMillis()
        val result = client(timeoutMs = 5_000, send = { Result.failure(IllegalStateException("The desktop is not connected.")) }).hostProjects("mac")
        assertEquals("The desktop is not connected.", result.exceptionOrNull()?.message)
        assertTrue(System.currentTimeMillis() - started < 2_000)
    }
}
