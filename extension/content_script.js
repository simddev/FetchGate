'use strict';

(function () {
    // Guard against double-injection: once the IIFE has run to completion, the next
    // executeScript call hits this check and returns early. The returned origin tells
    // background.js that the script really is in place here, and which site this is.
    if (window.__fetchGateInstalled) return location.origin;
    window.__fetchGateInstalled = true;

    // The fetch() of the page itself, see send(). Keep it: the code of callers may well
    // have a variable of its own called "content".
    const fetchAsPage = content.fetch;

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
    // away; nothing below needs them. (Every page of FetchGate has them as well. That is
    // why the manifest forbids to show those in a frame, where the code could reach them.)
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

    // The line of the caller's code that an error comes from, if the browser knows it. fn is
    // the function made of the code: none if there is a mistake in the code itself. The
    // browser puts two lines in front of the code when it makes that function.
    function lineOf(e, code, fn) {
        try {
            const line = fn ? / > AsyncFunction:(\d+)/.exec(e.stack)[1] : e.lineNumber;
            return Math.min(line - 2, code.split('\n').length); // a missing bracket is found after the end
        } catch (_) {
            return undefined; // then it is left out of the reply
        }
    }

    // JSON has no form for some things and quietly makes {} of them. If there is nothing else
    // in a result, the code has most likely returned something by mistake: an element instead
    // of its text, or a response that was never read. Returns what it was.
    const LOST = /^(Map|Set|Promise|Response|Headers|FormData|URLSearchParams|Blob|File|ArrayBuffer|NodeList|HTMLCollection|Error|DOMException)$/;
    function lostType(result) {
        let lost;
        const isUseful = (value) => {
            if (value === null || typeof value !== 'object') return !/^(undefined|function|symbol)$/.test(typeof value);
            if (typeof value.toJSON === 'function') return true;
            const type = Object.prototype.toString.call(value).slice(8, -1);
            const isNode = typeof value.nodeType === 'number' && type !== 'Object';
            if (!isNode && !LOST.test(type)) return Object.values(value).some(isUseful);
            lost = type;
            return false;
        };
        return isUseful(result) ? undefined : lost;
    }

    async function executeJs(spec) {
        let fn;
        try {
            // Execute the caller's code as the body of an async function.
            // This allows multi-statement code, top-level await, and explicit return.
            // Runs in the content script's isolated world: full DOM and fetch() access
            // (inheriting the tab's cookies and session state), but cannot read
            // page-level JavaScript variables set by the site's own scripts.
            // What the code knows as fetch() is our send().
            const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
            fn = new AsyncFunction('fetch', spec.js);
            const result = await fn(send);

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
                const lost = serialized.includes('{}') ? lostType(result) : undefined;
                if (lost) return { error: 'result could not be serialized: JSON has no form for ' + lost };
            }

            return { result: serialized };
        } catch (e) {
            return { error: errorText(e), line: lineOf(e, spec.js, fn) };
        }
    }

    async function executeFetch(spec) {
        try {
            if (spec.url == null || spec.url === '') return { error: "missing 'url'" };
            if (spec.body != null && typeof spec.body === 'object') {
                return { error: "'body' must be a string: convert objects and arrays to JSON text first" };
            }

            const init = { method: String(spec.method || 'GET').toUpperCase() };
            // Always ask the server. The browser would rather return what it has in its cache.
            if (isGetOrHead(init.method)) init.cache = 'no-cache';
            if (spec.headers     != null) init.headers     = spec.headers;
            if (spec.body        != null) init.body        = spec.body;
            if (spec.credentials != null) init.credentials = spec.credentials;

            const response = await send(String(spec.url), init);

            // A header that was sent several times arrives as one, joined with ", ".
            // Set-Cookie never arrives: the browser hides it from scripts.
            // Object.create(null) avoids silent data loss for a header literally
            // named "__proto__" (assigning to __proto__ on {} is a no-op).
            const headers = Object.create(null);
            response.headers.forEach((value, name) => { headers[name] = value; });

            return {
                status:     response.status,
                statusText: response.statusText,
                url:        response.url,
                redirected: response.redirected,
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

    const isGetOrHead = method => /^(GET|HEAD)$/i.test(method);

    // fetch() for both modes. Relative addresses count from the page; in a content script
    // fetch() itself refuses them.
    //
    // Our own fetch() may read any site, but the browser sends its requests without Origin
    // and Referer, and many sites turn down a POST that lacks them. So everything that gets
    // an Origin, which means everything but GET and HEAD, goes through the page's fetch()
    // if it is for the page's own site. There is no need for that with GET, and ours gets
    // around the site's service worker, which may answer with something old.
    async function send(resource, init) {
        const url = new URL(resource?.url ?? resource, location.href);
        if (typeof resource === 'string') resource = url.href;
        const method = init?.method ?? resource?.method ?? 'GET';
        // (window.origin is "null" on a page that must not act in the name of its site)
        if (isGetOrHead(method) || url.origin !== window.origin) return fetch(resource, init);

        const request = new Request(resource, init);
        let response;
        try {
            response = await fetchAsPage(request.clone());
        } catch (e) {
            if (request.signal.aborted) throw request.signal.reason;
            if (await isForbidden(url)) return fetch(request);
            // The page may not follow a redirect to another site, and all it gets is an error.
            throw new TypeError(`${e.message} The request may still have arrived, for example if the site redirected it to another site.`);
        }
        return ownCopy(response);
    }

    // Whether the page's security policy (CSP) does not allow it to contact an address. Then
    // the request never left, and we can send it ourselves. The failed request does not tell:
    // the browser reports the same if the policy stops a redirect, but by then the site has
    // dealt with the request, and sending it again could do damage. So ask in a way that only
    // looks into the browser's cache and sends nothing.
    function isForbidden(address) {
        const url = new URL(address);
        url.hash = '';
        url.search = `?${performance.now()}${Math.random()}`; // to recognise the report
        return new Promise(resolve => {
            const answer = (forbidden) => {
                window.removeEventListener('securitypolicyviolation', onReport, true);
                resolve(forbidden);
            };
            const onReport = (event) => {
                if (event.isTrusted && event.disposition === 'enforce' && event.blockedURI === url.href) answer(true);
            };
            window.addEventListener('securitypolicyviolation', onReport, true);
            fetchAsPage(url.href, { mode: 'same-origin', cache: 'only-if-cached' }).catch(() => {});
            setTimeout(answer, 200, false);
        });
    }

    // What the page's fetch() returns belongs to the page, and our code can do little with
    // such objects: not even add something to the data in them. Make a response of our own.
    // clone() is for the body; without it that would still be the page's.
    function ownCopy(response) {
        const { status, statusText, url, redirected, type } = response;
        const headers = new Headers();
        response.headers.forEach((value, name) => { headers.append(name, value); });
        try {
            const body = [204, 205, 304].includes(status) ? null : response.body;
            return Object.defineProperties(new Response(body, { status, statusText, headers }).clone(),
                { url: { value: url }, redirected: { value: redirected }, type: { value: type } });
        } catch (_) {
            return response; // scripts must not make one with a status like 0 or 999
        }
    }

    return location.origin;
})();
