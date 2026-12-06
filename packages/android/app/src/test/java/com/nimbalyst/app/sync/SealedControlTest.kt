package com.nimbalyst.app.sync

import com.google.gson.Gson
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.nimbalyst.app.crypto.CryptoManager
import java.io.File
import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SealedControlTest {
    private val gson = Gson()
    private val directory = File("../../collab-protocol/fixtures/sealedControl")

    private val witnessTypes: Map<String, Class<*>> = mapOf(
        "hostProjectsRequest.json" to HostProjectsRequestPayload::class.java,
        "hostProjectsResponse.json" to HostProjectsResult::class.java,
        "hostDirectoryRequest.json" to HostDirectoryRequestPayload::class.java,
        "hostDirectoryRootsRequest.json" to HostDirectoryRequestPayload::class.java,
        "hostDirectoryResponse.json" to HostDirectoryResult::class.java,
        "workspaceTrustRequest.json" to WorkspaceTrustRequestPayload::class.java,
        "workspaceTrustResponse.json" to WorkspaceTrustResponsePayload::class.java,
        "workspaceTrustAck.json" to WorkspaceTrustAckPayload::class.java,
    )

    private val rejected = listOf(
        "rejected.version.json",
        "rejected.short.json",
        "rejected.fixedIv.json",
        "rejected.requestIdMismatch.json",
        "rejected.notAnObject.json",
    )

    private fun fixture(file: String): JsonObject = JsonParser.parseString(File(directory, file).readText()).asJsonObject

    private fun crypto(): CryptoManager {
        val key = fixture("key.json")
        return CryptoManager.fromSeed(key.get("seed").asString, key.get("userId").asString)
    }

    private fun withoutNulls(element: JsonElement): JsonElement = when {
        element.isJsonObject -> JsonObject().also { copy ->
            element.asJsonObject.entrySet().filterNot { it.value.isJsonNull }.forEach { copy.add(it.key, withoutNulls(it.value)) }
        }
        element.isJsonArray -> com.google.gson.JsonArray().also { copy -> element.asJsonArray.forEach { copy.add(withoutNulls(it)) } }
        else -> element
    }

    @Test
    fun `every witness envelope opens to its plaintext`() {
        for (file in witnessTypes.keys) {
            val witness = fixture(file)
            assertEquals(file, witness.getAsJsonObject("plaintext"), SealedControl.open(crypto(), witness.getAsJsonObject("envelope")))
        }
    }

    @Test
    fun `every witness plaintext decodes into its Kotlin type without dropping fields`() {
        for ((file, type) in witnessTypes) {
            val plaintext = fixture(file).getAsJsonObject("plaintext")
            val decoded = gson.fromJson(plaintext, type)
            assertEquals(file, withoutNulls(plaintext), gson.toJsonTree(decoded))
        }
    }

    @Test
    fun `the sealed type names match the desktop set`() {
        assertEquals(
            setOf(
                "host-projects-request", "host-projects-response", "host-directory-request", "host-directory-response",
                "workspace-trust-request", "workspace-trust-response", "workspace-trust-ack",
            ),
            SEALED_CONTROL_TYPES,
        )
        assertEquals(SEALED_CONTROL_TYPES, witnessTypes.keys.map { fixture(it).get("messageType").asString }.toSet())
    }

    @Test
    fun `every rejection witness opens to null`() {
        for (file in rejected) {
            assertNull(file, SealedControl.open(crypto(), fixture(file).getAsJsonObject("envelope")))
        }
    }

    @Test
    fun `a sealed payload opens back to the original and uses a fresh IV each time`() {
        val payload = fixture("hostDirectoryResponse.json").getAsJsonObject("plaintext")
        val first = SealedControl.seal(crypto(), payload)
        val second = SealedControl.seal(crypto(), payload)
        assertEquals(1, first.get("v").asInt)
        assertEquals(payload.get("requestId").asString, first.get("requestId").asString)
        assertNotEquals(first.get("sealed").asString, second.get("sealed").asString)
        assertEquals(payload, SealedControl.open(crypto(), first))
        val iv = Base64.getDecoder().decode(first.get("sealed").asString).copyOfRange(0, 12)
        assertTrue(!iv.contentEquals(Base64.getDecoder().decode(CryptoManager.projectIdIvBase64)))
    }

    @Test
    fun `sealing requires a string requestId`() {
        assertThrows(IllegalArgumentException::class.java) { SealedControl.seal(crypto(), JsonObject()) }
        assertThrows(IllegalArgumentException::class.java) {
            SealedControl.seal(crypto(), JsonObject().apply { addProperty("requestId", 7) })
        }
    }

    @Test
    fun `a missing envelope or a different key opens to null`() {
        assertNull(SealedControl.open(crypto(), null))
        val envelope = fixture("hostProjectsRequest.json").getAsJsonObject("envelope")
        assertNull(SealedControl.open(CryptoManager.fromSeed("another seed", "another-user"), envelope))
    }
}
