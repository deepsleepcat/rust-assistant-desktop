package rwagent;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Groups observed enemy engagements and selects only the first actual hit per episode. */
final class AttackWaves {
    // Count observations, not wall-clock time or frames skipped by the sampler.
    private static final int LOST_SIGHT_FRAMES = 45;
    private static final int QUIET_FRAMES = 360;
    private static final int HANDOFF_SIGHT_FRAMES = 12;
    private static final int HANDOFF_QUIET_FRAMES = 90;
    private static final int HANDOFF_WINDOW_FRAMES = 30;
    private static final int MIN_REPLACEMENTS = 3;

    static final class Contact {
        final long id;
        final int team;
        final boolean visible;
        final boolean firing;
        final boolean hit;

        Contact(long id, int team, boolean visible, boolean firing, boolean hit) {
            this.id = id;
            this.team = team;
            this.visible = visible;
            this.firing = firing;
            this.hit = hit;
        }
    }

    // Stable team order when more than one force hits in the same observation.
    private final Map<Integer, TeamState> teams = new TreeMap<>();
    private long lastFrame = Long.MIN_VALUE;
    private long observation;

    List<Contact> update(int frame, List<Contact> contacts) {
        if (frame <= lastFrame) return Collections.emptyList();
        lastFrame = frame;
        long now = ++observation;

        for (Contact contact : contacts) {
            if (!contact.visible && !contact.hit) continue;
            TeamState state = teams.get(contact.team);
            if (state == null) {
                if (!contact.firing && !contact.hit) continue;
                state = new TeamState();
                teams.put(contact.team, state);
            }
            state.observe(contact, now);
        }

        List<Contact> alerts = null;
        Iterator<TeamState> iterator = teams.values().iterator();
        while (iterator.hasNext()) {
            TeamState state = iterator.next();
            Contact hit = state.finishFrame(now);
            if (state.members.isEmpty()) iterator.remove();
            if (hit != null) {
                if (alerts == null) alerts = new ArrayList<>();
                alerts.add(hit);
            }
        }
        return alerts == null ? Collections.emptyList() : alerts;
    }

    void reset() {
        teams.clear();
        lastFrame = Long.MIN_VALUE;
        observation = 0;
    }

    private static final class Member {
        final long joined;
        long lastSeen;
        long lastEngaged;
        long lastHiddenHit;

        Member(long now) {
            joined = now;
        }
    }

    private static final class TeamState {
        final Map<Long, Member> members = new LinkedHashMap<>();
        long establishedThrough;
        long handoffStart;
        boolean damageAnnounced;
        Contact firstHit;

        void observe(Contact contact, long now) {
            boolean engaged = contact.hit || (contact.visible && contact.firing);
            Member member = members.get(contact.id);
            if (member == null) {
                if (!engaged) return;
                member = new Member(now);
                members.put(contact.id, member);
            }
            if (contact.visible) member.lastSeen = now;
            if (engaged) member.lastEngaged = now;
            if (!contact.hit) return;
            // A hit on a friendly is local evidence even if the source is not visible.
            if (!contact.visible) member.lastHiddenHit = now;
            if (firstHit == null || contact.id < firstHit.id) firstHit = contact;
        }

        Contact finishFrame(long now) {
            updateCohort(now);
            Contact hit = firstHit;
            firstHit = null;
            if (hit == null || damageAnnounced) return null;
            damageAnnounced = true;
            return hit;
        }

        private void updateCohort(long now) {
            boolean incumbentRetained = false;
            boolean incumbentEngaged = false;
            boolean incumbentAnchored = false;
            boolean newcomerEngaged = false;
            int nearbyIncumbents = 0;
            int nearbyNewcomers = 0;
            Iterator<Member> iterator = members.values().iterator();
            while (iterator.hasNext()) {
                Member member = iterator.next();
                long unseen = member.lastSeen == 0 ? Long.MAX_VALUE : now - member.lastSeen;
                long hiddenQuiet = member.lastHiddenHit == 0 ? Long.MAX_VALUE : now - member.lastHiddenHit;
                long quiet = now - member.lastEngaged;
                if (quiet >= QUIET_FRAMES || (unseen >= LOST_SIGHT_FRAMES && hiddenQuiet >= QUIET_FRAMES)) {
                    iterator.remove();
                    continue;
                }
                long presenceAge = Math.min(unseen, hiddenQuiet);
                if (member.joined <= establishedThrough) {
                    incumbentRetained = true;
                    incumbentEngaged |= quiet == 0;
                    if (presenceAge < HANDOFF_SIGHT_FRAMES) nearbyIncumbents++;
                    incumbentAnchored |= (unseen < HANDOFF_SIGHT_FRAMES && quiet < HANDOFF_QUIET_FRAMES)
                            || hiddenQuiet < HANDOFF_QUIET_FRAMES;
                } else if (presenceAge < HANDOFF_SIGHT_FRAMES && quiet < HANDOFF_WINDOW_FRAMES) {
                    nearbyNewcomers++;
                    newcomerEngaged |= quiet == 0;
                }
            }

            if (!incumbentRetained) {
                // The preceding episode has ended, including when replacements hit on
                // the very frame its last member disappears from the retained cohort.
                establishedThrough = 0;
                damageAnnounced = false;
                handoffStart = 0;
                if (!members.isEmpty()) adopt(now);
                return;
            }
            if (incumbentEngaged) {
                adopt(now); // Overlapping combat makes newcomers reinforcements.
                return;
            }
            if (handoffStart == 0 && newcomerEngaged) handoffStart = now;
            if (handoffStart == 0) return;
            if (now - handoffStart >= HANDOFF_WINDOW_FRAMES) {
                adopt(now);
                return;
            }
            if (!incumbentAnchored && newcomerEngaged && nearbyNewcomers >= MIN_REPLACEMENTS
                    && nearbyIncumbents <= nearbyNewcomers / 2) {
                long previousCohort = establishedThrough;
                members.values().removeIf(member -> member.joined <= previousCohort);
                damageAnnounced = false;
                adopt(now);
            }
        }

        private void adopt(long now) {
            establishedThrough = now;
            handoffStart = 0;
        }
    }
}
