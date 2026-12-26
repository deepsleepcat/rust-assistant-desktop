import com.sun.tools.attach.VirtualMachine;

/**
 * attach 驱动: java Attach <pid> <agentJar> <port>
 */
public class Attach {
    public static void main(String[] a) throws Exception {
        String pid = a[0], jar = a[1], port = a[2];
        VirtualMachine vm = VirtualMachine.attach(pid);
        try {
            vm.loadAgent(jar, "port=" + port);
            System.out.println("[attach] agent 已加载到 PID " + pid);
        } finally {
            vm.detach();
        }
    }
}
