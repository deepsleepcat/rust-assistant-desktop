package rwagent;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import jdk.internal.org.objectweb.asm.ClassReader;
import jdk.internal.org.objectweb.asm.ClassVisitor;
import jdk.internal.org.objectweb.asm.ClassWriter;
import jdk.internal.org.objectweb.asm.Label;
import jdk.internal.org.objectweb.asm.MethodVisitor;
import jdk.internal.org.objectweb.asm.Opcodes;

final class GameHudHook implements ClassFileTransformer, Opcodes {
    private static final String SLICK_GAME = "com/corrodinggames/rts/java/u";
    private static final String SLICK = "org/newdawn/slick/";
    private static final String GRAPHICS = "L" + SLICK + "Graphics;";
    private static final String CONTAINER = "L" + SLICK + "GameContainer;";
    private static final String HUD = "rwagent/VoiceHud";
    private boolean matched;

    static void install(Instrumentation inst) throws Exception {
        if (!inst.isRetransformClassesSupported()) {
            throw new IllegalStateException("This game JVM does not support the in-game voice HUD");
        }
        Class<?> target = Class.forName(SLICK_GAME.replace('/', '.'), false, GameHudHook.class.getClassLoader());
        GameHudHook hook = new GameHudHook();
        inst.addTransformer(hook, true);
        try {
            inst.retransformClasses(target);
            if (!hook.matched) throw new IllegalStateException("Unsupported desktop HUD or input layout");
        } finally {
            inst.removeTransformer(hook);
        }
    }

    @Override
    public byte[] transform(ClassLoader loader, String className, Class<?> target,
                            ProtectionDomain domain, byte[] original) {
        if (!SLICK_GAME.equals(className) || target == null) return null;
        ClassReader reader = new ClassReader(original);
        ClassWriter writer = new ClassWriter(reader, ClassWriter.COMPUTE_MAXS);
        int[] hooks = new int[4];
        reader.accept(new ClassVisitor(ASM7, writer) {
            @Override
            public MethodVisitor visitMethod(int access, String name, String desc, String signature,
                                             String[] exceptions) {
                MethodVisitor target = super.visitMethod(access, name, desc, signature, exceptions);
                if ("render".equals(name) && ("(" + CONTAINER + GRAPHICS + ")V").equals(desc)) {
                    return renderHook(target, hooks);
                }
                if ("(III)V".equals(desc)) {
                    if ("mousePressed".equals(name)) return mouseHook(target, hooks, true);
                    if ("mouseReleased".equals(name)) return mouseHook(target, hooks, false);
                }
                if ("keyPressed".equals(name) && "(IC)V".equals(desc)) {
                    return keyHook(target, hooks);
                }
                return target;
            }
        }, ClassReader.EXPAND_FRAMES);
        if (hooks[0] != 1 || hooks[1] != 1 || hooks[2] != 1 || hooks[3] != 1) return null;
        byte[] patched = writer.toByteArray();
        matched = true;
        return patched;
    }

    private static MethodVisitor renderHook(MethodVisitor target, int[] hooks) {
        return new MethodVisitor(ASM7, target) {
            @Override
            public void visitMethodInsn(int opcode, String owner, String name, String desc, boolean itf) {
                super.visitMethodInsn(opcode, owner, name, desc, itf);
                if (opcode != INVOKEVIRTUAL || !SLICK_GAME.equals(owner) || !name.equals("a")
                        || !("(" + GRAPHICS + ")V").equals(desc)) return;
                hooks[0]++;
                super.visitVarInsn(ALOAD, 0);
                super.visitFieldInsn(GETFIELD, SLICK_GAME, "a", CONTAINER);
                super.visitVarInsn(ALOAD, 2);
                super.visitVarInsn(ALOAD, 0);
                super.visitMethodInsn(INVOKEVIRTUAL, SLICK_GAME, "d", "()Z", false);
                super.visitVarInsn(ALOAD, 0);
                super.visitFieldInsn(GETFIELD, SLICK_GAME, "i", "Z");
                super.visitMethodInsn(INVOKESTATIC, HUD, "frame", "(" + CONTAINER + GRAPHICS + "ZZ)V", false);
            }
        };
    }

    private static MethodVisitor keyHook(MethodVisitor target, int[] hooks) {
        return new MethodVisitor(ASM7, target) {
            @Override
            public void visitCode() {
                super.visitCode();
                hooks[3]++;
                // 在 keyPressed 入口拦截：被面板/捕获消费的按键不会写入游戏按键状态，也不会触发游戏快捷键
                super.visitVarInsn(ILOAD, 1);
                super.visitVarInsn(ILOAD, 2);
                super.visitMethodInsn(INVOKESTATIC, HUD, "key", "(IC)Z", false);
                Label original = new Label();
                super.visitJumpInsn(IFEQ, original);
                super.visitInsn(RETURN);
                super.visitLabel(original);
                super.visitFrame(F_NEW, 3, new Object[] { SLICK_GAME, INTEGER, INTEGER }, 0, null);
            }
        };
    }

    private static MethodVisitor mouseHook(MethodVisitor target, int[] hooks, boolean down) {
        return new MethodVisitor(ASM7, target) {
            @Override
            public void visitMethodInsn(int opcode, String owner, String name, String desc, boolean itf) {
                super.visitMethodInsn(opcode, owner, name, desc, itf);
                if (opcode != INVOKEVIRTUAL || !SLICK_GAME.equals(owner) || !name.equals("a")
                        || !"(IIZ)V".equals(desc)) return;
                hooks[down ? 1 : 2]++;
                super.visitInsn(down ? ICONST_1 : ICONST_0);
                super.visitVarInsn(ILOAD, 1);
                super.visitVarInsn(ILOAD, 2);
                super.visitVarInsn(ILOAD, 3);
                super.visitVarInsn(ALOAD, 0);
                super.visitMethodInsn(INVOKEVIRTUAL, SLICK_GAME, "d", "()Z", false);
                super.visitMethodInsn(INVOKESTATIC, HUD, "mouse", "(ZIIIZ)Z", false);
                Label original = new Label();
                super.visitJumpInsn(IFEQ, original);
                super.visitInsn(RETURN);
                super.visitLabel(original);
                super.visitFrame(F_NEW, 4, new Object[] { SLICK_GAME, INTEGER, INTEGER, INTEGER }, 0, null);
            }
        };
    }
}
