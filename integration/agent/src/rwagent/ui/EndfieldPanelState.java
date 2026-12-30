package rwagent.ui;

import rwagent.SquadBridge;
import rwagent.VoiceQueueBridge;

/**
 * 功能管理面板的运行时状态：页签、6 项语音提醒开关、界面显示开关、队伍编队与按键捕获状态。
 * 离线预览与游戏内 HUD 共用同一套状态模型。
 */
public final class EndfieldPanelState {
    public static final int TAB_VOICE = 0;
    public static final int TAB_COMBAT = 1;
    public static final int TAB_DISPLAY = 2;
    public static final int TAB_SQUAD = 3;
    public static final int TAB_COUNT = 4;
    public static final int ALERT_COUNT = 6;

    /** 界面显示页签中「视野范围红圈」的行号。 */
    public static final int DISPLAY_VISION_RING = 0;
    /** 界面显示页签中「编队单位显示」的行号。 */
    public static final int DISPLAY_SQUAD_HUD = 1;
    /** 界面显示页签中「面板半透明」的行号。 */
    public static final int DISPLAY_TRANSLUCENT = 4;

    public int activeTab = TAB_VOICE;
    public int alertMask = (1 << ALERT_COUNT) - 1;
    public final boolean[] combatOn = {true, true, true, true, false};
    public final boolean[] displayOn = {true, true, false, true, true, false};

    public SquadBridge.Snapshot squad = SquadBridge.demo();
    public boolean squadKeysLive = true;
    public VoiceQueueBridge.Snapshot voiceQueue = VoiceQueueBridge.Snapshot.demo();
    public int captureGroup = -1;
    public int captureKind = -1;

    /** 后台离屏渲染使用不可变副本，避免与游戏线程状态读写竞争。 */
    public EndfieldPanelState copy() {
        EndfieldPanelState copy = new EndfieldPanelState();
        copy.activeTab = activeTab;
        copy.alertMask = alertMask;
        System.arraycopy(combatOn, 0, copy.combatOn, 0, combatOn.length);
        System.arraycopy(displayOn, 0, copy.displayOn, 0, displayOn.length);
        copy.squad = squad;
        copy.squadKeysLive = squadKeysLive;
        copy.voiceQueue = voiceQueue;
        copy.captureGroup = captureGroup;
        copy.captureKind = captureKind;
        return copy;
    }

    public void beginCapture(int group, int kind) {
        if (group < 0 || group >= SquadBridge.GROUP_COUNT) return;
        if (kind < 0 || kind >= SquadBridge.BIND_COUNT) return;
        captureGroup = group;
        captureKind = kind;
    }

    public void cancelCapture() {
        captureGroup = -1;
        captureKind = -1;
    }

    public boolean capturing() {
        return captureGroup >= 0 && captureKind >= 0;
    }

    public int rowCount(int tab) {
        switch (tab) {
            case TAB_VOICE: return ALERT_COUNT;
            case TAB_COMBAT: return combatOn.length;
            case TAB_DISPLAY: return displayOn.length;
            case TAB_SQUAD: return SquadBridge.GROUP_COUNT;
            default: return 0;
        }
    }

    public boolean isOn(int tab, int row) {
        if (row < 0) return false;
        switch (tab) {
            case TAB_VOICE:
                return row < ALERT_COUNT && (alertMask & (1 << row)) != 0;
            case TAB_COMBAT:
                return row < combatOn.length && combatOn[row];
            case TAB_DISPLAY:
                return row < displayOn.length && displayOn[row];
            default:
                return false;
        }
    }

    public void toggle(int tab, int row) {
        if (row < 0) return;
        switch (tab) {
            case TAB_VOICE:
                if (row < ALERT_COUNT) alertMask ^= 1 << row;
                break;
            case TAB_COMBAT:
                if (row < combatOn.length) combatOn[row] = !combatOn[row];
                break;
            case TAB_DISPLAY:
                if (row < displayOn.length) displayOn[row] = !displayOn[row];
                break;
            default:
                break;
        }
    }

    public int enabledCount(int tab) {
        if (tab == TAB_SQUAD) return squad == null ? 0 : squad.activeGroups;
        int count = 0;
        int rows = rowCount(tab);
        for (int i = 0; i < rows; i++) {
            if (isOn(tab, i)) count++;
        }
        return count;
    }

    public boolean visionRingEnabled() {
        return displayOn[DISPLAY_VISION_RING];
    }

    public boolean squadHudEnabled() {
        return displayOn[DISPLAY_SQUAD_HUD];
    }

    public boolean panelTranslucent() {
        return displayOn[DISPLAY_TRANSLUCENT];
    }

    public int signature() {
        int sig = activeTab & 7;
        sig = (sig << 6) | (alertMask & 0x3F);
        int combatBits = 0;
        for (int i = 0; i < combatOn.length; i++) if (combatOn[i]) combatBits |= 1 << i;
        sig = (sig << 8) | (combatBits & 0xFF);
        int displayBits = 0;
        for (int i = 0; i < displayOn.length; i++) if (displayOn[i]) displayBits |= 1 << i;
        sig = (sig << 8) | (displayBits & 0xFF);
        if (activeTab == TAB_SQUAD) {
            sig = 31 * sig + (squad == null ? 0 : squad.signature());
            sig = 31 * sig + captureGroup;
            sig = 31 * sig + captureKind;
            sig = 31 * sig + (squadKeysLive ? 1 : 0);
        } else if (activeTab == TAB_VOICE) {
            sig = 31 * sig + (voiceQueue == null ? 0 : voiceQueue.signature());
        }
        return sig;
    }
}
