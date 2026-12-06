package com.nimbalyst.app.ui.hostprojects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.nimbalyst.app.NimbalystApplication
import com.nimbalyst.app.R
import com.nimbalyst.app.sync.HOST_DIRECTORY_ENTRY_CAP
import com.nimbalyst.app.ui.navigation.WorkspaceNavigation
import com.nimbalyst.app.ui.sessionlist.CreateKind
import com.nimbalyst.app.ui.sessionlist.CreationChoice
import com.nimbalyst.app.ui.sessionlist.CreationPreferences
import com.nimbalyst.app.ui.sessionlist.LastUsedModel
import com.nimbalyst.app.ui.sessionlist.ModelPickerDialog
import com.nimbalyst.app.ui.sessionlist.SessionListActions
import com.nimbalyst.app.ui.sessionlist.resolveModel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FolderPickerFlow(
    hostDeviceId: String,
    navigation: WorkspaceNavigation,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val app = context.applicationContext as NimbalystApplication
    val scope = rememberCoroutineScope()
    val model = remember(hostDeviceId) {
        FolderPickerModel(scope) { path, hidden -> app.syncManager.hostControl.catalog.hostDirectory(hostDeviceId, path, hidden) }
    }
    val state by model.state.collectAsState()
    LaunchedEffect(model) { model.open(null) }

    val availableModels by app.syncManager.availableModels.collectAsState()
    val desktopDefaultModel by app.syncManager.desktopDefaultModel.collectAsState()
    val lastUsedModel = remember { LastUsedModel(context) }
    val creationPreferences = remember { CreationPreferences(context) }
    var pendingFolder by rememberSaveable { mutableStateOf<String?>(null) }
    val failureFallback = stringResource(R.string.session_create_failed_fallback)

    fun start(folder: String, choice: CreationChoice?) {
        choice?.let {
            lastUsedModel.set(it.modelId)
            creationPreferences.remember(it.effortLevel, it.thinkingMode)
        }
        SessionListActions(app, navigation, folder, hostDeviceId, failureFallback).create(
            CreateKind.SESSION,
            choice?.modelId,
            effortLevel = choice?.effortLevel,
            thinkingMode = choice?.thinkingMode,
        )
        pendingFolder = null
        onClose()
    }

    BackHandler { if (state.path != null) model.up() else onClose() }

    Column(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        TopAppBar(
            title = { Text(stringResource(R.string.folder_picker_title), maxLines = 1, overflow = TextOverflow.Ellipsis) },
            navigationIcon = {
                IconButton(onClick = onClose) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.folder_picker_close))
                }
            }
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
        ) {
            Text(
                text = state.path ?: stringResource(R.string.folder_picker_roots),
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(stringResource(R.string.folder_picker_hidden), style = MaterialTheme.typography.labelMedium)
            Switch(
                checked = state.includeHidden,
                onCheckedChange = { model.toggleHidden() },
                modifier = Modifier.padding(start = 8.dp)
            )
        }
        state.failure?.let { failure ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
            ) {
                Text(failure, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = model::retry) { Text(stringResource(R.string.folder_picker_retry)) }
            }
        }
        state.warning?.let { warning ->
            Text(warning, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp))
        }
        if (state.truncated) {
            Text(
                stringResource(R.string.folder_picker_truncated, HOST_DIRECTORY_ENTRY_CAP),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp)
            )
        }
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            if (state.loading && state.entries.isEmpty() && state.roots.isEmpty()) {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center).size(24.dp), strokeWidth = 2.dp)
            } else {
                LazyColumn(modifier = Modifier.fillMaxSize()) {
                    if (state.path != null) {
                        item(key = "up") {
                            FolderRow(stringResource(R.string.folder_picker_up), onClick = model::up)
                        }
                    }
                    if (state.path == null) {
                        items(state.roots, key = { "root:$it" }) { root -> FolderRow(root, onClick = { model.open(root) }) }
                        if (state.roots.isEmpty() && !state.loading && state.failure == null) {
                            item(key = "no-roots") {
                                Text(
                                    stringResource(R.string.folder_picker_empty),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(16.dp)
                                )
                            }
                        }
                    } else {
                        items(state.entries, key = { "dir:${it.path}" }) { entry -> FolderRow(entry.name, onClick = { model.open(entry.path) }) }
                        if (state.entries.isEmpty() && !state.loading) {
                            item(key = "empty") {
                                Text(
                                    stringResource(R.string.folder_picker_empty),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(16.dp)
                                )
                            }
                        }
                    }
                }
            }
        }
        Button(
            onClick = {
                val folder = model.chosenPath() ?: return@Button
                if (availableModels.isEmpty()) start(folder, null) else pendingFolder = folder
            },
            enabled = state.path != null && !state.loading,
            modifier = Modifier.fillMaxWidth().padding(16.dp)
        ) {
            Icon(Icons.Outlined.FolderOpen, contentDescription = null, modifier = Modifier.size(18.dp))
            Text(stringResource(R.string.folder_picker_use), modifier = Modifier.padding(start = 8.dp))
        }
    }

    pendingFolder?.let { folder ->
        ModelPickerDialog(
            title = stringResource(R.string.session_list_new_session),
            models = availableModels,
            initialModelId = resolveModel(availableModels, lastUsedModel.get(), desktopDefaultModel),
            initialEffortLevel = creationPreferences.effortLevel(),
            initialThinkingMode = creationPreferences.thinkingMode(),
            onCreate = { choice -> start(folder, choice) },
            onDismiss = { pendingFolder = null }
        )
    }
}

@Composable
private fun FolderRow(name: String, onClick: () -> Unit) {
    Column(modifier = Modifier.fillMaxWidth().clickable(onClick = onClick)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
        ) {
            Icon(Icons.Outlined.Folder, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        HorizontalDivider(modifier = Modifier.padding(start = 52.dp), thickness = 0.5.dp)
    }
}
