'use strict';

(function () {
    // Guard against double-injection: once the IIFE has run to completion, the next
    // executeScript call hits this check and returns early. The returned origin tells
    // background.js that the script really is in place here, and which site this is.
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
    browser.runtime.onMessage.addListener(({ request, maxReply }, _sender, sendResponse) => {
        const work = (request.js != null) ? executeJs(request) : executeFetch(request);
        unanswered.add(sendResponse);
        work.catch(e => ({ error: errorText(e) })).then(reply => {
            // The host drops the connection if it gets more than it can take. Measure the
            // whole reply as it will be sent: headers and escaping count as well, and so
            // does every byte of a character that takes several in UTF-8.
            const size = new TextEncoder().encode(JSON.stringify(reply)).byteLength;
            if (size > maxReply) reply = { error: `response too large (${size} bytes, the limit is ${maxReply})` };
            if (unanswered.delete(sendResponse)) sendResponse(reply);
        });
        return true; // keep the message channel open while the Promise resolves
    });

    // The code of callers runs in here too. With the extension's own functions it could
    // change FetchGate's settings, and so have a tab on another site armed. Take them
    // away; nothing below needs them.
    Reflect.deleteProperty(globalThis, 'browser');
    Reflect.deleteProperty(globalThis, 'chrome');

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

            return { result: serialized };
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

            return {
                status:     response.status,
                statusText: response.statusText,
                headers,
                body:       await bodyText(response),
            };
        } catch (e) {
            return { error: errorText(e) };
        }
    }

    // The body as text. response.text() would take every body for UTF-8. Most are, and
    // servers often declare something else by mistake, so try UTF-8 first. Text in another
    // encoding practically never passes for UTF-8; then the declared encoding is used.
    async function bodyText(response) {
        const bytes = await response.arrayBuffer();
        const declared = /charset\s*=\s*["']?([^\s;"']+)/i.exec(response.headers.get('content-type') ?? '');
        try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_) {}
        try { return new TextDecoder(declared?.[1]).decode(bytes); } catch (_) {} // unknown name
        return new TextDecoder().decode(bytes);
    }

    return location.origin;
})();
