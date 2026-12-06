package com.nimbalyst.app.sync

const val HOST_DIRECTORY_ENTRY_CAP = 500

val WORKSPACE_TRUST_CHOICES = listOf("agent-verified", "allow-everything", "allow-edits-only", "ask-every-time")

data class HostProjectsRequestPayload(
    val requestId: String,
)

data class HostProject(
    val path: String,
    val name: String,
    val isOpen: Boolean,
    val lastActivityAt: Long? = null,
)

data class HostProjectsResult(
    val requestId: String,
    val projects: List<HostProject> = emptyList(),
    val error: String? = null,
)

data class HostDirectoryRequestPayload(
    val requestId: String,
    val path: String? = null,
    val includeHidden: Boolean? = null,
)

data class HostDirectoryEntry(
    val name: String,
    val path: String,
)

data class HostDirectoryResult(
    val requestId: String,
    val path: String? = null,
    val parent: String? = null,
    val roots: List<String> = emptyList(),
    val entries: List<HostDirectoryEntry> = emptyList(),
    val truncated: Boolean = false,
    val error: String? = null,
)

data class WorkspaceTrustRequestPayload(
    val requestId: String,
    val workspacePath: String,
    val workspaceName: String,
)

data class WorkspaceTrustResponsePayload(
    val requestId: String,
    val decision: String,
    val choice: String? = null,
)

data class WorkspaceTrustAckPayload(
    val requestId: String,
)
