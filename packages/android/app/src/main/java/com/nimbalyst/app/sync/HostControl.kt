package com.nimbalyst.app.sync

import com.nimbalyst.app.crypto.CryptoManager
import com.nimbalyst.app.data.NimbalystRepository
import kotlinx.coroutines.CoroutineScope

internal class HostControl(
    scope: CoroutineScope,
    repository: NimbalystRepository,
    commands: SessionCommands,
    creations: SessionCreationTracker,
    crypto: () -> CryptoManager?,
    deviceId: () -> String,
    devices: () -> List<DeviceInfo>,
) {
    val bus = SessionControlBus()

    val catalog = HostCatalogClient(
        bus, crypto, deviceId, devices, repository::latestSessionIdForHost, commands::sendAddressed,
    )

    val trust = WorkspaceTrustController(
        scope, bus, creations.completions, crypto, deviceId,
        creations::host, creations::extend, repository::latestSessionIdForHost, commands::sendAddressed,
    )
}
