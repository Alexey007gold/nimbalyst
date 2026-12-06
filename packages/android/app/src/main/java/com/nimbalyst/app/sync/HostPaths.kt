package com.nimbalyst.app.sync

fun hostPathKey(path: String): String {
    var key = path.replace('\\', '/')
    while (key.length > 1 && key.endsWith('/') && !isDriveRoot(key)) key = key.dropLast(1)
    if (key.length >= 2 && key[1] == ':' && key[0].isLetter()) key = key[0].lowercaseChar() + key.substring(1)
    return key
}

fun hostPathName(path: String): String {
    val name = path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\')
    return name.ifEmpty { path }
}

private fun isDriveRoot(key: String) = key.length == 3 && key[1] == ':' && key[2] == '/'
