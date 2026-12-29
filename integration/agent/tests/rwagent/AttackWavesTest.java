package rwagent;

import java.util.Arrays;
import java.util.List;

public final class AttackWavesTest {
    public static void main(String[] args) {
        sightingsAndMissesDoNotUseTheFirstHit();
        continuousHitsNeverRepeat();
        firingKeepsTheEpisodeAliveBetweenHits();
        enemyTeamsAreIndependent();
        overlappingReinforcementsStayInTheSameEpisode();
        smallAdditionToAVisibleForceIsNotAReplacement();
        replacementIsRecognizedBeforeItsHitIsSelected();
        anAgingAnchorAloneCannotConfirmAReplacement();
        expiredLastMemberAndNewHitInTheSameFrame();
        briefSightLossAndSustainedWithdrawal();
        hitsFromFogKeepTheirOwnLocalState();
        aHitInFogAndLaterVisibilityRemainOneEpisode();
        skippedOrDuplicateFramesDoNotInventAQuietPeriod();
        resetClearsThePreviousEpisode();
        System.out.println("AttackWaves: 14 offline scenarios passed");
    }

    private static void sightingsAndMissesDoNotUseTheFirstHit() {
        AttackWaves waves = new AttackWaves();
        for (int frame = 0; frame < 500; frame++) {
            none(waves, frame, visible(frame, 2, false, false));
        }
        for (int frame = 500; frame < 1_500; frame++) {
            none(waves, frame, visible(7, 2, true, false));
        }
        one(waves, 1_500, 7, 2, visible(7, 2, true, true));
        none(waves, 1_501, hit(7, 2));
    }

    private static void continuousHitsNeverRepeat() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 2, 2, hit(8, 2), hit(2, 2));
        for (int frame = 1; frame <= 1_500; frame++) none(waves, frame, hit(2, 2), hit(8, 2));
    }

    private static void firingKeepsTheEpisodeAliveBetweenHits() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        for (int frame = 1; frame <= 1_500; frame++) none(waves, frame, visible(1, 2, true, false));
        none(waves, 1_501, hit(1, 2));
        for (int frame = 1_502; frame <= 1_901; frame++) none(waves, frame, visible(1, 2, false, false));
        none(waves, 1_902, visible(1, 2, true, false));
        one(waves, 1_903, 1, 2, hit(1, 2));
    }

    private static void enemyTeamsAreIndependent() {
        AttackWaves waves = new AttackWaves();
        List<AttackWaves.Contact> alerts = tick(waves, 0, hit(9, 9), hit(2, 2));
        check(alerts.size() == 2 && alerts.get(0).team == 2 && alerts.get(1).team == 9,
                "both teams must announce, in stable order");
        for (int frame = 1; frame <= 45; frame++) none(waves, frame, hit(9, 9));
        one(waves, 46, 2, 2, hit(9, 9), hit(2, 2));
    }

    private static void overlappingReinforcementsStayInTheSameEpisode() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        none(waves, 1, hit(1, 2), hit(2, 2), hit(3, 2), hit(4, 2));
        for (int frame = 2; frame <= 80; frame++) none(waves, frame, hit(2 + frame % 3, 2));
        none(waves, 81, hit(2, 2), hit(5, 2));
        none(waves, 82, hit(5, 2), hit(6, 2));
    }

    private static void smallAdditionToAVisibleForceIsNotAReplacement() {
        AttackWaves waves = new AttackWaves();
        AttackWaves.Contact[] contacts = new AttackWaves.Contact[8];
        for (int i = 0; i < contacts.length; i++) contacts[i] = visible(i, 2, i < 5, i < 5);
        one(waves, 0, 0, 2, contacts);
        for (int i = 0; i < 5; i++) contacts[i] = visible(i, 2, false, false);
        for (int frame = 1; frame < 100; frame++) none(waves, frame, contacts);
        for (int i = 5; i < contacts.length; i++) contacts[i] = hit(i, 2);
        for (int frame = 100; frame <= 140; frame++) none(waves, frame, contacts);
    }

    private static void replacementIsRecognizedBeforeItsHitIsSelected() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        for (int frame = 1; frame < 10; frame++) none(waves, frame);
        none(waves, 10, visible(2, 2, true, false));
        none(waves, 11, visible(2, 2, false, false), visible(3, 2, true, false));
        one(waves, 12, 4, 2, visible(2, 2, false, false), visible(3, 2, false, false), hit(4, 2), hit(4, 2));
        none(waves, 13, hit(2, 2), hit(3, 2));
    }

    private static void anAgingAnchorAloneCannotConfirmAReplacement() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        none(waves, 1, hit(2, 2), hit(3, 2), hit(4, 2));
        for (int frame = 2; frame <= 14; frame++) {
            none(waves, frame, visible(2, 2, false, false), visible(3, 2, false, false), visible(4, 2, false, false));
        }
        one(waves, 15, 2, 2, hit(2, 2));
    }

    private static void expiredLastMemberAndNewHitInTheSameFrame() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        for (int frame = 1; frame < 45; frame++) none(waves, frame);
        one(waves, 45, 2, 2, hit(2, 2));
        none(waves, 46, hit(2, 2));
    }

    private static void briefSightLossAndSustainedWithdrawal() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        for (int frame = 1; frame < 45; frame++) none(waves, frame);
        none(waves, 45, hit(1, 2));
        for (int frame = 46; frame <= 90; frame++) none(waves, frame);
        none(waves, 91, visible(1, 2, false, false));
        one(waves, 92, 1, 2, hit(1, 2));
    }

    private static void hitsFromFogKeepTheirOwnLocalState() {
        AttackWaves waves = new AttackWaves();
        AttackWaves.Contact hidden = new AttackWaves.Contact(1, 2, false, false, true);
        none(waves, 0, new AttackWaves.Contact(1, 2, false, true, false));
        one(waves, 1, 1, 2, hidden);
        for (int frame = 2; frame <= 1_501; frame++) {
            if (frame % 100 == 1) none(waves, frame, hidden);
            else none(waves, frame);
        }
        for (int frame = 1_502; frame <= 1_861; frame++) none(waves, frame);
        one(waves, 1_862, 1, 2, hidden);
    }

    private static void aHitInFogAndLaterVisibilityRemainOneEpisode() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        for (int frame = 1; frame < 45; frame++) none(waves, frame);
        none(waves, 45, new AttackWaves.Contact(1, 2, false, false, true));
        for (int frame = 46; frame < 170; frame++) none(waves, frame);
        none(waves, 170, hit(1, 2));
    }

    private static void skippedOrDuplicateFramesDoNotInventAQuietPeriod() {
        AttackWaves waves = new AttackWaves();
        one(waves, 0, 1, 2, hit(1, 2));
        none(waves, 8_000);
        for (int i = 0; i < 500; i++) {
            none(waves, 8_000, hit(2, 3));
            none(waves, 7_999, hit(2, 3));
        }
        none(waves, 8_001, hit(1, 2));
        one(waves, 8_002, 2, 3, hit(2, 3));
    }

    private static void resetClearsThePreviousEpisode() {
        AttackWaves waves = new AttackWaves();
        one(waves, 3_000, Long.MAX_VALUE, 2, hit(Long.MAX_VALUE, 2));
        waves.reset();
        one(waves, 0, Long.MAX_VALUE, 2, hit(Long.MAX_VALUE, 2));
    }

    private static AttackWaves.Contact visible(long id, int team, boolean firing, boolean hit) {
        return new AttackWaves.Contact(id, team, true, firing, hit);
    }

    private static AttackWaves.Contact hit(long id, int team) {
        return visible(id, team, false, true);
    }

    private static List<AttackWaves.Contact> tick(AttackWaves waves, int frame, AttackWaves.Contact... contacts) {
        return waves.update(frame, Arrays.asList(contacts));
    }

    private static void none(AttackWaves waves, int frame, AttackWaves.Contact... contacts) {
        check(tick(waves, frame, contacts).isEmpty(), "unexpected alert at " + frame);
    }

    private static void one(AttackWaves waves, int frame, long id, int team, AttackWaves.Contact... contacts) {
        List<AttackWaves.Contact> alerts = tick(waves, frame, contacts);
        check(alerts.size() == 1, "expected one alert at " + frame + ", got " + alerts.size());
        AttackWaves.Contact first = alerts.get(0);
        check(first.hit && first.id == id && first.team == team, "wrong hit at " + frame);
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
