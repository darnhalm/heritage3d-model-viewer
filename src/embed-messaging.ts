const isEmbedMode = () => {
    if (typeof window === 'undefined') return false;
    const value = new URL(window.location.href).searchParams.get('embed');
    return value === '1' || value === 'true';
};

const parseHttpOrigin = (value: string | null | undefined): string | null => {
    if (!value) return null;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch {
        return null;
    }
};

const getReferrerOrigin = (): string | null => {
    if (typeof document === 'undefined') return null;
    return parseHttpOrigin(document.referrer);
};

// Explicit parentOrigin wins; the iframe referrer is a safe zero-config fallback.
const getEmbedParentOrigin = (): string | null => {
    if (typeof window === 'undefined' || !isEmbedMode()) return null;
    const explicit = parseHttpOrigin(new URL(window.location.href).searchParams.get('parentOrigin'));
    return explicit ?? getReferrerOrigin();
};

const hasExplicitEmbedParentOrigin = (): boolean => {
    if (typeof window === 'undefined' || !isEmbedMode()) return false;
    return parseHttpOrigin(new URL(window.location.href).searchParams.get('parentOrigin')) !== null;
};

const isSameWindowOrigin = (origin: string): boolean => {
    if (typeof window === 'undefined') return false;
    const selfOrigin = window.location.origin;
    return Boolean(origin) && origin !== 'null' && selfOrigin !== 'null' && origin === selfOrigin;
};

// Standalone accepts messages exclusively from its own origin. Embed accepts messages from
// itself or from its direct parent at the configured/referrer origin only (never null origin).
const isTrustedViewerMessage = (event: MessageEvent): boolean => {
    if (!event.origin || event.origin === 'null') return false;
    if (!isEmbedMode()) return isSameWindowOrigin(event.origin);
    if (event.source === window) return isSameWindowOrigin(event.origin);
    if (event.source !== window.parent) return false;
    const parentOrigin = getEmbedParentOrigin();
    return parentOrigin !== null && event.origin === parentOrigin;
};

// Restrict microphone/helper messaging to embedded frames or explicit ?helpers=1 opt-in.
const isHelpersMessagingAllowed = (searchParams?: URLSearchParams): boolean => {
    if (isEmbedMode()) return true;
    const value = searchParams?.get('helpers');
    return value === '1' || value === 'true';
};

// Send an event to the host without using a wildcard targetOrigin.
const postToViewerParent = (message: unknown): boolean => {
    if (typeof window === 'undefined' || window.parent === window) return false;
    const targetOrigin = isEmbedMode() ?
        getEmbedParentOrigin() :
        (window.location.origin !== 'null' ? window.location.origin : null);
    if (!targetOrigin) return false;
    try {
        window.parent.postMessage(message, targetOrigin);
        return true;
    } catch {
        return false;
    }
};

// Reply only to a verified non-null origin without using '*'.
const replyToViewerMessage = (event: MessageEvent, message: unknown): boolean => {
    const target = event.source as Window | null;
    if (!target || !isTrustedViewerMessage(event)) return false;
    if (!event.origin || event.origin === 'null') return false;
    try {
        target.postMessage(message, event.origin);
        return true;
    } catch {
        return false;
    }
};

export {
    getEmbedParentOrigin,
    hasExplicitEmbedParentOrigin,
    isEmbedMode,
    isHelpersMessagingAllowed,
    isTrustedViewerMessage,
    postToViewerParent,
    replyToViewerMessage
};
