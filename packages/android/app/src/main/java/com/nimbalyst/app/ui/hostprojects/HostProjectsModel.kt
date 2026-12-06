package com.nimbalyst.app.ui.hostprojects

import com.nimbalyst.app.data.ProjectEntity
import com.nimbalyst.app.data.SessionEntity
import com.nimbalyst.app.sync.HostProject
import com.nimbalyst.app.sync.hostPathKey
import com.nimbalyst.app.sync.hostPathName
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class HostProjectItem(
    val path: String,
    val name: String,
    val isOpen: Boolean,
    val lastActivityAt: Long?,
    val fromHost: Boolean,
)

data class HostLocalCatalog(
    val sessions: List<SessionEntity>,
    val projectNames: Map<String, String>,
)

data class HostProjectsState(
    val host: String? = null,
    val loading: Boolean = false,
    val items: List<HostProjectItem> = emptyList(),
    val failure: String? = null,
    val unattributedProjectIds: List<String> = emptyList(),
)

class HostProjectsModel(
    private val scope: CoroutineScope,
    private val fetch: suspend (host: String) -> Result<List<HostProject>>,
    private val local: suspend () -> HostLocalCatalog,
) {
    private val _state = MutableStateFlow(HostProjectsState())
    val state: StateFlow<HostProjectsState> = _state.asStateFlow()

    private val cache = mutableMapOf<String, List<HostProjectItem>>()
    private var job: Job? = null
    private var currentHost: String? = null

    fun load(host: String?) {
        job?.cancel()
        currentHost = host
        if (host == null) {
            _state.value = HostProjectsState()
            return
        }
        _state.value = HostProjectsState(host = host, loading = true, items = cache[host].orEmpty())
        job = scope.launch {
            val catalog = local()
            val result = fetch(host)
            if (currentHost != host) return@launch
            val fresh = result.getOrNull()?.map { it.toItem() }?.sortedWith(newestFirst)?.also { cache[host] = it }
            _state.value = HostProjectsState(
                host = host,
                items = fresh ?: cache[host] ?: derive(host, catalog),
                failure = result.exceptionOrNull()?.message,
                unattributedProjectIds = catalog.sessions.filter { it.hostDeviceId == null }.map { it.projectId }.distinct(),
            )
        }
    }

    private fun HostProject.toItem() = HostProjectItem(path, name, isOpen, lastActivityAt, fromHost = true)

    private fun derive(host: String, catalog: HostLocalCatalog): List<HostProjectItem> =
        catalog.sessions.filter { it.hostDeviceId == host }
            .groupBy { it.projectId }
            .map { (projectId, rows) ->
                HostProjectItem(
                    path = projectId,
                    name = catalog.projectNames[projectId] ?: hostPathName(projectId),
                    isOpen = false,
                    lastActivityAt = rows.maxOf { it.updatedAt },
                    fromHost = false,
                )
            }
            .sortedWith(newestFirst)

    private companion object {
        val newestFirst: Comparator<HostProjectItem> = compareByDescending<HostProjectItem> { it.lastActivityAt != null }
            .thenByDescending { it.lastActivityAt }
    }
}

private fun matching(host: String, item: HostProjectItem, sessions: List<SessionEntity>): List<SessionEntity> {
    val key = hostPathKey(item.path)
    return sessions.filter { it.hostDeviceId == host && hostPathKey(it.projectId) == key }
}

fun projectIdFor(host: String, item: HostProjectItem, sessions: List<SessionEntity>): String =
    matching(host, item, sessions).maxByOrNull { it.updatedAt }?.projectId ?: item.path

fun hostProjectRows(host: String, items: List<HostProjectItem>, sessions: List<SessionEntity>): List<ProjectEntity> =
    items.map { item ->
        val rows = matching(host, item, sessions)
        val live = rows.filterNot { it.isArchived }
        ProjectEntity(
            id = rows.maxByOrNull { it.updatedAt }?.projectId ?: item.path,
            name = item.name,
            sessionCount = live.size,
            lastUpdatedAt = (live.map { it.updatedAt } + listOfNotNull(item.lastActivityAt)).maxOrNull(),
        )
    }
