package com.nimbalyst.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.nimbalyst.app.R
import com.nimbalyst.app.sync.WORKSPACE_TRUST_CHOICES
import com.nimbalyst.app.sync.WorkspaceTrustPrompt
import kotlinx.coroutines.launch

@Composable
internal fun WorkspaceTrustDialog(prompt: WorkspaceTrustPrompt, onAnswer: suspend (choice: String?) -> Result<Unit>) {
    var choice by rememberSaveable(prompt.requestId) { mutableStateOf("ask-every-time") }
    var failure by remember(prompt.requestId) { mutableStateOf<String?>(null) }
    var busy by remember(prompt.requestId) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun answer(selected: String?) {
        busy = true
        failure = null
        scope.launch {
            onAnswer(selected).onFailure { failure = it.message }
            busy = false
        }
    }

    AlertDialog(
        onDismissRequest = {},
        title = { Text(stringResource(R.string.trust_title, prompt.workspaceName)) },
        text = {
            Column {
                Text(prompt.workspacePath, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(
                    stringResource(R.string.trust_message),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(vertical = 8.dp)
                )
                WORKSPACE_TRUST_CHOICES.forEach { option ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth().clickable(enabled = !busy) { choice = option }
                    ) {
                        RadioButton(selected = choice == option, onClick = { choice = option }, enabled = !busy)
                        Column(modifier = Modifier.padding(vertical = 6.dp)) {
                            Text(stringResource(trustChoiceLabel(option)), style = MaterialTheme.typography.bodyLarge)
                            Text(
                                stringResource(trustChoiceDescription(option)),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
                failure?.let {
                    Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 8.dp))
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { answer(choice) }, enabled = !busy) { Text(stringResource(R.string.trust_confirm)) }
        },
        dismissButton = {
            TextButton(onClick = { answer(null) }, enabled = !busy) { Text(stringResource(R.string.trust_decline)) }
        }
    )
}

private fun trustChoiceLabel(choice: String): Int = when (choice) {
    "agent-verified" -> R.string.trust_choice_agent_verified
    "allow-everything" -> R.string.trust_choice_allow_everything
    "allow-edits-only" -> R.string.trust_choice_allow_edits_only
    else -> R.string.trust_choice_ask_every_time
}

private fun trustChoiceDescription(choice: String): Int = when (choice) {
    "agent-verified" -> R.string.trust_choice_agent_verified_description
    "allow-everything" -> R.string.trust_choice_allow_everything_description
    "allow-edits-only" -> R.string.trust_choice_allow_edits_only_description
    else -> R.string.trust_choice_ask_every_time_description
}
