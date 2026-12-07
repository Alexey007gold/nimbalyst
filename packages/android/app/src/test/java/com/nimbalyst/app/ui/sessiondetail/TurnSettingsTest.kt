package com.nimbalyst.app.ui.sessiondetail

import com.nimbalyst.app.sync.RemoteTurnOptions
import com.nimbalyst.app.sync.SyncedAvailableModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TurnSettingsTest {
    private val models = listOf(
        SyncedAvailableModel("claude-code:opus", "Opus", "claude-code"),
        SyncedAvailableModel("claude-code:sonnet", "Sonnet", "claude-code"),
        SyncedAvailableModel("openai-codex:gpt-5.5", "GPT 5.5", "openai-codex"),
        SyncedAvailableModel("openai:gpt-4o", "GPT-4o", "openai"),
    )

    @Test
    fun `nothing is sent until the user changes something`() {
        assertNull(TurnSettings().options())
    }

    @Test
    fun `a model other than the session's is sent, and the session's own model is not`() {
        val settings = TurnSettings()

        settings.chooseModel("claude-code:opus", sessionModel = "claude-code:sonnet")
        assertEquals(RemoteTurnOptions(model = "claude-code:opus"), settings.options())

        settings.chooseModel("claude-code:sonnet", sessionModel = "claude-code:sonnet")
        assertNull(settings.options())
        assertEquals("claude-code:sonnet", settings.chosen.value.modelId)
    }

    @Test
    fun `effort and thinking mode are sent when set to a value hosts accept`() {
        val settings = TurnSettings()

        settings.chooseEffort("xhigh")
        settings.chooseThinking("disabled")

        assertEquals(RemoteTurnOptions(effortLevel = "xhigh", thinkingMode = "disabled"), settings.options())
    }

    @Test
    fun `an effort level or thinking mode the host would not know is ignored`() {
        val settings = TurnSettings()

        settings.chooseEffort("turbo")
        settings.chooseThinking("maybe")

        assertNull(settings.options())
        assertNull(settings.chosen.value.effortLevel)
        assertNull(settings.chosen.value.thinkingMode)
    }

    @Test
    fun `choosing unchanged again takes a pending effort or thinking mode back`() {
        val settings = TurnSettings()
        settings.chooseEffort("max")
        settings.chooseThinking("enabled")

        settings.chooseEffort(null)
        settings.chooseThinking(null)

        assertNull(settings.options())
    }

    @Test
    fun `once a prompt is sent the changes stop riding along but the sheet still shows them`() {
        val settings = TurnSettings()
        settings.chooseModel("claude-code:opus", sessionModel = "claude-code:sonnet")
        settings.chooseEffort("max")

        settings.markSent(settings.options())

        assertNull(settings.options())
        assertEquals("claude-code:opus", settings.chosen.value.modelId)
        assertEquals("max", settings.chosen.value.effortLevel)
    }

    @Test
    fun `a change made while a prompt was being sent still rides with the next one`() {
        val settings = TurnSettings()
        settings.chooseEffort("max")
        val sending = settings.options()

        settings.chooseEffort("low")
        settings.markSent(sending)

        assertEquals(RemoteTurnOptions(effortLevel = "low"), settings.options())
    }

    @Test
    fun `only models of the session's own provider are offered`() {
        assertEquals(listOf("claude-code:opus", "claude-code:sonnet"), sameProviderModels(models, "claude-code").map { it.id })
        assertEquals(listOf("openai-codex:gpt-5.5"), sameProviderModels(models, "openai-codex").map { it.id })
        assertEquals(emptyList<SyncedAvailableModel>(), sameProviderModels(models, null))
    }

    @Test
    fun `a session row without a provider takes it from the model id`() {
        assertEquals("claude-code", sessionProvider(null, "claude-code:opus"))
        assertEquals("openai-codex", sessionProvider("", "openai-codex:gpt-5.5"))
        assertEquals("claude-code", sessionProvider("claude-code", "openai:gpt-4o"))
        assertEquals("claude-code", sessionProvider("unknown", "claude-code:sonnet"))
        assertNull(sessionProvider("unknown", null))
        assertNull(sessionProvider(null, null))
        assertNull(sessionProvider(null, "opus"))
    }

    @Test
    fun `effort and thinking are offered for agent providers and when the provider is unknown, not for chat providers`() {
        assertEquals(true, offersEffortAndThinking("claude-code"))
        assertEquals(true, offersEffortAndThinking("claude-code-cli"))
        assertEquals(true, offersEffortAndThinking("openai-codex"))
        assertEquals(true, offersEffortAndThinking(null))
        assertEquals(false, offersEffortAndThinking("openai"))
        assertEquals(false, offersEffortAndThinking("claude"))
        assertEquals(false, offersEffortAndThinking("lmstudio"))
    }
}
