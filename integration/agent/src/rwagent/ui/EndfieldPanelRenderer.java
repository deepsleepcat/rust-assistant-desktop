package rwagent.ui;

import java.awt.BasicStroke;
import java.awt.Color;
import java.awt.Font;
import java.awt.GradientPaint;
import java.awt.Graphics2D;
import java.awt.LinearGradientPaint;
import java.awt.MultipleGradientPaint;
import java.awt.Paint;
import java.awt.Shape;
import java.awt.Stroke;
import java.awt.geom.Arc2D;
import java.awt.geom.Line2D;
import java.awt.geom.Rectangle2D;
import java.awt.image.BufferedImage;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import rwagent.SquadBridge;
import rwagent.VoiceQueueBridge;

/**
 * 「功能管理面板」的 Java2D 离屏渲染器。
 * 混合极性：深炭外壳 + 混凝土浅色工作表 + 暗色遥测侧栏；全部使用 endfield-ui 设计 Token。
 * 不依赖游戏类，可直接离线出图，后续可由 Agent 的 HUD Hook 复用同一套绘制代码。
 */
public final class EndfieldPanelRenderer {
    private EndfieldPanelRenderer() {}

    public static final int WIDTH = 1200;
    public static final int HEIGHT = 780;

    public static final String[] TAB_KEYS = {"voice", "combat", "display", "squad"};
    public static final String[] TAB_LABELS = {"语音播报", "作战提醒", "界面显示", "队伍编队"};

    /** 面板外编队 HUD 的逻辑宽度（高度随非空编队数量动态变化）。 */
    public static final int SQUAD_HUD_WIDTH = 236;

    private static final double PANEL_X = 70;
    private static final double PANEL_Y = 58;
    private static final double PANEL_W = 1060;
    private static final double PANEL_H = 664;
    private static final double TOP_BAR_H = 64;

    private static final double SHEET_X = PANEL_X + 20;
    private static final double SHEET_W = 708;
    private static final double SHEET_Y = PANEL_Y + TOP_BAR_H + 18 + 38 + 10;
    private static final double SHEET_BOTTOM = PANEL_Y + PANEL_H - 18;
    private static final double SHEET_H = SHEET_BOTTOM - SHEET_Y;

    private static final double RAIL_W = 296;
    private static final double RAIL_X = SHEET_X + SHEET_W + 16;
    private static final double RAIL_Y = SHEET_Y;
    private static final double RAIL_H = SHEET_H;
    private static final double RAIL_BOTTOM = RAIL_Y + RAIL_H;

    private static final double ROW_H = 60;
    private static final double SHEET_HEADER_H = 108;
    private static final double SHEET_FOOTER_H = 48;

    private static final int SQUAD_COLUMNS = 2;
    private static final int SQUAD_ROWS = 5;
    private static final double SQUAD_GAP = 6;
    private static final double SQUAD_PILL_H = 18;

    private static final Color VISION_RED = new Color(0xF14F53);

    private static final TerrainContours TERRAIN = new TerrainContours(2026);
    private static TerrainContours.Crop stageCrop;
    private static TerrainContours.Crop cardCrop;

    private static final class TabDef {
        final String eyebrow;
        final String title;
        final String subtitle;
        final String[][] features;
        final String railEyebrow;
        final String railValue;
        final String railTag;
        final String railKpi;
        final String railKpiLabel;
        final int railKind;

        TabDef(String eyebrow, String title, String subtitle, String[][] features,
               String railEyebrow, String railValue, String railTag, String railKpi, String railKpiLabel, int railKind) {
            this.eyebrow = eyebrow;
            this.title = title;
            this.subtitle = subtitle;
            this.features = features;
            this.railEyebrow = railEyebrow;
            this.railValue = railValue;
            this.railTag = railTag;
            this.railKpi = railKpi;
            this.railKpiLabel = railKpiLabel;
            this.railKind = railKind;
        }
    }

    private static final TabDef[] TABS = {
            new TabDef("// FEATURE CONTROL", "功能管理面板", "铁锈工坊 · 游戏内辅助终端",
                    new String[][]{
                            {"发现敌人提醒", "敌方单位进入视野时即时播报"},
                            {"己方受击提醒", "己方单位受到攻击时播报"},
                            {"建筑完工提醒", "建筑与防御设施完工时播报"},
                            {"单位生产完成", "生产队列完成时播报"},
                            {"己方单位损失", "己方单位被摧毁时播报"},
                            {"敌方单位摧毁", "敌方单位被摧毁时播报"},
                    },
                    "// VOICE ENGINE", "GEMINI", "ACTIVE VOICE PACK", "630", "整句语音条目 · VOICE LINES", 0),
            new TabDef("// COMBAT CONTROL", "作战提醒", "波次预测 · 视野侦察 · 采集日志",
                    new String[][]{
                            {"攻击波次预测", "预测敌方下一波进攻方向与时间"},
                            {"进攻路线标注", "在地图上标出预测的敌方进攻路径"},
                            {"视野侦察记录", "记录敌方单位进入视野的事件"},
                            {"自动采集日志", "自动记录采集与资源变化"},
                            {"战斗结算统计", "记录击杀、损失与资源消耗"},
                    },
                    "// WAVE RADAR", "FORECAST", "LIVE PREDICTION", "03", "预测波次 · NEXT WAVES", 1),
            new TabDef("// DISPLAY CONTROL", "界面显示", "HUD 外观 · 视野标注 · 快捷键提示",
                    new String[][]{
                            {"视野范围红圈", "用红圈标注己方单位的视野范围"},
                            {"编队单位显示", "在面板外显示各编队的单位构成"},
                            {"紧凑布局模式", "收起时仅保留标题栏"},
                            {"显示快捷键提示", "显示 Q / E 与 Space 键帽提示"},
                            {"面板半透明", "降低不透明度，避免遮挡游戏画面"},
                            {"隐藏原生提示", "隐藏与辅助面板重叠的原生提示"},
                    },
                    "// VISION OVERLAY", "VISION", "RED RING MARKER", "640", "视野半径 · VISION RADIUS", 2),
            new TabDef("// SQUAD CONTROL", "队伍编队", "编队单位 · 快捷键绑定 · 实时同步",
                    new String[][]{
                            {"", ""}, {"", ""}, {"", ""}, {"", ""}, {"", ""},
                            {"", ""}, {"", ""}, {"", ""}, {"", ""}, {"", ""},
                    },
                    "// SQUAD TELEMETRY", "GROUPS", "CONTROL GROUPS", "00", "已编排编队 · ACTIVE SQUADS", 3),
    };

    /** 离线预览：使用默认状态渲染带舞台背景的整图。 */
    public static BufferedImage render(float scale) {
        return render(scale, 0);
    }

    public static BufferedImage render(float scale, int tabIndex) {
        EndfieldPanelState state = new EndfieldPanelState();
        state.activeTab = tabIndex;
        return render(scale, state);
    }

    /** 离线预览/带背景整图。 */
    public static BufferedImage render(float scale, EndfieldPanelState state) {
        return renderInternal(scale, state, true);
    }

    /** 游戏内叠加层：透明背景，仅绘制面板本体与阴影，供 Slick 直接叠在游戏画面上。 */
    public static BufferedImage renderOverlay(float scale, EndfieldPanelState state) {
        return renderInternal(scale, state, false);
    }

    private static BufferedImage renderInternal(float scale, EndfieldPanelState state, boolean stage) {
        int pixelW = Math.round(WIDTH * scale);
        int pixelH = Math.round(HEIGHT * scale);
        BufferedImage image = new BufferedImage(pixelW, pixelH, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = image.createGraphics();
        try {
            EndfieldTheme.hints(g);
            g.scale(scale, scale);
            draw(g, state, stage);
        } finally {
            g.dispose();
        }
        return image;
    }

    /** 游戏内首次渲染前调用：从 Agent jar 资源加载 Saira 字体并选择中文字体。 */
    public static void initFontsFromResource() {
        EndfieldTheme.initResource("/fonts/Saira.ttf");
    }

    public static int tabIndex(String key) {
        for (int i = 0; i < TAB_KEYS.length; i++) {
            if (TAB_KEYS[i].equals(key)) return i;
        }
        return -1;
    }

    private static void draw(Graphics2D g, EndfieldPanelState state, boolean stage) {
        if (cardCrop == null) {
            cardCrop = TERRAIN.crop(RAIL_W, 222, 7.2, 3.1, 2.1, 10, 48, 36, 4);
        }
        if (stage) {
            if (stageCrop == null) {
                stageCrop = TERRAIN.crop(WIDTH, HEIGHT, 1.2, 4.6, 3.0, 13, 72, 48, 4);
            }
            drawStage(g);
        }
        drawPanel(g, state);
    }

    // ---- 命中测试（逻辑坐标 1200x780） ----

    public static int hitTab(double x, double y) {
        double top = PANEL_Y + TOP_BAR_H + 18;
        if (y < top || y > top + 38) return -1;
        for (int i = 0; i < TAB_LABELS.length; i++) {
            double left = SHEET_X + i * 108;
            if (x >= left && x <= left + 98) return i;
        }
        return -1;
    }

    public static int hitRow(int tabIndex, double x, double y) {
        if (tabIndex < 0 || tabIndex >= TABS.length) return -1;
        if (tabIndex == EndfieldPanelState.TAB_SQUAD) return -1;
        if (x < SHEET_X || x > SHEET_X + SHEET_W) return -1;
        double top = SHEET_Y + SHEET_HEADER_H;
        int count = TABS[tabIndex].features.length;
        if (y < top || y >= top + count * ROW_H) return -1;
        return (int) ((y - top) / ROW_H);
    }

    /** 命中编队卡片中的快捷键胶囊：返回 groupIndex * 10 + bindKind，否则 -1。 */
    public static int hitSquadBinding(double x, double y) {
        for (int i = 0; i < SquadBridge.GROUP_COUNT; i++) {
            Rectangle2D card = squadCardRect(i);
            if (!card.contains(x, y)) continue;
            for (int kind = 0; kind < SquadBridge.BIND_COUNT; kind++) {
                if (squadPillRect(card, kind).contains(x, y)) {
                    return i * 10 + kind;
                }
            }
        }
        return -1;
    }

    private static Rectangle2D squadCardRect(int index) {
        double bodyX = SHEET_X + 24;
        double bodyY = SHEET_Y + SHEET_HEADER_H;
        double bodyW = SHEET_W - 48;
        double bodyH = SHEET_H - SHEET_HEADER_H - SHEET_FOOTER_H;
        double cardW = (bodyW - SQUAD_GAP * (SQUAD_COLUMNS - 1)) / SQUAD_COLUMNS;
        double cardH = (bodyH - SQUAD_GAP * (SQUAD_ROWS - 1)) / SQUAD_ROWS;
        // 列优先：左列编队 1-5，右列编队 6-10
        int col = index / SQUAD_ROWS;
        int row = index % SQUAD_ROWS;
        double x = bodyX + col * (cardW + SQUAD_GAP);
        double y = bodyY + row * (cardH + SQUAD_GAP);
        return new Rectangle2D.Double(x, y, cardW, cardH);
    }

    private static Rectangle2D squadPillRect(Rectangle2D card, int kind) {
        double pad = 10;
        double gap = 4;
        double pillW = (card.getWidth() - pad * 2 - gap * 2) / 3.0;
        double x = card.getX() + pad + kind * (pillW + gap);
        double y = card.getY() + 24;
        return new Rectangle2D.Double(x, y, pillW, SQUAD_PILL_H);
    }

    public static boolean hitClose(double x, double y) {
        double cx = PANEL_X + PANEL_W - 22 - 17;
        double cy = PANEL_Y + TOP_BAR_H / 2;
        return Math.hypot(x - cx, y - cy) <= 20;
    }

    public static boolean hitApply(double x, double y) {
        double footerY = SHEET_Y + SHEET_H - SHEET_FOOTER_H;
        double cy = footerY + SHEET_FOOTER_H / 2;
        double pillX = SHEET_X + SHEET_W - 24 - 148;
        return x >= pillX - 6 && x <= pillX + 154 && y >= cy - 24 && y <= cy + 24;
    }

    public static boolean hitPanel(double x, double y) {
        return x >= PANEL_X && x <= PANEL_X + PANEL_W && y >= PANEL_Y && y <= PANEL_Y + PANEL_H;
    }

    // ---- 舞台 ----

    private static void drawStage(Graphics2D g) {
        g.setPaint(new GradientPaint(0, 0, new Color(0x111111), 0, HEIGHT, new Color(0x0A0A0A)));
        g.fill(new Rectangle2D.Double(0, 0, WIDTH, HEIGHT));
        Shape full = new Rectangle2D.Double(0, 0, WIDTH, HEIGHT);
        EndfieldTheme.drawContours(g, full, stageCrop, 0, 0, 1, 1,
                EndfieldTheme.rgba(255, 255, 255, 0.055f), EndfieldTheme.rgba(255, 255, 255, 0.10f), 0.9f, 1.4f);

        // 四角对位十字标
        Color mark = EndfieldTheme.rgba(255, 255, 255, 0.22f);
        drawCross(g, PANEL_X - 12, PANEL_Y - 12, 7, mark);
        drawCross(g, PANEL_X + PANEL_W + 12, PANEL_Y - 12, 7, mark);
        drawCross(g, PANEL_X - 12, PANEL_Y + PANEL_H + 12, 7, mark);
        drawCross(g, PANEL_X + PANEL_W + 12, PANEL_Y + PANEL_H + 12, 7, mark);
    }

    private static void drawCross(Graphics2D g, double cx, double cy, double arm, Color color) {
        Stroke old = g.getStroke();
        g.setStroke(new BasicStroke(1f));
        g.setColor(color);
        g.draw(new Line2D.Double(cx - arm, cy, cx + arm, cy));
        g.draw(new Line2D.Double(cx, cy - arm, cx, cy + arm));
        g.setStroke(old);
    }

    // ---- 面板外壳 ----

    private static void drawPanel(Graphics2D g, EndfieldPanelState state) {
        Shape panel = EndfieldTheme.roundRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H, 4);
        EndfieldTheme.ambientShadow(g, PANEL_X, PANEL_Y, PANEL_W, PANEL_H, 4);
        EndfieldTheme.fill(g, panel, EndfieldTheme.BG2);

        // 顶部微亮过渡
        {
            Shape oldClip = g.getClip();
            g.clip(panel);
            Paint paint = new LinearGradientPaint(0f, (float) PANEL_Y, 0f, (float) (PANEL_Y + 150),
                    new float[]{0f, 1f}, new Color[]{EndfieldTheme.rgba(255, 255, 255, 0.045f), EndfieldTheme.rgba(255, 255, 255, 0f)});
            g.setPaint(paint);
            g.fill(new Rectangle2D.Double(PANEL_X, PANEL_Y, PANEL_W, 150));
            g.setClip(oldClip);
        }

        drawTopBar(g, panel);
        drawTabs(g, state.activeTab);
        drawSheet(g, state);
        drawRail(g, state);

        EndfieldTheme.stroke(g, panel, EndfieldTheme.rgba(255, 255, 255, 0.16f), 1f);
    }

    private static void drawTopBar(Graphics2D g, Shape panel) {
        Shape bar = new Rectangle2D.Double(PANEL_X, PANEL_Y, PANEL_W, TOP_BAR_H);
        {
            Shape oldClip = g.getClip();
            g.clip(panel);
            g.clip(bar);
            g.setColor(EndfieldTheme.BG3);
            g.fill(bar);
            EndfieldTheme.stripes(g, bar, 9, 1f, EndfieldTheme.rgba(255, 255, 255, 0.035f));
            g.setClip(oldClip);
        }
        // 底部分隔线
        g.setColor(EndfieldTheme.rgba(255, 255, 255, 0.10f));
        g.setStroke(new BasicStroke(1f));
        g.draw(new Line2D.Double(PANEL_X, PANEL_Y + TOP_BAR_H, PANEL_X + PANEL_W, PANEL_Y + TOP_BAR_H));

        double cy = PANEL_Y + TOP_BAR_H / 2;
        // 黄色方形标记
        EndfieldTheme.fill(g, new Rectangle2D.Double(PANEL_X + 22, cy - 5, 10, 10), EndfieldTheme.YELLOW);
        EndfieldTheme.text(g, "// FIELD ASSIST TERMINAL", (float) (PANEL_X + 42), (float) (cy + 4),
                10.5f, Font.PLAIN, EndfieldTheme.WIDER, 0.16f, EndfieldTheme.INK4);

        // 关闭圆形按钮
        double closeD = 34;
        double closeCx = PANEL_X + PANEL_W - 22 - closeD / 2;
        EndfieldTheme.fill(g, EndfieldTheme.circle(closeCx, cy, closeD), EndfieldTheme.BG4);
        EndfieldTheme.stroke(g, EndfieldTheme.circle(closeCx, cy, closeD), EndfieldTheme.BORDER_STRONG, 1f);
        Stroke old = g.getStroke();
        g.setStroke(new BasicStroke(1.7f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        g.setColor(EndfieldTheme.INK2);
        double xr = 5.5;
        g.draw(new Line2D.Double(closeCx - xr, cy - xr, closeCx + xr, cy + xr));
        g.draw(new Line2D.Double(closeCx + xr, cy - xr, closeCx - xr, cy + xr));
        g.setStroke(old);

        // 状态胶囊（双环内描边）
        double pillW = 148;
        double pillH = 30;
        double pillX = PANEL_X + PANEL_W - 22 - closeD - 14 - pillW;
        double pillY = cy - pillH / 2;
        EndfieldTheme.fill(g, EndfieldTheme.capsule(pillX, pillY, pillW, pillH), EndfieldTheme.rgba(255, 255, 255, 0.04f));
        EndfieldTheme.stroke(g, EndfieldTheme.capsule(pillX, pillY, pillW, pillH), EndfieldTheme.BORDER_STRONG, 1f);
        EndfieldTheme.fill(g, EndfieldTheme.circle(pillX + 18, cy, 13), EndfieldTheme.rgba(0, 255, 162, 0.18f));
        EndfieldTheme.fill(g, EndfieldTheme.circle(pillX + 18, cy, 7), EndfieldTheme.TRICOLOR_MINT);
        EndfieldTheme.text(g, "LINK ACTIVE", (float) (pillX + 32), (float) (cy + 3.6),
                10f, Font.BOLD, EndfieldTheme.WIDER, 0.12f, EndfieldTheme.INK2);
    }

    // ---- 页签（键帽） ----

    private static void drawTabs(Graphics2D g, int activeIndex) {
        double y = PANEL_Y + TOP_BAR_H + 18;
        double x = SHEET_X;
        for (int i = 0; i < TAB_LABELS.length; i++) {
            boolean active = i == activeIndex;
            double keySize = 22;
            EndfieldTheme.fill(g, EndfieldTheme.roundRect(x, y + 4, keySize, keySize, 3),
                    active ? EndfieldTheme.YELLOW_CTA : EndfieldTheme.BG5);
            if (!active) {
                EndfieldTheme.stroke(g, EndfieldTheme.roundRect(x, y + 4, keySize, keySize, 3),
                        EndfieldTheme.BORDER, 1f);
            }
            EndfieldTheme.textCentered(g, String.valueOf(i + 1), (float) (x + keySize / 2), (float) (y + 4 + 15),
                    11f, Font.BOLD, EndfieldTheme.WIDE, 0f,
                    active ? EndfieldTheme.ON_YELLOW : EndfieldTheme.INK3);
            float labelX = (float) (x + keySize + 8);
            float endX = EndfieldTheme.text(g, TAB_LABELS[i], labelX, (float) (y + 20), 12.5f,
                    active ? Font.BOLD : Font.PLAIN, 1f, 0f,
                    active ? EndfieldTheme.INK1 : new Color(0xA6A6A6));
            double tabW = (endX - x) + 18;
            if (active) {
                EndfieldTheme.fill(g, new Rectangle2D.Double(x, y + 36, tabW - 4, 2), EndfieldTheme.YELLOW_CTA);
            }
            x += tabW + 10;
        }

        // 右侧键帽提示：Q / E 切换
        double hintRight = SHEET_X + SHEET_W;
        float switchLabelW = EndfieldTheme.measure(g, "切换", 10.5f, Font.PLAIN, 1f, 0f);
        double hintStart = hintRight - switchLabelW - 8 - 18 - 4 - 18;
        drawKeyHint(g, hintStart, y + 7, 18, "Q");
        drawKeyHint(g, hintStart + 22, y + 7, 18, "E");
        EndfieldTheme.text(g, "切换", (float) (hintStart + 48), (float) (y + 20), 10.5f,
                Font.PLAIN, 1f, 0f, EndfieldTheme.INK4);
    }

    private static void drawKeyHint(Graphics2D g, double x, double y, double size, String label) {
        EndfieldTheme.fill(g, EndfieldTheme.roundRect(x, y, size, size, 3), EndfieldTheme.BG5);
        EndfieldTheme.stroke(g, EndfieldTheme.roundRect(x, y, size, size, 3), EndfieldTheme.BORDER, 1f);
        EndfieldTheme.textCentered(g, label, (float) (x + size / 2), (float) (y + 12.6),
                9.5f, Font.BOLD, EndfieldTheme.WIDE, 0f, EndfieldTheme.INK3);
    }

    // ---- 混凝土工作表 ----

    private static void drawSheet(Graphics2D g, EndfieldPanelState state) {
        int tabIndex = state.activeTab;
        TabDef tab = TABS[tabIndex];
        Shape sheet = EndfieldTheme.roundRect(SHEET_X, SHEET_Y, SHEET_W, SHEET_H, 2);
        EndfieldTheme.fill(g, sheet, EndfieldTheme.L_BG2);
        EndfieldTheme.stroke(g, sheet, EndfieldTheme.L_BORDER, 1f);

        double x = SHEET_X;
        double y = SHEET_Y;

        // 表头
        EndfieldTheme.text(g, tab.eyebrow, (float) (x + 24), (float) (y + 34), 10f,
                Font.PLAIN, EndfieldTheme.WIDER, 0.16f, EndfieldTheme.YELLOW_INK);
        EndfieldTheme.text(g, tab.title, (float) (x + 24), (float) (y + 74), 25f,
                Font.BOLD, 1f, 0f, EndfieldTheme.L_INK1);
        EndfieldTheme.text(g, tab.subtitle, (float) (x + 24), (float) (y + 96), 11.5f,
                Font.PLAIN, 1f, 0f, EndfieldTheme.L_INK3);

        // 表头右侧胶囊：已启用数量
        double badgeW = 132;
        double badgeH = 26;
        double badgeX = x + SHEET_W - 24 - badgeW;
        double badgeY = y + 30;
        EndfieldTheme.fill(g, EndfieldTheme.capsule(badgeX, badgeY, badgeW, badgeH), EndfieldTheme.L_BG3);
        EndfieldTheme.stroke(g, EndfieldTheme.capsule(badgeX, badgeY, badgeW, badgeH), EndfieldTheme.L_BORDER, 1f);
        String badgeText = String.format("%02d / %02d ACTIVE", state.enabledCount(tabIndex), tab.features.length);
        float badgeTextW = EndfieldTheme.measure(g, badgeText, 10f, Font.BOLD, EndfieldTheme.WIDE, 0.08f);
        double badgeGroupW = 6 + 8 + badgeTextW;
        double badgeGx = badgeX + (badgeW - badgeGroupW) / 2;
        EndfieldTheme.fill(g, new Rectangle2D.Double(badgeGx, badgeY + badgeH / 2 - 3, 6, 6), EndfieldTheme.YELLOW_CTA);
        EndfieldTheme.text(g, badgeText, (float) (badgeGx + 14), (float) (badgeY + badgeH / 2 + 3.6),
                10f, Font.BOLD, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.L_INK2);

        // 表头分隔线
        g.setColor(EndfieldTheme.L_BORDER_SUBTLE);
        g.setStroke(new BasicStroke(1f));
        double headerLineY = y + SHEET_HEADER_H;
        g.draw(new Line2D.Double(x + 24, headerLineY, x + SHEET_W - 24, headerLineY));

        // 功能行 / 编队卡片
        if (tabIndex == EndfieldPanelState.TAB_SQUAD) {
            drawSquadCards(g, state);
        } else {
            for (int i = 0; i < tab.features.length; i++) {
                drawRow(g, i, x + 24, headerLineY + i * ROW_H, SHEET_W - 48, tab.features[i], state.isOn(tabIndex, i),
                        i == 0, i == tab.features.length - 1);
            }
        }

        // 页脚固定在卡片底部（作战提醒只有 5 行时也不上浮）
        drawSheetFooter(g, x, SHEET_Y + SHEET_H - SHEET_FOOTER_H, SHEET_W, state.capturing());
    }

    private static void drawSquadCards(Graphics2D g, EndfieldPanelState state) {
        SquadBridge.Snapshot snapshot = state.squad;
        for (int i = 0; i < SquadBridge.GROUP_COUNT; i++) {
            SquadBridge.GroupInfo group = snapshot != null && i < snapshot.groups.size()
                    ? snapshot.groups.get(i) : null;
            boolean empty = group == null || group.empty;
            Rectangle2D card = squadCardRect(i);
            Shape cardShape = EndfieldTheme.roundRect(card.getX(), card.getY(), card.getWidth(), card.getHeight(), 3);
            EndfieldTheme.fill(g, cardShape, empty ? EndfieldTheme.L_BG3 : EndfieldTheme.L_BG1);
            EndfieldTheme.stroke(g, cardShape, empty ? EndfieldTheme.L_BORDER_SUBTLE : EndfieldTheme.L_BORDER, 1f);
            if (!empty) {
                EndfieldTheme.fill(g, new Rectangle2D.Double(card.getX() + 1, card.getY() + 11, 2, card.getHeight() - 22),
                        EndfieldTheme.YELLOW_CTA);
            }

            String indexLabel = String.format("编队 %02d", i + 1);
            EndfieldTheme.text(g, indexLabel, (float) (card.getX() + 12), (float) (card.getY() + 18),
                    12.5f, Font.BOLD, 1f, 0f, empty ? EndfieldTheme.L_INK3 : EndfieldTheme.L_INK1);
            String countLabel = empty ? "空编队" : (group.total + " 单位");
            EndfieldTheme.textRight(g, countLabel, (float) (card.getX() + card.getWidth() - 10),
                    (float) (card.getY() + 18), 9.5f, Font.BOLD, EndfieldTheme.WIDE, 0.06f,
                    empty ? EndfieldTheme.L_INK4 : EndfieldTheme.L_INK2);

            String[] labels = {"选择", "创建", "追加"};
            String[] keys = {
                    group == null ? "—" : group.selectKey,
                    group == null ? "—" : group.createKey,
                    group == null ? "—" : group.addKey,
            };
            for (int kind = 0; kind < SquadBridge.BIND_COUNT; kind++) {
                Rectangle2D pill = squadPillRect(card, kind);
                Shape pillShape = EndfieldTheme.capsule(pill.getX(), pill.getY(), pill.getWidth(), pill.getHeight());
                boolean capture = state.capturing() && state.captureGroup == i && state.captureKind == kind;
                if (capture) {
                    EndfieldTheme.fill(g, pillShape, EndfieldTheme.YELLOW_CTA);
                    EndfieldTheme.stroke(g, pillShape, EndfieldTheme.YELLOW_INK, 1.2f);
                    EndfieldTheme.textCentered(g, "按下新按键…", (float) (pill.getX() + pill.getWidth() / 2),
                            (float) (pill.getY() + 12.4), 8.6f, Font.BOLD, 1f, 0f, EndfieldTheme.ON_YELLOW);
                } else {
                    EndfieldTheme.fill(g, pillShape, EndfieldTheme.L_BG3);
                    EndfieldTheme.stroke(g, pillShape, EndfieldTheme.L_BORDER, 1f);
                    float labelSize = 8.3f;
                    float keySize = 9.4f;
                    float labelW = EndfieldTheme.measure(g, labels[kind], labelSize, Font.PLAIN, 1f, 0f);
                    float gap = 4f;
                    float maxW = (float) pill.getWidth() - 8f;
                    String keyText = keys[kind];
                    float keyW = EndfieldTheme.measure(g, keyText, keySize, Font.BOLD, 1.02f, 0f);
                    if (labelW + gap + keyW > maxW) {
                        keyText = truncate(g, keyText, keySize, Font.BOLD, 1.02f, 0f,
                                Math.max(10f, maxW - labelW - gap));
                        keyW = EndfieldTheme.measure(g, keyText, keySize, Font.BOLD, 1.02f, 0f);
                    }
                    float totalW = labelW + gap + keyW;
                    float textX = (float) (pill.getX() + (pill.getWidth() - totalW) / 2.0);
                    float baseline = (float) (pill.getY() + 12.4);
                    EndfieldTheme.text(g, labels[kind], textX, baseline, labelSize, Font.PLAIN, 1f, 0f,
                            EndfieldTheme.L_INK3);
                    EndfieldTheme.text(g, keyText, textX + labelW + gap, baseline, keySize, Font.BOLD, 1.02f, 0f,
                            EndfieldTheme.L_INK1);
                }
            }

            String composition = truncate(g, composition(group), 9.5f, Font.PLAIN, 1f, 0f,
                    (float) (card.getWidth() - 20));
            EndfieldTheme.text(g, composition, (float) (card.getX() + 10), (float) (card.getY() + 57.2),
                    9.5f, Font.PLAIN, 1f, 0f, empty ? EndfieldTheme.L_INK4 : EndfieldTheme.L_INK3);
        }
    }

    private static String composition(SquadBridge.GroupInfo group) {
        if (group == null || group.empty || group.units == null || group.units.isEmpty()) {
            return "— 空编队 —";
        }
        StringBuilder sb = new StringBuilder();
        for (SquadBridge.UnitStack stack : group.units) {
            if (sb.length() > 0) sb.append(" · ");
            sb.append(stack.name).append(" ×").append(stack.count);
        }
        return sb.toString();
    }

    private static String truncate(Graphics2D g, String text, float size, int style, float stretch,
                                   float trackingEm, float maxWidth) {
        if (text == null || text.isEmpty()) return "";
        if (EndfieldTheme.measure(g, text, size, style, stretch, trackingEm) <= maxWidth) return text;
        String ellipsis = "…";
        float ellipsisW = EndfieldTheme.measure(g, ellipsis, size, style, stretch, trackingEm);
        if (maxWidth <= ellipsisW) return ellipsis;
        int lo = 0;
        int hi = text.length();
        while (lo < hi) {
            int mid = (lo + hi + 1) / 2;
            String candidate = text.substring(0, mid) + ellipsis;
            if (EndfieldTheme.measure(g, candidate, size, style, stretch, trackingEm) <= maxWidth) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        return text.substring(0, lo) + ellipsis;
    }

    private static void drawRow(Graphics2D g, int index, double x, double y, double w,
                                String[] feature, boolean on, boolean highlighted, boolean last) {
        if (highlighted) {
            EndfieldTheme.fillRound(g, x - 12, y + 4, w + 24, ROW_H - 8, 2, EndfieldTheme.L_ACTIVE_ROW);
            EndfieldTheme.fill(g, new Rectangle2D.Double(x - 12, y + 14, 2, ROW_H - 28), EndfieldTheme.YELLOW_CTA);
        }
        String idx = String.format("%02d", index + 1);
        EndfieldTheme.text(g, idx, (float) (x + 4), (float) (y + 36), 11f, Font.BOLD,
                EndfieldTheme.WIDE, 0.04f, highlighted ? EndfieldTheme.YELLOW_INK : EndfieldTheme.L_INK4);
        EndfieldTheme.text(g, feature[0], (float) (x + 36), (float) (y + 26), 13.5f,
                Font.BOLD, 1f, 0f, EndfieldTheme.L_INK1);
        EndfieldTheme.text(g, feature[1], (float) (x + 36), (float) (y + 45), 11f,
                Font.PLAIN, 1f, 0f, EndfieldTheme.L_INK3);

        double trackW = 40;
        double trackH = 22;
        double trackX = x + w - 8 - trackW;
        double trackY = y + (ROW_H - trackH) / 2;
        EndfieldTheme.textRight(g, on ? "ON" : "OFF", (float) (trackX - 12), (float) (y + 34),
                9.5f, Font.BOLD, EndfieldTheme.WIDE, 0.1f,
                on ? EndfieldTheme.L_INK2 : EndfieldTheme.L_INK4);
        if (on) {
            EndfieldTheme.fill(g, EndfieldTheme.capsule(trackX, trackY, trackW, trackH), EndfieldTheme.L_INK1);
            EndfieldTheme.fill(g, EndfieldTheme.circle(trackX + 29, trackY + 11, 16), EndfieldTheme.YELLOW_CTA);
        } else {
            EndfieldTheme.fill(g, EndfieldTheme.capsule(trackX, trackY, trackW, trackH), EndfieldTheme.L_BG5);
            EndfieldTheme.stroke(g, EndfieldTheme.capsule(trackX, trackY, trackW, trackH), new Color(0xB8B8B8), 1f);
            EndfieldTheme.fill(g, EndfieldTheme.circle(trackX + 11, trackY + 11, 16), EndfieldTheme.L_BG1);
            EndfieldTheme.stroke(g, EndfieldTheme.circle(trackX + 11, trackY + 11, 16), new Color(0xA7A7A7), 1f);
        }

        if (!last) {
            g.setColor(EndfieldTheme.L_BORDER_SUBTLE);
            g.setStroke(new BasicStroke(1f));
            g.draw(new Line2D.Double(x, y + ROW_H, x + w, y + ROW_H));
        }
    }

    private static void drawSheetFooter(Graphics2D g, double sheetX, double footerY, double sheetW,
                                        boolean capturing) {
        g.setColor(EndfieldTheme.L_BORDER);
        g.setStroke(new BasicStroke(1f));
        g.draw(new Line2D.Double(sheetX + 24, footerY, sheetX + sheetW - 24, footerY));
        double cy = footerY + SHEET_FOOTER_H / 2;

        // 左侧键帽提示
        double keyX = sheetX + 24;
        double keyW = capturing ? 36 : 44;
        double keyH = 18;
        double keyY = cy - keyH / 2;
        EndfieldTheme.fill(g, EndfieldTheme.roundRect(keyX, keyY, keyW, keyH, 3), EndfieldTheme.L_BG3);
        EndfieldTheme.stroke(g, EndfieldTheme.roundRect(keyX, keyY, keyW, keyH, 3), EndfieldTheme.L_BORDER, 1f);
        EndfieldTheme.textCentered(g, capturing ? "ESC" : "Space", (float) (keyX + keyW / 2), (float) (cy + 3.4),
                9f, Font.BOLD, EndfieldTheme.WIDE, 0.02f, EndfieldTheme.L_INK3);
        EndfieldTheme.text(g, capturing ? "按下新按键改绑 · ESC 取消" : "切换功能",
                (float) (keyX + keyW + 8), (float) (cy + 4),
                10.5f, Font.PLAIN, 1f, 0f, EndfieldTheme.L_INK3);

        // 右侧双环胶囊主操作
        double pillW = 148;
        double pillH = 36;
        double pillX = sheetX + sheetW - 24 - pillW;
        double pillY = cy - pillH / 2;
        EndfieldTheme.stroke(g, EndfieldTheme.roundRect(pillX - 4, pillY - 4, pillW + 8, pillH + 8, 22),
                EndfieldTheme.rgba(25, 25, 25, 0.28f), 1f);
        EndfieldTheme.fill(g, EndfieldTheme.capsule(pillX, pillY, pillW, pillH), EndfieldTheme.YELLOW_CTA);

        String label = "应用配置";
        float textW = EndfieldTheme.measure(g, label, 12f, Font.BOLD, 1f, 0f);
        double groupW = 33 + textW;
        double gx = pillX + (pillW - groupW) / 2;
        EndfieldTheme.fill(g, EndfieldTheme.circle(gx + 1.5, cy, 3), EndfieldTheme.ON_YELLOW);
        g.setColor(EndfieldTheme.rgba(20, 20, 20, 0.7f));
        g.setStroke(new BasicStroke(1f));
        g.draw(new Line2D.Double(gx + 7, cy, gx + 25, cy));
        EndfieldTheme.text(g, label, (float) (gx + 33), (float) (cy + 4.5), 12f, Font.BOLD,
                1f, 0f, EndfieldTheme.ON_YELLOW);
    }

    // ---- 右侧遥测栏 ----

    private static void drawRail(Graphics2D g, EndfieldPanelState state) {
        EndfieldTheme.textRight(g, "// LIVE TELEMETRY", (float) (RAIL_X + RAIL_W),
                (float) (PANEL_Y + TOP_BAR_H + 18 + 20), 10f, Font.PLAIN, EndfieldTheme.WIDER, 0.16f,
                EndfieldTheme.INK4);
        drawOverviewCard(g, state);
        drawStatusCard(g, state);
    }

    private static void drawOverviewCard(Graphics2D g, EndfieldPanelState state) {
        TabDef tab = TABS[state.activeTab];
        double x = RAIL_X;
        double y = RAIL_Y;
        double w = RAIL_W;
        double h = 222;
        Shape card = EndfieldTheme.roundRect(x, y, w, h, 2);
        EndfieldTheme.fill(g, card, EndfieldTheme.BG3);

        // 等高线底纹 + 左侧可读性渐变
        EndfieldTheme.drawContours(g, card, cardCrop, x, y, 1, 1,
                EndfieldTheme.rgba(255, 255, 255, 0.09f), EndfieldTheme.rgba(255, 255, 255, 0.16f), 0.9f, 1.35f);
        {
            Shape oldClip = g.getClip();
            g.clip(card);
            Paint fade = new LinearGradientPaint(
                    (float) x, (float) y, (float) (x + w * 0.95), (float) y,
                    new float[]{0f, 0.55f, 1f},
                    new Color[]{EndfieldTheme.rgba(25, 25, 25, 0.95f), EndfieldTheme.rgba(25, 25, 25, 0.72f),
                            EndfieldTheme.rgba(25, 25, 25, 0.18f)},
                    MultipleGradientPaint.CycleMethod.NO_CYCLE);
            g.setPaint(fade);
            g.fill(card);
            g.setClip(oldClip);
        }
        if (tab.railKind == 1) drawWaveRadar(g, x + w - 70, y + 124);
        if (tab.railKind == 2) drawVisionRing(g, x + w - 68, y + 128, 44);
        if (tab.railKind == 3) drawSquadKeyGrid(g, x + w - 18 - 76, y + 88, state);
        EndfieldTheme.stroke(g, card, EndfieldTheme.BORDER, 1f);

        EndfieldTheme.text(g, tab.railEyebrow, (float) (x + 18), (float) (y + 28), 10f,
                Font.PLAIN, EndfieldTheme.WIDER, 0.14f, EndfieldTheme.INK4);
        EndfieldTheme.text(g, tab.railValue, (float) (x + 18), (float) (y + 62), 25f,
                Font.BOLD, EndfieldTheme.WIDE, 0.02f, EndfieldTheme.INK1);

        // 小胶囊标签
        double tagX = x + 18;
        double tagY = y + 74;
        double tagH = 22;
        float tagTextW = EndfieldTheme.measure(g, tab.railTag, 9f, Font.BOLD, EndfieldTheme.WIDE, 0.1f);
        double tagW = Math.max(126, tagTextW + 26);
        EndfieldTheme.fill(g, EndfieldTheme.capsule(tagX, tagY, tagW, tagH), EndfieldTheme.rgba(242, 226, 0, 0.14f));
        EndfieldTheme.stroke(g, EndfieldTheme.capsule(tagX, tagY, tagW, tagH), EndfieldTheme.rgba(242, 226, 0, 0.5f), 1f);
        EndfieldTheme.textCentered(g, tab.railTag, (float) (tagX + tagW / 2), (float) (tagY + 14.6),
                9f, Font.BOLD, EndfieldTheme.WIDE, 0.1f, EndfieldTheme.YELLOW);

        // 大号 KPI 数字
        String kpi = tab.railKind == 3 && state.squad != null
                ? String.format("%02d", state.squad.activeGroups) : tab.railKpi;
        EndfieldTheme.text(g, kpi, (float) (x + 18), (float) (y + 160), 52f,
                Font.BOLD, EndfieldTheme.WIDE, -0.01f, EndfieldTheme.INK1);
        EndfieldTheme.text(g, tab.railKpiLabel, (float) (x + 18), (float) (y + 182), 10.5f,
                Font.PLAIN, 1f, 0.02f, EndfieldTheme.INK3);

        // 1:1:4 三色注册细线
        double ruleY = y + 200;
        EndfieldTheme.fill(g, new Rectangle2D.Double(x + 18, ruleY, 22, 2), EndfieldTheme.TRICOLOR_MAGENTA);
        EndfieldTheme.fill(g, new Rectangle2D.Double(x + 42, ruleY, 22, 2), EndfieldTheme.YELLOW);
        EndfieldTheme.fill(g, new Rectangle2D.Double(x + 66, ruleY, 88, 2), EndfieldTheme.TRICOLOR_MINT);
    }

    /** 作战提醒页签的波次雷达装饰。 */
    private static void drawWaveRadar(Graphics2D g, double cx, double cy) {
        Stroke old = g.getStroke();
        g.setStroke(new BasicStroke(1f));
        for (int i = 0; i < 3; i++) {
            double r = 18 + i * 14;
            g.setColor(EndfieldTheme.rgba(255, 250, 0, 0.38f - i * 0.10f));
            g.draw(new Arc2D.Double(cx - r, cy - r, r * 2, r * 2, 35, 290, Arc2D.OPEN));
        }
        g.setColor(EndfieldTheme.rgba(255, 250, 0, 0.85f));
        g.fill(EndfieldTheme.circle(cx, cy, 5));
        g.draw(new Line2D.Double(cx, cy, cx + 34, cy - 34));
        g.setStroke(old);
    }

    /** 队伍编队页签的 3×3 编队键帽网格装饰，前 N 个高亮表示已编排编队数。 */
    private static void drawSquadKeyGrid(Graphics2D g, double x, double y, EndfieldPanelState state) {
        int active = state.squad == null ? 0 : state.squad.activeGroups;
        double size = 22;
        double gap = 5;
        for (int i = 0; i < 9; i++) {
            int col = i % 3;
            int row = i / 3;
            double kx = x + col * (size + gap);
            double ky = y + row * (size + gap);
            boolean lit = i < active;
            Shape cap = EndfieldTheme.roundRect(kx, ky, size, size, 3);
            if (lit) {
                EndfieldTheme.fill(g, cap, EndfieldTheme.YELLOW_CTA);
            } else {
                EndfieldTheme.fill(g, cap, EndfieldTheme.rgba(255, 255, 255, 0.06f));
                EndfieldTheme.stroke(g, cap, EndfieldTheme.rgba(255, 255, 255, 0.16f), 1f);
            }
            EndfieldTheme.textCentered(g, String.valueOf(i + 1), (float) (kx + size / 2), (float) (ky + 14.5),
                    9.5f, Font.BOLD, EndfieldTheme.WIDE, 0f,
                    lit ? EndfieldTheme.ON_YELLOW : EndfieldTheme.INK4);
        }
    }

    /** 界面显示页签的红色视野范围圈。 */
    private static void drawVisionRing(Graphics2D g, double cx, double cy, double radius) {
        Shape ring = EndfieldTheme.circle(cx, cy, radius * 2);
        EndfieldTheme.fill(g, ring, EndfieldTheme.rgba(241, 79, 83, 0.08f));
        EndfieldTheme.stroke(g, ring, EndfieldTheme.rgba(241, 79, 83, 0.22f), 7f);
        EndfieldTheme.stroke(g, ring, VISION_RED, 2.2f);

        Stroke old = g.getStroke();
        g.setStroke(new BasicStroke(1.4f, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        g.setColor(VISION_RED);
        double tick = 6;
        g.draw(new Line2D.Double(cx - radius - tick, cy, cx - radius + tick, cy));
        g.draw(new Line2D.Double(cx + radius - tick, cy, cx + radius + tick, cy));
        g.draw(new Line2D.Double(cx, cy - radius - tick, cx, cy - radius + tick));
        g.draw(new Line2D.Double(cx, cy + radius - tick, cx, cy + radius + tick));
        g.setStroke(old);

        EndfieldTheme.fill(g, EndfieldTheme.circle(cx, cy, 12), EndfieldTheme.rgba(241, 79, 83, 0.25f));
        EndfieldTheme.fill(g, EndfieldTheme.circle(cx, cy, 5), VISION_RED);
        EndfieldTheme.fill(g, EndfieldTheme.circle(cx, cy, 2), EndfieldTheme.INK1);
    }

    private static void drawStatusCard(Graphics2D g, EndfieldPanelState state) {
        int tabIndex = state.activeTab;
        TabDef tab = TABS[tabIndex];
        double x = RAIL_X;
        double y = RAIL_Y + 222 + 14;
        double w = RAIL_W;
        double h = RAIL_BOTTOM - y;
        if (tabIndex == EndfieldPanelState.TAB_VOICE) {
            drawVoiceQueueCard(g, state, x, y, w, h);
            return;
        }
        Shape card = EndfieldTheme.roundRect(x, y, w, h, 2);
        EndfieldTheme.fill(g, card, EndfieldTheme.BG3);
        EndfieldTheme.stroke(g, card, EndfieldTheme.BORDER, 1f);

        EndfieldTheme.text(g, "// SYSTEM STATUS", (float) (x + 18), (float) (y + 30), 10f,
                Font.PLAIN, EndfieldTheme.WIDER, 0.14f, EndfieldTheme.INK4);

        boolean voiceOn = state.alertMask != 0;
        boolean visionOn = state.visionRingEnabled();
        String[][] stats;
        if (tabIndex == EndfieldPanelState.TAB_SQUAD) {
            int active = state.squad == null ? 0 : state.squad.activeGroups;
            int totalUnits = state.squad == null ? 0 : state.squad.totalUnits;
            boolean keysLive = state.squadKeysLive;
            boolean hudOn = state.squadHudEnabled();
            stats = new String[][]{
                    {"已编排编队", String.format("%02d / 10", active), null},
                    {"编队单位总数", String.valueOf(totalUnits), null},
                    {"编队快捷键", keysLive ? "ON" : "OFF", keysLive ? "#B4D945" : "#8C8C8C"},
                    {"编队单位显示", hudOn ? "ON" : "OFF", hudOn ? "#B4D945" : "#8C8C8C"},
            };
        } else {
            stats = new String[][]{
                    {"已启用功能", String.format("%02d / %02d", state.enabledCount(tabIndex), tab.features.length), null},
                    {"语音播报", voiceOn ? "ON" : "OFF", voiceOn ? "#B4D945" : "#8C8C8C"},
                    {"视野范围红圈", visionOn ? "ON" : "OFF", visionOn ? "#B4D945" : "#8C8C8C"},
                    {"自动采集", "ON", "#B4D945"},
            };
        }
        double rowTop = y + 48;
        double rowH = 42;
        for (int i = 0; i < stats.length; i++) {
            double ry = rowTop + i * rowH;
            EndfieldTheme.text(g, stats[i][0], (float) (x + 18), (float) (ry + 26), 11.5f,
                    Font.PLAIN, 1f, 0f, EndfieldTheme.INK3);
            Color valueColor = stats[i][2] == null ? EndfieldTheme.INK1 : Color.decode(stats[i][2]);
            EndfieldTheme.textRight(g, stats[i][1], (float) (x + w - 18), (float) (ry + 26), 11.5f,
                    Font.BOLD, EndfieldTheme.WIDE, 0.06f, valueColor);
            if (i < stats.length - 1) {
                g.setColor(EndfieldTheme.BORDER_SUBTLE);
                g.setStroke(new BasicStroke(1f));
                g.draw(new Line2D.Double(x + 18, ry + rowH, x + w - 18, ry + rowH));
            }
        }

        // 底部版本信息
        double footY = y + h - 22;
        EndfieldTheme.text(g, "RW-AGENT17 · BUILD 2.0.7", (float) (x + 18), (float) footY, 9f,
                Font.PLAIN, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.INK_DISABLED);
        EndfieldTheme.textRight(g, "LOCAL ONLY", (float) (x + w - 18), (float) footY, 9f,
                Font.PLAIN, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.INK_DISABLED);
    }

    /** 语音播报页签右侧的实时播放队列：正在播放 + 待播报。 */
    private static void drawVoiceQueueCard(Graphics2D g, EndfieldPanelState state, double x, double y,
                                           double w, double h) {
        Shape card = EndfieldTheme.roundRect(x, y, w, h, 2);
        EndfieldTheme.fill(g, card, EndfieldTheme.BG3);
        EndfieldTheme.stroke(g, card, EndfieldTheme.BORDER, 1f);
        EndfieldTheme.text(g, "// VOICE PLAYBACK", (float) (x + 18), (float) (y + 30), 10f,
                Font.PLAIN, EndfieldTheme.WIDER, 0.14f, EndfieldTheme.INK4);

        VoiceQueueBridge.Snapshot queue = state.voiceQueue;
        VoiceQueueBridge.Entry playing = queue == null ? null : queue.playing;
        List<VoiceQueueBridge.Entry> pending = queue == null
                ? Collections.<VoiceQueueBridge.Entry>emptyList() : queue.pending;

        EndfieldTheme.fill(g, EndfieldTheme.circle(x + 21, y + 49, 5), EndfieldTheme.YELLOW_CTA);
        EndfieldTheme.text(g, "正在播放 · NOW PLAYING", (float) (x + 30), (float) (y + 53), 9.3f,
                Font.BOLD, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.YELLOW);
        if (playing != null) {
            String now = truncate(g, playing.text(), 12.5f, Font.BOLD, 1f, 0f, (float) (w - 36));
            EndfieldTheme.text(g, now, (float) (x + 18), (float) (y + 78), 12.5f,
                    Font.BOLD, 1f, 0f, EndfieldTheme.INK1);
        } else {
            EndfieldTheme.text(g, "空闲中 · 暂无播报", (float) (x + 18), (float) (y + 78), 11.5f,
                    Font.PLAIN, 1f, 0f, EndfieldTheme.INK4);
        }

        g.setColor(EndfieldTheme.BORDER_SUBTLE);
        g.setStroke(new BasicStroke(1f));
        g.draw(new Line2D.Double(x + 18, y + 96, x + w - 18, y + 96));

        EndfieldTheme.text(g, "待播报 · QUEUED", (float) (x + 18), (float) (y + 120), 9.3f,
                Font.BOLD, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.INK4);
        EndfieldTheme.textRight(g, String.format("%02d 条", pending.size()), (float) (x + w - 18),
                (float) (y + 120), 9.5f, Font.BOLD, EndfieldTheme.WIDE, 0.06f,
                pending.isEmpty() ? EndfieldTheme.INK4 : EndfieldTheme.INK2);

        if (pending.isEmpty()) {
            EndfieldTheme.text(g, "暂无待播报内容", (float) (x + 18), (float) (y + 148), 10.8f,
                    Font.PLAIN, 1f, 0f, EndfieldTheme.INK4);
        } else {
            int maxRows = 4;
            double rowTop = y + 134;
            double rowH = 25;
            int rows = Math.min(maxRows, pending.size());
            for (int i = 0; i < rows; i++) {
                double ry = rowTop + i * rowH;
                boolean next = i == 0;
                EndfieldTheme.text(g, String.format("%02d", i + 1), (float) (x + 18), (float) (ry + 16),
                        9f, Font.BOLD, EndfieldTheme.WIDE, 0.04f,
                        next ? EndfieldTheme.YELLOW : EndfieldTheme.INK4);
                String item = truncate(g, pending.get(i).text(), 10.5f, Font.PLAIN, 1f, 0f,
                        (float) (w - 64));
                EndfieldTheme.text(g, item, (float) (x + 42), (float) (ry + 16), 10.5f,
                        Font.PLAIN, 1f, 0f, next ? EndfieldTheme.INK1 : EndfieldTheme.INK3);
                if (i < rows - 1) {
                    g.setColor(EndfieldTheme.BORDER_SUBTLE);
                    g.setStroke(new BasicStroke(1f));
                    g.draw(new Line2D.Double(x + 42, ry + rowH, x + w - 18, ry + rowH));
                }
            }
            if (pending.size() > maxRows) {
                EndfieldTheme.text(g, "… 还有 " + (pending.size() - maxRows) + " 条待播报",
                        (float) (x + 42), (float) (rowTop + maxRows * rowH + 4), 9.5f,
                        Font.PLAIN, 1f, 0f, EndfieldTheme.INK4);
            }
        }

        double footY = y + h - 22;
        EndfieldTheme.text(g, "RW-AGENT17 · BUILD 2.0.7", (float) (x + 18), (float) footY, 9f,
                Font.PLAIN, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.INK_DISABLED);
        EndfieldTheme.textRight(g, "LOCAL ONLY", (float) (x + w - 18), (float) footY, 9f,
                Font.PLAIN, EndfieldTheme.WIDE, 0.08f, EndfieldTheme.INK_DISABLED);
    }

    // ---- 面板外编队 HUD ----

    /**
     * 渲染面板外的编队 HUD：透明背景，只包含非空编队；没有非空编队时返回 null。
     * 宽度固定为 {@link #SQUAD_HUD_WIDTH}，高度随编队数量动态变化。
     */
    public static BufferedImage renderSquadHudOverlay(float scale, SquadBridge.Snapshot snapshot) {
        if (snapshot == null || snapshot.activeGroups <= 0) return null;
        List<SquadBridge.GroupInfo> active = new ArrayList<>();
        for (SquadBridge.GroupInfo group : snapshot.groups) {
            if (group != null && !group.empty) active.add(group);
        }
        if (active.isEmpty()) return null;

        final double pad = 2;
        final double cardW = SQUAD_HUD_WIDTH - pad * 2;
        final double cardH = 44;
        final double gap = 6;
        double totalH = pad * 2 + active.size() * cardH + (active.size() - 1) * gap;
        int pixelW = Math.max(1, Math.round(SQUAD_HUD_WIDTH * scale));
        int pixelH = Math.max(1, Math.round((float) totalH * scale));
        BufferedImage image = new BufferedImage(pixelW, pixelH, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = image.createGraphics();
        try {
            EndfieldTheme.hints(g);
            g.scale(scale, scale);
            double y = pad;
            for (SquadBridge.GroupInfo group : active) {
                Shape card = EndfieldTheme.roundRect(pad, y, cardW, cardH, 3);
                EndfieldTheme.fill(g, card, EndfieldTheme.rgba(23, 23, 23, 0.92f));
                EndfieldTheme.stroke(g, card, EndfieldTheme.rgba(255, 255, 255, 0.18f), 1f);

                String keyText = group.selectKey == null || group.selectKey.trim().isEmpty()
                        ? "—" : group.selectKey.trim();
                float keySize = 11.5f;
                float keyW = Math.max(24f, EndfieldTheme.measure(g, keyText, keySize, Font.BOLD, 1.02f, 0f) + 12f);
                keyW = Math.min(keyW, 54f);
                if (EndfieldTheme.measure(g, keyText, keySize, Font.BOLD, 1.02f, 0f) > keyW - 8f) {
                    keyText = truncate(g, keyText, keySize, Font.BOLD, 1.02f, 0f, keyW - 8f);
                }
                double keyH = 24;
                double keyX = pad + 8;
                double keyY = y + (cardH - keyH) / 2;
                Shape cap = EndfieldTheme.roundRect(keyX, keyY, keyW, keyH, 3);
                boolean dimKey = "—".equals(keyText);
                EndfieldTheme.fill(g, cap, dimKey ? EndfieldTheme.BG5 : EndfieldTheme.YELLOW_CTA);
                if (dimKey) EndfieldTheme.stroke(g, cap, EndfieldTheme.BORDER, 1f);
                EndfieldTheme.textCentered(g, keyText, (float) (keyX + keyW / 2), (float) (keyY + 16),
                        keySize, Font.BOLD, 1.02f, 0f,
                        dimKey ? EndfieldTheme.INK3 : EndfieldTheme.ON_YELLOW);

                double textX = keyX + keyW + 8;
                double textRight = pad + cardW - 10;
                EndfieldTheme.text(g, String.format("编队 %02d", group.index + 1), (float) textX,
                        (float) (y + 18), 11.5f, Font.BOLD, 1f, 0f, EndfieldTheme.INK1);
                EndfieldTheme.textRight(g, "×" + group.total, (float) textRight, (float) (y + 18),
                        11f, Font.BOLD, EndfieldTheme.WIDE, 0.02f, EndfieldTheme.INK2);
                float compMax = (float) (textRight - textX);
                String comp = truncate(g, composition(group), 9.2f, Font.PLAIN, 1f, 0f, compMax);
                EndfieldTheme.text(g, comp, (float) textX, (float) (y + 34),
                        9.2f, Font.PLAIN, 1f, 0f, EndfieldTheme.INK3);
                y += cardH + gap;
            }
        } finally {
            g.dispose();
        }
        return image;
    }
}
