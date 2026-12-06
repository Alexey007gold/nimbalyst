package com.nimbalyst.app.ui.sessionlist

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE)
class CreationPreferencesTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    @Before
    fun clear() {
        context.getSharedPreferences("nimbalyst_model_prefs", Context.MODE_PRIVATE).edit().clear().commit()
    }

    @Test
    fun `nothing is remembered until the user picks something`() {
        val preferences = CreationPreferences(context)
        assertNull(preferences.effortLevel())
        assertNull(preferences.thinkingMode())
    }

    @Test
    fun `a remembered effort level and thinking mode survive a new instance`() {
        CreationPreferences(context).remember(effortLevel = "high", thinkingMode = "disabled")

        val next = CreationPreferences(context)
        assertEquals("high", next.effortLevel())
        assertEquals("disabled", next.thinkingMode())
    }

    @Test
    fun `choosing the host default clears what was remembered`() {
        val preferences = CreationPreferences(context)
        preferences.remember(effortLevel = "high", thinkingMode = "enabled")
        preferences.remember(effortLevel = null, thinkingMode = null)

        assertNull(CreationPreferences(context).effortLevel())
        assertNull(CreationPreferences(context).thinkingMode())
    }

    @Test
    fun `a stored value the app no longer offers is not preselected`() {
        context.getSharedPreferences("nimbalyst_model_prefs", Context.MODE_PRIVATE).edit()
            .putString("last_used_effort_level", "turbo")
            .putString("last_used_thinking_mode", "maybe")
            .commit()

        assertNull(CreationPreferences(context).effortLevel())
        assertNull(CreationPreferences(context).thinkingMode())
    }
}
