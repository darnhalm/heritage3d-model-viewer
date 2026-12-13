declare const __ALLOWED_MODEL_HOSTS__: string;

const BLOCKED_PROPERTY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EXPLICIT_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;

const hasControlChar = (value: string): boolean => {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
};

const isBlockedPropertyKey = (key: string): boolean => BLOCKED_PROPERTY_KEYS.has(key);

const safeDecodeURIComponent = (value: string): string => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

const getConfiguredAllowedModelHosts = (): string[] => {
    const raw = typeof __ALLOWED_MODEL_HOSTS__ === 'string' ? __ALLOWED_MODEL_HOSTS__ : '';
    return raw.split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
};

const parseSafeHttpUrl = (rawUrl: string | null | undefined, base?: string): URL | null => {
    if (!rawUrl || hasControlChar(rawUrl)) return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    try {
        const parsed = base ? new URL(trimmed, base) : new URL(trimmed);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
    } catch {
        return null;
    }
};

const parseAllowedModelUrl = (
    rawUrl: string | null | undefined,
    base?: string,
    allowBlob = false
): URL | null => {
    if (!rawUrl || hasControlChar(rawUrl)) return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    let parsed: URL;
    try {
        parsed = base ? new URL(trimmed, base) : new URL(trimmed);
    } catch {
        return null;
    }
    if (parsed.protocol === 'blob:') {
        return allowBlob ? parsed : null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    const allowedHosts = getConfiguredAllowedModelHosts();
    if (allowedHosts.length > 0) {
        const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
        const host = parsed.hostname.toLowerCase();
        const isSameOrigin = currentOrigin !== '' && currentOrigin !== 'null' && parsed.origin === currentOrigin;
        if (!isSameOrigin && !allowedHosts.includes(host)) {
            return null;
        }
    }
    return parsed;
};

// Apply the configured host policy to resolved network resources, including children.
const fetchModelResource = (url: string, init: Parameters<typeof fetch>[1] = {}, allowLocal = false): Promise<Response> => {
    const base = typeof document === 'undefined' ? undefined : document.baseURI;
    const parsed = parseAllowedModelUrl(url, base, allowLocal);
    if (!parsed) return Promise.reject(new Error('Model resource URL is not permitted.'));
    const strict = getConfiguredAllowedModelHosts().length > 0;
    return fetch(parsed.href, strict ? { ...init, redirect: 'error' } : init);
};

const isSafeManifestUri = (uri: string): boolean => {
    if (!uri || hasControlChar(uri)) return false;
    const trimmed = uri.trim();
    if (!trimmed || trimmed.startsWith('//')) return false;
    if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) {
        const parsed = parseSafeHttpUrl(trimmed);
        return parsed !== null;
    }
    return true;
};

export {
    fetchModelResource,
    getConfiguredAllowedModelHosts,
    isBlockedPropertyKey,
    isSafeManifestUri,
    parseAllowedModelUrl,
    parseSafeHttpUrl,
    safeDecodeURIComponent
};
