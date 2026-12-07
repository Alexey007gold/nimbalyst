package com.nimbalyst.app.ui.sessiondetail

import com.nimbalyst.app.sync.RemoteTurnOptions
import com.nimbalyst.app.sync.SyncedAvailableModel
import com.nimbalyst.app.ui.sessionlist.CreationDefaults
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

internal class TurnSettings {
    data class Choice(val modelId: String? = null, val effortLevel: String? = null, val thinkingMode: String? = null)

    private val _chosen = MutableStateFlow(Choice())
    val chosen: StateFlow<Choice> = _chosen.asStateFlow()

    private var pending = Choice()

    fun chooseModel(modelId: String, sessionModel: String?) {
        _chosen.update { it.copy(modelId = modelId) }
        pending = pending.copy(modelId = modelId.takeIf { it != sessionModel })
    }

    fun chooseEffort(level: String?) {
        if (level != null && level !in CreationDefaults.effortLevels) return
        _chosen.update { it.copy(effortLevel = level) }
        pending = pending.copy(effortLevel = level)
    }

    fun chooseThinking(mode: String?) {
        if (mode != null && mode !in CreationDefaults.thinkingModes) return
        _chosen.update { it.copy(thinkingMode = mode) }
        pending = pending.copy(thinkingMode = mode)
    }

    fun options(): RemoteTurnOptions? =
        if (pending == Choice()) null else RemoteTurnOptions(
            model = pending.modelId,
            effortLevel = pending.effortLevel,
            thinkingMode = pending.thinkingMode,
        )

    fun markSent(sent: RemoteTurnOptions?) {
        if (sent == null) return
        pending = Choice(
            modelId = pending.modelId.takeUnless { it == sent.model },
            effortLevel = pending.effortLevel.takeUnless { it == sent.effortLevel },
            thinkingMode = pending.thinkingMode.takeUnless { it == sent.thinkingMode },
        )
    }
}

private val chatProviders = setOf("openai", "claude", "lmstudio", "lm-studio")

internal fun sessionProvider(provider: String?, model: String?): String? =
    provider?.takeIf { it.isNotBlank() && it != "unknown" }
        ?: model?.substringBefore(':', "")?.takeIf { it.isNotBlank() && model.contains(':') }

internal fun offersEffortAndThinking(provider: String?): Boolean = provider?.lowercase() !in chatProviders

internal fun sameProviderModels(models: List<SyncedAvailableModel>, provider: String?): List<SyncedAvailableModel> =
    if (provider == null) emptyList() else models.filter { it.provider == provider }
