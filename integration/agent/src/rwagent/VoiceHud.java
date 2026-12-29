package rwagent;

import com.corrodinggames.rts.gameFramework.l;
import java.io.InputStream;
import org.newdawn.slick.Color;
import org.newdawn.slick.Font;
import org.newdawn.slick.GameContainer;
import org.newdawn.slick.Graphics;
import org.newdawn.slick.UnicodeFont;
import org.newdawn.slick.font.effects.ColorEffect;
import org.newdawn.slick.util.ResourceLoader;

public final class VoiceHud {
    private static final String TITLE = "语音设置";
    private static final String[] LABELS = {"发现敌人", "己方受击", "建筑完工", "单位生产完成",
            "己方单位损失", "敌方单位摧毁"};
    private static final Color PANEL = new Color(27, 33, 43, 247);
    private static final Color BORDER = new Color(103, 119, 141, 184);
    private static final Color TEXT = new Color(242, 245, 250);
    private static final Color ON = new Color(106, 157, 243);
    private static final Color OFF = new Color(88, 99, 117);
    private static final int ARROW_W = 42;
    private static final int ARROW_H = 28;
    private static final int MENU_W = 212;
    private static final int MENU_Y = 44;
    private static final int ROW_H = 31;
    private static final int TOP = 10;
    private static final int BLOCK = -2;
    private static final int MISS = -1;
    private static final int ARROW = 0;

    private static int width;
    private static boolean open;
    private static int captured = MISS;
    private static UnicodeFont font;
    private static boolean failed;

    private VoiceHud() {}

    private static boolean allowed(boolean modal) {
        l engine = l.B();
        return !failed && !modal && VoiceEvents.playerActive() && engine != null && engine.bG
                && !engine.bI && !engine.A() && engine.bs != null && engine.bS != null && !engine.bS.u;
    }

    public static void frame(GameContainer game, Graphics graphics, boolean modal, boolean offscreen) {
        AgentV17.onFrame();
        try {
            if (offscreen || !allowed(modal)
                    || game.getWidth() < MENU_W + 20 || game.getHeight() < TOP + MENU_Y + 37 + ROW_H * LABELS.length) {
                width = 0;
                open = false;
                return;
            }
            width = game.getWidth();
            draw(graphics, width / 2);
        } catch (Throwable t) {
            failed = true;
            width = 0;
            open = false;
            System.err.println("[rw-agent17] Voice HUD disabled: " + t);
        }
    }

    public static boolean mouse(boolean down, int button, int x, int y, boolean modal) {
        if (button != 0) return false;
        if (!down && captured == MISS) return false;
        try {
            int hit = width == 0 || !allowed(modal) ? MISS : hit(width, open, x, y);
            if (down) {
                captured = hit;
                return hit != MISS;
            }
            if (captured == hit) {
                if (hit == ARROW) open = !open;
                if (hit > ARROW) VoiceEvents.toggleAlert(hit - 1);
            }
            return true;
        } catch (Throwable t) {
            return !down;
        } finally {
            if (!down) captured = MISS;
        }
    }

    static int hit(int width, boolean expanded, int x, int y) {
        int center = width / 2;
        if (x >= center - ARROW_W / 2 && x < center + ARROW_W / 2
                && y >= TOP && y < TOP + ARROW_H) return ARROW;
        int localY = y - TOP - MENU_Y;
        if (!expanded || x < center - MENU_W / 2 || x >= center + MENU_W / 2
                || localY < 0 || localY >= 37 + ROW_H * LABELS.length) return MISS;
        if (localY < 30 || localY >= 30 + ROW_H * LABELS.length) return BLOCK;
        return 1 + (localY - 30) / ROW_H;
    }

    private static void draw(Graphics g, int center) throws Exception {
        Color oldColor = g.getColor();
        Font oldFont = g.getFont();
        float oldLineWidth = g.getLineWidth();
        try {
            g.setColor(PANEL);
            g.fillRoundRect(center - ARROW_W / 2, TOP, ARROW_W, ARROW_H, 7);
            g.setColor(BORDER);
            g.drawRoundRect(center - ARROW_W / 2, TOP, ARROW_W, ARROW_H, 7);
            g.setLineWidth(2);
            g.setColor(TEXT);
            int y = TOP + ARROW_H / 2;
            int direction = open ? -1 : 1;
            g.drawLine(center - 5, y - 2 * direction, center, y + 3 * direction);
            g.drawLine(center, y + 3 * direction, center + 5, y - 2 * direction);
            g.setLineWidth(1);
            if (!open) return;
            int left = center - MENU_W / 2;
            int top = TOP + MENU_Y;
            int height = 37 + ROW_H * LABELS.length;
            g.setColor(PANEL);
            g.fillRoundRect(left, top, MENU_W, height, 9);
            g.setColor(BORDER);
            g.drawRoundRect(left, top, MENU_W, height, 9);
            g.setFont(uiFont());
            g.setColor(TEXT);
            g.drawString(TITLE, left + 13, top + 8);
            int mask = VoiceEvents.alertMask();
            for (int i = 0; i < LABELS.length; i++) {
                int rowY = top + 30 + i * ROW_H;
                g.setColor(TEXT);
                g.drawString(LABELS[i], left + 13, rowY + 6);
                boolean enabled = (mask & (1 << i)) != 0;
                int trackX = left + MENU_W - 47;
                g.setColor(enabled ? ON : OFF);
                g.fillRoundRect(trackX, rowY + 8, 33, 15, 7);
                g.setColor(TEXT);
                g.fillOval(trackX + (enabled ? 20 : 3), rowY + 10, 11, 11);
            }
        } finally {
            g.setLineWidth(oldLineWidth);
            g.setFont(oldFont);
            g.setColor(oldColor);
        }
    }

    @SuppressWarnings("unchecked")
    private static Font uiFont() throws Exception {
        if (font != null) return font;
        try (InputStream input = ResourceLoader.getResourceAsStream("font/DroidSansFallback.ttf")) {
            UnicodeFont next = new UnicodeFont(java.awt.Font.createFont(java.awt.Font.TRUETYPE_FONT, input)
                    .deriveFont(15f));
            next.getEffects().add(new ColorEffect(java.awt.Color.WHITE));
            next.addGlyphs(TITLE + String.join("", LABELS));
            next.loadGlyphs();
            font = next;
            return font;
        }
    }
}
