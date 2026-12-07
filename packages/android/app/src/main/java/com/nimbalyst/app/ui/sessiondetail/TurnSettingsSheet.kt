package com.nimbalyst.app.ui.sessiondetail

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.nimbalyst.app.R
import com.nimbalyst.app.sync.SyncedAvailableModel
import com.nimbalyst.app.ui.components.ModelLabel
import com.nimbalyst.app.ui.sessionlist.EffortAndThinkingControls
import com.nimbalyst.app.ui.sessionlist.effortLabel
import com.nimbalyst.app.ui.theme.NimbalystColors

@Composable
internal fun turnSettingsLabel(provider: String?, sessionModel: String?, chosen: TurnSettings.Choice): String {
    val model = ModelLabel.shortLabel(provider, chosen.modelId ?: sessionModel) ?: stringResource(R.string.turn_settings_title)
    val effort = chosen.effortLevel?.let { stringResource(effortLabel(it)) }
    val thinking = chosen.thinkingMode?.let {
        stringResource(if (it == "enabled") R.string.turn_settings_thinking_on else R.string.turn_settings_thinking_off)
    }
    return listOfNotNull(model, effort, thinking).joinToString(" · ")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TurnSettingsSheet(
    models: List<SyncedAvailableModel>,
    sessionModel: String?,
    chosen: TurnSettings.Choice,
    showEffortAndThinking: Boolean,
    onModel: (String) -> Unit,
    onEffort: (String?) -> Unit,
    onThinking: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(modifier = Modifier.navigationBarsPadding().padding(horizontal = 16.dp)) {
            Text(stringResource(R.string.turn_settings_title), style = MaterialTheme.typography.titleMedium)
            Text(
                stringResource(R.string.turn_settings_hint),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 2.dp, bottom = 8.dp)
            )
            if (models.isEmpty() && !showEffortAndThinking) {
                Text(
                    stringResource(R.string.turn_settings_nothing),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 12.dp)
                )
            }
            if (models.isNotEmpty()) {
                Text(
                    stringResource(R.string.turn_settings_model),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 4.dp)
                )
                LazyColumn(modifier = Modifier.heightIn(max = 240.dp)) {
                    items(models, key = { it.id }) { model ->
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.fillMaxWidth().clickable { onModel(model.id) }.padding(vertical = 10.dp)
                        ) {
                            Text(model.name, modifier = Modifier.weight(1f))
                            if (model.id == (chosen.modelId ?: sessionModel)) {
                                Icon(Icons.Default.Check, contentDescription = null, tint = NimbalystColors.primary, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
            if (showEffortAndThinking) {
                EffortAndThinkingControls(
                    effortLevel = chosen.effortLevel,
                    thinkingMode = chosen.thinkingMode,
                    onEffortChange = onEffort,
                    onThinkingChange = onThinking,
                    defaultLabel = R.string.turn_settings_unchanged,
                )
            }
            TextButton(onClick = onDismiss, modifier = Modifier.padding(vertical = 8.dp)) {
                Text(stringResource(R.string.turn_settings_done))
            }
        }
    }
}
