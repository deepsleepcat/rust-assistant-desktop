package rwagent;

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

/**
 * Passive per-frame event sampler for the voice adviser. All game objects are
 * inspected only on the game thread. The TCP thread only drains event records.
 *
 * Enemy damage alerts use the game's last-damage frame and attacker, and apply
 * one global cooldown so repeated hits do not produce frequent voice alerts.
 */
final class VoiceEvents {
    private static final int MAX_PENDING = 512;
    private static final int ENEMY_DAMAGE_COOLDOWN_MS = 10_000;
    private static final ArrayBlockingQueue<String> EVENTS = new ArrayBlockingQueue<String>(MAX_PENDING);
    private static final AtomicLong NEXT_SEQ = new AtomicLong(0L);
    private static volatile long lastPlayerPoll;
    private static volatile int alertMask = 15;

    static String pollPlayer() {
        lastPlayerPoll = System.nanoTime();
        return "mask " + alertMask + "\n" + drain();
    }

    static boolean playerActive() {
        long last = lastPlayerPoll;
        return last != 0 && System.nanoTime() - last < 10_000_000_000L;
    }

    static int alertMask() {
        return alertMask;
    }

    static void toggleAlert(int index) {
        alertMask ^= 1 << index;
    }

    // State below is game-thread-only.
    private static boolean initialized;
    private static int lastFrame = -1;
    private static Object lastTeam;
    private static String lastMap;
    private static final Map<Long, Float> BUILD_PROGRESS = new HashMap<Long, Float>();
    private static final Set<Long> SEEN_UNIT_IDS = new HashSet<Long>();
    private static final Set<Long> DISCOVERED_ENEMY_IDS = new HashSet<Long>();
    private static final Map<Long, Integer> DAMAGE_FRAMES = new HashMap<Long, Integer>();
    private static long lastEnemyDamageAlertFrame = Long.MIN_VALUE;
    private static final Map<Long, Map<com.corrodinggames.rts.game.units.as, Integer>> FACTORY_QUEUES =
            new HashMap<Long, Map<com.corrodinggames.rts.game.units.as, Integer>>();
    private static final Map<Long, IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch>>
            PRODUCTION_BATCHES = new HashMap<Long,
                    IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch>>();

    private static final class ProductionBatch {
        int completed;
        long lastUnitId;
    }

    private VoiceEvents() {}

    /** Called on the game thread before the snapshot-request fast path. */
    static void observe() {
        try {
            com.corrodinggames.rts.gameFramework.l engine = com.corrodinggames.rts.gameFramework.l.B();
            if (engine == null || engine.bs == null) {
                reset();
                return;
            }
            int frame = engine.by;
            Object team = engine.bs;
            String map = engine.dl == null ? "" : engine.dl;
            if (initialized && (frame < lastFrame || team != lastTeam || !map.equals(lastMap))) {
                reset();
            }

            List<?> objects = com.corrodinggames.rts.gameFramework.w.er;
            ArrayList<com.corrodinggames.rts.game.units.y> ownBuildings =
                    new ArrayList<com.corrodinggames.rts.game.units.y>();
            ArrayList<com.corrodinggames.rts.game.units.y> ownUnits =
                    new ArrayList<com.corrodinggames.rts.game.units.y>();
            ArrayList<com.corrodinggames.rts.game.units.y> visibleEnemies =
                    new ArrayList<com.corrodinggames.rts.game.units.y>();
            AgentV17.FoeVisibility foeVisibility = AgentV17.foeVisibility(engine.bs);
            HashMap<Long, Map<com.corrodinggames.rts.game.units.as, Integer>> queuesNow =
                    new HashMap<Long, Map<com.corrodinggames.rts.game.units.as, Integer>>();

            for (int i = 0; i < objects.size(); i++) {
                Object object = objects.get(i);
                if (!(object instanceof com.corrodinggames.rts.game.units.y)) continue;
                com.corrodinggames.rts.game.units.y unit = (com.corrodinggames.rts.game.units.y) object;
                if (unit.bV) continue;
                if (unit.bX == engine.bs) {
                    ownUnits.add(unit);
                    if (isBuilding(unit)) ownBuildings.add(unit);
                    if (isFactory(unit)) {
                        Map<com.corrodinggames.rts.game.units.as, Integer> queue = readQueue(unit);
                        if (queue != null) queuesNow.put(Long.valueOf(unit.eh), queue);
                    }
                } else if (foeVisibility != null && foeVisibility.isVisible(unit)) {
                    visibleEnemies.add(unit);
                }
            }

            if (!initialized) {
                seed(ownBuildings, ownUnits, visibleEnemies, queuesNow);
                lastFrame = frame;
                lastTeam = team;
                lastMap = map;
                initialized = true;
                return;
            }

            observeConstruction(ownBuildings, frame, engine.bs.k);
            observeProduction(ownUnits, queuesNow, frame, engine.bs.k);
            observeEnemySpotted(visibleEnemies, frame, engine.bs.k);
            observeEnemyDamage(ownUnits, frame, engine.bs);
            lastFrame = frame;
            lastTeam = team;
            lastMap = map;
        } catch (Throwable ignored) {
            // A passive observer must never interrupt the game's update loop.
        }
    }

    private static void seed(List<com.corrodinggames.rts.game.units.y> buildings,
                             List<com.corrodinggames.rts.game.units.y> units,
                             List<com.corrodinggames.rts.game.units.y> visibleEnemies,
                             Map<Long, Map<com.corrodinggames.rts.game.units.as, Integer>> queues) {
        BUILD_PROGRESS.clear();
        SEEN_UNIT_IDS.clear();
        DISCOVERED_ENEMY_IDS.clear();
        FACTORY_QUEUES.clear();
        PRODUCTION_BATCHES.clear();
        for (com.corrodinggames.rts.game.units.y building : buildings) {
            float progress = building.cm;
            if (finite(progress)) BUILD_PROGRESS.put(Long.valueOf(building.eh), Float.valueOf(progress));
        }
        for (com.corrodinggames.rts.game.units.y unit : units) {
            SEEN_UNIT_IDS.add(Long.valueOf(unit.eh));
            DAMAGE_FRAMES.put(Long.valueOf(unit.eh), Integer.valueOf(unit.bs));
        }
        for (com.corrodinggames.rts.game.units.y enemy : visibleEnemies) {
            DISCOVERED_ENEMY_IDS.add(Long.valueOf(enemy.eh));
        }
        FACTORY_QUEUES.putAll(queues);
        for (Map.Entry<Long, Map<com.corrodinggames.rts.game.units.as, Integer>> factory : queues.entrySet()) {
            IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch> batches =
                    new IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch>();
            for (Map.Entry<com.corrodinggames.rts.game.units.as, Integer> item : factory.getValue().entrySet()) {
                if (item.getValue().intValue() > 0) batches.put(item.getKey(), new ProductionBatch());
            }
            if (!batches.isEmpty()) PRODUCTION_BATCHES.put(factory.getKey(), batches);
        }
    }

    private static void observeConstruction(List<com.corrodinggames.rts.game.units.y> buildings,
                                            int frame, int teamId) {
        HashMap<Long, Float> current = new HashMap<Long, Float>();
        for (com.corrodinggames.rts.game.units.y building : buildings) {
            long id = building.eh;
            float progress = building.cm;
            if (!finite(progress)) continue;
            Long key = Long.valueOf(id);
            Float previous = BUILD_PROGRESS.get(key);
            if (previous != null && previous.floatValue() < 1.0f && progress >= 1.0f) {
                emit("construction_complete", id, teamId, -1, frame);
            }
            current.put(key, Float.valueOf(progress));
        }
        BUILD_PROGRESS.clear();
        BUILD_PROGRESS.putAll(current);
    }

    private static void observeProduction(
            List<com.corrodinggames.rts.game.units.y> units,
            Map<Long, Map<com.corrodinggames.rts.game.units.as, Integer>> queuesNow,
            int frame, int teamId) {
        HashMap<Long, IdentityHashMap<com.corrodinggames.rts.game.units.as,
                ArrayList<com.corrodinggames.rts.game.units.y>>> newByFactoryAndType = new HashMap<Long,
                IdentityHashMap<com.corrodinggames.rts.game.units.as,
                        ArrayList<com.corrodinggames.rts.game.units.y>>>();
        for (com.corrodinggames.rts.game.units.y unit : units) {
            Long id = Long.valueOf(unit.eh);
            if (!SEEN_UNIT_IDS.add(id) || isBuilding(unit)) continue;
            com.corrodinggames.rts.game.units.am producer = unit.bu;
            if (!(producer instanceof com.corrodinggames.rts.game.units.y)
                    || !isFactory((com.corrodinggames.rts.game.units.y) producer)) continue;
            com.corrodinggames.rts.game.units.as type = null;
            try { type = unit.r(); } catch (Throwable ignored) {}
            if (type == null) continue;

            Long factoryId = Long.valueOf(producer.eh);
            IdentityHashMap<com.corrodinggames.rts.game.units.as,
                    ArrayList<com.corrodinggames.rts.game.units.y>> byType = newByFactoryAndType.get(factoryId);
            if (byType == null) {
                byType = new IdentityHashMap<com.corrodinggames.rts.game.units.as,
                        ArrayList<com.corrodinggames.rts.game.units.y>>();
                newByFactoryAndType.put(factoryId, byType);
            }
            ArrayList<com.corrodinggames.rts.game.units.y> made = byType.get(type);
            if (made == null) {
                made = new ArrayList<com.corrodinggames.rts.game.units.y>();
                byType.put(type, made);
            }
            made.add(unit);
        }

        HashSet<Long> factoryIds = new HashSet<Long>();
        factoryIds.addAll(FACTORY_QUEUES.keySet());
        factoryIds.addAll(queuesNow.keySet());
        factoryIds.addAll(newByFactoryAndType.keySet());
        for (Long factoryId : factoryIds) {
            Map<com.corrodinggames.rts.game.units.as, Integer> before = FACTORY_QUEUES.get(factoryId);
            Map<com.corrodinggames.rts.game.units.as, Integer> after = queuesNow.get(factoryId);
            if (after == null) {
                PRODUCTION_BATCHES.remove(factoryId);
                continue;
            }
            IdentityHashMap<com.corrodinggames.rts.game.units.as,
                    ArrayList<com.corrodinggames.rts.game.units.y>> madeByType =
                    newByFactoryAndType.get(factoryId);
            IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch> batches =
                    PRODUCTION_BATCHES.get(factoryId);
            IdentityHashMap<com.corrodinggames.rts.game.units.as, Boolean> types =
                    new IdentityHashMap<com.corrodinggames.rts.game.units.as, Boolean>();
            if (before != null) for (com.corrodinggames.rts.game.units.as type : before.keySet()) types.put(type, Boolean.TRUE);
            for (com.corrodinggames.rts.game.units.as type : after.keySet()) types.put(type, Boolean.TRUE);
            if (madeByType != null) for (com.corrodinggames.rts.game.units.as type : madeByType.keySet()) types.put(type, Boolean.TRUE);

            for (com.corrodinggames.rts.game.units.as type : types.keySet()) {
                Integer beforeValue = before == null ? null : before.get(type);
                Integer afterValue = after.get(type);
                int beforeCount = beforeValue == null ? 0 : beforeValue.intValue();
                int afterCount = afterValue == null ? 0 : afterValue.intValue();
                if (batches == null && (beforeCount > 0 || afterCount > 0)) {
                    batches = new IdentityHashMap<com.corrodinggames.rts.game.units.as, ProductionBatch>();
                    PRODUCTION_BATCHES.put(factoryId, batches);
                }

                ProductionBatch batch = batches == null ? null : batches.get(type);
                if (batch == null && (beforeCount > 0 || afterCount > 0)) {
                    batch = new ProductionBatch();
                    batches.put(type, batch);
                }
                ArrayList<com.corrodinggames.rts.game.units.y> made =
                        madeByType == null ? null : madeByType.get(type);
                if (batch != null && made != null) {
                    batch.completed += made.size();
                    batch.lastUnitId = made.get(made.size() - 1).eh;
                }
                if (afterCount == 0 && batch != null) {
                    if (batch.completed > 0) {
                        emit("unit_produced", batch.lastUnitId, teamId, -1, frame);
                    }
                    batches.remove(type);
                }
            }
            if (batches != null && batches.isEmpty()) PRODUCTION_BATCHES.remove(factoryId);
        }
        FACTORY_QUEUES.clear();
        FACTORY_QUEUES.putAll(queuesNow);
    }

    private static void observeEnemySpotted(List<com.corrodinggames.rts.game.units.y> enemies,
                                            int frame, int teamId) {
        for (com.corrodinggames.rts.game.units.y enemy : enemies) {
            long id = enemy.eh;
            if (DISCOVERED_ENEMY_IDS.add(Long.valueOf(id))) {
                emit("enemy_spotted", id, teamId, -1, frame);
            }
        }
    }

    private static void observeEnemyDamage(List<com.corrodinggames.rts.game.units.y> units,
                                           int frame, com.corrodinggames.rts.game.n ownTeam) {
        HashSet<Long> currentIds = new HashSet<Long>();
        for (com.corrodinggames.rts.game.units.y unit : units) {
            Long id = Long.valueOf(unit.eh);
            currentIds.add(id);
            Integer previousFrame = DAMAGE_FRAMES.put(id, Integer.valueOf(unit.bs));
            if (previousFrame == null || previousFrame.intValue() == unit.bs) continue;

            com.corrodinggames.rts.game.units.am attacker = unit.bt;
            if (attacker == null || attacker.bX == null || !attacker.bX.c(ownTeam)) continue;
            if (lastEnemyDamageAlertFrame != Long.MIN_VALUE
                    && (long) frame - lastEnemyDamageAlertFrame < ENEMY_DAMAGE_COOLDOWN_MS) continue;

            emit("enemy_damage", unit.eh, ownTeam.k, attacker.bX.k, frame);
            lastEnemyDamageAlertFrame = frame;
        }
        DAMAGE_FRAMES.keySet().retainAll(currentIds);
    }

    /** Read current item plus queued items, counting the same queue item only once. */
    private static Map<com.corrodinggames.rts.game.units.as, Integer> readQueue(
            com.corrodinggames.rts.game.units.y factory) {
        try {
            Object queue = readNamedField(factory, "z");
            if (queue == null) return null;
            IdentityHashMap<Object, Boolean> seenItems = new IdentityHashMap<Object, Boolean>();
            IdentityHashMap<com.corrodinggames.rts.game.units.as, Integer> counts =
                    new IdentityHashMap<com.corrodinggames.rts.game.units.as, Integer>();
            Object current = readNamedField(queue, "f");
            addQueueItem(current, seenItems, counts);
            Object pending = readNamedField(queue, "c");
            if (pending != null) {
                if (pending instanceof Iterable<?>) {
                    for (Object item : (Iterable<?>) pending) addQueueItem(item, seenItems, counts);
                } else {
                    Method sizeMethod = pending.getClass().getMethod("size");
                    Method getMethod = pending.getClass().getMethod("get", int.class);
                    int size = ((Number) sizeMethod.invoke(pending)).intValue();
                    for (int i = 0; i < size; i++) addQueueItem(getMethod.invoke(pending, Integer.valueOf(i)), seenItems, counts);
                }
            }
            return counts;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void addQueueItem(Object item, IdentityHashMap<Object, Boolean> seenItems,
                                     IdentityHashMap<com.corrodinggames.rts.game.units.as, Integer> counts) {
        if (item == null || seenItems.put(item, Boolean.TRUE) != null) return;
        try {
            Object value = readNamedField(item, "g");
            if (!(value instanceof com.corrodinggames.rts.game.units.as)) return;
            com.corrodinggames.rts.game.units.as type = (com.corrodinggames.rts.game.units.as) value;
            Object quantityValue = readNamedField(item, "a");
            if (!(quantityValue instanceof Number)) return;
            int quantity = ((Number) quantityValue).intValue();
            if (quantity <= 0) return;
            Integer count = counts.get(type);
            counts.put(type, Integer.valueOf((count == null ? 0 : count.intValue()) + quantity));
        } catch (Throwable ignored) {
        }
    }

    private static Object readNamedField(Object owner, String name) throws Exception {
        for (Class<?> type = owner.getClass(); type != null; type = type.getSuperclass()) {
            try {
                Field field = type.getDeclaredField(name);
                field.setAccessible(true);
                return field.get(owner);
            } catch (NoSuchFieldException ignored) {
            }
        }
        throw new NoSuchFieldException(name);
    }

    private static boolean isBuilding(com.corrodinggames.rts.game.units.y unit) {
        return hasClassInHierarchy(unit, "com.corrodinggames.rts.game.units.d.d");
    }

    private static boolean isFactory(com.corrodinggames.rts.game.units.y unit) {
        return hasClassInHierarchy(unit, "com.corrodinggames.rts.game.units.d.i");
    }

    private static boolean hasClassInHierarchy(Object value, String name) {
        for (Class<?> type = value.getClass(); type != null; type = type.getSuperclass()) {
            if (name.equals(type.getName())) return true;
        }
        return false;
    }

    private static boolean finite(float value) {
        return !Float.isNaN(value) && !Float.isInfinite(value);
    }

    private static void emit(String kind, long unitId, int teamId, int attackerTeamId, int frame) {
        int bit;
        switch (kind) {
            case "enemy_spotted": bit = 1; break;
            case "enemy_damage": bit = 2; break;
            case "construction_complete": bit = 4; break;
            case "unit_produced": bit = 8; break;
            default: throw new IllegalArgumentException(kind);
        }
        if ((alertMask & bit) == 0) return;
        long seq = NEXT_SEQ.incrementAndGet();
        String row = seq + "\t" + kind + "\t" + unitId + "\t" + teamId + "\t"
                + attackerTeamId + "\t" + frame;
        if (!EVENTS.offer(row)) {
            EVENTS.poll();
            EVENTS.offer(row);
        }
    }

    /** TCP-thread-safe drain; performs no game-object access. */
    static String drain() {
        StringBuilder result = new StringBuilder();
        String event;
        while ((event = EVENTS.poll()) != null) result.append(event).append('\n');
        return result.toString();
    }

    private static void reset() {
        initialized = false;
        lastFrame = -1;
        lastTeam = null;
        lastMap = null;
        BUILD_PROGRESS.clear();
        SEEN_UNIT_IDS.clear();
        DISCOVERED_ENEMY_IDS.clear();
        DAMAGE_FRAMES.clear();
        lastEnemyDamageAlertFrame = Long.MIN_VALUE;
        FACTORY_QUEUES.clear();
        PRODUCTION_BATCHES.clear();
        EVENTS.clear();
    }
}
