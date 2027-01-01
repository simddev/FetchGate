import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.concurrent.*;
import java.util.concurrent.locks.*;

/**
 * Core of the FetchGate native host.
 *
 * Two interfaces:
 *
 *   1. Firefox  - System.in / System.out, framed with NativeMessaging protocol
 *   2. Caller   - TCP server on localhost:PORT, newline-delimited JSON
 *
 * Threading model:
 *
 *   Main thread      - accepts TCP connections and gives each a thread of its own,
 *                      so that a caller who is connected but silent holds up nobody.
 *                      Any web page can make the browser open such connections.
 *
 *   Caller threads   - read requests and write replies. Only one request is in
 *                      flight to Firefox at any given time: they take turns, in the
 *                      order they came. Per-request IDs (envelope __fg_id) guard
 *                      against stale late replies.
 *
 *   stdin-reader     - daemon thread; reads NM frames from Firefox continuously
 *                      and drops them onto responseQueue.
 *
 * Request lifecycle:
 *
 *   caller --TCP--> host --NM stdout--> Firefox/background --tabs.sendMessage-->
 *   content_script --fetch() or JS exec--> result --NM stdin--> host --TCP--> caller
 */
public class NativeHost {

    static final int DEFAULT_PORT    = 9919;
    static final int DEFAULT_TIMEOUT = 30_000; // ms

    private final InputStream  nativeIn;
    private final OutputStream nativeOut;
    private final int          port;
    private final int          timeoutMs;

    // Sentinel value placed in responseQueue by the stdin-reader when Firefox disconnects.
    // Lets ask() fail immediately instead of waiting for the full timeout.
    static final String SHUTDOWN_SENTINEL = "\0SHUTDOWN\0";

    // Held from sending a request to Firefox until its reply is there. Fair: first come,
    // first served.
    private final Lock turn = new ReentrantLock(true);

    // Every caller thread holds the read lock while it answers a request, so whoever gets
    // the write lock knows that all answers are out.
    private final ReadWriteLock answering = new ReentrantReadWriteLock();

    // Responses from Firefox land here; polled by the thread whose turn it is.
    private final BlockingQueue<String> responseQueue = new LinkedBlockingQueue<>();

    // Counts the requests. Each one gets a unique ID so the host can detect and discard
    // stale responses left over from timed-out requests. Only used by whose turn it is.
    private int requestCounter = 0;

    // Cleared by stdin-reader when Firefox disconnects (EOF or read error).
    private volatile boolean firefoxAlive = true;

    // Set once the ServerSocket is bound; lets tests discover the OS-assigned port.
    private volatile int          boundPort    = -1;
    private volatile ServerSocket serverSocket;

    /** Production constructor - default port and timeout, unless the environment says otherwise. */
    public NativeHost(InputStream nativeIn, OutputStream nativeOut) {
        this(nativeIn, nativeOut,
                (int) setting("FETCHGATE_TCP_PORT", System.getenv("FETCHGATE_TCP_PORT"), DEFAULT_PORT, 65535),
                (int) (1000 * setting("FETCHGATE_TIMEOUT", System.getenv("FETCHGATE_TIMEOUT"), DEFAULT_TIMEOUT / 1000, 86400)));
    }

    /** The number in an environment variable, or the default if it is not set. */
    static double setting(String name, String text, double defaultValue, int maximum) {
        if (text == null || text.isEmpty()) return defaultValue;
        double value = 0;
        try { value = Double.parseDouble(text); } catch (NumberFormatException e) { /* refused below */ }
        if (value > 0 && value <= maximum) return value;
        throw new IllegalArgumentException(name + " must be a number above 0 and up to " + maximum + ", not '" + text + "'");
    }

    /** Test constructor - accepts an arbitrary port (0 = OS-assigned) and timeout. */
    NativeHost(InputStream nativeIn, OutputStream nativeOut, int port, int timeoutMs) {
        this.nativeIn  = nativeIn;
        this.nativeOut = nativeOut;
        this.port      = port;
        this.timeoutMs = timeoutMs;
    }

    /**
     * Returns the port the server is actually listening on.
     * Only valid after start() has been called from another thread.
     * Poll until > 0 to wait for readiness.
     */
    public int getBoundPort() { return boundPort; }

    /**
     * Shut down the TCP server (interrupts the accept() loop).
     * Safe to call multiple times. The stdin-reader daemon thread exits when
     * the JVM does (or when its pipe is closed in tests).
     */
    public void stop() {
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException e) {
            log("Error stopping server: " + e);
        }
    }

    public void start() throws Exception {
        try {
            serverSocket = new ServerSocket(port, 50, InetAddress.getLoopbackAddress());
        } catch (BindException e) {
            throw new BindException("port " + port + ": " + e.getMessage());
        }
        boundPort = serverSocket.getLocalPort();
        log("TCP server listening on localhost:" + boundPort);

        // Not before the server socket is there: if Firefox is already gone, the reader
        // closes it, and that ends the loop below.
        startStdinReader();

        // Now the badge can show ON.
        NativeMessaging.write(nativeOut, "{\"__fg_ready\":true}");

        ServerSocket ss = serverSocket;
        try (ss) {
            while (true) {
                Socket client;
                try {
                    client = ss.accept();
                } catch (SocketException e) {
                    if (ss.isClosed()) break; // stop() was called
                    throw e;
                }
                log("Caller connected: " + client.getRemoteSocketAddress());
                Thread.startVirtualThread(() -> handleCaller(client));
            }
        }

        // The process ends with this thread. Callers who were waiting have just been told
        // that Firefox is gone; let those answers get out first.
        if (answering.writeLock().tryLock(1, TimeUnit.SECONDS)) answering.writeLock().unlock();
    }

    // -------------------------------------------------------------------------
    // Background thread: drain Firefox → responseQueue
    // -------------------------------------------------------------------------

    private void startStdinReader() {
        Thread t = new Thread(() -> {
            try {
                while (true) {
                    String msg = NativeMessaging.read(nativeIn);
                    if (msg == null) {
                        log("Native Messaging connection closed by Firefox - shutting down.");
                        firefoxAlive = false;
                        responseQueue.offer(SHUTDOWN_SENTINEL); // unblock any waiting caller immediately
                        stop(); // closes the server socket, breaking the accept() loop
                        return;
                    }
                    log("← Firefox: " + truncate(msg));
                    responseQueue.put(msg);
                }
            } catch (Exception e) {
                log("stdin-reader fatal error: " + e);
                firefoxAlive = false;
                responseQueue.offer(SHUTDOWN_SENTINEL); // unblock any waiting caller immediately
                stop();
            }
        }, "stdin-reader");

        t.setDaemon(true);
        t.start();
    }

    // -------------------------------------------------------------------------
    // Handle one TCP caller: read request → ask Firefox → reply
    // -------------------------------------------------------------------------

    private void handleCaller(Socket client) {
        try (client;
             BufferedReader in  = new BufferedReader(
                                      new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
             PrintWriter    out = new PrintWriter(
                                      new OutputStreamWriter(client.getOutputStream(), StandardCharsets.UTF_8),
                                      /*autoFlush=*/ true)) {

            String request;
            while ((request = readRequestLine(in)) != null) {
                if (request.length() > NativeMessaging.MAX_MESSAGE_BYTES) {
                    log("Rejecting oversized request: " + truncate(request));
                    out.println("{\"error\":\"Request too large (exceeds 1 MB)\"}");
                    break;
                }

                request = request.strip();
                if (request.isEmpty()) continue;

                // The protocol requires complete JSON objects. Reject anything that doesn't
                // start with '{' (not an object) or doesn't end with '}' (incomplete/truncated).
                // Structural validity is checked by JavaScript's JSON.parse() in background.js.
                //
                // Security: never read on after a line like this. Any web page can make the
                // browser send an HTTP request to this port. Its headers are all rejected
                // here, but its body can be a perfectly valid request line.
                if (!request.startsWith("{") || !request.endsWith("}")) {
                    log("Rejecting malformed request (not a complete JSON object): " + truncate(request));
                    out.println("{\"error\":\"invalid request: expected a complete JSON object\"}");
                    break;
                }

                answering.readLock().lock();
                try {
                    out.println(ask(request));
                } catch (IOException e) {
                    // Close the connection: after a timeout or a lost connection the caller
                    // had better start afresh.
                    log("No answer for the caller: " + e.getMessage());
                    out.println("{\"error\":\"" + jsonEscape(e.getMessage()) + "\"}");
                    break;
                } finally {
                    answering.readLock().unlock();
                }
            }

        } catch (Exception e) {
            log("Error handling caller: " + e);
        }
    }

    /**
     * Send one request to Firefox and return its reply. Waits for its turn first.
     * Throws an IOException with a message for the caller if there is no reply.
     */
    private String ask(String request) throws IOException, InterruptedException {
        turn.lock();
        try {
            if (!firefoxAlive) throw new IOException("connection to Firefox was closed");

            // background.js echoes the ID back in the response, so the host can verify that
            // each reply belongs to the current request and discard any stale ones.
            int id = ++requestCounter;
            log("→ Firefox: #" + id + " " + truncate(request));
            try {
                NativeMessaging.write(nativeOut, buildEnvelope(request, id));
            } catch (IOException e) {
                throw new IOException("failed to forward to extension: " + e.getMessage());
            }

            // background.js always puts __fg_id first, so startsWith is unambiguous.
            String prefix = "{\"__fg_id\":" + id;
            long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
            while (true) {
                String reply = responseQueue.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
                if (reply == null) throw new IOException("timeout: no response from extension after " + timeoutMs + " ms");
                if (reply.equals(SHUTDOWN_SENTINEL)) throw new IOException("connection to Firefox was closed");
                // Return the reply without the ID.
                if (reply.startsWith(prefix + ",")) return "{" + reply.substring(prefix.length() + 1);
                if (reply.equals(prefix + "}")) return "{}";
                log("Discarding stale response (wrong __fg_id): " + truncate(reply));
            }
        } finally {
            turn.unlock();
        }
    }

    /**
     * Read up to the next newline, like BufferedReader.readLine(), but without keeping
     * more of the line in memory than could be forwarded: the host would otherwise run
     * out of memory on a caller that never sends a newline. The rest is read and dropped,
     * and the result is then just over MAX_MESSAGE_BYTES long. Returns null at EOF.
     */
    static String readRequestLine(Reader in) throws IOException {
        StringBuilder line = new StringBuilder();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') return line.toString();
            if (line.length() <= NativeMessaging.MAX_MESSAGE_BYTES) line.append((char) c);
        }
        return line.length() > 0 ? line.toString() : null;
    }

    /**
     * Wrap the caller's raw JSON in a controlled envelope:
     *   {"__fg_id":N,"max_reply":BYTES,"req":"ESCAPED_JSON"}
     *
     * The caller's JSON is encoded as a JSON string value. This means
     * background.js receives a well-structured outer object regardless of
     * whether the caller's JSON is valid, and delegates structural validation
     * to JavaScript's native JSON.parse() on the "req" field.
     *
     * __fg_id is the FIRST field so background.js can echo it back and the
     * host can match responses with a startsWith() check rather than contains().
     * This eliminates the false-positive risk of a nested __fg_id inside the
     * response payload matching the wrong request ID.
     *
     * max_reply is for the extension. It sends at most 1 MB to a host that does not say
     * how much it can take, because hosts up to version 0.3.7 cannot take more.
     */
    private static String buildEnvelope(String requestJson, int id) {
        return "{\"__fg_id\":" + id + ",\"max_reply\":" + NativeMessaging.MAX_REPLY_BYTES
                + ",\"req\":" + jsonStringEncode(requestJson) + "}";
    }

    /**
     * Encode a Java string as a JSON string literal (including surrounding quotes).
     * Handles all characters that must be escaped in JSON strings.
     */
    private static String jsonStringEncode(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n");  break;
                case '\r': sb.append("\\r");  break;
                case '\t': sb.append("\\t");  break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else          sb.append(c);
            }
        }
        sb.append("\"");
        return sb.toString();
    }

    // -------------------------------------------------------------------------

    private static void log(String msg) {
        // stderr is intentional: stdout is the Native Messaging channel and must
        // not be written to directly anywhere in this program.
        System.err.println("[FetchGate " + Instant.now() + "] " + msg);
    }

    /**
     * Minimal JSON string escaper for hand-built error payloads.
     * Prevents a quote or backslash in an exception message from producing malformed JSON.
     * Only escapes named sequences; raw control characters < 0x20 are not escaped, but
     * they do not appear in JVM exception messages in practice.
     */
    private static String jsonEscape(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\")
                .replace("\"", "\\\"")
                .replace("\b", "\\b")
                .replace("\f", "\\f")
                .replace("\n", "\\n")
                .replace("\r", "\\r")
                .replace("\t", "\\t");
    }

    /** Truncate a payload string for logging to avoid flooding stderr with large bodies. */
    private static String truncate(String s) {
        if (s == null) return "<null>";
        int limit = 120;
        return s.length() <= limit ? s
                : s.substring(0, limit) + "…[" + s.length() + " chars total]";
    }
}
