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
)

data class HostProjectRow(val project: ProjectEntity, val isOpen: Boolean)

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
            if (currentHost != host) return@launch
            _state.value = HostProjectsState(host = host, loading = true, items = cache[host] ?: derive(host, catalog))
            val result = fetch(host)
            if (currentHost != host) return@launch
            val fresh = result.getOrNull()?.map { it.toItem() }?.let { listed -> merge(listed, derive(host, catalog)) }?.also { cache[host] = it }
            _state.value = HostProjectsState(
                host = host,
                items = fresh ?: cache[host] ?: derive(host, catalog),
                failure = result.exceptionOrNull()?.message,
            )
        }
    }

    private fun HostProject.toItem() = HostProjectItem(path, name, isOpen, lastActivityAt, fromHost = true)

    private fun merge(listed: List<HostProjectItem>, derived: List<HostProjectItem>): List<HostProjectItem> {
        val listedKeys = listed.map { hostPathKey(it.path) }.toSet()
        return (listed + derived.filter { hostPathKey(it.path) !in listedKeys }).sortedWith(newestFirst)
    }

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

fun hostProjectRows(host: String, items: List<HostProjectItem>, sessions: List<SessionEntity>): List<HostProjectRow> =
    items.groupBy { hostPathKey(it.path) }.values.map { spellings ->
        val first = spellings.first()
        val rows = matching(host, first, sessions)
        val live = rows.filterNot { it.isArchived }
        HostProjectRow(
            project = ProjectEntity(
                id = rows.maxByOrNull { it.updatedAt }?.projectId ?: first.path,
                name = first.name,
                sessionCount = live.size,
                lastUpdatedAt = (live.map { it.updatedAt } + spellings.mapNotNull { it.lastActivityAt }).maxOrNull(),
            ),
            isOpen = spellings.any { it.isOpen },
        )
    }

fun otherProjectRows(
    host: String,
    projects: List<ProjectEntity>,
    claimed: List<ProjectEntity>,
    sessions: List<SessionEntity>,
): List<ProjectEntity> {
    val claimedKeys = claimed.map { hostPathKey(it.id) }.toSet()
    return projects.filter { project ->
        val key = hostPathKey(project.id)
        val users = sessions.filter { hostPathKey(it.projectId) == key }
        key !in claimedKeys && (users.isEmpty() || users.any { it.hostDeviceId == null || it.hostDeviceId == host })
    }
}

fun projectSessions(projectId: String, sessions: List<SessionEntity>): List<SessionEntity> {
    val key = hostPathKey(projectId)
    return sessions.filter { hostPathKey(it.projectId) == key }
}
