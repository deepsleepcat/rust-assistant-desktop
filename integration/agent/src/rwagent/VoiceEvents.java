package rwagent;

import com.corrodinggames.rts.game.n;
import com.corrodinggames.rts.game.units.am;
import com.corrodinggames.rts.game.units.ao;
import com.corrodinggames.rts.game.units.ap;
import com.corrodinggames.rts.game.units.ar;
import com.corrodinggames.rts.game.units.as;
import com.corrodinggames.rts.game.units.y;
import com.corrodinggames.rts.gameFramework.w;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/** Passive sampler: game objects never cross from the game thread to TCP. */
final class VoiceEvents {
    private static final int ALL_ALERTS = (1 << Kind.values().length) - 1;
    private static final int LEGACY_ALERTS = 15;
    private static final int RECENT_ENEMY_DAMAGE_MS = 5_000;
    private static final Pattern UNIT_KEY = Pattern.compile("[A-Za-z0-9_-]+");
    private static final ArrayBlockingQueue<Event> EVENTS = new ArrayBlockingQueue<>(512);
    private static final AtomicLong NEXT_SEQ = new AtomicLong();
    private static volatile long lastPlayerPoll;
    private static volatile int alertMask = ALL_ALERTS;
    private static volatile VoiceQueueBridge.Snapshot playback = VoiceQueueBridge.Snapshot.empty();

    private enum Kind {
        enemy_spotted, enemy_damage, construction_complete, unit_produced,
        unit_destroyed, enemy_destroyed;
        int bit() { return 1 << ordinal(); }
    }

    private static final class Event {
        final Kind kind;
        final String legacy;
        final String extended;

        Event(Kind kind, long id, int team, int attacker, int time, String key, String category) {
            this.kind = kind;
            legacy = NEXT_SEQ.incrementAndGet() + "\t" + kind + "\t" + id + "\t" + team + "\t" + attacker + "\t" + time;
            // Keep the ninth column reserved for compatibility with older players.
            extended = legacy + "\t" + key + "\t" + category + "\t0";
        }
    }

    static String pollPlayer(boolean extended) {
        lastPlayerPoll = System.nanoTime();
        return "mask " + (alertMask & (extended ? ALL_ALERTS : LEGACY_ALERTS)) + "\n" + drain(extended);
    }

    static boolean playerActive() {
        long last = lastPlayerPoll;
        return last != 0 && System.nanoTime() - last < 10_000_000_000L;
    }

    static int alertMask() { return alertMask; }

    static VoiceQueueBridge.Snapshot playback() { return playback; }

    static void updatePlayback(String payload) {
        playback = VoiceQueueBridge.parse(payload);
    }

    static void toggleAlert(int index) {
        if (index >= 0 && index < Kind.values().length) alertMask ^= 1 << index;
    }

    static String drain(boolean extended) {
        StringBuilder result = new StringBuilder();
        Event event;
        while ((event = EVENTS.poll()) != null) {
            if (extended) result.append(event.extended).append('\n');
            else if ((event.kind.bit() & LEGACY_ALERTS) != 0) result.append(event.legacy).append('\n');
        }
        return result.toString();
    }

    // State below is game-thread-only. Keep live references for one observation so
    // a confirmed death is still observable when the engine removes the corpse.
    private static n lastTeam;
    private static Object lastMap;
    private static int lastTime;
    private static int lastTick;
    private static Map<Long, Seen> ownBefore = new HashMap<>();
    private static Map<Long, Seen> foesBefore = new HashMap<>();
    private static final Set<Long> DISCOVERED = new HashSet<>();
    private static final AttackWaves WAVES = new AttackWaves();
    private static final FactoryQueue FACTORY_QUEUE = FactoryQueue.resolve();

    private static final class Seen {
        final y unit;
        final as type;
        final boolean building;
        final float progress;
        final int damageAt;
        final Set<as> queue;
        final Shot[] shots;

        Seen(y unit, boolean own) {
            this.unit = unit;
            type = unit.r();
            building = unit.bI();
            progress = unit.cm;
            damageAt = unit.bs;
            queue = own && FACTORY_QUEUE != null ? FACTORY_QUEUE.read(unit) : null;
            shots = !own && unit.cL != null ? new Shot[unit.cL.length] : null;
        }

        String key() { return unitKey(type); }

        String category() {
            String nativeName = type instanceof ar ? type.v() : "";
            boolean experimental = unit.dd() || "experimentalLandFactory".equals(nativeName);
            if (building) return experimental ? "experimental_building" : "building";
            return movementCategory(unit.h(), experimental, "amphibiousJet".equals(nativeName));
        }
    }

    static String unitKey(as type) {
        if (!(type instanceof ar) && !(type instanceof com.corrodinggames.rts.game.units.custom.l
                && ((com.corrodinggames.rts.game.units.custom.l) type).J == null)) return "-";
        String key = type.v();
        if (key != null && key.startsWith("[core] ")) key = key.substring(7);
        return key != null && !key.equals("-") && UNIT_KEY.matcher(key).matches() ? key : "-";
    }

    static String movementCategory(ao movement, boolean experimental, boolean amphibiousJet) {
        String domain = "other";
        if (amphibiousJet) domain = "amphibious";
        else if (movement != null) {
            // Steam preserves enum names at runtime, but obfuscates Java field names.
            switch (movement.name()) {
                case "LAND": case "OVER_CLIFF": domain = "land"; break;
                case "BUILDING": domain = "building"; break;
                case "AIR": domain = "air"; break;
                case "WATER": domain = "sea"; break;
                case "HOVER": case "OVER_CLIFF_WATER": domain = "amphibious"; break;
                default: break;
            }
        }
        return experimental ? (domain.equals("other") ? "experimental" : "experimental_" + domain) : domain;
    }

    private static final class Shot {
        final am target;
        final boolean parity;
        final float cooldown;
        final boolean confirmed;

        Shot(ap gun, Shot previous) {
            target = gun.j;
            parity = gun.m;
            cooldown = gun.e;
            // Positive cooldown alone is not evidence; other engine paths set it too.
            // A firing edge flips parity. Keep that evidence for the same target
            // while its firing cooldown winds down, not just for the edge frame.
            confirmed = previous != null && (previous.parity != parity
                    || (previous.confirmed && previous.target == target && cooldown > 0));
        }
    }

    private VoiceEvents() {}

    static void observe() {
        try {
            com.corrodinggames.rts.gameFramework.l engine = com.corrodinggames.rts.gameFramework.l.B();
            // engine.bH 为主界面背景 AI 模拟（maps/menu_background/*.tmx），不能触发任何播报
            if (engine == null || !engine.bG || engine.bH || engine.bs == null
                    || engine.bs.k < 0 || engine.bL == null) {
                if (lastTeam != null) reset();
                return;
            }
            int time = engine.by;
            int tick = engine.bx;
            n team = engine.bs;
            if (team != lastTeam || engine.bL != lastMap || (time < lastTime && tick < lastTick)) reset();
            if (lastTeam != null && (tick <= lastTick || time < lastTime)) return;
            boolean seed = lastTeam == null;

            AgentV17.FoeVisibility visibility = AgentV17.voiceFoeVisibility(team);
            Map<Long, Seen> own = new HashMap<>();
            Map<Long, Seen> foes = new HashMap<>();
            List<?> objects = w.er;
            for (int i = 0; i < objects.size(); i++) {
                Object object = objects.get(i);
                if (!(object instanceof y)) continue;
                y unit = (y) object;
                if (unit.bV || unit.ej) continue;
                if (unit.bX == team) own.put(unit.eh, new Seen(unit, true));
                else if (visibility != null && visibility.isVisible(unit)) foes.put(unit.eh, new Seen(unit, false));
            }

            if (!seed) {
                observeConstruction(own, team, time);
                observeProduction(own, team, time);
                observeDeaths(team, time, visibility, foes);
            }
            for (Seen foe : foes.values()) {
                if (DISCOVERED.add(foe.unit.eh) && !seed) {
                    emit(Kind.enemy_spotted, foe, team.k, -1, time);
                }
            }
            Map<Long, Damage> hits = seed ? java.util.Collections.emptyMap() : observeDamage(own, team, time, foes);
            observeEngagements(tick, time, team, foes, hits);

            ownBefore = own;
            foesBefore = foes;
            lastTeam = team;
            lastMap = engine.bL;
            lastTime = time;
            lastTick = tick;
        } catch (Throwable ignored) {
            // Never interrupt the engine from a passive adviser callback.
        }
    }

    private static void observeConstruction(Map<Long, Seen> own, n team, int time) {
        for (Seen current : own.values()) {
            if (!current.building || current.progress < 1 || !Float.isFinite(current.progress)) continue;
            Seen before = ownBefore.get(current.unit.eh);
            if (before != null && before.unit == current.unit && before.progress < 1) {
                emit(Kind.construction_complete, current, team.k, -1, time);
            }
        }
    }

    private static void observeProduction(Map<Long, Seen> own, n team, int time) {
        if (FACTORY_QUEUE == null || (alertMask & Kind.unit_produced.bit()) == 0) return;
        for (Seen unit : own.values()) {
            if (ownBefore.containsKey(unit.unit.eh) || unit.type == null) continue;
            am producer = unit.unit.bu;
            if (producer == null || producer.bX != team) continue;
            // A real product must identify its producer and match a production
            // item. The last item can already be gone, or the factory destroyed.
            if (matchesProduction(ownBefore.get(producer.eh), producer, unit.type)
                    || matchesProduction(own.get(producer.eh), producer, unit.type)) {
                emit(Kind.unit_produced, unit, team.k, -1, time);
            }
        }
    }

    private static boolean matchesProduction(Seen factory, am producer, as product) {
        return factory != null && factory.unit == producer && factory.queue != null && factory.queue.contains(product);
    }

    // On Steam, the interface and item are in a package whose name also
    // denotes a class. javac cannot name both; cache the binary members once.
    private static final class FactoryQueue {
        final Class<?> factory;
        final Method active;
        final Method pending;
        final Field isProduct;
        final Field type;

        private FactoryQueue(Class<?> factory, Class<?> item) throws ReflectiveOperationException {
            this.factory = factory;
            active = factory.getMethod("dw");
            pending = factory.getMethod("dx");
            isProduct = item.getField("f");
            type = item.getField("g");
        }

        static FactoryQueue resolve() {
            try {
                return new FactoryQueue(
                        Class.forName("com.corrodinggames.rts.game.units.d.l", false, VoiceEvents.class.getClassLoader()),
                        Class.forName("com.corrodinggames.rts.game.units.d.j", false, VoiceEvents.class.getClassLoader()));
            } catch (ReflectiveOperationException | LinkageError e) {
                System.err.println("[rw-agent17] Voice production unavailable: " + e);
                return null;
            }
        }

        Set<as> read(y unit) {
            if (!factory.isInstance(unit)) return null;
            try {
                List<?> queued = (List<?>) pending.invoke(unit);
                Object current = active.invoke(unit);
                if (current == null && (queued == null || queued.isEmpty())) return java.util.Collections.emptySet();
                Set<as> products = java.util.Collections.newSetFromMap(new IdentityHashMap<>());
                add(current, products);
                if (queued != null) for (Object item : queued) if (item != current) add(item, products);
                return products;
            } catch (ReflectiveOperationException | RuntimeException ignored) {
                return null;
            }
        }

        void add(Object item, Set<as> products) throws IllegalAccessException {
            if (item != null && isProduct.getBoolean(item) && type.get(item) instanceof as) products.add((as) type.get(item));
        }
    }

    private static void observeDeaths(n team, int time, AgentV17.FoeVisibility visibility, Map<Long, Seen> foes) {
        for (Seen before : ownBefore.values()) {
            if (before.unit.bX == team && diedSinceLastSample(before.unit, time)) {
                emit(Kind.unit_destroyed, before, team.k, visibleAttacker(before.unit.bt, foes), time);
            }
        }
        if (visibility == null) return;
        for (Seen before : foesBefore.values()) {
            if (diedSinceLastSample(before.unit, time) && visibility.isVoiceObservable(before.unit)) {
                emit(Kind.enemy_destroyed, before, before.unit.bX.k, -1, time);
            }
        }
    }

    private static boolean diedSinceLastSample(y unit, int time) {
        return unit.bV && unit.bW >= lastTime && unit.bW <= time;
    }

    private static int visibleAttacker(am attacker, Map<Long, Seen> foes) {
        Seen seen = attacker == null ? null : foes.get(attacker.eh);
        return seen != null && seen.unit == attacker ? attacker.bX.k : -1;
    }

    private static final class Damage {
        final Seen victim;
        final int at;
        final int sourceTeam;
        final int visibleSourceTeam;

        Damage(Seen victim, int at, int sourceTeam, int visibleSourceTeam) {
            this.victim = victim;
            this.at = at;
            this.sourceTeam = sourceTeam;
            this.visibleSourceTeam = visibleSourceTeam;
        }
    }

    private static Map<Long, Damage> observeDamage(Map<Long, Seen> own, n team, int time, Map<Long, Seen> foes) {
        Map<Long, Damage> hits = java.util.Collections.emptyMap();
        for (Seen before : ownBefore.values()) {
            y victim = before.unit;
            if (victim.bX != team || (!own.containsKey(victim.eh) && !diedSinceLastSample(victim, time))) continue;
            int at = victim.bs;
            long age = (long) time - at;
            if (at == before.damageAt || at < lastTime || age < 0 || age > RECENT_ENEMY_DAMAGE_MS) continue;
            am attacker = victim.bt;
            if (attacker == null || attacker.bX == null || !attacker.bX.c(team)) continue;
            if (hits.isEmpty()) hits = new HashMap<>();
            Damage previous = hits.get(attacker.eh);
            if (previous == null || at < previous.at || (at == previous.at && victim.eh < previous.victim.unit.eh)) {
                // The source ID/team are only for local correlation. Never expose an unseen source.
                hits.put(attacker.eh, new Damage(before, at, attacker.bX.k, visibleAttacker(attacker, foes)));
            }
        }
        return hits;
    }

    private static void observeEngagements(int tick, int time, n team, Map<Long, Seen> foes, Map<Long, Damage> hits) {
        List<AttackWaves.Contact> contacts = new ArrayList<>(foes.size());
        for (Seen foe : foes.values()) {
            Seen previous = foesBefore.get(foe.unit.eh);
            if (previous != null && previous.unit != foe.unit) previous = null;
            boolean firing = false;
            if (foe.shots != null) for (int i = 0; i < foe.shots.length; i++) {
                ap gun = foe.unit.cL[i];
                if (gun == null) continue;
                Shot old = previous != null && previous.shots != null && i < previous.shots.length ? previous.shots[i] : null;
                Shot shot = new Shot(gun, old);
                foe.shots[i] = shot;
                firing |= shot.confirmed && shot.target != null && shot.target.bX == team;
            }
            Damage hit = hits.get(foe.unit.eh);
            contacts.add(new AttackWaves.Contact(foe.unit.eh, foe.unit.bX.k, true, firing,
                    hit != null && hit.visibleSourceTeam >= 0));
        }
        for (Map.Entry<Long, Damage> entry : hits.entrySet()) {
            Damage hit = entry.getValue();
            if (hit.visibleSourceTeam < 0) {
                contacts.add(new AttackWaves.Contact(entry.getKey(), hit.sourceTeam, false, false, true));
            }
        }
        // Update the cohort before selecting its alert. Misses never use up the
        // first hit, and a hit on the handoff frame belongs to the new episode.
        for (AttackWaves.Contact contact : WAVES.update(tick, contacts)) {
            Damage hit = hits.get(contact.id);
            emit(Kind.enemy_damage, hit.victim, team.k, hit.visibleSourceTeam, time);
        }
    }

    private static void emit(Kind kind, Seen unit, int team, int attacker, int time) {
        if ((alertMask & kind.bit()) == 0) return;
        Event event = new Event(kind, unit.unit.eh, team, attacker, time, unit.key(), unit.category());
        if (!EVENTS.offer(event)) {
            EVENTS.poll();
            EVENTS.offer(event);
        }
    }

    private static void reset() {
        lastTeam = null;
        lastMap = null;
        lastTime = 0;
        lastTick = 0;
        ownBefore.clear();
        foesBefore.clear();
        DISCOVERED.clear();
        WAVES.reset();
        EVENTS.clear();
    }
}
