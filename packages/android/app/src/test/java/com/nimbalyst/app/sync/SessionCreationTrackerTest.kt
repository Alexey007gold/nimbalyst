package com.nimbalyst.app.sync

import com.nimbalyst.app.data.SessionEntity
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SessionCreationTrackerTest {
    private fun kotlinx.coroutines.test.TestScope.tracker(timeoutMs: Long) = SessionCreationTracker(
        scope = backgroundScope,
        observeSession = { MutableStateFlow<SessionEntity?>(null) },
        lookup = {},
        onReady = { _, _ -> },
        timeoutMs = timeoutMs,
    )

    @Test
    fun `a registered create remembers the host it targets until it finishes`() = runTest {
        val tracker = tracker(1_000)
        tracker.register("r1", "mac")
        tracker.register("r2")

        assertEquals("mac", tracker.host("r1"))
        assertNull(tracker.host("r2"))
        assertNull(tracker.host("unknown"))

        tracker.fail("r1", "boom")
        assertNull(tracker.host("r1"))
    }

    @Test
    fun `extending a pending create moves its timeout to the new deadline`() = runTest {
        val tracker = tracker(1_000)
        tracker.register("r1", "mac")

        advanceTimeBy(900)
        tracker.extend("r1", 5_000)
        advanceTimeBy(2_000)
        assertTrue("r1" in tracker.pendingIds.value)

        advanceTimeBy(3_100)
        assertTrue("r1" !in tracker.pendingIds.value)
        assertTrue(tracker.await("r1") is SessionCreationOutcome.Failed)
    }

    @Test
    fun `extending a create that is not pending changes nothing`() = runTest {
        val tracker = tracker(1_000)
        tracker.extend("never-registered", 5_000)
        assertTrue(tracker.pendingIds.value.isEmpty())
    }
}
