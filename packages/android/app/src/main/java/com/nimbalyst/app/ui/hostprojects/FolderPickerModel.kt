package com.nimbalyst.app.ui.hostprojects

import com.nimbalyst.app.sync.HostDirectoryEntry
import com.nimbalyst.app.sync.HostDirectoryResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class FolderPickerState(
    val loading: Boolean = false,
    val path: String? = null,
    val parent: String? = null,
    val roots: List<String> = emptyList(),
    val entries: List<HostDirectoryEntry> = emptyList(),
    val truncated: Boolean = false,
    val includeHidden: Boolean = false,
    val warning: String? = null,
    val failure: String? = null,
)

class FolderPickerModel(
    private val scope: CoroutineScope,
    private val list: suspend (path: String?, includeHidden: Boolean) -> Result<HostDirectoryResult>,
) {
    private val _state = MutableStateFlow(FolderPickerState())
    val state: StateFlow<FolderPickerState> = _state.asStateFlow()

    private var job: Job? = null
    private var requestedPath: String? = null
    private var requestedHidden = false

    fun open(path: String?) = request(path, _state.value.includeHidden)

    fun up() {
        val current = _state.value
        if (current.path == null) return
        request(current.parent, current.includeHidden)
    }

    fun toggleHidden() = request(_state.value.path, !_state.value.includeHidden)

    fun retry() = request(requestedPath, requestedHidden)

    fun chosenPath(): String? = _state.value.path?.takeIf { !_state.value.loading }

    private fun request(path: String?, includeHidden: Boolean) {
        job?.cancel()
        requestedPath = path
        requestedHidden = includeHidden
        _state.update { it.copy(loading = true, failure = null, warning = null) }
        job = scope.launch {
            list(path, includeHidden).fold(
                onSuccess = { result ->
                    _state.value = FolderPickerState(
                        path = result.path,
                        parent = result.parent,
                        roots = result.roots,
                        entries = result.entries,
                        truncated = result.truncated,
                        includeHidden = includeHidden,
                        warning = result.error?.takeIf { it.isNotEmpty() },
                    )
                },
                onFailure = { error ->
                    _state.update { it.copy(loading = false, failure = error.message ?: "The folders could not be read.") }
                },
            )
        }
    }
}
