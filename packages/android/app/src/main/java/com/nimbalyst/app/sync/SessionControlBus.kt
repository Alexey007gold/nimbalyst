package com.nimbalyst.app.sync

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

internal class SessionControlBus {
    private val flow = MutableSharedFlow<SessionControlPayload>(extraBufferCapacity = 32)

    val messages: SharedFlow<SessionControlPayload> = flow.asSharedFlow()

    fun publish(message: SessionControlPayload) {
        flow.tryEmit(message)
    }
}
