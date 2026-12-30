'use strict';

(function () {
    const NM_LIMIT_BYTES = 1_000_000;

    // Guard against double-injection: once the IIFE runs to completion, the
    // second executeScript call hits this check and returns early. Because
    // NM_LIMIT_BYTES is declared inside the IIFE (not at file scope), re-injection
    // does not produce a "redeclaration of const" SyntaxError before this line runs.
    // The returned origin tells background.js that the script really is in place here,
    // and which site this is.
    if (window.__fetchGateInstalled) return location.origin;
    window.__fetchGateInstalled = true;

    // The reply functions of the requests this page is still working on. Once the page
    // goes away its scripts are stopped (or frozen in the back/forward cache) and would
    // never answer. Callers wait in line for the host, so a missing answer holds up all
    // of them: give one while there is still time.
    const unanswered = new Set();
    window.addEventListener('pagehide', (event) => {
        if (!event.isTrusted) return; // sent by the page's own code, not a real navigation
        for (const sendResponse of unanswered) {
            sendResponse({ error: 'the tab navigated away before the request finished' });
        }
        unanswered.clear();
    }, true);

    // Web pages cannot reach runtime.onMessage in a content script (Firefox
    // enforces isolation), so no sender-origin check is needed here.
    browser.runtime.onMessage.addListener((request, _sender, sendResponse) => {
        const work = (request.js != null) ? executeJs(request) : executeFetch(request);
        unanswered.add(sendResponse);
        work.catch(e => ({ error: errorText(e) })).then(reply => {
            if (unanswered.delete(sendResponse)) sendResponse(reply);
        });
        return true; // keep the message channel open while the Promise resolves
    });

    // Code can throw anything, not just Error objects. Always return some text: an error
    // field without a value is dropped from the JSON, leaving the caller with a bare {}.
    function errorText(e) {
        try {
            if (e?.message && typeof e.message === 'string') return e.message;
            const json = typeof e === 'object' ? JSON.stringify(e) : undefined;
            return (json && json !== '{}' ? json : String(e)) || 'unknown error';
        } catch (_) {
            return 'unknown error';
        }
    }

    async function executeJs(spec) {
        try {
            // Execute the caller's code as the body of an async function.
            // This allows multi-statement code, top-level await, and explicit return.
            // Runs in the content script's isolated world: full DOM and fetch() access
            // (inheriting the tab's cookies and session state), but cannot read
            // page-level JavaScript variables set by the site's own scripts.
            //
            // fetch() in a content script sandbox does not resolve relative URLs
            // automatically - the same limitation as in executeFetch (see comment
            // there). Provide a wrapped fetch as a named parameter so that user code
            // calling `fetch('/')` gets proper relative-URL resolution without needing
            // to supply absolute URLs.
            const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
            const fn = new AsyncFunction('fetch', spec.js);
            const pageFetch = (resource, init) => {
                if (typeof resource === 'string') {
                    resource = new URL(resource, location.href).href;
                }
                return window.fetch(resource, init);
            };
            const result = await fn(pageFetch);

            // Serialize the result. Strings pass through as-is; everything else is
            // JSON.stringify'd so structured data (objects, arrays, numbers) round-trips
            // cleanly. undefined (no return statement) becomes an empty string.
            let serialized;
            if (result === undefined) {
                serialized = '';
            } else if (typeof result === 'string') {
                serialized = result;
            } else {
                try {
                    serialized = JSON.stringify(result);
                } catch (e) {
                    return { error: 'result could not be serialized: ' + errorText(e) };
                }
                // Functions and symbols have no JSON form: stringify returns undefined.
                if (serialized === undefined) {
                    return { error: 'result could not be serialized: it is a ' + typeof result };
                }
            }

            const reply = { result: serialized };

            const replyBytes = new TextEncoder().encode(JSON.stringify(reply)).byteLength;
            if (replyBytes > NM_LIMIT_BYTES) {
                return { error: `result too large (${replyBytes} bytes serialized; Native Messaging limit is 1 MB)` };
            }

            return reply;
        } catch (e) {
            return { error: errorText(e) };
        }
    }

    async function executeFetch(spec) {
        try {
            if (spec.url == null || spec.url === '') return { error: "missing 'url'" };

            const init = { method: spec.method || 'GET' };
            if (spec.headers     != null) init.headers     = spec.headers;
            if (spec.body        != null) init.body        = spec.body;
            if (spec.credentials != null) init.credentials = spec.credentials;

            // Resolve relative URLs against the current page origin.
            // Firefox's fetch() in a content script context does not do this
            // automatically - passing "/" directly throws "/ is not a valid URL."
            const url = new URL(spec.url, location.href).href;
            const response = await fetch(url, init);

            // A header that was sent several times arrives as one, joined with ", ".
            // Set-Cookie never arrives: the browser hides it from scripts.
            // Object.create(null) avoids silent data loss for a header literally
            // named "__proto__" (assigning to __proto__ on {} is a no-op).
            const headers = Object.create(null);
            response.headers.forEach((value, name) => { headers[name] = value; });

            const body = await response.text();

            const reply = {
                status:     response.status,
                statusText: response.statusText,
                headers,
                body,
            };

            // Firefox's Native Messaging protocol caps messages at 1 MB. A reply
            // that is too large would cause Firefox to silently close the port when
            // background.js tries to postMessage it to the native host. Reject early
            // with a clear error instead. Measure the full serialised reply - not
            // just the body - because headers, status fields, and JSON escaping of
            // quote/backslash-heavy bodies all contribute to the final wire size.
            // TextEncoder gives true UTF-8 byte count; string .length undercounts
            // multi-byte characters (e.g. one CJK char = 3 UTF-8 bytes).
            // background.js adds ~20 bytes of __fg_id envelope on top, so
            // 1 000 000 bytes is a safe ceiling with ample headroom.
            const replyBytes = new TextEncoder().encode(JSON.stringify(reply)).byteLength;
            if (replyBytes > NM_LIMIT_BYTES) {
                return { error: `response too large (${replyBytes} bytes serialized; Native Messaging limit is 1 MB)` };
            }

            return reply;
        } catch (e) {
            return { error: errorText(e) };
        }
    }

    return location.origin;
})();
