package com.leebyeongug.kakaoforeven.bridge

/**
 * KakaoTalk group notification titles carry a member suffix that varies by
 * version: "모임방 15명", "모임방15명", "모임방 (15명)". Strip it so every
 * notification for the same chat maps to one room. Must match
 * even-g2-app/src/lib/format.ts splitRoomName().
 */
object RoomNameNormalizer {
    private val MEMBER_SUFFIX = Regex("""\s*[\(\[]?\s*(\d{1,4})\s*명\s*[\)\]]?\s*$""")
    private val WHITESPACE = Regex("""\s+""")

    data class Result(val name: String, val memberCount: Int?)

    fun split(raw: String): Result {
        val trimmed = raw.trim()
        val match = MEMBER_SUFFIX.find(trimmed)
        if (match == null || match.range.first == 0) {
            return Result(trimmed.replace(WHITESPACE, " "), null)
        }
        val name = trimmed.substring(0, match.range.first).trim().replace(WHITESPACE, " ")
        val count = match.groupValues[1].toIntOrNull()
        return if (name.isEmpty()) {
            Result(trimmed.replace(WHITESPACE, " "), null)
        } else {
            Result(name, count?.takeIf { it > 0 })
        }
    }

    fun normalize(raw: String): String = split(raw).name
}
