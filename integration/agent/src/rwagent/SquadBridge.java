package rwagent;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * 编队（控制组）的纯数据快照：不引用任何游戏类，供离线预览与游戏内 HUD 共用。
 * 真实游戏数据的读取与改绑在 {@link SquadGame} 中完成。
 */
public final class SquadBridge {
    public static final int GROUP_COUNT = 10;
    public static final int BIND_SELECT = 0;
    public static final int BIND_CREATE = 1;
    public static final int BIND_ADD = 2;
    public static final int BIND_COUNT = 3;

    public static final class UnitStack {
        public final String name;
        public final int count;

        public UnitStack(String name, int count) {
            this.name = name;
            this.count = count;
        }
    }

    public static final class GroupInfo {
        public final int index;
        public final String selectKey;
        public final String createKey;
        public final String addKey;
        public final int total;
        public final List<UnitStack> units;
        public final boolean empty;

        public GroupInfo(int index, String selectKey, String createKey, String addKey,
                         List<UnitStack> units) {
            this.index = index;
            this.selectKey = clean(selectKey);
            this.createKey = clean(createKey);
            this.addKey = clean(addKey);
            this.units = Collections.unmodifiableList(new ArrayList<>(units));
            int sum = 0;
            for (UnitStack stack : units) sum += stack.count;
            this.total = sum;
            this.empty = sum == 0;
        }

        private static String clean(String key) {
            return key == null || key.trim().isEmpty() ? "—" : key.trim();
        }

        public String key(int kind) {
            switch (kind) {
                case BIND_SELECT: return selectKey;
                case BIND_CREATE: return createKey;
                case BIND_ADD: return addKey;
                default: return "—";
            }
        }
    }

    public static final class Snapshot {
        public final List<GroupInfo> groups;
        public final int activeGroups;
        public final int totalUnits;
        private final int signature;

        public Snapshot(List<GroupInfo> groups) {
            this.groups = Collections.unmodifiableList(new ArrayList<>(groups));
            int active = 0;
            int total = 0;
            int sig = 17;
            for (GroupInfo group : groups) {
                if (!group.empty) active++;
                total += group.total;
                sig = 31 * sig + group.index;
                sig = 31 * sig + group.selectKey.hashCode();
                sig = 31 * sig + group.createKey.hashCode();
                sig = 31 * sig + group.addKey.hashCode();
                sig = 31 * sig + group.total;
                for (UnitStack stack : group.units) {
                    sig = 31 * sig + stack.name.hashCode();
                    sig = 31 * sig + stack.count;
                }
            }
            this.activeGroups = active;
            this.totalUnits = total;
            this.signature = sig;
        }

        public int signature() {
            return signature;
        }
    }

    private SquadBridge() {}

    /** 默认键位显示文本：1..9、0；创建为 CTRL+；追加为 SHIFT+。 */
    public static String defaultSelectKey(int index) {
        return digit(index);
    }

    public static String defaultCreateKey(int index) {
        return "CTRL+" + digit(index);
    }

    public static String defaultAddKey(int index) {
        return "SHIFT+" + digit(index);
    }

    private static String digit(int index) {
        return index == 9 ? "0" : String.valueOf(index + 1);
    }

    /** 离线预览/无游戏数据时的演示快照。 */
    public static Snapshot demo() {
        List<GroupInfo> groups = new ArrayList<>();
        for (int i = 0; i < GROUP_COUNT; i++) {
            List<UnitStack> units = new ArrayList<>();
            if (i == 0) {
                units.add(new UnitStack("坦克", 3));
                units.add(new UnitStack("机甲", 2));
            } else if (i == 1) {
                units.add(new UnitStack("建造车", 2));
            } else if (i == 2) {
                units.add(new UnitStack("战斗机", 4));
            } else if (i == 4) {
                units.add(new UnitStack("步兵", 6));
                units.add(new UnitStack("火箭兵", 2));
            }
            groups.add(new GroupInfo(i, defaultSelectKey(i), defaultCreateKey(i), defaultAddKey(i), units));
        }
        return new Snapshot(groups);
    }

    /** 游戏未处于可读状态时的空快照（保留默认键位显示）。 */
    public static Snapshot empty() {
        List<GroupInfo> groups = new ArrayList<>();
        for (int i = 0; i < GROUP_COUNT; i++) {
            groups.add(new GroupInfo(i, "—", "—", "—", new ArrayList<UnitStack>()));
        }
        return new Snapshot(groups);
    }
}
