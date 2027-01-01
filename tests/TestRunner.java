import java.util.concurrent.*;

/**
 * Test runner for FetchGate.
 *
 * Each test suite exposes a static run() method that registers individual
 * test cases via TestRunner.test(). The runner catches AssertionErrors and
 * Exceptions, prints PASS/FAIL per test, and exits with code 1 if any failed.
 * A test that waits for something that never comes ends the run.
 *
 * Compile and run from the project root:
 *
 *   javac -d out src/*.java tests/*.java
 *   java  -cp out TestRunner
 */
public class TestRunner {

    private static int passed = 0;
    private static int failed = 0;

    public static void test(String name, ThrowingRunnable body) {
        FutureTask<Void> task = new FutureTask<>(() -> { body.run(); return null; });
        Thread thread = new Thread(task);
        thread.setDaemon(true);
        thread.start();
        try {
            task.get(20, TimeUnit.SECONDS);
            System.out.println("  PASS  " + name);
            passed++;
        } catch (ExecutionException e) {
            System.out.println("  FAIL  " + name);
            System.out.println("        " + e.getCause().getMessage());
            failed++;
        } catch (TimeoutException | InterruptedException e) {
            System.out.println("  FAIL  " + name);
            System.out.println("        still running after 20 s, giving up");
            System.exit(1);
        }
    }

    public static void suite(String name) {
        System.out.println("\n── " + name + " ──");
    }

    public static void main(String[] args) throws Exception {
        NativeMessagingTest.run();
        NativeHostTest.run();

        System.out.println("\n────────────────────────────────");
        System.out.printf("  %d passed, %d failed%n", passed, failed);
        System.out.println("────────────────────────────────");
        System.exit(failed > 0 ? 1 : 0);
    }

    @FunctionalInterface
    interface ThrowingRunnable {
        void run() throws Exception;
    }
}
