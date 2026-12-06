package com.nimbalyst.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.nimbalyst.app.NimbalystApplication
import com.nimbalyst.app.R
import com.nimbalyst.app.data.ProjectEntity
import com.nimbalyst.app.sync.ExecutionHosts
import com.nimbalyst.app.ui.hostprojects.FolderPickerFlow
import com.nimbalyst.app.ui.hostprojects.HostProjectsState
import com.nimbalyst.app.ui.navigation.WorkspaceNavigation
import com.nimbalyst.app.ui.hostprojects.hostProjectRows
import com.nimbalyst.app.ui.hostprojects.otherProjectRows
import com.nimbalyst.app.ui.theme.NimbalystColors
import com.nimbalyst.app.utils.RelativeTimestamp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectListScreen(
    onOpenProject: (ProjectEntity) -> Unit,
    onOpenSettings: () -> Unit,
    hostDeviceId: String? = null,
    navigation: WorkspaceNavigation = viewModel(),
    toolbarActions: @Composable RowScope.() -> Unit = {},
) {
    val app = LocalContext.current.applicationContext as NimbalystApplication
    val allProjects by app.repository.observeProjects().collectAsState(initial = emptyList())
    val activeSessions by app.repository.observeActiveSessions().collectAsState(initial = emptyList())
    val connectedDevices by app.syncManager.connectedDevices.collectAsState()
    val loadedHostState by app.hostProjects.state.collectAsState()
    val hostState = loadedHostState.takeIf { it.host == hostDeviceId } ?: HostProjectsState(loading = hostDeviceId != null)
    var isRefreshing by remember { mutableStateOf(false) }
    val coroutineScope = rememberCoroutineScope()

    val hostOnline = hostDeviceId != null &&
        connectedDevices.any { it.deviceId == hostDeviceId && ExecutionHosts.isHost(it) && ExecutionHosts.isOnline(it) }
    LaunchedEffect(hostDeviceId, hostOnline) { app.hostProjects.load(hostDeviceId) }
    var showFolderPicker by rememberSaveable { mutableStateOf(false) }
    if (showFolderPicker && hostDeviceId != null) {
        FolderPickerFlow(hostDeviceId = hostDeviceId, navigation = navigation, onClose = { showFolderPicker = false })
        return
    }

    val hostRows = remember(hostDeviceId, hostState.items, activeSessions) {
        hostDeviceId?.let { hostProjectRows(it, hostState.items, activeSessions) }.orEmpty()
    }
    val projects = remember(hostDeviceId, hostRows, allProjects) {
        if (hostDeviceId == null) allProjects else hostRows.map { it.project }
    }
    val openProjectIds = remember(hostRows) { hostRows.filter { it.isOpen }.map { it.project.id }.toSet() }
    val otherProjects = remember(hostDeviceId, projects, allProjects, activeSessions) {
        if (hostDeviceId == null) emptyList() else otherProjectRows(hostDeviceId, allProjects, projects, activeSessions)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        CenterAlignedTopAppBar(
            title = {
                Text(
                    text = stringResource(R.string.app_name),
                    style = MaterialTheme.typography.titleMedium
                )
            },
            navigationIcon = {
                IconButton(onClick = onOpenSettings) {
                    Icon(Icons.Outlined.Settings, contentDescription = stringResource(R.string.settings))
                }
            },
            actions = {
                if (hostDeviceId != null) {
                    IconButton(onClick = { showFolderPicker = true }, enabled = hostOnline) {
                        Icon(Icons.Outlined.FolderOpen, contentDescription = stringResource(R.string.folder_picker_browse))
                    }
                }
                toolbarActions()
            },
            colors = TopAppBarDefaults.centerAlignedTopAppBarColors(
                containerColor = MaterialTheme.colorScheme.background.copy(alpha = 0.94f),
                navigationIconContentColor = NimbalystColors.primary
            )
        )

        PullToRefreshBox(
            isRefreshing = isRefreshing,
            onRefresh = {
                isRefreshing = true
                app.syncManager.requestFullSync()
                hostDeviceId?.let { app.hostProjects.load(it) }
                coroutineScope.launch {
                    delay(1000)
                    isRefreshing = false
                }
            },
            modifier = Modifier.fillMaxSize()
        ) {
            if (projects.isEmpty() && otherProjects.isEmpty()) {
                if (hostState.loading) {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
                    }
                } else {
                    ProjectsEmptyState(failure = hostState.failure)
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp)
                ) {
                    item(key = "branding") { BrandingHeader() }
                    hostState.failure?.let { failure ->
                        item(key = "host-failure") {
                            Text(
                                text = failure,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.error,
                                modifier = Modifier.padding(start = 4.dp, bottom = 12.dp)
                            )
                        }
                    }
                    itemsIndexed(projects, key = { _, project -> "host:${project.id}" }) { index, project ->
                        ProjectRow(
                            project = project,
                            isFirst = index == 0,
                            isLast = index == projects.lastIndex,
                            isOpen = project.id in openProjectIds,
                            onClick = { onOpenProject(project) }
                        )
                    }
                    if (otherProjects.isNotEmpty()) {
                        item(key = "other-header") {
                            Text(
                                text = stringResource(R.string.projects_other_or_older),
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(start = 4.dp, top = 16.dp, bottom = 8.dp)
                            )
                        }
                        itemsIndexed(otherProjects, key = { _, project -> "other:${project.id}" }) { index, project ->
                            ProjectRow(
                                project = project,
                                isFirst = index == 0,
                                isLast = index == otherProjects.lastIndex,
                                onClick = { onOpenProject(project) }
                            )
                        }
                    }
                }
            }
        }
    }
}

/** App icon + "Nimbalyst" + "PROJECTS", matching the iOS list section header. */
@Composable
private fun BrandingHeader() {
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.padding(start = 4.dp, top = 8.dp, bottom = 12.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Image(
                painter = painterResource(R.mipmap.ic_launcher_foreground),
                contentDescription = null,
                modifier = Modifier
                    .size(36.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(colorResource(R.color.ic_launcher_background))
            )
            Text(
                text = stringResource(R.string.app_name),
                style = MaterialTheme.typography.headlineMedium
            )
        }
        Text(
            text = stringResource(R.string.projects_header).uppercase(),
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}

/** One row of an inset-grouped list: rounded on the outer corners, divided inside. */
@Composable
private fun ProjectRow(
    project: ProjectEntity,
    isFirst: Boolean,
    isLast: Boolean,
    onClick: () -> Unit,
    isOpen: Boolean = false,
) {
    val corner = 10.dp
    val shape = RoundedCornerShape(
        topStart = if (isFirst) corner else 0.dp,
        topEnd = if (isFirst) corner else 0.dp,
        bottomStart = if (isLast) corner else 0.dp,
        bottomEnd = if (isLast) corner else 0.dp
    )
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .clickable(onClick = onClick)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Text(
                    text = project.name,
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurface
                )
                if (isOpen) {
                    Text(
                        text = stringResource(R.string.projects_open_on_computer),
                        style = MaterialTheme.typography.labelMedium,
                        color = NimbalystColors.primary
                    )
                }
                if (project.sessionCount > 0) {
                    Text(
                        text = pluralStringResource(
                            R.plurals.project_session_count,
                            project.sessionCount,
                            project.sessionCount
                        ),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
            project.lastUpdatedAt?.let { ts ->
                Text(
                    text = RelativeTimestamp.format(ts),
                    style = MaterialTheme.typography.labelSmall,
                    color = NimbalystColors.textFaint
                )
            }
        }
        if (!isLast) {
            HorizontalDivider(
                modifier = Modifier.padding(start = 16.dp),
                color = NimbalystColors.border.copy(alpha = 0.6f),
                thickness = 0.5.dp
            )
        }
    }
}

@Composable
private fun ProjectsEmptyState(failure: String? = null) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                imageVector = Icons.Outlined.Folder,
                contentDescription = null,
                modifier = Modifier.size(48.dp),
                tint = NimbalystColors.textFaint
            )
            Text(
                text = stringResource(R.string.projects_empty_title),
                style = MaterialTheme.typography.headlineSmall
            )
            Text(
                text = failure ?: stringResource(R.string.projects_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )
        }
    }
}
