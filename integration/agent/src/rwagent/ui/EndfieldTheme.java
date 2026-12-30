package rwagent.ui;

import java.awt.BasicStroke;
import java.awt.Color;
import java.awt.Font;
import java.awt.FontFormatException;
import java.awt.Graphics2D;
import java.awt.GraphicsEnvironment;
import java.awt.RenderingHints;
import java.awt.Shape;
import java.awt.Stroke;
import java.awt.font.FontRenderContext;
import java.awt.font.GlyphVector;
import java.awt.geom.AffineTransform;
import java.awt.geom.Ellipse2D;
import java.awt.geom.Path2D;
import java.awt.geom.Point2D;
import java.awt.geom.RoundRectangle2D;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 终末地设计系统（endfield-ui-skill）在 Java2D 上的落地：
 * 颜色 Token、Saira 宽体排印、中文现代黑体回退、基础几何与材质工具。
 */
final class EndfieldTheme {
    private EndfieldTheme() {}

    // ---- 炭灰底座（dark） ----
    static final Color BG0 = new Color(0x101010);
    static final Color BG1 = new Color(0x141414);
    static final Color BG2 = new Color(0x171717);
    static final Color BG3 = new Color(0x191919);
    static final Color BG4 = new Color(0x212121);
    static final Color BG5 = new Color(0x2C2D2E);
    static final Color BG6 = new Color(0x383838);
    static final Color INK1 = new Color(0xFFFFFF);
    static final Color INK2 = new Color(0xEEEEEE);
    static final Color INK3 = new Color(0xBFBFBF);
    static final Color INK4 = new Color(0x8C8C8C);
    static final Color INK_DISABLED = new Color(0x5C5C5C);
    static final Color BORDER = rgba(255, 255, 255, 0.14f);
    static final Color BORDER_SUBTLE = rgba(255, 255, 255, 0.08f);
    static final Color BORDER_STRONG = rgba(255, 255, 255, 0.28f);

    // ---- 混凝土底座（light sheet） ----
    static final Color L_BG1 = new Color(0xFAFAFA);
    static final Color L_BG2 = new Color(0xF2F2F2);
    static final Color L_BG3 = new Color(0xE6E6E6);
    static final Color L_BG4 = new Color(0xD9D9D9);
    static final Color L_BG5 = new Color(0xCFCFCF);
    static final Color L_ACTIVE_ROW = new Color(0xE9E9E9);
    static final Color L_INK1 = new Color(0x191919);
    static final Color L_INK2 = new Color(0x292929);
    static final Color L_INK3 = new Color(0x5E5E5E);
    static final Color L_INK4 = new Color(0x6B6B6B);
    static final Color L_BORDER = new Color(0xD0D0D0);
    static final Color L_BORDER_SUBTLE = new Color(0xDEDEDE);
    static final Color YELLOW_INK = new Color(0x6E5600);

    // ---- 品牌与强调 ----
    static final Color YELLOW = new Color(0xFFFA00);
    static final Color YELLOW_CTA = new Color(0xF2E200);
    static final Color ON_YELLOW = new Color(0x141414);
    static final Color TRICOLOR_MAGENTA = new Color(0xFF00F0);
    static final Color TRICOLOR_MINT = new Color(0x00FFA2);
    static final Color SUCCESS_DARK = new Color(0xB4D945);
    static final Color WARNING_DARK = new Color(0xFFCC00);

    static final float WIDE = 1.12f;
    static final float WIDER = 1.25f;

    private static Font sairaBase;
    private static String cjkFamily = "SansSerif";

    static void init(String sairaPath) {
        discoverCjk();
        if (sairaPath != null && !sairaPath.isEmpty()) {
            try {
                sairaBase = Font.createFont(Font.TRUETYPE_FONT, new File(sairaPath));
            } catch (FontFormatException e) {
                throw new IllegalStateException("Saira 字体格式无效: " + sairaPath, e);
            } catch (IOException e) {
                throw new IllegalStateException("无法读取 Saira 字体: " + sairaPath, e);
            }
        }
    }

    /** 从 classpath 资源加载 Saira（Agent jar 内置 fonts/Saira.ttf），中文仍走系统字体回退。 */
    static void initResource(String resourcePath) {
        if (sairaBase != null) return;
        discoverCjk();
        try (InputStream input = EndfieldTheme.class.getResourceAsStream(resourcePath)) {
            if (input != null) {
                sairaBase = Font.createFont(Font.TRUETYPE_FONT, input);
            }
        } catch (FontFormatException | IOException e) {
            System.err.println("[rw-agent17] Saira font resource unavailable: " + e);
        }
    }

    private static void discoverCjk() {
        try {
            GraphicsEnvironment env = GraphicsEnvironment.getLocalGraphicsEnvironment();
            List<String> families = new ArrayList<String>(Arrays.asList(env.getAvailableFontFamilyNames()));
            Set<String> lookup = new HashSet<String>(families);
            Set<String> boldFamilies = new HashSet<String>();
            for (Font font : env.getAllFonts()) {
                if ((font.getStyle() & Font.BOLD) != 0 || font.getFontName().toLowerCase().contains("bold")) {
                    boldFamilies.add(font.getFamily());
                }
            }
            String firstFound = null;
            for (String candidate : new String[]{"HarmonyOS Sans SC", "HarmonyOS Sans", "Noto Sans SC",
                    "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Source Han Sans SC"}) {
                if (!lookup.contains(candidate)) continue;
                if (firstFound == null) firstFound = candidate;
                if (boldFamilies.contains(candidate)) {
                    cjkFamily = candidate;
                    firstFound = null;
                    break;
                }
            }
            if (firstFound != null) cjkFamily = firstFound;
        } catch (Throwable t) {
            System.err.println("[rw-agent17] CJK font discovery failed, fallback SansSerif: " + t);
        }
    }

    static String cjkFamily() {
        return cjkFamily;
    }

    static void hints(Graphics2D g) {
        g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
        g.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE);
        g.setRenderingHint(RenderingHints.KEY_FRACTIONALMETRICS, RenderingHints.VALUE_FRACTIONALMETRICS_ON);
        g.setRenderingHint(RenderingHints.KEY_COLOR_RENDERING, RenderingHints.VALUE_COLOR_RENDER_QUALITY);
    }

    static Color rgba(int r, int g, int b, float alpha) {
        return new Color(r, g, b, Math.round(alpha * 255f));
    }

    static Color alpha(Color color, float alpha) {
        return new Color(color.getRed(), color.getGreen(), color.getBlue(), Math.round(alpha * 255f));
    }

    static Color mix(Color a, Color b, float t) {
        return new Color(
                Math.round(a.getRed() + (b.getRed() - a.getRed()) * t),
                Math.round(a.getGreen() + (b.getGreen() - a.getGreen()) * t),
                Math.round(a.getBlue() + (b.getBlue() - a.getBlue()) * t),
                Math.round(a.getAlpha() + (b.getAlpha() - a.getAlpha()) * t));
    }

    // ---- 字体 ----

    static Font saira(float size, int style) {
        if (sairaBase != null) return sairaBase.deriveFont(style, size);
        return new Font("SansSerif", style, 12).deriveFont(size);
    }

    static Font cjk(float size, int style) {
        return new Font(cjkFamily, style, 1).deriveFont(size);
    }

    private static boolean isCjk(char c) {
        if (Character.UnicodeScript.of(c) == Character.UnicodeScript.HAN) return true;
        if (c >= 0x3000 && c <= 0x303F) return true;
        if (c >= 0xFF00 && c <= 0xFFEF) return true;
        return c == '\u00B7' || c == '\u2014' || c == '\u2026' || c == '\u201C' || c == '\u201D'
                || c == '\u2018' || c == '\u2019' || c == '\u00D7';
    }

    private static List<String[]> splitRuns(String text) {
        List<String[]> runs = new ArrayList<String[]>();
        int start = 0;
        boolean current = isCjk(text.charAt(0));
        for (int i = 1; i < text.length(); i++) {
            boolean next = isCjk(text.charAt(i));
            if (next != current) {
                runs.add(new String[]{text.substring(start, i), current ? "cjk" : "latin"});
                start = i;
                current = next;
            }
        }
        runs.add(new String[]{text.substring(start), current ? "cjk" : "latin"});
        return runs;
    }

    private static float runWidth(Graphics2D g, String run, Font font, float stretch, float trackingEm) {
        FontRenderContext frc = g.getFontRenderContext();
        GlyphVector gv = font.createGlyphVector(frc, run);
        int n = gv.getNumGlyphs();
        double advance = gv.getGlyphPosition(n).getX();
        float trackingPx = font.getSize2D() * trackingEm;
        return (float) ((advance + n * trackingPx) * stretch);
    }

    static float measure(Graphics2D g, String text, float size, int style, float stretch, float trackingEm) {
        float total = 0;
        for (String[] run : splitRuns(text)) {
            boolean cjk = "cjk".equals(run[1]);
            Font font = cjk ? cjk(size, style) : saira(size, style);
            total += runWidth(g, run[0], font, cjk ? 1f : stretch, cjk ? 0f : trackingEm);
        }
        return total;
    }

    private static float drawRun(Graphics2D g, String run, float x, float baseline, Font font,
                                 float stretch, float trackingEm, Color color) {
        FontRenderContext frc = g.getFontRenderContext();
        GlyphVector gv = font.createGlyphVector(frc, run);
        int n = gv.getNumGlyphs();
        double advance = gv.getGlyphPosition(n).getX();
        float trackingPx = font.getSize2D() * trackingEm;
        for (int i = 0; i < n; i++) {
            Point2D p = gv.getGlyphPosition(i);
            gv.setGlyphPosition(i, new Point2D.Double(p.getX() + i * trackingPx, 0));
        }
        Shape outline = gv.getOutline();
        if (outline != null) {
            AffineTransform at = new AffineTransform();
            at.translate(x, baseline);
            at.scale(stretch, 1);
            g.setColor(color);
            g.fill(at.createTransformedShape(outline));
        }
        return x + (float) ((advance + n * trackingPx) * stretch);
    }

    /** 绘制中英混排文本：西文/数字用 Saira 宽体轴，中文自动落到现代黑体，返回结束 x 坐标。 */
    static float text(Graphics2D g, String text, float x, float baseline, float size, int style,
                      float stretch, float trackingEm, Color color) {
        float cursor = x;
        for (String[] run : splitRuns(text)) {
            boolean cjk = "cjk".equals(run[1]);
            Font font = cjk ? cjk(size, style) : saira(size, style);
            cursor = drawRun(g, run[0], cursor, baseline, font, cjk ? 1f : stretch, cjk ? 0f : trackingEm, color);
        }
        return cursor;
    }

    static float textRight(Graphics2D g, String text, float right, float baseline, float size, int style,
                           float stretch, float trackingEm, Color color) {
        float width = measure(g, text, size, style, stretch, trackingEm);
        text(g, text, right - width, baseline, size, style, stretch, trackingEm, color);
        return right - width;
    }

    static void textCentered(Graphics2D g, String text, float centerX, float baseline, float size, int style,
                             float stretch, float trackingEm, Color color) {
        float width = measure(g, text, size, style, stretch, trackingEm);
        text(g, text, centerX - width / 2f, baseline, size, style, stretch, trackingEm, color);
    }

    // ---- 几何与材质 ----

    static Shape roundRect(double x, double y, double w, double h, double r) {
        return new RoundRectangle2D.Double(x, y, w, h, r * 2, r * 2);
    }

    static Shape capsule(double x, double y, double w, double h) {
        return new RoundRectangle2D.Double(x, y, w, h, h, h);
    }

    static Shape circle(double cx, double cy, double d) {
        return new Ellipse2D.Double(cx - d / 2, cy - d / 2, d, d);
    }

    static void fill(Graphics2D g, Shape shape, Color color) {
        g.setColor(color);
        g.fill(shape);
    }

    static void stroke(Graphics2D g, Shape shape, Color color, float width) {
        Stroke old = g.getStroke();
        g.setStroke(new BasicStroke(width, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        g.setColor(color);
        g.draw(shape);
        g.setStroke(old);
    }

    static void fillRound(Graphics2D g, double x, double y, double w, double h, double r, Color color) {
        fill(g, roundRect(x, y, w, h, r), color);
    }

    static void strokeRound(Graphics2D g, double x, double y, double w, double h, double r, Color color, float width) {
        stroke(g, roundRect(x, y, w, h, r), color, width);
    }

    /** 齐平内嵌的 -45deg 微斜纹。 */
    static void stripes(Graphics2D g, Shape clip, double spacing, float thickness, Color color) {
        Shape oldClip = g.getClip();
        g.clip(clip);
        java.awt.geom.Rectangle2D bounds = clip.getBounds2D();
        double cx = bounds.getCenterX();
        double cy = bounds.getCenterY();
        double radius = Math.hypot(bounds.getWidth(), bounds.getHeight()) / 2 + spacing;
        AffineTransform old = g.getTransform();
        Stroke oldStroke = g.getStroke();
        g.translate(cx, cy);
        g.rotate(-Math.PI / 4);
        g.setStroke(new BasicStroke(thickness));
        g.setColor(color);
        for (double offset = -radius; offset <= radius; offset += spacing) {
            g.draw(new java.awt.geom.Line2D.Double(offset, -radius, offset, radius));
        }
        g.setStroke(oldStroke);
        g.setTransform(old);
        g.setClip(oldClip);
    }

    /** 居中柔和环境影：用多层低透明度圆角矩形近似。 */
    static void ambientShadow(Graphics2D g, double x, double y, double w, double h, double r) {
        for (int i = 8; i >= 1; i--) {
            double spread = i * 3.0;
            float a = 0.030f + (8 - i) * 0.004f;
            fillRound(g, x - spread, y - spread + 6, w + spread * 2, h + spread * 2, r + spread,
                    rgba(0, 0, 0, a));
        }
    }

    static void drawContours(Graphics2D g, Shape clip, TerrainContours.Crop crop,
                             double tx, double ty, float scaleX, float scaleY,
                             Color minor, Color major, float minorWidth, float majorWidth) {
        Shape oldClip = g.getClip();
        g.clip(clip);
        AffineTransform old = g.getTransform();
        g.translate(tx, ty);
        g.scale(scaleX, scaleY);
        Stroke oldStroke = g.getStroke();
        g.setStroke(new BasicStroke(minorWidth, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        g.setColor(minor);
        for (Shape s : crop.minor) g.draw(s);
        g.setStroke(new BasicStroke(majorWidth, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        g.setColor(major);
        for (Shape s : crop.major) g.draw(s);
        g.setStroke(oldStroke);
        g.setTransform(old);
        g.setClip(oldClip);
    }

    static Path2D.Double polygon(double... coords) {
        Path2D.Double p = new Path2D.Double();
        p.moveTo(coords[0], coords[1]);
        for (int i = 2; i < coords.length; i += 2) p.lineTo(coords[i], coords[i + 1]);
        p.closePath();
        return p;
    }
}
