package com.nimbalyst.app.sync

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.nimbalyst.app.crypto.CryptoManager
import java.util.Base64

val SEALED_CONTROL_TYPES: Set<String> = setOf(
    "host-projects-request",
    "host-projects-response",
    "host-directory-request",
    "host-directory-response",
    "workspace-trust-request",
    "workspace-trust-response",
    "workspace-trust-ack",
)

object SealedControl {
    private const val VERSION = 1
    private const val IV_LENGTH = 12
    private const val TAG_LENGTH = 16

    fun seal(crypto: CryptoManager, payload: JsonObject): JsonObject {
        val requestId = payload.get("requestId")
        require(requestId != null && requestId.isJsonPrimitive && requestId.asJsonPrimitive.isString) {
            "A sealed control payload requires a string requestId"
        }
        val encrypted = crypto.encrypt(payload.toString())
        val iv = Base64.getDecoder().decode(encrypted.iv)
        val ciphertext = Base64.getDecoder().decode(encrypted.encrypted)
        return JsonObject().apply {
            addProperty("v", VERSION)
            addProperty("requestId", requestId.asString)
            addProperty("sealed", Base64.getEncoder().encodeToString(iv + ciphertext))
        }
    }

    fun open(crypto: CryptoManager, envelope: JsonObject?): JsonObject? {
        if (envelope == null || envelope.get("v")?.takeIf { it.isJsonPrimitive }?.asJsonPrimitive?.let { it.isNumber && it.asInt == VERSION } != true) {
            return null
        }
        val requestId = envelope.stringField("requestId") ?: return null
        val sealed = envelope.stringField("sealed") ?: return null
        val bytes = runCatching { Base64.getDecoder().decode(sealed) }.getOrNull() ?: return null
        if (bytes.size <= IV_LENGTH + TAG_LENGTH) return null
        val iv = bytes.copyOfRange(0, IV_LENGTH)
        if (iv.contentEquals(Base64.getDecoder().decode(CryptoManager.projectIdIvBase64))) return null
        val plaintext = crypto.decryptOrNull(
            Base64.getEncoder().encodeToString(bytes.copyOfRange(IV_LENGTH, bytes.size)),
            Base64.getEncoder().encodeToString(iv),
        ) ?: return null
        val opened = runCatching { JsonParser.parseString(plaintext) }.getOrNull() ?: return null
        if (!opened.isJsonObject) return null
        return opened.asJsonObject.takeIf { it.stringField("requestId") == requestId }
    }

    private fun JsonObject.stringField(name: String): String? =
        get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
}
