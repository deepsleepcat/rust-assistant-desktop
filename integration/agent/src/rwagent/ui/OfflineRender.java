package rwagent.ui;

import java.awt.BasicStroke;
import java.awt.Color;
import java.awt.Font;
import java.awt.GradientPaint;
import java.awt.Graphics2D;
import java.awt.geom.Ellipse2D;
import java.awt.geom.Line2D;
import java.awt.geom.Rectangle2D;
import java.awt.image.BufferedImage;
import java.io.File;
import java.io.IOException;
import javax.imageio.ImageIO;
import rwagent.SquadBridge;

/**
 * 脱离游戏的离线渲染入口：只依赖 JDK（Java2D），不加载任何游戏类或 Agent 类。
 *
 * 用法：
 *   java -cp out/ui-classes rwagent.ui.OfflineRender --out out/feature-panel.png --scale 2
 *       [--tab voice|combat|display|squad] [--hud] [--saira resources/fonts/Saira.ttf] [--preview]
 */
public final class OfflineRender {
    private OfflineRender() {}

    public static void main(String[] args) throws Exception {
        String outPath = null;
        float scale = 2f;
        String sairaPath = null;
        String tabKey = "voice";
        boolean preview = false;
        boolean hud = false;
        for (int i = 0; i < args.length; i++) {
            String arg = args[i];
            if ("--out".equals(arg) && i + 1 < args.length) {
                outPath = args[++i];
            } else if ("--scale".equals(arg) && i + 1 < args.length) {
                scale = Float.parseFloat(args[++i]);
            } else if ("--tab".equals(arg) && i + 1 < args.length) {
                tabKey = args[++i];
            } else if ("--saira".equals(arg) && i + 1 < args.length) {
                sairaPath = args[++i];
            } else if ("--preview".equals(arg)) {
                preview = true;
            } else if ("--hud".equals(arg)) {
                hud = true;
            } else if ("--help".equals(arg) || "-h".equals(arg)) {
                System.out.println("用法: OfflineRender [--tab voice|combat|display|squad] [--hud] [--out <png>]"
                        + " [--scale <倍数>] [--saira <Saira.ttf>] [--preview]");
                return;
            } else {
                throw new IllegalArgumentException("未知参数: " + arg);
            }
        }
        int tabIndex = EndfieldPanelRenderer.tabIndex(tabKey);
        if (!hud && tabIndex < 0) {
            throw new IllegalArgumentException("未知页签: " + tabKey + "（可选 voice / combat / display / squad）");
        }
        if (outPath == null) {
            if (hud) {
                outPath = "squad-hud.png";
            } else {
                outPath = tabIndex == 0 ? "feature-panel.png" : "feature-panel-" + tabKey + ".png";
            }
        }
        if (scale <= 0 || scale > 6) {
            throw new IllegalArgumentException("--scale 需在 (0, 6] 范围内");
        }
        if (sairaPath == null) sairaPath = findDefaultSaira();

        EndfieldTheme.init(sairaPath);
        System.out.println("字体: Saira=" + (sairaPath == null ? "未找到（回退 SansSerif）" : sairaPath)
                + "，中文=" + EndfieldTheme.cjkFamily() + (hud ? "，模式=编队 HUD" : "，页签=" + tabKey));

        BufferedImage image = hud ? renderSquadHudPreview(scale) : EndfieldPanelRenderer.render(scale, tabIndex);
        File out = new File(outPath);
        File parent = out.getAbsoluteFile().getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("无法创建输出目录: " + parent);
        }
        if (!ImageIO.write(image, "png", out)) {
            throw new IOException("当前 JDK 不支持写出 PNG");
        }
        System.out.println("已生成: " + out.getAbsolutePath() + " (" + image.getWidth() + "x" + image.getHeight() + ")");

        if (preview) {
            showPreview(image, out.getName());
        }
    }

    private static BufferedImage renderSquadHudPreview(float scale) {
        SquadBridge.Snapshot snapshot = SquadBridge.demo();
        BufferedImage hudImage = EndfieldPanelRenderer.renderSquadHudOverlay(scale, snapshot);
        final int canvasW = 760;
        final int canvasH = 420;
        BufferedImage canvas = new BufferedImage(Math.round(canvasW * scale), Math.round(canvasH * scale),
                BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = canvas.createGraphics();
        try {
            EndfieldTheme.hints(g);
            g.scale(scale, scale);
            // 深色模拟游戏背景
            g.setPaint(new GradientPaint(0, 0, new Color(0x1C2621), 0, canvasH, new Color(0x0B100E)));
            g.fill(new Rectangle2D.Double(0, 0, canvasW, canvasH));
            g.setStroke(new BasicStroke(1f));
            g.setColor(EndfieldTheme.rgba(255, 255, 255, 0.045f));
            for (int x = 0; x <= canvasW; x += 40) g.draw(new Line2D.Double(x, 0, x, canvasH));
            for (int y = 0; y <= canvasH; y += 40) g.draw(new Line2D.Double(0, y, canvasW, y));
            // 模拟地形块
            g.setColor(EndfieldTheme.rgba(255, 255, 255, 0.035f));
            g.fill(new Ellipse2D.Double(-40, 220, 220, 180));
            g.fill(new Ellipse2D.Double(330, 260, 260, 160));
            // 模拟视野红圈与己方单位
            g.setColor(new Color(241, 79, 83, 22));
            g.fill(new Ellipse2D.Double(70, 150, 160, 160));
            g.setColor(new Color(241, 79, 83, 135));
            g.setStroke(new BasicStroke(1.4f));
            g.draw(new Ellipse2D.Double(70, 150, 160, 160));
            g.setColor(new Color(0x6F8C7D));
            g.fill(new Rectangle2D.Double(135, 215, 26, 18));
            g.fill(new Rectangle2D.Double(168, 198, 22, 16));
            g.fill(new Rectangle2D.Double(118, 238, 20, 15));
            g.setColor(new Color(0xE6C94A));
            g.fill(new Ellipse2D.Double(148, 222, 8, 8));
            // 顶部模拟触发胶囊
            double pillW = 132;
            double pillH = 32;
            double pillX = (canvasW - pillW) / 2;
            double pillY = 10;
            EndfieldTheme.fill(g, EndfieldTheme.capsule(pillX, pillY, pillW, pillH),
                    EndfieldTheme.rgba(23, 23, 23, 0.92f));
            EndfieldTheme.stroke(g, EndfieldTheme.capsule(pillX, pillY, pillW, pillH),
                    EndfieldTheme.rgba(255, 255, 255, 0.28f), 1f);
            EndfieldTheme.fill(g, new Rectangle2D.Double(pillX + 15, pillY + 13, 6, 6), EndfieldTheme.YELLOW);
            EndfieldTheme.text(g, "辅助面板", (float) (pillX + 29), (float) (pillY + 20),
                    11f, Font.PLAIN, 1f, 0f, EndfieldTheme.INK2);
            // 左上角说明
            EndfieldTheme.text(g, "// SQUAD HUD PREVIEW", 18f, 30f, 10f, Font.PLAIN,
                    EndfieldTheme.WIDER, 0.16f, EndfieldTheme.INK4);
            // 右上角编队 HUD
            if (hudImage != null) {
                double hudW = hudImage.getWidth() / (double) scale;
                double hudH = hudImage.getHeight() / (double) scale;
                double hudX = canvasW - 20 - hudW;
                g.drawImage(hudImage, (int) Math.round(hudX), 20,
                        (int) Math.round(hudW), (int) Math.round(hudH), null);
            }
        } finally {
            g.dispose();
        }
        return canvas;
    }

    private static String findDefaultSaira() {
        String[] candidates = {
                "resources/fonts/Saira.ttf",
                "integration/agent/resources/fonts/Saira.ttf",
                "src/main/resources/fonts/Saira.ttf",
        };
        for (String candidate : candidates) {
            if (new File(candidate).isFile()) return candidate;
        }
        return null;
    }

    private static void showPreview(final BufferedImage image, final String title) throws Exception {
        javax.swing.SwingUtilities.invokeAndWait(new Runnable() {
            @Override
            public void run() {
                javax.swing.JFrame frame = new javax.swing.JFrame("Endfield 功能管理面板 · 离线预览");
                frame.setDefaultCloseOperation(javax.swing.WindowConstants.DISPOSE_ON_CLOSE);
                int maxW = Math.min(image.getWidth(), 1440);
                int maxH = Math.min(image.getHeight(), 900);
                double fit = Math.min(1.0, Math.min(maxW / (double) image.getWidth(), maxH / (double) image.getHeight()));
                final int drawW = (int) Math.round(image.getWidth() * fit);
                final int drawH = (int) Math.round(image.getHeight() * fit);
                javax.swing.JPanel panel = new javax.swing.JPanel() {
                    private static final long serialVersionUID = 1L;

                    @Override
                    protected void paintComponent(java.awt.Graphics graphics) {
                        super.paintComponent(graphics);
                        java.awt.Graphics2D g2 = (java.awt.Graphics2D) graphics;
                        g2.setRenderingHint(java.awt.RenderingHints.KEY_INTERPOLATION,
                                java.awt.RenderingHints.VALUE_INTERPOLATION_BICUBIC);
                        g2.drawImage(image, 0, 0, drawW, drawH, null);
                    }
                };
                panel.setPreferredSize(new java.awt.Dimension(drawW, drawH));
                panel.setBackground(new java.awt.Color(0x101010));
                frame.setContentPane(panel);
                frame.pack();
                frame.setLocationRelativeTo(null);
                frame.setTitle("Endfield 功能管理面板 · " + title);
                frame.setVisible(true);
            }
        });
    }
}
