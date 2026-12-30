package rwagent;

import com.corrodinggames.rts.game.n;
import com.corrodinggames.rts.game.units.y;
import com.corrodinggames.rts.gameFramework.l;
import com.corrodinggames.rts.gameFramework.utility.SlickToAndroidKeycodes;
import com.corrodinggames.rts.gameFramework.w;
import java.awt.image.BufferedImage;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.newdawn.slick.Color;
import org.newdawn.slick.Font;
import org.newdawn.slick.GameContainer;
import org.newdawn.slick.Graphics;
import org.newdawn.slick.Image;
import org.newdawn.slick.Input;
import org.newdawn.slick.UnicodeFont;
import org.newdawn.slick.font.effects.ColorEffect;
import org.newdawn.slick.opengl.Texture;
import org.newdawn.slick.util.BufferedImageUtil;
import org.newdawn.slick.util.ResourceLoader;
import rwagent.ui.EndfieldPanelRenderer;
import rwagent.ui.EndfieldPanelState;

/**
 * 游戏内 HUD：
 * 1. 顶部的终末地风格「辅助面板」触发胶囊，展开后由 Java2D 离屏渲染的 Endfield 功能管理面板（Slick 纹理）呈现；
 * 2. 面板展开/收起、页签与内容切换带过渡动画；离屏渲染在后台线程执行并缓存纹理，避免卡住游戏线程；
 * 3. 界面显示页签开启「视野范围红圈」时，在世界层为每个己方单位绘制红色视野圈；
 * 4. 面板外显示非空编队 HUD。
 */
public final class VoiceHud {
    private static final float TRIGGER_W = 132f;
    private static final float TRIGGER_H = 32f;
    private static final float TRIGGER_Y = 10f;
    private static final String TRIGGER_LABEL = "辅助面板";
    // 注意：Slick 的 Color(float,float,float,float) 期望 0~1 分量；这里必须用 int 构造器（0~255）
    private static final Color VISION_FILL = new Color(241, 79, 83, 22);
    private static final Color VISION_STROKE = new Color(241, 79, 83, 209);

    private static final long PANEL_OPEN_MS = 190L;
    private static final long PANEL_CONTENT_FADE_MS = 150L;
    private static final long HUD_FADE_MS = 160L;
    private static final long SQUAD_SYNC_MS = 250L;
    private static final float MAX_PANEL_RENDER_SCALE = 1.25f;

    private static final EndfieldPanelState STATE = new EndfieldPanelState();
    private static final ExecutorService RENDER_EXEC = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "rw-agent17-panel-render");
        thread.setDaemon(true);
        return thread;
    });

    private static int screenWidth;
    private static int screenHeight;
    private static boolean open;
    private static boolean closing;
    private static long panelAnimStart;
    private static boolean pressConsumed;
    private static UnicodeFont font;
    private static boolean failed;
    private static boolean fontsReady;

    private static float panelScale = 1f;
    private static float panelX;
    private static float panelY;
    private static Image panelImage;
    private static float panelImageScale = -1f;
    private static int cachedSignature = Integer.MIN_VALUE;
    private static float cachedRenderScale = -1f;
    private static Image prevPanelImage;
    private static float prevPanelImageScale = -1f;
    private static long contentFadeStart;
    private static volatile PanelRenderResult pendingRender;
    private static volatile boolean renderInFlight;

    private static Input slickInput;
    private static Image squadHudImage;
    private static int squadHudSignature = Integer.MIN_VALUE;
    private static float squadHudScale = -1f;
    private static long lastSquadSyncMs;
    private static long squadHudFadeStart;
    private static boolean squadHudVisible;
    private static float squadHudX;
    private static float squadHudY;
    private static boolean squadHudCustomPos;
    private static boolean squadHudDragging;
    private static float squadHudDragDx;
    private static float squadHudDragDy;
    private static float squadHudDrawX;
    private static float squadHudDrawY;
    private static float squadHudDrawW;
    private static float squadHudDrawH;

    private static final class PanelRenderResult {
        final BufferedImage image;
        final int signature;
        final float scale;

        PanelRenderResult(BufferedImage image, int signature, float scale) {
            this.image = image;
            this.signature = signature;
            this.scale = scale;
        }
    }

    private VoiceHud() {}

    private static boolean allowed(boolean modal) {
        l engine = l.B();
        return !failed && !modal && VoiceEvents.playerActive() && engine != null && engine.bG
                && !engine.bH && !engine.bI && !engine.A()
                && engine.bs != null && engine.bS != null && !engine.bS.u;
    }

    public static void frame(GameContainer game, Graphics graphics, boolean modal, boolean offscreen) {
        AgentV17.onFrame();
        try {
            if (offscreen || !allowed(modal) || game.getWidth() < 640 || game.getHeight() < 420) {
                screenWidth = 0;
                open = false;
                closing = false;
                pressConsumed = false;
                squadHudVisible = false;
                squadHudDragging = false;
                STATE.cancelCapture();
                return;
            }
            screenWidth = game.getWidth();
            screenHeight = game.getHeight();
            slickInput = game.getInput();
            ensureFonts();
            STATE.alertMask = VoiceEvents.alertMask() & 0x3F;
            syncVoiceQueue();
            syncSquadIfNeeded();
            updateSquadHudDrag();
            prefetchPanelIfNeeded();
            drawVisionRings(graphics);
            if (open || closing) {
                drawPanel(graphics);
            } else {
                drawSquadHud(graphics);
                drawTrigger(graphics);
            }
        } catch (Throwable t) {
            failed = true;
            screenWidth = 0;
            open = false;
            closing = false;
            pressConsumed = false;
            squadHudVisible = false;
            squadHudDragging = false;
            STATE.cancelCapture();
            System.err.println("[rw-agent17] In-game HUD disabled: " + t);
            try (java.io.PrintWriter pw = new java.io.PrintWriter(
                    new java.io.File(System.getProperty("java.io.tmpdir"), "rw-agent17-hud-error.log"), "UTF-8")) {
                t.printStackTrace(pw);
            } catch (Throwable ignore) {
                // 日志写入失败不影响游戏
            }
        }
    }

    public static boolean mouse(boolean down, int button, int x, int y, boolean modal) {
        if (button != 0) return false;
        try {
            if (!down) {
                boolean consumed = pressConsumed || squadHudDragging;
                pressConsumed = false;
                squadHudDragging = false;
                return consumed;
            }
            if (screenWidth == 0 || !allowed(modal)) return false;
            boolean consumed;
            if (!open) {
                if (closing) {
                    pressConsumed = false;
                    squadHudDragging = false;
                    return false;
                }
                if (squadHudHit(x, y)) {
                    squadHudDragging = true;
                    squadHudDragDx = x - squadHudDrawX;
                    squadHudDragDy = y - squadHudDrawY;
                    pressConsumed = true;
                    return true;
                }
                consumed = triggerHit(x, y);
                if (consumed) openPanel();
            } else {
                consumed = handlePanelClick(x, y);
            }
            pressConsumed = consumed;
            return consumed;
        } catch (Throwable t) {
            pressConsumed = false;
            return !down;
        }
    }

    private static void openPanel() {
        open = true;
        closing = false;
        panelAnimStart = System.currentTimeMillis();
    }

    private static void closePanel() {
        if (!open && !closing) return;
        open = false;
        closing = true;
        panelAnimStart = System.currentTimeMillis();
        STATE.cancelCapture();
    }

    /** 按键捕获（可带 Ctrl/Shift/Alt），以及面板展开时的 Q / E 切页签与 ESC 关闭。 */
    public static boolean key(int key, char c) {
        try {
            if (!open) return false;
            if (STATE.capturing()) {
                if (key == Input.KEY_ESCAPE) {
                    STATE.cancelCapture();
                    return true;
                }
                if (isModifierKey(key)) return true;
                // 游戏引擎使用 SlickToAndroidKeycodes.b() 把 Slick 键码转成 Android 键码；
                // c() 只覆盖少量特殊键，普通字母/数字会返回 null。之前用 c() 导致按键无效，
                // 且捕获状态没有取消，之后所有按键都会被吞掉。
                int android = SlickToAndroidKeycodes.b(key);
                int group = STATE.captureGroup;
                int kind = STATE.captureKind;
                STATE.cancelCapture();
                lastSquadSyncMs = 0L;
                if (android > 0) {
                    SquadGame.rebind(group, kind, android, currentModifiers());
                }
                return true;
            }
            if (key == Input.KEY_Q) {
                STATE.activeTab = (STATE.activeTab + EndfieldPanelState.TAB_COUNT - 1) % EndfieldPanelState.TAB_COUNT;
                return true;
            }
            if (key == Input.KEY_E) {
                STATE.activeTab = (STATE.activeTab + 1) % EndfieldPanelState.TAB_COUNT;
                return true;
            }
            if (key == Input.KEY_ESCAPE) {
                closePanel();
                return true;
            }
            return false;
        } catch (Throwable t) {
            return false;
        }
    }

    private static boolean isModifierKey(int key) {
        return key == Input.KEY_LCONTROL || key == Input.KEY_RCONTROL
                || key == Input.KEY_LSHIFT || key == Input.KEY_RSHIFT
                || key == Input.KEY_LMENU || key == Input.KEY_RMENU;
    }

    private static int currentModifiers() {
        if (slickInput == null) return 0;
        int mods = 0;
        if (slickInput.isKeyDown(Input.KEY_LCONTROL) || slickInput.isKeyDown(Input.KEY_RCONTROL)) mods |= 1;
        if (slickInput.isKeyDown(Input.KEY_LSHIFT) || slickInput.isKeyDown(Input.KEY_RSHIFT)) mods |= 2;
        if (slickInput.isKeyDown(Input.KEY_LMENU) || slickInput.isKeyDown(Input.KEY_RMENU)) mods |= 4;
        return mods;
    }

    private static boolean triggerHit(int x, int y) {
        float left = (screenWidth - TRIGGER_W) / 2f;
        return x >= left && x <= left + TRIGGER_W && y >= TRIGGER_Y && y <= TRIGGER_Y + TRIGGER_H;
    }

    private static boolean handlePanelClick(int x, int y) {
        double lx = (x - panelX) / panelScale;
        double ly = (y - panelY) / panelScale;
        if (EndfieldPanelRenderer.hitClose(lx, ly) || EndfieldPanelRenderer.hitApply(lx, ly)) {
            closePanel();
            return true;
        }
        int tab = EndfieldPanelRenderer.hitTab(lx, ly);
        if (tab >= 0) {
            STATE.activeTab = tab;
            STATE.cancelCapture();
            return true;
        }
        if (STATE.activeTab == EndfieldPanelState.TAB_SQUAD) {
            int binding = EndfieldPanelRenderer.hitSquadBinding(lx, ly);
            if (binding >= 0) {
                STATE.beginCapture(binding / 10, binding % 10);
                return true;
            }
            if (STATE.capturing()) {
                STATE.cancelCapture();
                return true;
            }
        }
        int row = EndfieldPanelRenderer.hitRow(STATE.activeTab, lx, ly);
        if (row >= 0) {
            if (STATE.activeTab == EndfieldPanelState.TAB_VOICE) {
                VoiceEvents.toggleAlert(row);
                STATE.alertMask = VoiceEvents.alertMask() & 0x3F;
            } else {
                STATE.toggle(STATE.activeTab, row);
            }
            return true;
        }
        if (EndfieldPanelRenderer.hitPanel(lx, ly)) return true;
        closePanel();
        return true;
    }

    // ---- 视野范围红圈 ----

    private static void drawVisionRings(Graphics graphics) {
        if (!STATE.visionRingEnabled()) return;
        l engine = l.B();
        if (engine == null || engine.bL == null || engine.bs == null) return;
        float zoom = engine.cX;
        if (zoom <= 0f) return;
        float camX = engine.cw;
        float camY = engine.cx;
        int cellSize = engine.bL.n;
        if (cellSize <= 0) return;
        n team = engine.bs;

        List<?> objects = w.er;
        Color oldColor = graphics.getColor();
        float oldLine = graphics.getLineWidth();
        try {
            graphics.setLineWidth(1.8f);
            for (int i = 0; i < objects.size(); i++) {
                Object object = objects.get(i);
                if (!(object instanceof y)) continue;
                y unit = (y) object;
                if (unit.bV || unit.ej || unit.bX != team) continue;
                int cells = unit.s();
                if (cells <= 0) continue;
                float radius = cells * cellSize * zoom;
                float sx = (unit.eo - camX) * zoom;
                float sy = (unit.ep - camY) * zoom;
                if (sx + radius < 0 || sx - radius > screenWidth
                        || sy + radius < 0 || sy - radius > screenHeight) continue;
                graphics.setColor(VISION_FILL);
                graphics.fillOval(sx - radius, sy - radius, radius * 2f, radius * 2f);
                graphics.setColor(VISION_STROKE);
                graphics.drawOval(sx - radius, sy - radius, radius * 2f, radius * 2f);
            }
        } finally {
            graphics.setLineWidth(oldLine);
            graphics.setColor(oldColor);
        }
    }

    // ---- 顶部触发胶囊 ----

    private static void drawTrigger(Graphics graphics) throws Exception {
        float left = (screenWidth - TRIGGER_W) / 2f;
        Color oldColor = graphics.getColor();
        Font oldFont = graphics.getFont();
        float oldLine = graphics.getLineWidth();
        try {
            graphics.setColor(new Color(23, 23, 23, 236));
            graphics.fillRoundRect(left, TRIGGER_Y, TRIGGER_W, TRIGGER_H, (int) (TRIGGER_H / 2f));
            graphics.setColor(new Color(255, 255, 255, 72));
            graphics.setLineWidth(1f);
            graphics.drawRoundRect(left, TRIGGER_Y, TRIGGER_W, TRIGGER_H, (int) (TRIGGER_H / 2f));
            graphics.setColor(new Color(255, 250, 0));
            graphics.fillRect(left + 15f, TRIGGER_Y + 13f, 6f, 6f);
            graphics.setFont(uiFont());
            graphics.setColor(new Color(242, 245, 250));
            graphics.drawString(TRIGGER_LABEL, left + 29f, TRIGGER_Y + 7f);
            graphics.setColor(new Color(255, 255, 255, 120));
            graphics.setLineWidth(1.5f);
            float cx = left + TRIGGER_W - 18f;
            float cy = TRIGGER_Y + TRIGGER_H / 2f;
            graphics.drawLine(cx - 4f, cy - 2f, cx, cy + 2f);
            graphics.drawLine(cx, cy + 2f, cx + 4f, cy - 2f);
        } finally {
            graphics.setLineWidth(oldLine);
            graphics.setFont(oldFont);
            graphics.setColor(oldColor);
        }
    }

    // ---- 语音队列与编队数据 ----

    private static void syncVoiceQueue() {
        VoiceQueueBridge.Snapshot latest = VoiceEvents.playback();
        if (latest != null && (STATE.voiceQueue == null
                || latest.signature() != STATE.voiceQueue.signature())) {
            STATE.voiceQueue = latest;
        }
    }

    private static void syncSquadIfNeeded() {
        boolean onSquadTab = open && STATE.activeTab == EndfieldPanelState.TAB_SQUAD;
        boolean hudWanted = !(open || closing) && STATE.squadHudEnabled();
        if (!onSquadTab && !hudWanted) return;
        long now = System.currentTimeMillis();
        if (now - lastSquadSyncMs < SQUAD_SYNC_MS) return;
        lastSquadSyncMs = now;
        SquadBridge.Snapshot latest = SquadGame.read();
        if (latest != null) STATE.squad = latest;
        STATE.squadKeysLive = SquadGame.keyboardSupport();
    }

    private static boolean squadHudHit(int x, int y) {
        return !open && !closing && squadHudVisible && squadHudImage != null
                && squadHudDrawW > 0f && squadHudDrawH > 0f
                && x >= squadHudDrawX && x <= squadHudDrawX + squadHudDrawW
                && y >= squadHudDrawY && y <= squadHudDrawY + squadHudDrawH;
    }

    private static void updateSquadHudDrag() {
        if (!squadHudDragging || slickInput == null || open || closing) return;
        if (squadHudDrawW <= 0f || squadHudDrawH <= 0f) return;
        float mx = slickInput.getMouseX();
        float my = slickInput.getMouseY();
        squadHudX = clamp(mx - squadHudDragDx, 4f, Math.max(4f, screenWidth - squadHudDrawW - 4f));
        squadHudY = clamp(my - squadHudDragDy, 4f, Math.max(4f, screenHeight - squadHudDrawH - 4f));
        squadHudCustomPos = true;
    }

    private static void drawSquadHud(Graphics graphics) {
        if (!STATE.squadHudEnabled() || STATE.squad == null || STATE.squad.activeGroups <= 0) {
            squadHudVisible = false;
            squadHudDragging = false;
            return;
        }
        float scale = screenHeight / 1080f;
        if (scale < 0.8f) scale = 0.8f;
        if (scale > 1.25f) scale = 1.25f;
        ensureSquadHudImage(scale);
        if (squadHudImage == null) {
            squadHudVisible = false;
            squadHudDragging = false;
            return;
        }
        if (!squadHudVisible) {
            squadHudVisible = true;
            squadHudFadeStart = System.currentTimeMillis();
        }
        long elapsed = System.currentTimeMillis() - squadHudFadeStart;
        float p = smoothstep(clamp(elapsed / (float) HUD_FADE_MS, 0f, 1f));
        float width = squadHudImage.getWidth();
        float height = squadHudImage.getHeight();
        if (!squadHudCustomPos) {
            squadHudX = screenWidth - 12f - width;
            squadHudY = 56f;
        }
        squadHudX = clamp(squadHudX, 4f, Math.max(4f, screenWidth - width - 4f));
        squadHudY = clamp(squadHudY, 4f, Math.max(4f, screenHeight - height - 4f));
        squadHudDrawX = squadHudX;
        squadHudDrawY = squadHudY;
        squadHudDrawW = width;
        squadHudDrawH = height;
        float x = squadHudX;
        float y = squadHudY + (1f - p) * 6f;
        Color oldColor = graphics.getColor();
        try {
            graphics.drawImage(squadHudImage, x, y, new Color(1f, 1f, 1f, p));
        } finally {
            graphics.setColor(oldColor);
        }
    }

    private static void ensureSquadHudImage(float scale) {
        int signature = STATE.squad.signature();
        if (squadHudImage != null && signature == squadHudSignature
                && Math.abs(scale - squadHudScale) < 0.001f) {
            return;
        }
        BufferedImage buffered = EndfieldPanelRenderer.renderSquadHudOverlay(scale, STATE.squad);
        if (buffered == null) return;
        Texture texture;
        try {
            texture = BufferedImageUtil.getTexture("rwagent-squad-hud", buffered);
        } catch (IOException e) {
            throw new IllegalStateException("无法上传编队 HUD 纹理", e);
        }
        Image next = new Image(texture);
        Image old = squadHudImage;
        squadHudImage = next;
        squadHudSignature = signature;
        squadHudScale = scale;
        destroyImage(old);
    }

    // ---- 离屏面板（后台渲染 + 过渡动画） ----

    private static void ensureFonts() {
        if (!fontsReady) {
            EndfieldPanelRenderer.initFontsFromResource();
            fontsReady = true;
        }
    }

    private static float panelFitScale() {
        float scale = Math.min((screenWidth - 24f) / EndfieldPanelRenderer.WIDTH,
                (screenHeight - 24f) / EndfieldPanelRenderer.HEIGHT);
        if (scale > 2.0f) scale = 2.0f;
        return scale;
    }

    private static void prefetchPanelIfNeeded() {
        if (panelImage == null && pendingRender != null) {
            PanelRenderResult ready = pendingRender;
            pendingRender = null;
            applyPanelRender(ready);
        }
        if (panelImage != null || renderInFlight || pendingRender != null) return;
        float fit = panelFitScale();
        if (fit <= 0.1f) return;
        float renderScale = Math.min(fit, MAX_PANEL_RENDER_SCALE);
        submitPanelRender(STATE.signature(), renderScale);
    }

    private static void drawPanel(Graphics graphics) {
        float fit = panelFitScale();
        if (fit <= 0.1f) return;
        panelScale = fit;
        panelX = (screenWidth - EndfieldPanelRenderer.WIDTH * fit) / 2f;
        panelY = (screenHeight - EndfieldPanelRenderer.HEIGHT * fit) / 2f;

        long now = System.currentTimeMillis();
        float t = clamp((now - panelAnimStart) / (float) PANEL_OPEN_MS, 0f, 1f);
        if (closing && t >= 1f) {
            closing = false;
            return;
        }
        float p = closing ? 1f - smoothstep(t) : smoothstep(t);

        ensurePanelImage();
        Color oldColor = graphics.getColor();
        try {
            graphics.setColor(new Color(8, 8, 8, Math.round(96f * p)));
            graphics.fillRect(0, 0, screenWidth, screenHeight);
            if (panelImage == null) return;

            float animScale = 0.965f + 0.035f * p;
            float offsetY = 14f * (1f - p);
            float baseAlpha = (STATE.panelTranslucent() ? 0.92f : 1f) * p;
            float fadeP = 1f;
            if (prevPanelImage != null) {
                long fadeElapsed = now - contentFadeStart;
                if (fadeElapsed >= PANEL_CONTENT_FADE_MS) {
                    destroyImage(prevPanelImage);
                    prevPanelImage = null;
                    prevPanelImageScale = -1f;
                } else {
                    fadeP = smoothstep(clamp(fadeElapsed / (float) PANEL_CONTENT_FADE_MS, 0f, 1f));
                }
            }
            if (prevPanelImage != null && fadeP < 1f) {
                drawPanelTexture(graphics, prevPanelImage, prevPanelImageScale,
                        animScale, offsetY, baseAlpha * (1f - fadeP));
            }
            drawPanelTexture(graphics, panelImage, panelImageScale, animScale, offsetY, baseAlpha * fadeP);
        } finally {
            graphics.setColor(oldColor);
        }
    }

    private static void drawPanelTexture(Graphics graphics, Image image, float imageScale,
                                         float animScale, float offsetY, float alpha) {
        if (image == null || imageScale <= 0f) return;
        float cx = panelX + EndfieldPanelRenderer.WIDTH * panelScale / 2f;
        float cy = panelY + EndfieldPanelRenderer.HEIGHT * panelScale / 2f;
        float drawScale = panelScale / imageScale;
        graphics.pushTransform();
        graphics.translate(cx, cy + offsetY);
        graphics.scale(animScale, animScale);
        graphics.translate(-cx, -cy);
        graphics.translate(panelX, panelY);
        graphics.scale(drawScale, drawScale);
        graphics.drawImage(image, 0f, 0f, new Color(1f, 1f, 1f, alpha));
        graphics.popTransform();
    }

    private static void ensurePanelImage() {
        PanelRenderResult ready = pendingRender;
        if (ready != null) {
            pendingRender = null;
            applyPanelRender(ready);
        }
        float renderScale = Math.min(panelScale, MAX_PANEL_RENDER_SCALE);
        int signature = STATE.signature();
        if (panelImage != null && signature == cachedSignature
                && Math.abs(renderScale - cachedRenderScale) < 0.001f) {
            return;
        }
        if (renderInFlight) return;
        submitPanelRender(signature, renderScale);
    }

    private static void submitPanelRender(final int signature, final float renderScale) {
        final EndfieldPanelState snapshot = STATE.copy();
        renderInFlight = true;
        RENDER_EXEC.submit(() -> {
            try {
                BufferedImage image = EndfieldPanelRenderer.renderOverlay(renderScale, snapshot);
                pendingRender = new PanelRenderResult(image, signature, renderScale);
            } catch (Throwable t) {
                System.err.println("[rw-agent17] Panel render failed: " + t);
            } finally {
                renderInFlight = false;
            }
        });
    }

    private static void applyPanelRender(PanelRenderResult result) {
        Texture texture;
        try {
            texture = BufferedImageUtil.getTexture("rwagent-endfield-panel", result.image);
        } catch (IOException e) {
            throw new IllegalStateException("无法上传面板纹理", e);
        }
        Image next = new Image(texture);
        Image old = panelImage;
        destroyImage(prevPanelImage);
        prevPanelImage = old;
        prevPanelImageScale = panelImageScale;
        panelImage = next;
        panelImageScale = result.scale;
        cachedSignature = result.signature;
        cachedRenderScale = result.scale;
        contentFadeStart = System.currentTimeMillis();
    }

    private static void destroyImage(Image image) {
        if (image == null) return;
        try {
            image.destroy();
        } catch (Throwable ignored) {
            // 旧纹理释放失败不影响新画面显示
        }
    }

    private static float clamp(float value, float min, float max) {
        return value < min ? min : (value > max ? max : value);
    }

    private static float smoothstep(float t) {
        return t * t * (3f - 2f * t);
    }

    @SuppressWarnings("unchecked")
    private static Font uiFont() throws Exception {
        if (font != null) return font;
        try (InputStream input = ResourceLoader.getResourceAsStream("font/DroidSansFallback.ttf")) {
            UnicodeFont next = new UnicodeFont(java.awt.Font.createFont(java.awt.Font.TRUETYPE_FONT, input)
                    .deriveFont(15f));
            next.getEffects().add(new ColorEffect(java.awt.Color.WHITE));
            next.addGlyphs(TRIGGER_LABEL);
            next.loadGlyphs();
            font = next;
            return font;
        }
    }
}
