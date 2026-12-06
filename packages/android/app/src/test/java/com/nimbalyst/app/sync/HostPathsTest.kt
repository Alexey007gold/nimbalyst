package com.nimbalyst.app.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class HostPathsTest {
    @Test
    fun `windows paths differing by separator, trailing separator or drive letter case share a key`() {
        val keys = listOf("C:\\Users\\me\\app", "c:/Users/me/app/", "c:\\Users\\me\\app\\", "C:/Users/me/app").map(::hostPathKey)
        assertEquals(1, keys.toSet().size)
        assertEquals("c:/Users/me/app", keys.first())
    }

    @Test
    fun `a trailing separator does not change a posix key`() {
        assertEquals(hostPathKey("/Users/me/app"), hostPathKey("/Users/me/app/"))
    }

    @Test
    fun `roots keep their separator`() {
        assertEquals("/", hostPathKey("/"))
        assertEquals("c:/", hostPathKey("C:\\"))
        assertEquals(hostPathKey("c:/"), hostPathKey("C:\\"))
        assertNotEquals(hostPathKey("c:/"), hostPathKey("c:"))
    }

    @Test
    fun `posix paths that differ in case stay different`() {
        assertNotEquals(hostPathKey("/Users/Me/app"), hostPathKey("/Users/me/app"))
    }

    @Test
    fun `a unc path keeps its leading separators`() {
        assertEquals("//srv/share/x", hostPathKey("\\\\srv\\share\\x\\"))
    }

    @Test
    fun `the display name is the last segment split on both separators`() {
        assertEquals("app", hostPathName("C:\\Users\\me\\app"))
        assertEquals("notes", hostPathName("/Users/me/notes/"))
        assertEquals("/", hostPathName("/"))
    }
}
