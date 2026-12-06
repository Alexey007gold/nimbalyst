package com.nimbalyst.app.ui.hostprojects

import com.nimbalyst.app.data.ProjectEntity
import com.nimbalyst.app.data.SessionEntity
import com.nimbalyst.app.sync.HostProject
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
class HostProjectsModelTest {
    private fun session(id: String, projectId: String, host: String?, updatedAt: Long = 1, archived: Boolean = false) = SessionEntity(
        id = id,
        projectId = projectId,
        titleDecrypted = id,
        provider = "claude-code",
        model = "m",
        mode = "agent",
        isArchived = archived,
        createdAt = 0,
        updatedAt = updatedAt,
        lastSyncedSeq = 0,
        lastMessageAt = updatedAt,
        hostDeviceId = host,
    )

    private fun project(path: String, name: String, lastActivityAt: Long? = null, isOpen: Boolean = false) =
        HostProject(path = path, name = name, isOpen = isOpen, lastActivityAt = lastActivityAt)

    private class Fixture(
        val scope: TestScope,
        var fetch: suspend (String) -> Result<List<HostProject>>,
        var catalog: HostLocalCatalog = HostLocalCatalog(emptyList(), emptyMap()),
    ) {
        val fetched = mutableListOf<String>()
        val model = HostProjectsModel(
            scope = scope,
            fetch = { host -> fetched += host; fetch(host) },
            local = { catalog },
        )
    }

    private fun TestScope.fixture(fetch: suspend (String) -> Result<List<HostProject>>) = Fixture(this, fetch)

    @Test
    fun `an online host lists its own projects newest activity first`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { Result.success(listOf(project("/a", "a", 5), project("/b", "b", 9), project("/c", "c", null, isOpen = true))) }
        f.model.load("mac")

        val state = f.model.state.value
        assertEquals(listOf("b", "a", "c"), state.items.map { it.name })
        assertTrue(state.items.all { it.fromHost })
        assertTrue(state.items.last().isOpen)
        assertNull(state.failure)
        assertFalse(state.loading)
    }

    @Test
    fun `a failed refresh keeps what the host sent earlier and says why`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { Result.success(listOf(project("/a", "a", 5))) }
        f.model.load("mac")
        f.fetch = { Result.failure(IllegalStateException("The selected machine is offline.")) }
        f.model.load("mac")

        assertEquals(listOf("a"), f.model.state.value.items.map { it.name })
        assertTrue(f.model.state.value.items.all { it.fromHost })
        assertEquals("The selected machine is offline.", f.model.state.value.failure)
    }

    @Test
    fun `with no earlier answer an offline host lists projects derived from its stamped sessions`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { Result.failure(IllegalStateException("The selected machine is offline.")) }
        f.catalog = HostLocalCatalog(
            sessions = listOf(
                session("s1", "/work/alpha", "mac", updatedAt = 10),
                session("s2", "/work/alpha", "mac", updatedAt = 30),
                session("s3", "/work/beta", "mac", updatedAt = 20),
                session("s4", "/work/other-host", "pc", updatedAt = 99),
                session("s5", "/work/legacy", null, updatedAt = 98),
            ),
            projectNames = mapOf("/work/alpha" to "Alpha"),
        )
        f.model.load("mac")

        val items = f.model.state.value.items
        assertEquals(listOf("Alpha", "beta"), items.map { it.name })
        assertEquals(listOf("/work/alpha", "/work/beta"), items.map { it.path })
        assertTrue(items.none { it.fromHost })
        assertEquals("The selected machine is offline.", f.model.state.value.failure)
    }

    @Test
    fun `the derived list shows while the host has not answered yet`() = runTest(UnconfinedTestDispatcher()) {
        val pending = CompletableDeferred<Result<List<HostProject>>>()
        val f = fixture { pending.await() }
        f.catalog = HostLocalCatalog(listOf(session("s1", "/work/alpha", "mac", updatedAt = 10)), emptyMap())
        f.model.load("mac")

        assertTrue(f.model.state.value.loading)
        assertEquals(listOf("alpha"), f.model.state.value.items.map { it.name })
        assertTrue(f.model.state.value.items.none { it.fromHost })
        pending.complete(Result.success(listOf(project("/work/alpha", "alpha"))))
        assertTrue(f.model.state.value.items.single().fromHost)
    }

    @Test
    fun `an online list also keeps projects the host did not list but has stamped sessions in`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { Result.success(listOf(project("/a", "a", 5))) }
        f.catalog = HostLocalCatalog(
            sessions = listOf(session("s1", "/a", "mac", updatedAt = 1), session("s2", "/extra", "mac", updatedAt = 50)),
            projectNames = emptyMap(),
        )
        f.model.load("mac")

        assertEquals(listOf("extra", "a"), f.model.state.value.items.map { it.name })
        assertEquals(listOf(false, true), f.model.state.value.items.map { it.fromHost })
    }

    @Test
    fun `projects the host does not claim stay listed, unless only other computers use them`() {
        fun entity(id: String) = ProjectEntity(id = id, name = id.trimStart('/'))
        val sessions = listOf(
            session("s1", "/legacy", null),
            session("s2", "/only-pc", "pc"),
            session("s3", "/a", "mac"),
            session("s4", "/both", "pc"),
            session("s5", "/both", null),
        )
        val all = listOf(entity("/a"), entity("/legacy"), entity("/only-pc"), entity("/files-only"), entity("/both"))
        val claimed = hostProjectRows("mac", listOf(HostProjectItem("/a", "a", false, null, true)), sessions).map { it.project }

        val other = otherProjectRows("mac", all, claimed, sessions)

        assertEquals(listOf("/legacy", "/files-only", "/both"), other.map { it.id })
    }

    @Test
    fun `no host selected means nothing is fetched and the list is empty`() = runTest(UnconfinedTestDispatcher()) {
        val f = fixture { Result.success(listOf(project("/a", "a"))) }
        f.model.load(null)

        assertTrue(f.fetched.isEmpty())
        assertTrue(f.model.state.value.items.isEmpty())
        assertFalse(f.model.state.value.loading)
    }

    @Test
    fun `a slow answer for a host the user already left does not replace the new host's list`() = runTest(UnconfinedTestDispatcher()) {
        val slow = CompletableDeferred<Result<List<HostProject>>>()
        val f = fixture { host -> if (host == "mac") slow.await() else Result.success(listOf(project("/pc", "pc-project"))) }
        f.model.load("mac")
        f.model.load("pc")
        slow.complete(Result.success(listOf(project("/mac", "mac-project"))))

        assertEquals(listOf("pc-project"), f.model.state.value.items.map { it.name })
    }

    @Test
    fun `a windows project matches its sessions through the normalized key and opens with the session's own project id`() {
        val sessions = listOf(
            session("s1", "c:/Users/me/app/", "pc", updatedAt = 5),
            session("s2", "c:/Users/me/app/", "mac", updatedAt = 50),
            session("s3", "c:/Users/me/app/", "pc", updatedAt = 9, archived = true),
        )
        val item = HostProjectItem("C:\\Users\\me\\app", "app", isOpen = true, lastActivityAt = null, fromHost = true)

        assertEquals("c:/Users/me/app/", projectIdFor("pc", item, sessions))
        assertEquals("C:\\Users\\me\\app", projectIdFor("pc", item, emptyList()))
        assertEquals("C:\\Users\\me\\app", projectIdFor("other", item, sessions))
    }

    @Test
    fun `project rows carry the open project id, the live session count and the newest activity`() {
        val sessions = listOf(
            session("s1", "c:/Users/me/app/", "pc", updatedAt = 5),
            session("s2", "c:/Users/me/app/", "pc", updatedAt = 40),
            session("s3", "c:/Users/me/app/", "pc", updatedAt = 99, archived = true),
        )
        val withActivity = HostProjectItem("C:\\Users\\me\\app", "app", true, lastActivityAt = 20, fromHost = true)
        val withoutActivity = HostProjectItem("/Users/me/notes", "notes", false, lastActivityAt = null, fromHost = true)

        val rows = hostProjectRows("pc", listOf(withActivity, withoutActivity), sessions)

        assertEquals(listOf("c:/Users/me/app/", "/Users/me/notes"), rows.map { it.project.id })
        assertEquals(listOf("app", "notes"), rows.map { it.project.name })
        assertEquals(listOf(2, 0), rows.map { it.project.sessionCount })
        assertEquals(listOf<Long?>(40, null), rows.map { it.project.lastUpdatedAt })
        assertEquals(listOf(true, false), rows.map { it.isOpen })
    }

    @Test
    fun `one folder the host lists under two spellings is one row`() {
        val sessions = listOf(session("s1", "c:/Users/me/app/", "pc", updatedAt = 5))
        val items = listOf(
            HostProjectItem("C:\\Users\\me\\app", "app", isOpen = false, lastActivityAt = 9, fromHost = true),
            HostProjectItem("c:\\Users\\me\\app", "app", isOpen = true, lastActivityAt = 3, fromHost = true),
        )

        val rows = hostProjectRows("pc", items, sessions)

        assertEquals(1, rows.size)
        assertTrue(rows.single().isOpen)
    }

    @Test
    fun `a project's sessions include every spelling of its folder on any computer`() {
        val sessions = listOf(
            session("s1", "C:\\Users\\me\\app", "pc"),
            session("s2", "c:/Users/me/app/", "pc"),
            session("s3", "c:/Users/me/other", "pc"),
        )
        assertEquals(listOf("s1", "s2"), projectSessions("c:/Users/me/app/", sessions).map { it.id })
    }
}
