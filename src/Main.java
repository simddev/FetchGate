import java.io.OutputStream;
import java.net.BindException;

public class Main {

    public static void main(String[] args) throws Exception {
        // Capture the real stdin/stdout FIRST - these are the Native Messaging channels.
        // Firefox communicates with this process exclusively through these two streams.
        OutputStream nativeOut = System.out;

        // Redirect System.out → System.err so any accidental println() calls
        // elsewhere in the code cannot corrupt the binary Native Messaging stream.
        System.setOut(System.err);

        try {
            new NativeHost(System.in, nativeOut).start();
        } catch (IllegalArgumentException | BindException e) {
            // Mistakes in the setup, not in the code: a stack trace would only hide the message.
            System.err.println("[FetchGate] Cannot start: " + e.getMessage());
            System.exit(1);
        }
    }
}
