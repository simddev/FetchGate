import java.io.*;
import java.net.*;
import java.nio.channels.Channels;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.*;

/**
 * Tests for NativeHost - the TCP↔NativeMessaging bridge.
 *
 * Each test constructs a NativeHost wired to in-process pipes that stand in for
 * Firefox's stdin/stdout, starts it on a random OS-assigned port (port 0), and
 * exercises it via a real TCP connection on localhost.
 *
 * Helper: Fixture sets up the plumbing common to most tests.
 *
 * Envelope protocol:
 *   NativeHost wraps every outbound request in an envelope:
 *     {"__fg_id":N,"max_reply":BYTES,"req":"ESCAPED_CALLER_JSON"}
 *   background.js echoes __fg_id in the response and parses "req" with JSON.parse()
 *   to validate structure before forwarding to the content script. The host matches
 *   responses by ID (startsWith check) and discards stale replies from timed-out
 *   requests. Tests use Fixture helpers (readForwardedId, tagged, extractReqField)
 *   to participate in this protocol from the "Firefox side" of the pipe.
 */
public class NativeHostTest {

    /** Timeout used for all hosts under test - short enough to keep the suite fast. */
    private static final int TEST_TIMEOUT_MS = 600;

    /** What the host sends to Firefox before anything else: its port is open. */
    private static final String READY = "{\"__fg_ready\":true}";

    public static void run() throws Exception {
        TestRunner.suite("NativeHost");

        // ── Binding and lifecycle ─────────────────────────────────────────────

        TestRunner.test("server binds to loopback address only", () -> {
            try (Fixture f = new Fixture()) {
                int port = f.host.getBoundPort();
                try (Socket s = new Socket("127.0.0.1", port)) {
                    Assert.isTrue(s.isConnected(), "should connect on 127.0.0.1");
                }
                // Through any other address of this machine - the ones the network
                // can see - the port must be closed.
                for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                    for (InetAddress address : Collections.list(nic.getInetAddresses())) {
                        if (address.isLoopbackAddress()) continue;
                        try (Socket s = new Socket()) {
                            s.connect(new InetSocketAddress(address, port), 500);
                            throw new AssertionError("reachable from the network through " + address);
                        } catch (IOException e) { /* expected */ }
                    }
                }
            }
        });

        TestRunner.test("getBoundPort() returns -1 before start()", () -> {
            Pipe pipe = new Pipe();
            NativeHost host = new NativeHost(pipe.in, pipe.out, 0, 100);
            Assert.equal(-1, host.getBoundPort());
            pipe.out.close();
            pipe.in.close();
        });

        TestRunner.test("stop() terminates the accept loop", () -> {
            try (Fixture f = new Fixture()) {
                int port = f.host.getBoundPort();
                f.host.stop();
                Thread.sleep(150);

                try {
                    new Socket("127.0.0.1", port).close();
                    throw new AssertionError("expected connection to be refused after stop()");
                } catch (ConnectException e) {
                    // expected
                }
            }
        });

        TestRunner.test("stop() before start() is a no-op (does not throw)", () -> {
            Pipe pipe = new Pipe();
            NativeHost host = new NativeHost(pipe.in, pipe.out, 0, 100);
            host.stop();
            pipe.out.close();
            pipe.in.close();
        });

        TestRunner.test("stop() is idempotent - calling it twice does not throw", () -> {
            try (Fixture f = new Fixture()) {
                f.host.stop();
                f.host.stop();
            }
        });

        // ── Core request/response flow ────────────────────────────────────────

        TestRunner.test("simple GET request-response round-trip", () -> {
            try (Fixture f = new Fixture()) {
                String request  = "{\"method\":\"GET\",\"url\":\"/api/v1/orders\"}";
                String response = "{\"status\":200,\"body\":\"[]\"}";

                Future<String> callerResult = f.sendAsCaller(request);

                int id = f.readForwardedId(request); // verifies original fields intact
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));

                Assert.equal(response, callerResult.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("POST request with all fields (method, url, headers, body)", () -> {
            // Exercises the real-world path: caller sends a full spec with body,
            // host forwards it untouched, Firefox executes fetch() with those params.
            try (Fixture f = new Fixture()) {
                String request = "{\"method\":\"POST\",\"url\":\"/api/v3/cart\","
                        + "\"headers\":{\"Content-Type\":\"application/json\","
                        + "\"X-CSRF-Token\":\"tok123\"},"
                        + "\"body\":\"{\\\"productId\\\":42}\"}";
                String response = "{\"status\":201,\"statusText\":\"Created\","
                        + "\"headers\":{\"content-type\":\"application/json\"},"
                        + "\"body\":\"{\\\"orderId\\\":99}\"}";

                Future<String> result = f.sendAsCaller(request);
                int id = f.readForwardedId(request);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("non-2xx response (404) is returned verbatim to caller", () -> {
            // The host must not filter or alter error responses - the caller decides
            // what to do with a 404, 403, 500 etc.
            try (Fixture f = new Fixture()) {
                String response = "{\"status\":404,\"statusText\":\"Not Found\","
                        + "\"headers\":{\"content-type\":\"text/plain\"},\"body\":\"no such resource\"}";

                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/missing\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("request with non-ASCII content is forwarded and returned correctly", () -> {
            // Real API responses routinely contain UTF-8 text (names, addresses, etc.).
            try (Fixture f = new Fixture()) {
                String request  = "{\"method\":\"GET\",\"url\":\"/api/user/42\","
                        + "\"headers\":{\"Accept-Language\":\"cs-CZ\"}}";
                String response = "{\"status\":200,\"body\":"
                        + "\"{\\\"name\\\":\\\"Řehoř Čapek\\\",\\\"city\\\":\\\"Brně\\\"}\"}";

                Future<String> result = f.sendAsCaller(request);
                int id = f.readForwardedId(request);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("request fields are preserved when forwarded to Firefox", () -> {
            // The host wraps the request in an envelope; the original JSON must be
            // preserved verbatim inside the "req" field. readForwardedId(request)
            // decodes "req" and asserts it equals the original.
            try (Fixture f = new Fixture()) {
                String request = "{\"method\":\"POST\",\"url\":\"/submit\",\"body\":\"data\"}";
                f.sendAsCaller(request);
                int id = f.readForwardedId(request); // assertion happens inside
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200}", id));
            }
        });

        TestRunner.test("response forwarded to caller verbatim (no modification)", () -> {
            // The host strips __fg_id from the Firefox response before passing it to
            // the caller. All other fields must be forwarded without alteration.
            try (Fixture f = new Fixture()) {
                String response = "{\"status\":403,\"statusText\":\"Forbidden\",\"body\":\"nope\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("response with JSON-encoded special characters forwarded correctly", () -> {
            // JSON-encoded \n, \t, unicode - no literal newlines, so readLine() doesn't truncate.
            try (Fixture f = new Fixture()) {
                String response = "{\"status\":200,\"body\":\"line1\\nline2\\ttab\\u00e9\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("large request and response (~100 KB each) round-trip successfully", () -> {
            try (Fixture f = new Fixture()) {
                char[] body = new char[50_000];
                Arrays.fill(body, 'x');
                String request  = "{\"method\":\"POST\",\"url\":\"/up\",\"body\":\"" + new String(body) + "\"}";
                Arrays.fill(body, 'y');
                String response = "{\"status\":200,\"body\":\"" + new String(body) + "\"}";

                Future<String> result = f.sendAsCaller(request);
                int id = f.readForwardedId(request);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(3, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("multiple sequential requests all produce correct responses", () -> {
            try (Fixture f = new Fixture()) {
                for (int i = 0; i < 5; i++) {
                    String req  = "{\"seq\":" + i + ",\"url\":\"/item/" + i + "\"}";
                    String resp = "{\"status\":200,\"seq\":" + i + "}";
                    Future<String> result = f.sendAsCaller(req);
                    int id = f.readForwardedId(req);
                    NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(resp, id));
                    Assert.equal(resp, result.get(2, TimeUnit.SECONDS));
                }
            }
        });

        // ── Timeout and stale state ───────────────────────────────────────────

        TestRunner.test("timeout: returns error JSON when Firefox does not respond", () -> {
            try (Fixture f = new Fixture()) {
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                String reply = result.get(TEST_TIMEOUT_MS + 1000, TimeUnit.MILLISECONDS);
                Assert.contains(reply, "error");
                Assert.contains(reply, "timeout");
            }
        });

        TestRunner.test("timeout error JSON includes the configured timeout value in ms", () -> {
            try (Fixture f = new Fixture()) {
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                String reply = result.get(TEST_TIMEOUT_MS + 1000, TimeUnit.MILLISECONDS);
                Assert.contains(reply, String.valueOf(TEST_TIMEOUT_MS));
            }
        });

        TestRunner.test("stale response is discarded by ID mismatch - next request gets correct response", () -> {
            // The ID-based fix: the host discards any response whose __fg_id does not
            // match the current request, regardless of timing. The stale reply from a
            // previous timed-out request has the old ID and is rejected even if it
            // arrives before the clear() of the next request.
            try (Fixture f = new Fixture()) {
                Future<String> result1 = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/first\"}");
                int staleId = f.readForwardedId();
                Assert.contains(result1.get(TEST_TIMEOUT_MS + 1000, TimeUnit.MILLISECONDS), "timeout");

                // Firefox delivers a late reply tagged with the OLD ID.
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200,\"body\":\"late\"}", staleId));
                Thread.sleep(60); // let stdin-reader enqueue the stale response

                // The next request must receive its own response (new ID), not the stale one.
                String expected = "{\"status\":200,\"body\":\"correct\"}";
                Future<String> result2 = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/second\"}");
                int id2 = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id2));
                Assert.equal(expected, result2.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("unsolicited Firefox message arriving between requests is cleared", () -> {
            // Firefox could theoretically send a message when no request is in flight.
            // Such a message carries no __fg_id, so the host's ID check discards it
            // even if the responseQueue.clear() misses it in a race. Both defences work.
            try (Fixture f = new Fixture()) {
                // No request in flight - Firefox sends something spontaneously (no __fg_id).
                NativeMessaging.write(f.firefoxResponseWriter, "{\"unsolicited\":true}");
                Thread.sleep(60); // let stdin-reader enqueue it

                String expected = "{\"status\":200,\"body\":\"real\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        // ── Failure modes ─────────────────────────────────────────────────────

        TestRunner.test("oversized request (>1 MB) returns error JSON to caller, not silent EOF", () -> {
            // If the request cannot be forwarded to Firefox (e.g. > 1MB limit),
            // the caller must receive a descriptive error, not a sudden connection close.
            try (Fixture f = new Fixture()) {
                char[] body = new char[NativeMessaging.MAX_MESSAGE_BYTES]; // 1 MB of 'x'
                Arrays.fill(body, 'x');
                // The JSON envelope pushes this just over the 1 MB limit
                String oversized = "{\"method\":\"POST\",\"url\":\"/\",\"body\":\"" + new String(body) + "\"}";

                Future<String> result = f.sendAsCaller(oversized);
                String reply = result.get(2, TimeUnit.SECONDS);

                Assert.notNull(reply, "caller must receive a response, not a silent connection close");
                Assert.contains(reply, "error");
                Assert.contains(reply, "too large");
            }
        });

        TestRunner.test("broken Firefox pipe: caller receives error JSON, not silent EOF", () -> {
            // If the connection to Firefox dies (pipe broken), writing to nativeOut
            // throws IOException. The caller must receive an error, not hang or get EOF.
            try (Fixture f = new Fixture()) {
                // Close the reading end of the NM output pipe to simulate Firefox dying
                f.hostRequestReader.close();
                Thread.sleep(50);

                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                String reply = result.get(2, TimeUnit.SECONDS);

                Assert.notNull(reply, "caller must receive a response, not hang");
                Assert.contains(reply, "error");
            }
        });

        TestRunner.test("firefox disconnects during in-flight request - caller receives error quickly, not after full timeout", () -> {
            try (Fixture f = new Fixture()) {
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                f.readForwardedId(); // consume so the pipe does not stall

                f.firefoxResponseWriter.close(); // simulate Firefox dying mid-request

                long start = System.currentTimeMillis();
                String reply = result.get(TEST_TIMEOUT_MS + 500, TimeUnit.MILLISECONDS);
                long elapsed = System.currentTimeMillis() - start;

                Assert.notNull(reply, "caller must receive a response, not hang indefinitely");
                Assert.contains(reply, "error");
                // Sentinel unblocks the poll immediately - should arrive well before the full timeout
                Assert.isTrue(elapsed < TEST_TIMEOUT_MS / 2,
                        "expected fast error via sentinel, but got delay of " + elapsed + " ms");
            }
        });

        // ── Malformed / edge-case input ───────────────────────────────────────

        TestRunner.test("blank request line is ignored - host keeps running", () -> {
            try (Fixture f = new Fixture()) {
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(s.getOutputStream(), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream()))) {
                    out.println("");
                    s.setSoTimeout(300);
                    try {
                        Assert.isNull(in.readLine(), "expected no response to blank request");
                    } catch (SocketTimeoutException e) { /* also acceptable */ }
                }
                try (Socket s2 = new Socket("127.0.0.1", f.host.getBoundPort())) {
                    Assert.isTrue(s2.isConnected(), "host should still accept after blank request");
                }
            }
        });

        TestRunner.test("request with leading/trailing whitespace is trimmed and processed correctly", () -> {
            // injectFgId() requires the JSON to start with '{'. Without stripping,
            // " {\"url\":\"...\"}" would yield {"__fg_id":1,{"url":"..."}} - malformed JSON
            // that the extension would fail to parse. After stripping it must work normally.
            try (Fixture f = new Fixture()) {
                String bare     = "{\"method\":\"GET\",\"url\":\"/trimmed\"}";
                String padded   = "   " + bare + "   ";
                String response = "{\"status\":200,\"body\":\"ok\"}";

                Future<String> result = f.sendAsCaller(padded);
                int id = f.readForwardedId(bare); // stripped content must match bare
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("HTTP request from a web page: its body never reaches the browser", () -> {
            // Any web page can make the browser POST to localhost. The host used to answer
            // each header line with an error and read on, so a body that happened to be a
            // valid request line was executed in the armed tab.
            try (Fixture f = new Fixture()) {
                String body = "{\"js\":\"return document.body.innerText\"}\r\n";
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort())) {
                    s.getOutputStream().write(("POST / HTTP/1.1\r\nHost: localhost:9919\r\n"
                            + "Content-Type: text/plain\r\nContent-Length: " + body.length()
                            + "\r\n\r\n" + body).getBytes("UTF-8"));
                    s.getOutputStream().flush();
                    Thread.sleep(250);
                    Assert.equal(0, f.hostRequestReader.available());
                }
                // The first thing the browser gets to see is the next real request.
                String req = "{\"method\":\"GET\",\"url\":\"/real\"}";
                Future<String> result = f.sendAsCaller(req);
                int id = f.readForwardedId(req);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200}", id));
                Assert.equal("{\"status\":200}", result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("endless line is not kept in memory", () -> {
            // 20 million characters and no newline. Only what could be forwarded may be kept.
            Reader endless = new Reader() {
                private int left = 20_000_000;
                @Override public int read() { return left-- > 0 ? 'x' : -1; }
                @Override public int read(char[] b, int off, int len) { throw new UnsupportedOperationException(); }
                @Override public void close() {}
            };
            Assert.equal(NativeMessaging.MAX_MESSAGE_BYTES + 1, NativeHost.readRequestLine(endless).length());
            Assert.isNull(NativeHost.readRequestLine(new StringReader("")), "EOF");

            Reader lines = new StringReader("first\r\n\nlast");
            Assert.equal("first\r", NativeHost.readRequestLine(lines)); // the caller strips it
            Assert.equal("", NativeHost.readRequestLine(lines));
            Assert.equal("last", NativeHost.readRequestLine(lines));     // no newline at the end
            Assert.isNull(NativeHost.readRequestLine(lines), "EOF");
        });

        TestRunner.test("non-object request (not starting with '{') returns error and closes the connection", () -> {
            // The protocol requires JSON objects. Arrays, bare strings, and other JSON
            // types are rejected with a descriptive error. Nothing sent after them on the
            // same connection may be executed - see the web page test above.
            try (Fixture f = new Fixture()) {
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    out.println("[\"url\",\"/api\"]");
                    String reply = in.readLine();
                    Assert.notNull(reply, "caller must receive an error response");
                    Assert.contains(reply, "error");

                    s.setSoTimeout(500);
                    Assert.isNull(in.readLine(), "the host must close the connection");
                    out.println("{\"method\":\"GET\",\"url\":\"/ignored\"}");
                }

                // A new connection works as usual.
                String req      = "{\"method\":\"GET\",\"url\":\"/retry\"}";
                String expected = "{\"status\":200,\"body\":\"ok\"}";
                Future<String> result = f.sendAsCaller(req);
                int id = f.readForwardedId(req);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("caller-supplied __fg_id does not break routing - host envelope isolates it", () -> {
            // The host wraps the caller's JSON as a string in the envelope:
            //   {"__fg_id":N,"req":"{\"__fg_id\":99,...}"}
            // background.js sees only the outer __fg_id (N) for routing, and
            // JSON.parse(msg.req) surfaces the caller's __fg_id:99 only to
            // content_script.js, which ignores unknown fields.
            try (Fixture f = new Fixture()) {
                // Caller includes their own __fg_id:99 - it ends up inside the req string.
                String request  = "{\"__fg_id\":99,\"method\":\"GET\",\"url\":\"/\"}";
                String response = "{\"status\":200,\"body\":\"ok\"}";

                Future<String> result = f.sendAsCaller(request);

                // extractFgId returns the outer envelope's __fg_id (host-assigned), not 99.
                String envelope = NativeMessaging.read(f.hostRequestReader);
                int id = Fixture.extractFgId(envelope);
                Assert.isTrue(id != 99, "host ID must not be the caller-supplied 99");
                // The caller's original JSON is preserved verbatim inside "req".
                Assert.equal(request, Fixture.extractReqField(envelope));

                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("whitespace-only request is discarded - host keeps running", () -> {
            try (Fixture f = new Fixture()) {
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(s.getOutputStream(), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream()))) {
                    out.println("     ");
                    s.setSoTimeout(300);
                    try {
                        Assert.isNull(in.readLine(), "expected no response to whitespace request");
                    } catch (SocketTimeoutException e) { /* also acceptable */ }
                }
                try (Socket s2 = new Socket("127.0.0.1", f.host.getBoundPort())) {
                    Assert.isTrue(s2.isConnected(), "host should still accept after whitespace request");
                }
            }
        });

        TestRunner.test("request with embedded newline - each line validated independently", () -> {
            // Callers must send compact single-line JSON. Multi-line JSON is split at
            // newlines; each fragment is validated independently. A fragment that does
            // not end with '}' is rejected with a descriptive error rather than forwarded
            // as malformed JSON.
            try (Fixture f = new Fixture()) {
                // A caller mistakenly splits a JSON object across two lines.
                String firstLine  = "{\"method\":\"GET\",";  // incomplete - no closing }
                String secondLine = "\"url\":\"/api\"}";      // not a JSON object

                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    out.println(firstLine);
                    String reply = in.readLine();
                    Assert.notNull(reply, "incomplete first line must produce an error response");
                    Assert.contains(reply, "error"); // rejected: does not end with '}'
                }

                // Host keeps accepting after validation errors.
                try (Socket s2 = new Socket("127.0.0.1", f.host.getBoundPort())) {
                    Assert.isTrue(s2.isConnected(), "host must still accept after validation errors");
                }
            }
        });

        TestRunner.test("persistent connection: multiple requests on the same socket", () -> {
            try (Fixture f = new Fixture()) {
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    for (int i = 0; i < 3; i++) {
                        String req  = "{\"seq\":" + i + ",\"url\":\"/item/" + i + "\"}";
                        String resp = "{\"status\":200,\"seq\":" + i + "}";
                        out.println(req);
                        int id = Fixture.extractFgId(NativeMessaging.read(f.hostRequestReader));
                        NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(resp, id));
                        Assert.equal(resp, in.readLine());
                    }
                }
            }
        });

        TestRunner.test("caller disconnect before sending - host keeps running", () -> {
            try (Fixture f = new Fixture()) {
                new Socket("127.0.0.1", f.host.getBoundPort()).close();
                Thread.sleep(100);
                try (Socket s = new Socket("127.0.0.1", f.host.getBoundPort())) {
                    Assert.isTrue(s.isConnected(), "host should accept after abrupt caller disconnect");
                }
            }
        });

        // ── Sentinel and error path coverage ─────────────────────────────────

        TestRunner.test("stdin-reader I/O error (not EOF) unblocks caller immediately via sentinel", () -> {
            // If nativeIn throws an IOException mid-read (rather than returning EOF),
            // the stdin-reader catch block must offer SHUTDOWN_SENTINEL so a waiting
            // caller does not have to wait out the full timeout.
            //
            // We use a CountDownLatch-gated InputStream: it blocks until signaled,
            // then throws - giving us control over when the 'crash' happens.
            CountDownLatch crashLatch = new CountDownLatch(1);
            InputStream controlled = new InputStream() {
                @Override public int read() throws IOException { throw new IOException("unreachable"); }
                @Override public int read(byte[] b, int off, int len) throws IOException {
                    try { crashLatch.await(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                    throw new IOException("simulated pipe crash");
                }
            };

            Pipe              fromHost   = new Pipe();
            NativeHost        host       = new NativeHost(controlled, fromHost.out, 0, TEST_TIMEOUT_MS);
            ExecutorService   exec       = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r); t.setDaemon(true); return t;
            });
            exec.submit(() -> { host.start(); return null; });
            for (int i = 0; i < 100 && host.getBoundPort() <= 0; i++) Thread.sleep(20);

            try {
                // Caller sends a request - forwarded to Firefox via hostOut.
                Future<String> result = exec.submit(() -> {
                    try (Socket         s   = new Socket("127.0.0.1", host.getBoundPort());
                         PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                         BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {
                        out.println("{\"method\":\"GET\",\"url\":\"/\"}");
                        return in.readLine();
                    }
                });
                // Consume the forwarded request so the caller isn't blocked on the write side.
                Assert.equal(READY, NativeMessaging.read(fromHost.in));
                NativeMessaging.read(fromHost.in);

                // Trigger the simulated pipe crash - stdin-reader should offer sentinel.
                long start = System.currentTimeMillis();
                crashLatch.countDown();

                String reply   = result.get(TEST_TIMEOUT_MS + 500, TimeUnit.MILLISECONDS);
                long   elapsed = System.currentTimeMillis() - start;

                Assert.notNull(reply, "caller must receive a response");
                Assert.contains(reply, "error");
                Assert.isTrue(elapsed < TEST_TIMEOUT_MS / 2,
                        "expected fast error via sentinel, but got delay of " + elapsed + " ms");
            } finally {
                host.stop();
                exec.shutdownNow();
                try { fromHost.in.close(); } catch (IOException ignored) {}
            }
        });

        TestRunner.test("timeout closes TCP connection - reconnect and retry succeeds", () -> {
            // After a timeout the host breaks the connection so a stale late reply
            // cannot be consumed by the next request. The caller must reconnect;
            // the reconnected request must be served correctly.
            try (Fixture f = new Fixture()) {
                // First connection: request times out → connection is closed by host.
                try (Socket         s   = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    out.println("{\"method\":\"GET\",\"url\":\"/first\"}");
                    f.readForwardedId(); // consume the forwarded request
                    Assert.contains(in.readLine(), "timeout");

                    // Host closed the connection - second readLine must return EOF.
                    s.setSoTimeout(500);
                    try {
                        Assert.isNull(in.readLine(), "expected EOF after timeout closes connection");
                    } catch (SocketTimeoutException e) { /* also acceptable */ }
                }

                // Reconnect on a fresh socket: must be served correctly.
                String expected = "{\"status\":200,\"body\":\"recovered\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/second\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("oversized request on persistent connection: connection closed, host keeps accepting", () -> {
            // An oversized payload (> 1 MB) must cause the host to send an error and
            // close that connection, but the server socket must remain open for new callers.
            try (Fixture f = new Fixture()) {
                char[] body = new char[NativeMessaging.MAX_MESSAGE_BYTES];
                Arrays.fill(body, 'x');
                String oversized = "{\"method\":\"POST\",\"url\":\"/\",\"body\":\"" + new String(body) + "\"}";

                try (Socket         s   = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    out.println(oversized);
                    String reply = in.readLine();
                    Assert.contains(reply, "error");
                    Assert.contains(reply, "too large");

                    // Host should have closed the connection after a write failure.
                    s.setSoTimeout(500);
                    try {
                        Assert.isNull(in.readLine(), "expected EOF - host must close connection after oversized request");
                    } catch (SocketTimeoutException e) { /* also acceptable */ }
                }

                // Host must still serve a subsequent caller on a new connection.
                String req      = "{\"method\":\"GET\",\"url\":\"/recovery\"}";
                String expected = "{\"status\":200,\"body\":\"ok\"}";
                Future<String> result = f.sendAsCaller(req);
                int id = f.readForwardedId(req);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("caller disconnects mid-wait: host recovers and serves subsequent callers", () -> {
            // If the caller closes the TCP socket while the host is blocked waiting for
            // Firefox's response, the host must not crash - it must detect the closed
            // socket and resume accepting new connections.
            try (Fixture f = new Fixture()) {
                // Caller connects and sends a request.
                Socket      s   = new Socket("127.0.0.1", f.host.getBoundPort());
                PrintWriter out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                out.println("{\"method\":\"GET\",\"url\":\"/slow\"}");

                // Confirm the request was forwarded to Firefox.
                String forwarded = NativeMessaging.read(f.hostRequestReader);
                Assert.notNull(forwarded, "request must be forwarded");
                int id = Fixture.extractFgId(forwarded);

                // Caller disconnects abruptly while host is blocked in poll().
                s.close();

                // Firefox now responds - host's println will fail silently (PrintWriter
                // swallows the broken-pipe error), then in.readLine() returns null → loop exits.
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200}", id));
                Thread.sleep(150); // let handleCaller finish and accept() resume

                // Host must still accept and serve a new caller.
                String expected = "{\"status\":201,\"body\":\"next\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"POST\",\"url\":\"/next\"}");
                int id2 = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id2));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("two consecutive timeouts each close their connection; host keeps accepting", () -> {
            // Each timeout causes the host to close that TCP connection. The host must
            // resume accepting after each, and a subsequent successful request must work.
            try (Fixture f = new Fixture()) {
                for (int i = 0; i < 2; i++) {
                    Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/t" + i + "\"}");
                    f.readForwardedId(); // consume forwarded request; no response written → timeout
                    Assert.contains(result.get(TEST_TIMEOUT_MS + 500, TimeUnit.MILLISECONDS), "timeout");
                }
                // After two timeouts on separate connections, a fresh connection succeeds.
                String expected = "{\"status\":200,\"body\":\"finally\"}";
                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/good\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("late reply after timeout cannot contaminate next request (no sleep, tight race)", () -> {
            // Definitive regression test for reply misdelivery. The stale reply carries
            // the old request's __fg_id; the host discards it by ID mismatch regardless
            // of timing. No Thread.sleep() between the stale reply and the next request
            // to maximise the chance of exposing any remaining race.
            try (Fixture f = new Fixture()) {
                Future<String> result1 = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/timeout\"}");
                int staleId = f.readForwardedId(); // capture ID of the timed-out request
                Assert.contains(result1.get(TEST_TIMEOUT_MS + 500, TimeUnit.MILLISECONDS), "timeout");

                // Firefox delivers a late reply tagged with the STALE ID - must be discarded.
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200,\"body\":\"STALE\"}", staleId));

                // Next request must receive its own correctly-tagged response, never the stale one.
                String expected = "{\"status\":201,\"body\":\"correct\"}";
                Future<String> result2 = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/next\"}");
                int id2 = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(expected, id2));
                Assert.equal(expected, result2.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("persistent caller: Firefox dies between requests - second request gets fast error", () -> {
            // Regression for the sentinel-clearing race: responseQueue.clear() at the
            // start of each request would consume the SHUTDOWN_SENTINEL before the poll
            // loop could find it. The firefoxAlive flag now short-circuits this path so
            // the caller gets an immediate error rather than waiting for the full timeout.
            try (Fixture f = new Fixture()) {
                try (Socket         s   = new Socket("127.0.0.1", f.host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {

                    // First request completes normally - proves the connection works.
                    out.println("{\"method\":\"GET\",\"url\":\"/first\"}");
                    int id1 = f.readForwardedId();
                    NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200}", id1));
                    Assert.equal("{\"status\":200}", in.readLine());

                    // Firefox now disconnects.
                    f.firefoxResponseWriter.close();
                    Thread.sleep(100); // let stdin-reader detect EOF and set firefoxAlive=false

                    // Same persistent socket: send a second request.
                    long start = System.currentTimeMillis();
                    out.println("{\"method\":\"GET\",\"url\":\"/second\"}");
                    String reply = in.readLine();
                    long elapsed = System.currentTimeMillis() - start;

                    Assert.notNull(reply, "caller must receive an error, not hang");
                    Assert.contains(reply, "error");
                    // Must not wait for the full timeout - firefoxAlive flag should trigger immediately.
                    Assert.isTrue(elapsed < TEST_TIMEOUT_MS / 2,
                            "expected fast error after Firefox EOF, but waited " + elapsed + " ms");
                }
            }
        });

        TestRunner.test("request body containing backslash is preserved verbatim through the envelope", () -> {
            // jsonStringEncode must double every backslash: '\' → '\\'. Without this,
            // a body like "C:\\path" would arrive at background.js as "C:\path" (one slash),
            // which would silently corrupt the request.
            try (Fixture f = new Fixture()) {
                // Windows-style path in body: the JSON string value contains a literal backslash.
                // In the Java String: \\  represents the two-char sequence backslash-backslash,
                // which is the JSON encoding of a single backslash in the value.
                String request = "{\"method\":\"POST\",\"url\":\"/upload\","
                        + "\"body\":\"C:\\\\Users\\\\alice\\\\file.txt\"}";
                String response = "{\"status\":200}";

                Future<String> result = f.sendAsCaller(request);
                // readForwardedId decodes the "req" field and asserts it equals request verbatim.
                int id = f.readForwardedId(request);
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("response body containing __fg_id-like content is not corrupted by stripFgId", () -> {
            // stripFgId uses replaceFirst("\"__fg_id\":\\d+,?", ""). The __fg_id field in
            // the response body is JSON-escaped (\"__fg_id\":), so the unescaped regex pattern
            // matches only the top-level __fg_id injected by background.js, not content inside
            // a string value. This test proves that the caller-visible body is not damaged.
            try (Fixture f = new Fixture()) {
                // A response whose body field contains a JSON object that looks like __fg_id.
                // background.js would encode this as a string value, so the quotes are escaped.
                String innerJson = "{\\\"__fg_id\\\":1,\\\"nested\\\":true}";
                String response = "{\"status\":200,\"body\":\"" + innerJson + "\"}";
                String expected = response; // body must arrive at caller unchanged

                Future<String> result = f.sendAsCaller("{\"method\":\"GET\",\"url\":\"/\"}");
                int id = f.readForwardedId();
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(expected, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("request with control characters in value is preserved through the envelope", () -> {
            // jsonStringEncode encodes control chars (< 0x20) as \\uXXXX (unicode escape form).
            // extractReqField must decode them back to the original characters so
            // readForwardedId(expectedOriginal) can verify the round-trip.
            // U+0001 (SOH) and U+000C (form-feed) exercise different code paths.
            try (Fixture f = new Fixture()) {
                // Build the request in-code so the literal control chars appear in the string.
                String request = "{\"url\":\"/\",\"body\":\"a\u0001b\u000cc\"}";
                String response = "{\"status\":200}";

                Future<String> result = f.sendAsCaller(request);
                int id = f.readForwardedId(request); // decodes \u0001 and \u000c via extractReqField
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("empty JSON object {} is forwarded and response returned correctly", () -> {
            // {} passes startsWith/endsWith validation. buildEnvelope wraps it as
            // {"__fg_id":N,"req":"{}"}, which background.js can parse and dispatch.
            // The response round-trip must work normally.
            try (Fixture f = new Fixture()) {
                String response = "{\"status\":200,\"body\":\"ok\"}";
                Future<String> result = f.sendAsCaller("{}");
                int id = f.readForwardedId("{}");
                NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(response, id));
                Assert.equal(response, result.get(2, TimeUnit.SECONDS));
            }
        });

        TestRunner.test("firefox EOF closes the TCP server - no new connections accepted", () -> {
            // When the Native Messaging pipe reaches EOF, stdin-reader calls stop().
            // The TCP server socket must close, refusing further connections.
            try (Fixture f = new Fixture()) {
                int port = f.host.getBoundPort();

                // Simulate Firefox closing the NM connection.
                f.firefoxResponseWriter.close();

                // Give stdin-reader time to detect EOF and call stop().
                Thread.sleep(200);

                try {
                    new Socket("127.0.0.1", port).close();
                    throw new AssertionError("expected connection refused after Firefox EOF");
                } catch (ConnectException e) {
                    // expected - server socket was closed by stop()
                }
            }
        });

        // ── Several callers at once ───────────────────────────────────────────

        TestRunner.test("callers who connect and stay silent do not hold up the others", () -> {
            // Any web page can make the browser open such connections: <link rel="preconnect">.
            try (Fixture f = new Fixture()) {
                List<Socket> silent = new ArrayList<>();
                try {
                    for (int i = 0; i < 20; i++) silent.add(new Socket("127.0.0.1", f.host.getBoundPort()));
                    silent.get(0).getOutputStream().write("{\"url\":\"/half a request".getBytes());

                    Future<String> result = f.sendAsCaller("{\"url\":\"/\"}");
                    int id = f.readForwardedId();
                    NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged("{\"status\":200}", id));
                    Assert.equal("{\"status\":200}", result.get(2, TimeUnit.SECONDS));
                } finally {
                    for (Socket s : silent) s.close();
                }
            }
        });

        TestRunner.test("requests go to Firefox one at a time, first come first served", () -> {
            try (Fixture f = new Fixture()) {
                BlockingQueue<String> sent = f.collectRequests();
                List<Future<String>> results = new ArrayList<>();
                for (int i = 0; i < 5; i++) {
                    results.add(f.sendAsCaller("{\"n\":" + i + "}"));
                    Thread.sleep(50); // so that they come in this order
                }
                for (int i = 0; i < 5; i++) {
                    String envelope = sent.poll(2, TimeUnit.SECONDS);
                    Assert.equal("{\"n\":" + i + "}", Fixture.extractReqField(envelope));
                    Thread.sleep(50);
                    Assert.isTrue(sent.isEmpty(), "the next request was sent before this one was answered");
                    String answer = "{\"answer\":" + i + "}";
                    NativeMessaging.write(f.firefoxResponseWriter, Fixture.tagged(answer, Fixture.extractFgId(envelope)));
                    Assert.equal(answer, results.get(i).get(2, TimeUnit.SECONDS));
                }
            }
        });

        TestRunner.test("Firefox goes away: every caller in the line gets an error at once", () -> {
            try (Fixture f = new Fixture()) {
                List<Future<String>> results = new ArrayList<>();
                for (int i = 0; i < 4; i++) results.add(f.sendAsCaller("{\"n\":" + i + "}"));
                f.readForwardedId();
                Thread.sleep(50);
                f.firefoxResponseWriter.close();
                for (Future<String> result : results) {
                    Assert.equal("{\"error\":\"connection to Firefox was closed\"}", result.get(TEST_TIMEOUT_MS / 2, TimeUnit.MILLISECONDS));
                }
            }
        });

        // ── Large replies ─────────────────────────────────────────────────────

        TestRunner.test("replies can be much larger than 1 MB, and the extension is told how large", () -> {
            try (Fixture f = new Fixture(10_000)) { // so much data takes its time
                Future<String> result = f.sendAsCaller("{\"url\":\"/\"}");
                String envelope = NativeMessaging.read(f.hostRequestReader);
                Assert.isTrue(envelope.startsWith("{\"__fg_id\":1,\"max_reply\":33554432,\"req\":\""), envelope);

                // Exactly as large as promised.
                String start = "{\"__fg_id\":1,\"body\":\"", end = "\"}";
                String body = "x".repeat(NativeMessaging.MAX_REPLY_BYTES - start.length() - end.length());
                f.sendRaw(start + body + end);
                Assert.isTrue(("{\"body\":\"" + body + end).equals(result.get(10, TimeUnit.SECONDS)), "the reply was changed");
            }
        });

        // ── Telling Firefox that the host is ready ────────────────────────────

        TestRunner.test("the host says that it is ready when its port is open, and only then", () -> {
            try (ServerSocket taken = new ServerSocket(0, 50, InetAddress.getLoopbackAddress())) {
                Process host = startHost("FETCHGATE_TCP_PORT", "" + taken.getLocalPort());
                Assert.isTrue(host.waitFor(5, TimeUnit.SECONDS), "still running without a port");
                Assert.equal(0, host.getInputStream().readAllBytes().length);
            }
            int port;
            try (ServerSocket s = new ServerSocket(0)) { port = s.getLocalPort(); }
            Process host = startHost("FETCHGATE_TCP_PORT", "" + port);
            try {
                Assert.equal(READY, NativeMessaging.read(host.getInputStream()));
                new Socket("127.0.0.1", port).close();
            } finally {
                host.destroyForcibly();
            }
        });

        TestRunner.test("Firefox is gone before the host is ready: the host ends quietly", () -> {
            int port;
            try (ServerSocket s = new ServerSocket(0)) { port = s.getLocalPort(); }
            Process host = startHost("FETCHGATE_TCP_PORT", "" + port);
            host.getInputStream().close();
            host.getOutputStream().close();
            Assert.isTrue(host.waitFor(5, TimeUnit.SECONDS), "still running");
            String output = new String(host.getErrorStream().readAllBytes());
            Assert.isTrue(!output.contains("\tat "), "no stack trace: " + output);
        });

        // ── The real process ──────────────────────────────────────────────────

        TestRunner.test("the process ends with Firefox, but not before the callers have been told", () -> {
            // The callers' threads do not keep the process alive. It has to wait for them,
            // but not for ever: here one of them never reads its reply.
            int port;
            try (ServerSocket s = new ServerSocket(0)) { port = s.getLocalPort(); }
            Process host = startHost("FETCHGATE_TCP_PORT", "" + port);
            ExecutorService exec = Executors.newVirtualThreadPerTaskExecutor();
            try (Socket stuck = connect(port)) {
                stuck.getOutputStream().write("{\"n\":0}\n".getBytes());
                Assert.equal(READY, NativeMessaging.read(host.getInputStream()));
                int id = Fixture.extractFgId(NativeMessaging.read(host.getInputStream()));
                byte[] big = ("{\"__fg_id\":" + id + ",\"body\":\"" + "x".repeat(20_000_000) + "\"}").getBytes();
                host.getOutputStream().write(java.nio.ByteBuffer.allocate(4).order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(big.length).array());
                host.getOutputStream().write(big);
                host.getOutputStream().flush();

                List<Future<String>> waiting = new ArrayList<>();
                for (int i = 1; i <= 5; i++) {
                    waiting.add(exec.submit(() -> {
                        try (Socket s = connect(port)) {
                            s.getOutputStream().write("{\"n\":1}\n".getBytes());
                            return new BufferedReader(new InputStreamReader(s.getInputStream())).readLine();
                        }
                    }));
                }
                NativeMessaging.read(host.getInputStream()); // the stuck caller does not hold up the next one
                Thread.sleep(100);
                host.getOutputStream().close();
                for (Future<String> reply : waiting) {
                    Assert.equal("{\"error\":\"connection to Firefox was closed\"}", reply.get(2, TimeUnit.SECONDS));
                }
                Assert.isTrue(host.waitFor(3, TimeUnit.SECONDS), "the process is still running");
            } finally {
                host.destroyForcibly();
                exec.shutdownNow();
            }
        });

        TestRunner.test("a setting that makes no sense, or a port in use, ends the process with a clear message", () -> {
            try (ServerSocket taken = new ServerSocket(0, 50, InetAddress.getLoopbackAddress())) {
                String port = "" + taken.getLocalPort();
                for (String[] c : new String[][] {
                        {"FETCHGATE_TCP_PORT", "99999", "FETCHGATE_TCP_PORT must be a number above 0 and up to 65535, not '99999'"},
                        {"FETCHGATE_TIMEOUT", "0", "FETCHGATE_TIMEOUT must be a number above 0 and up to 86400, not '0'"},
                        {"FETCHGATE_TCP_PORT", port, "port " + port + ": Address already in use"}}) {
                    Process host = startHost(c[0], c[1]);
                    Assert.isTrue(host.waitFor(5, TimeUnit.SECONDS), "still running with " + c[0] + "=" + c[1]);
                    String output = new String(host.getErrorStream().readAllBytes());
                    Assert.equal(1, host.exitValue());
                    Assert.contains(output, "Cannot start: " + c[2]);
                    Assert.isTrue(!output.contains("\tat "), "no stack trace: " + output);
                }
            }
        });

        TestRunner.test("settings: numbers are taken, nothing means the default, nonsense is refused", () -> {
            Assert.isTrue(NativeHost.setting("X", null, 30, 100) == 30, "not set");
            Assert.isTrue(NativeHost.setting("X", "", 30, 100) == 30, "empty");
            Assert.isTrue(NativeHost.setting("X", "0.5", 30, 100) == 0.5, "a fraction");
            Assert.isTrue(NativeHost.setting("X", "100", 30, 100) == 100, "the maximum");
            for (String bad : new String[] {"0", "-1", "100.1", "abc", "NaN", "Infinity", "1e12"}) {
                try {
                    NativeHost.setting("X", bad, 30, 100);
                } catch (IllegalArgumentException e) {
                    Assert.equal("X must be a number above 0 and up to 100, not '" + bad + "'", e.getMessage());
                    continue;
                }
                throw new AssertionError("accepted " + bad);
            }
        });
    }

    /** Start the host as a process of its own, the way Firefox does. */
    private static Process startHost(String variable, String value) throws IOException {
        ProcessBuilder pb = new ProcessBuilder(System.getProperty("java.home") + "/bin/java",
                "-cp", System.getProperty("java.class.path"), "Main");
        pb.environment().put(variable, value);
        return pb.start();
    }

    /** Connect to a host that may still be starting. */
    private static Socket connect(int port) throws Exception {
        for (int i = 0; ; i++) {
            try {
                return new Socket("127.0.0.1", port);
            } catch (ConnectException e) {
                if (i == 100) throw e;
                Thread.sleep(50);
            }
        }
    }

    // ── Fixture ───────────────────────────────────────────────────────────────

    /**
     * A pipe of the operating system, like the two that connect Firefox and the host.
     * Java's own PipedInputStream reports "Write end dead" as soon as the thread that
     * wrote last has ended, which is normal here: every caller has a thread of its own.
     */
    static class Pipe {
        final InputStream  in;
        final OutputStream out;

        Pipe() throws IOException {
            java.nio.channels.Pipe pipe = java.nio.channels.Pipe.open();
            in  = Channels.newInputStream(pipe.source());
            out = Channels.newOutputStream(pipe.sink());
        }
    }

    /**
     * Wires up a NativeHost with two pairs of in-process pipes:
     *
     *   firefoxResponseWriter  → (nativeIn)  → NativeHost
     *   NativeHost → (nativeOut) → hostRequestReader
     *
     * Tests write Firefox responses to firefoxResponseWriter and read the
     * requests that the host forwarded via hostRequestReader.
     *
     * The host starts on a random OS-assigned port (port 0) and is stopped
     * when close() is called.
     */
    static class Fixture implements AutoCloseable {

        final OutputStream firefoxResponseWriter;
        final InputStream  hostRequestReader;
        final NativeHost   host;

        private final ExecutorService executor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r);
            t.setDaemon(true);
            return t;
        });

        Fixture() throws Exception {
            this(TEST_TIMEOUT_MS);
        }

        Fixture(int timeoutMs) throws Exception {
            Pipe toHost = new Pipe(), fromHost = new Pipe();
            firefoxResponseWriter = toHost.out;
            hostRequestReader     = fromHost.in;

            host = new NativeHost(toHost.in, fromHost.out, 0, timeoutMs);
            executor.submit(() -> { host.start(); return null; });
            awaitReady();
            Assert.equal(READY, NativeMessaging.read(hostRequestReader));
        }

        Future<String> sendAsCaller(String requestJson) {
            return executor.submit(() -> {
                try (Socket         s   = new Socket("127.0.0.1", host.getBoundPort());
                     PrintWriter    out = new PrintWriter(new OutputStreamWriter(s.getOutputStream(), "UTF-8"), true);
                     BufferedReader in  = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"))) {
                    out.println(requestJson);
                    return in.readLine();
                }
            });
        }

        /** Everything the host sends to Firefox from now on. */
        BlockingQueue<String> collectRequests() {
            BlockingQueue<String> sent = new LinkedBlockingQueue<>();
            executor.submit(() -> {
                String message;
                while ((message = NativeMessaging.read(hostRequestReader)) != null) sent.put(message);
                return null;
            });
            return sent;
        }

        /** Send a message as Firefox. NativeMessaging.write() is for the host, and stops at 1 MB. */
        void sendRaw(String json) throws IOException {
            byte[] payload = json.getBytes("UTF-8");
            firefoxResponseWriter.write(java.nio.ByteBuffer.allocate(4)
                    .order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(payload.length).array());
            firefoxResponseWriter.write(payload);
        }

        /**
         * Reads one request forwarded to Firefox via the NM pipe.
         * Returns the __fg_id that the host injected into it.
         */
        int readForwardedId() throws IOException {
            return extractFgId(NativeMessaging.read(hostRequestReader));
        }

        /**
         * Reads one request forwarded to Firefox, asserts that its "req" field
         * (decoded) equals {@code expectedOriginal}, and returns the __fg_id.
         * Use this to verify that the host preserves caller-supplied fields
         * inside the envelope.
         */
        int readForwardedId(String expectedOriginal) throws IOException {
            String envelope = NativeMessaging.read(hostRequestReader);
            Assert.equal(expectedOriginal, extractReqField(envelope));
            return extractFgId(envelope);
        }

        /**
         * Extract the numeric __fg_id value from a JSON string.
         * __fg_id is always the first field in both the forwarded envelope and
         * in background.js responses, so indexOf is sufficient.
         * Throws if the field is not present.
         */
        static int extractFgId(String json) {
            int idx = json.indexOf("\"__fg_id\":");
            int start = idx + 10; // length of "\"__fg_id\":"
            int end = start;
            while (end < json.length() && Character.isDigit(json.charAt(end))) end++;
            return Integer.parseInt(json.substring(start, end));
        }

        /**
         * Decode the "req" string field from a forwarded envelope.
         * The envelope looks like: {"__fg_id":N,"max_reply":BYTES,"req":"ESCAPED_JSON"}
         * Returns the original caller JSON string.
         */
        static String extractReqField(String envelope) {
            int reqIdx = envelope.indexOf("\"req\":\"");
            int start = reqIdx + 7; // skip past "req":"
            StringBuilder sb = new StringBuilder();
            for (int i = start; i < envelope.length(); i++) {
                char c = envelope.charAt(i);
                if (c == '\\' && i + 1 < envelope.length()) {
                    char next = envelope.charAt(++i);
                    switch (next) {
                        case '"':  sb.append('"');  break;
                        case '\\': sb.append('\\'); break;
                        case 'b':  sb.append('\b'); break;
                        case 'f':  sb.append('\f'); break;
                        case 'n':  sb.append('\n'); break;
                        case 'r':  sb.append('\r'); break;
                        case 't':  sb.append('\t'); break;
                        case 'u':
                            // unicode escape: four hex digits follow
                            if (i + 4 < envelope.length()) {
                                String hex = envelope.substring(i + 1, i + 5);
                                sb.append((char) Integer.parseInt(hex, 16));
                                i += 4;
                            }
                            break;
                        default:   sb.append('\\'); sb.append(next); break;
                    }
                } else if (c == '"') {
                    break; // end of the JSON string value
                } else {
                    sb.append(c);
                }
            }
            return sb.toString();
        }

        /**
         * Wrap a Firefox response JSON with the __fg_id field as the first key,
         * mimicking what background.js sends back to the native host:
         *   { __fg_id: N, ...response }
         *
         * Examples:
         *   tagged("{\"status\":200}", 3)  →  {"__fg_id":3,"status":200}
         *   tagged("{}", 3)                →  {"__fg_id":3}
         */
        static String tagged(String responseJson, int fgId) {
            String field = "\"__fg_id\":" + fgId;
            if (responseJson.length() <= 2) return "{" + field + "}";
            return "{" + field + "," + responseJson.substring(1);
        }

        private void awaitReady() throws InterruptedException {
            for (int i = 0; i < 100; i++) {
                if (host.getBoundPort() > 0) return;
                Thread.sleep(20);
            }
            throw new IllegalStateException("NativeHost did not start within 2 s");
        }

        @Override
        public void close() {
            host.stop();
            executor.shutdownNow();
            try { firefoxResponseWriter.close(); } catch (IOException ignored) {}
            try { hostRequestReader.close();     } catch (IOException ignored) {}
        }
    }
}
