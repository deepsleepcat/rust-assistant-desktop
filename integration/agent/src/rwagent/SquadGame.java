package rwagent;

import com.corrodinggames.rts.game.units.am;
import com.corrodinggames.rts.game.units.as;
import com.corrodinggames.rts.gameFramework.ac;
import com.corrodinggames.rts.gameFramework.ad;
import com.corrodinggames.rts.gameFramework.l;
import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 读取铁锈战争原生 10 个编队与编队快捷键，并在改绑后写回游戏 preferences.ini。
 */
public final class SquadGame {
    private static Field groupListField;
    private static boolean groupFieldChecked;
    private static Field groupMembersField;
    private static Class<?> groupMembersClass;

    private SquadGame() {}

    public static SquadBridge.Snapshot read() {
        try {
            l engine = l.B();
            if (engine == null || !engine.bG || engine.bs == null || engine.bS == null
                    || engine.bS.g == null || engine.bT == null) {
                return SquadBridge.empty();
            }
            List<?> groups = groupList(engine);
            if (groups == null) return SquadBridge.empty();

            List<SquadBridge.GroupInfo> out = new ArrayList<>(SquadBridge.GROUP_COUNT);
            ac keys = engine.bT;
            for (int i = 0; i < SquadBridge.GROUP_COUNT; i++) {
                String selectKey = bindingText(keys, SquadBridge.BIND_SELECT, i);
                String createKey = bindingText(keys, SquadBridge.BIND_CREATE, i);
                String addKey = bindingText(keys, SquadBridge.BIND_ADD, i);
                List<SquadBridge.UnitStack> stacks = new ArrayList<>();
                if (i < groups.size()) {
                    stacks = readUnits(groups.get(i));
                }
                out.add(new SquadBridge.GroupInfo(i, selectKey, createKey, addKey, stacks));
            }
            return new SquadBridge.Snapshot(out);
        } catch (Throwable t) {
            return SquadBridge.empty();
        }
    }

    private static List<?> groupList(l engine) {
        try {
            Object ui = engine.bS.g;
            if (ui == null) return null;
            if (!groupFieldChecked) {
                groupFieldChecked = true;
                try {
                    // 游戏同时存在类 gameFramework.f 与包 gameFramework.f，源码名会冲突，只能按运行时类反射
                    groupListField = ui.getClass().getDeclaredField("aA");
                    groupListField.setAccessible(true);
                } catch (Throwable ignore) {
                    groupListField = null;
                }
            }
            if (groupListField == null) return null;
            Object value = groupListField.get(ui);
            return value instanceof List ? (List<?>) value : null;
        } catch (Throwable t) {
            return null;
        }
    }

    private static List<SquadBridge.UnitStack> readUnits(Object groupObject) {
        Map<String, Integer> counts = new LinkedHashMap<>();
        try {
            if (groupObject == null) return new ArrayList<>();
            Field membersField = groupMembersField;
            if (membersField == null || groupMembersClass != groupObject.getClass()) {
                groupMembersClass = groupObject.getClass();
                try {
                    membersField = groupMembersClass.getField("a");
                } catch (Throwable ignore) {
                    membersField = null;
                }
                groupMembersField = membersField;
            }
            if (membersField == null) return new ArrayList<>();
            Object membersObj = membersField.get(groupObject);
            if (!(membersObj instanceof List)) return new ArrayList<>();
            List<?> members = (List<?>) membersObj;
            for (Object member : members) {
                if (!(member instanceof am)) continue;
                am unit = (am) member;
                if (unit.bV || unit.ej) continue;
                String name = unitName(unit);
                Integer old = counts.get(name);
                counts.put(name, old == null ? 1 : old + 1);
            }
        } catch (Throwable ignore) {
            // 读取失败时保留已统计到的部分
        }
        List<SquadBridge.UnitStack> out = new ArrayList<>(counts.size());
        for (Map.Entry<String, Integer> entry : counts.entrySet()) {
            out.add(new SquadBridge.UnitStack(entry.getKey(), entry.getValue()));
        }
        return out;
    }

    private static String unitName(am unit) {
        try {
            // 不能用 unit.c()：它返回带坐标/ID/队伍的调试字符串，单位移动时会变化，
            // 导致 HUD 签名每秒刷新并反复播放淡入动画（看起来一直在跳）。
            as type = unit.r();
            if (type != null) {
                String key = type.v();
                if (key != null && !key.trim().isEmpty()) {
                    String trimmed = key.trim();
                    String label = VoiceQueueBridge.unitLabel(trimmed);
                    if (label != null && !label.isEmpty() && !label.equals(trimmed)) return label;
                }
                String name = type.e();
                if (name != null && !name.trim().isEmpty()) return name.trim();
                if (key != null && !key.trim().isEmpty()) return key.trim();
            }
        } catch (Throwable ignore) {
            // 回退到类名
        }
        return unit.getClass().getSimpleName();
    }

    private static String bindingText(ac keys, int kind, int groupIndex) {
        try {
            ad[] arr;
            switch (kind) {
                case SquadBridge.BIND_CREATE: arr = keys.ak; break;
                case SquadBridge.BIND_ADD: arr = keys.aj; break;
                case SquadBridge.BIND_SELECT:
                default: arr = keys.ai; break;
            }
            if (arr == null || groupIndex >= arr.length || arr[groupIndex] == null) return "—";
            String text = arr[groupIndex].c();
            return text == null || text.trim().isEmpty() ? "—" : text.trim();
        } catch (Throwable t) {
            return "—";
        }
    }

    public static boolean keyboardSupport() {
        try {
            l engine = l.B();
            return engine != null && engine.bQ != null && engine.bQ.keyboardSupport;
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean rebind(int groupIndex, int bindKind, int androidKeyCode, int modifiers) {
        if (groupIndex < 0 || groupIndex >= SquadBridge.GROUP_COUNT) return false;
        if (bindKind < 0 || bindKind >= SquadBridge.BIND_COUNT) return false;
        if (androidKeyCode <= 0) return false;
        try {
            l engine = l.B();
            if (engine == null || engine.bT == null) return false;
            ac keys = engine.bT;
            ad[] arr;
            switch (bindKind) {
                case SquadBridge.BIND_CREATE: arr = keys.ak; break;
                case SquadBridge.BIND_ADD: arr = keys.aj; break;
                case SquadBridge.BIND_SELECT:
                default: arr = keys.ai; break;
            }
            if (arr == null || groupIndex >= arr.length || arr[groupIndex] == null) return false;
            ad target = arr[groupIndex];
            target.c.clear();
            // 最后一位 true 表示用户自定义：保存时写出真实键位而不是 DEFAULT
            target.a(androidKeyCode, 0, modifiers & 0x07, true);
            target.b = true;
            if (engine.bQ != null) {
                engine.bQ.saveToFileSystem();
            }
            return true;
        } catch (Throwable t) {
            return false;
        }
    }
}
