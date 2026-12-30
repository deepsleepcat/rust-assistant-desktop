package rwagent;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 语音播报队列的纯数据快照：不引用任何游戏类，供面板离线预览与游戏内 HUD 共用。
 * 数据由 rust-voice 通过 Agent 的 voice state 命令上报，真实播放由 rust-voice 完成。
 */
public final class VoiceQueueBridge {
    public static final class Entry {
        public final String kind;
        public final String unit;
        public final String category;
        public final int count;

        public Entry(String kind, String unit, String category, int count) {
            this.kind = clean(kind);
            this.unit = clean(unit);
            this.category = clean(category);
            this.count = Math.max(1, count);
        }

        private static String clean(String value) {
            if (value == null) return "";
            String trimmed = value.trim();
            return "-".equals(trimmed) ? "" : trimmed;
        }

        /** 面板与 HUD 展示的一句话描述，例如「发现敌方单位 · 坦克 ×2」。 */
        public String text() {
            StringBuilder sb = new StringBuilder(kindLabel(kind));
            String detail = !unit.isEmpty() ? unitLabel(unit)
                    : (!category.isEmpty() ? categoryLabel(category) : "");
            if (!detail.isEmpty()) sb.append(" · ").append(detail);
            if (count > 1) sb.append(" ×").append(count);
            return sb.toString();
        }
    }

    public static final class Snapshot {
        public final Entry playing;
        public final List<Entry> pending;
        private final int signature;

        public Snapshot(Entry playing, List<Entry> pending) {
            this.playing = playing;
            this.pending = Collections.unmodifiableList(new ArrayList<>(pending));
            int sig = 23;
            sig = 31 * sig + entryHash(playing);
            for (Entry entry : this.pending) sig = 31 * sig + entryHash(entry);
            this.signature = sig;
        }

        public int signature() {
            return signature;
        }

        private static int entryHash(Entry entry) {
            if (entry == null) return 0;
            int h = entry.kind.hashCode();
            h = 31 * h + entry.unit.hashCode();
            h = 31 * h + entry.category.hashCode();
            h = 31 * h + entry.count;
            return h;
        }

        public static Snapshot empty() {
            return new Snapshot(null, Collections.<Entry>emptyList());
        }

        /** 离线预览用演示队列。 */
        public static Snapshot demo() {
            List<Entry> pending = new ArrayList<>();
            pending.add(new Entry("enemy_damage", "", "land", 1));
            pending.add(new Entry("construction_complete", "landFactory", "building", 1));
            pending.add(new Entry("unit_produced", "tank", "land", 2));
            return new Snapshot(new Entry("enemy_spotted", "tank", "land", 1), pending);
        }
    }

    private VoiceQueueBridge() {}

    /**
     * 解析 rust-voice 上报的状态：{@code <playing>|<pending1>|<pending2>...}，
     * 每项为 {@code kind,unit,category,count}，空项为 {@code -}。
     */
    public static Snapshot parse(String payload) {
        if (payload == null) return Snapshot.empty();
        String trimmed = payload.trim();
        if (trimmed.isEmpty() || "-".equals(trimmed)) return Snapshot.empty();
        String[] parts = trimmed.split("\\|", -1);
        Entry playing = "-".equals(parts[0]) ? null : parseEntry(parts[0]);
        List<Entry> pending = new ArrayList<>();
        for (int i = 1; i < parts.length; i++) {
            String part = parts[i];
            if (part == null || part.isEmpty() || "-".equals(part)) continue;
            Entry entry = parseEntry(part);
            if (entry != null) pending.add(entry);
        }
        return new Snapshot(playing, pending);
    }

    private static Entry parseEntry(String value) {
        if (value == null) return null;
        String[] fields = value.split(",", -1);
        if (fields.length < 4) return null;
        String kind = fields[0].trim();
        if (kind.isEmpty()) return null;
        int count;
        try {
            count = Integer.parseInt(fields[3].trim());
        } catch (NumberFormatException e) {
            count = 1;
        }
        return new Entry(kind, fields[1], fields[2], count);
    }

    public static String kindLabel(String kind) {
        if (kind == null) return "语音播报";
        switch (kind) {
            case "enemy_spotted": return "发现敌方单位";
            case "enemy_damage": return "己方单位受击";
            case "construction_complete": return "建筑完工";
            case "unit_produced": return "单位生产完成";
            case "unit_destroyed": return "己方单位损失";
            case "enemy_destroyed": return "敌方单位摧毁";
            case "attack_wave": return "敌方进攻波次";
            default: return kind;
        }
    }

    public static String categoryLabel(String category) {
        if (category == null) return "";
        switch (category) {
            case "land": return "陆军";
            case "air": return "空军";
            case "sea": return "海军";
            case "amphibious": return "两栖";
            case "building": return "建筑";
            case "experimental": return "实验级";
            case "experimental_land": return "实验陆军";
            case "experimental_air": return "实验空军";
            case "experimental_sea": return "实验海军";
            case "experimental_amphibious": return "实验两栖";
            case "experimental_building": return "实验建筑";
            case "other": return "其他";
            case "mixed": return "混合";
            default: return category;
        }
    }

    private static final Map<String, String> UNIT_LABELS = new HashMap<>();

    static {
        put("tank", "坦克");
        put("heavyTank", "重型坦克");
        put("hoverTank", "悬浮坦克");
        put("heavyHoverTank", "重型悬浮坦克");
        put("laserTank", "激光坦克");
        put("plasmaTank", "等离子坦克");
        put("missileTank", "导弹坦克");
        put("mammothTank", "猛犸坦克");
        put("megaTank", "巨型坦克");
        put("experimentalTank", "实验坦克");
        put("experimentalHoverTank", "实验悬浮坦克");
        put("tankDestroyer", "坦克歼击车");
        put("artillery", "火炮");
        put("heavyArtillery", "重型火炮");
        put("mechArtillery", "机甲火炮");
        put("builder", "建造者");
        put("builderShip", "海上建造者");
        put("combatEngineer", "战斗工程师");
        put("mechEngineer", "机甲工程师");
        put("scout", "侦察者");
        put("helicopter", "直升机");
        put("lightGunship", "轻型武装直升机");
        put("experimentalGunship", "实验武装直升机");
        put("aaBeamGunship", "光束武装直升机");
        put("bomber", "轰炸机");
        put("interceptor", "拦截机");
        put("heavyInterceptor", "重型拦截机");
        put("dropship", "运输机");
        put("experimentalDropship", "实验运输机");
        put("amphibiousJet", "两栖战机");
        put("gunBoat", "机枪艇");
        put("gunShip", "炮艇");
        put("battleShip", "战列舰");
        put("heavyBattleship", "重型战列舰");
        put("missileShip", "导弹舰");
        put("heavyMissileShip", "重型导弹舰");
        put("airShip", "空中战舰");
        put("missileAirship", "导弹飞艇");
        put("submarine", "潜艇");
        put("attackSubmarine", "攻击潜艇");
        put("heavySub", "重型潜艇");
        put("lightSub", "轻型潜艇");
        put("nautilusSubmarine", "鹦鹉螺潜艇");
        put("hovercraft", "气垫船");
        put("commandCenter", "指挥中心");
        put("landFactory", "陆军工厂");
        put("airFactory", "空军基地");
        put("seaFactory", "海军工厂");
        put("mechFactory", "机械工厂");
        put("experimentalLandFactory", "实验工厂");
        put("extractor", "资源抽取器");
        put("extractorT1", "资源抽取器");
        put("extractorT2", "资源抽取器");
        put("extractorT3", "资源抽取器");
        put("fabricator", "资源制造仪");
        put("turret", "炮塔");
        put("turretT2", "炮塔");
        put("turretT3", "炮塔");
        put("antiAirTurret", "防空炮塔");
        put("antiAirTurretT2", "防空炮塔");
        put("laserDefence", "激光防御塔");
        put("repairbay", "修复湾");
        put("laboratory", "实验室");
        put("outpostT1", "前哨站");
        put("outpostT2", "前哨站");
        put("supplyDepot", "补给站");
        put("NukeLaucher", "核弹发射井");
        put("AntiNukeLaucher", "反核防御");
        put("mechGun", "机甲");
        put("mechMissile", "导弹机甲");
        put("mechFlame", "火焰机甲");
        put("mechLaser", "激光机甲");
        put("mechLightning", "闪电机甲");
        put("mechHeavyMissile", "重型导弹机甲");
        put("mechMinigun", "机枪机甲");
        put("mechBunker", "机甲碉堡");
        put("experimentalSpider", "实验蜘蛛");
        put("experimentalGunshipLanded", "实验武装直升机");
        put("fireBee", "火焰蜂");
        put("bugMelee", "虫族近战");
        put("bugRanged", "虫族远程");
        put("bugFly", "虫族飞行");
        put("bugNest", "虫巢");
    }

    private static void put(String key, String label) {
        UNIT_LABELS.put(key, label);
    }

    public static String unitLabel(String key) {
        if (key == null) return "";
        String label = UNIT_LABELS.get(key);
        return label != null ? label : key;
    }
}
