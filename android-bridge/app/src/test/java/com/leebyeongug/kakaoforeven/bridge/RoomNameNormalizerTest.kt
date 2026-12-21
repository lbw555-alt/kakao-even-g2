package com.leebyeongug.kakaoforeven.bridge

import org.junit.Assert.assertEquals
import org.junit.Test

class RoomNameNormalizerTest {

    @Test
    fun stripsKakaoTalkGroupMemberSuffixes() {
        assertEquals(RoomNameNormalizer.Result("모임방", 15), RoomNameNormalizer.split("모임방 15명"))
        assertEquals(RoomNameNormalizer.Result("모임방", 15), RoomNameNormalizer.split("모임방15명"))
        assertEquals(RoomNameNormalizer.Result("모임방", 15), RoomNameNormalizer.split("모임방 (15명)"))
        assertEquals(RoomNameNormalizer.Result("모임방", 15), RoomNameNormalizer.split("모임방(15명)"))
        assertEquals(RoomNameNormalizer.Result("모임방", 15), RoomNameNormalizer.split(" 모임방  15명 "))
    }

    @Test
    fun leavesOrdinaryAndNumericNamesUnchanged() {
        assertEquals(RoomNameNormalizer.Result("엄마", null), RoomNameNormalizer.split("엄마"))
        assertEquals(RoomNameNormalizer.Result("모임방 (15)", null), RoomNameNormalizer.split("모임방 (15)"))
        assertEquals(RoomNameNormalizer.Result("15명", null), RoomNameNormalizer.split("15명"))
        assertEquals(RoomNameNormalizer.Result("", null), RoomNameNormalizer.split(""))
    }

    @Test
    fun normalizesSameRoomToSameKey() {
        val keys = listOf("모임방 15명", "모임방15명", "모임방 (15명)", "모임방").map(RoomNameNormalizer::normalize)
        assertEquals(setOf("모임방"), keys.toSet())
    }
}
