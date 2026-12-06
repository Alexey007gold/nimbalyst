package com.nimbalyst.app.ui.hostprojects

import com.nimbalyst.app.sync.HostDirectoryEntry
import com.nimbalyst.app.sync.HostDirectoryResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class FolderPickerModelTest {
    private val roots = listOf("C:\\", "D:\\")

    private fun listing(
        path: String?,
        parent: String? = null,
        vararg names: String,
        truncated: Boolean = false,
        error: String? = null,
    ) = HostDirectoryResult(
        requestId = "r",
        path = path,
        parent = parent,
        roots = roots,
        entries = names.map { HostDirectoryEntry(it, "${path.orEmpty().trimEnd('\\')}\\$it") },
        truncated = truncated,
        error = error,
    )

    private class Fixture(scope: TestScope, var answer: suspend (String?, Boolean) -> Result<HostDirectoryResult>) {
        val calls = mutableListOf<Pair<String?, Boolean>>()
        val model = FolderPickerModel(scope) { path, hidden -> calls += path to hidden; answer(path, hidden) }
    }

    private fun TestScope.fixture(answer: suspend (String?, Boolean) -> Result<HostDirectoryResult>) = Fixture(this, answer)

    @Test
    fun `opening with no path asks for the roots and shows them with nothing to choose`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { _, _ -> Result.success(listing(null)) }
        f.model.open(null)

        assertEquals(listOf<Pair<String?, Boolean>>(null to false), f.calls)
        assertEquals(roots, f.model.state.value.roots)
        assertNull(f.model.chosenPath())
        assertFalse(f.model.state.value.loading)
    }

    @Test
    fun `opening a folder lists its directories and makes it the chosen folder`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { path, _ -> Result.success(listing(path, "C:\\Users", "app", "notes")) }
        f.model.open("C:\\Users\\me")

        assertEquals(listOf("app", "notes"), f.model.state.value.entries.map { it.name })
        assertEquals("C:\\Users\\me", f.model.chosenPath())
        assertEquals("C:\\Users", f.model.state.value.parent)
    }

    @Test
    fun `up goes to the parent, and from a root folder to the roots`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { path, _ ->
            Result.success(if (path == "C:\\Users\\me") listing(path, "C:\\Users") else listing(path, null))
        }
        f.model.open("C:\\Users\\me")
        f.model.up()
        f.model.up()
        f.model.up()

        assertEquals(listOf<Pair<String?, Boolean>>("C:\\Users\\me" to false, "C:\\Users" to false, null to false), f.calls.take(3))
        assertEquals(3, f.calls.size)
    }

    @Test
    fun `toggling hidden folders asks again for the same path`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { path, _ -> Result.success(listing(path, null, "a")) }
        f.model.open("C:\\Users\\me")
        f.model.toggleHidden()
        f.model.toggleHidden()

        assertEquals(
            listOf<Pair<String?, Boolean>>("C:\\Users\\me" to false, "C:\\Users\\me" to true, "C:\\Users\\me" to false),
            f.calls
        )
        assertFalse(f.model.state.value.includeHidden)
    }

    @Test
    fun `a truncated listing and a host warning are carried into the state`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { path, _ -> Result.success(listing(path, null, "a", truncated = true, error = "Some folders could not be read")) }
        f.model.open("C:\\Users\\me")

        assertTrue(f.model.state.value.truncated)
        assertEquals("Some folders could not be read", f.model.state.value.warning)
        assertEquals(listOf("a"), f.model.state.value.entries.map { it.name })
    }

    @Test
    fun `a failed request keeps the last listing, says why, and retry asks for the failed folder again`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { path, _ -> Result.success(listing(path, "C:\\Users", "app")) }
        f.model.open("C:\\Users\\me")
        f.answer = { _, _ -> Result.failure(IllegalStateException("No answer from the machine.")) }
        f.model.open("C:\\Users\\me\\app")

        assertEquals("No answer from the machine.", f.model.state.value.failure)
        assertEquals(listOf("app"), f.model.state.value.entries.map { it.name })
        assertEquals("C:\\Users\\me", f.model.chosenPath())

        f.answer = { path, _ -> Result.success(listing(path, "C:\\Users\\me", "src")) }
        f.model.retry()

        assertEquals("C:\\Users\\me\\app", f.calls.last().first)
        assertNull(f.model.state.value.failure)
        assertEquals(listOf("src"), f.model.state.value.entries.map { it.name })
    }

    @Test
    fun `nothing can be chosen while a folder is loading`() = runTest(UnconfinedTestDispatcher()) {
        val pending = CompletableDeferred<Result<HostDirectoryResult>>()
        val f = fixture { path, _ -> if (path == "C:\\slow") pending.await() else Result.success(listing(path, null)) }
        f.model.open("C:\\fast")
        f.model.open("C:\\slow")

        assertTrue(f.model.state.value.loading)
        assertNull(f.model.chosenPath())
        pending.complete(Result.success(listing("C:\\slow", null)))
        assertEquals("C:\\slow", f.model.chosenPath())
    }

    @Test
    fun `a slow answer for a folder the user already left does not replace the new listing`() = runTest(UnconfinedTestDispatcher()) {
        val slow = CompletableDeferred<Result<HostDirectoryResult>>()
        val f = fixture { path, _ -> if (path == "C:\\old") slow.await() else Result.success(listing(path, null, "new-child")) }
        f.model.open("C:\\old")
        f.model.open("C:\\new")
        slow.complete(Result.success(listing("C:\\old", null, "old-child")))

        assertEquals("C:\\new", f.model.state.value.path)
        assertEquals(listOf("new-child"), f.model.state.value.entries.map { it.name })
    }
}
