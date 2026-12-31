import type { Observer } from '@playcanvas/observer';

export type XrLang = 'en' | 'ru' | 'zh';
export type XrDominantHand = 'right' | 'left';
export type XrTurnMode = 'smooth' | 'mixed' | 'snap';

export const normalizeXrTurnMode = (raw: unknown, fallback: XrTurnMode = 'smooth'): XrTurnMode => {
    if (raw === 'smooth' || raw === 'mixed' || raw === 'snap') return raw;
    return fallback;
};

const XR_PREFS_COOKIE = 'model-viewer-xr-prefs-v3';
const XR_PREFS_COOKIE_PREVIOUS = 'model-viewer-xr-prefs-v2';
const XR_PREFS_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export type XrExtraPrefs = {
    heightOffset: number;
    mapEnabled: boolean;
    controllerTurnMode: XrTurnMode;
    handTurnMode: XrTurnMode;
};

type SerializedXrPrefs = {
    v?: number;
    vs?: number;
    tm?: string;
    htm?: string;
    ms?: number;
    ho?: number;
    hg?: number;
    lf?: number;
    td?: number;
    mp?: number;
    sp?: number;
    dh?: string;
    hz?: number;
    dm?: number;
    aa?: string;
    fr?: 'auto' | number;
};

let lastSavedCookieValue: string | null = null;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/**
 * Normalize the viewer's `ui.language` value to one of the supported XR languages.
 *
 * @param raw - Raw language code from `observer.get('ui.language')`.
 * @returns Normalized `'en' | 'ru' | 'zh'` language code.
 */
export const normalizeXrLang = (raw: unknown): XrLang => {
    if (raw === 'en' || raw === 'ru' || raw === 'zh') return raw;
    return 'en';
};

/**
 * Return the next language in the viewer's language cycle (`en -> ru -> zh -> en`).
 *
 * @param current - Active language code.
 * @returns Next language code.
 */
export const nextXrLang = (current: XrLang): XrLang => {
    if (current === 'en') return 'ru';
    if (current === 'ru') return 'zh';
    return 'en';
};

/**
 * Short display badge for the XR header language switcher.
 *
 * @param lang - Active language code.
 * @returns Compact button label.
 */
export const xrLangBadge = (lang: XrLang): string => {
    if (lang === 'ru') return 'RU';
    if (lang === 'zh') return '中文';
    return 'EN';
};

/**
 * Pick localized text for the active XR language.
 *
 * @param lang - Active language code.
 * @param ru - Russian label.
 * @param en - English label.
 * @param zh - Chinese label.
 * @returns Localized string.
 */
export const xrText = (lang: XrLang, ru: string, en: string, zh: string): string => {
    if (lang === 'ru') return ru;
    if (lang === 'zh') return zh;
    return en;
};

const readCookie = (name: string): string | undefined => {
    if (typeof document === 'undefined' || !document.cookie) return undefined;
    const prefix = `${name}=`;
    return document.cookie
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(prefix))
    ?.slice(prefix.length);
};

/**
 * Load persisted headset XR preferences from browser cookies into the observer
 * and return controller-owned fields (`heightOffset`, `mapEnabled`).
 *
 * @param observer - Viewer observer instance.
 * @returns Restored controller-owned XR preferences.
 */
export const loadXrPrefsCookie = (observer: Observer): XrExtraPrefs => {
    const defaults: XrExtraPrefs = {
        heightOffset: 0,
        mapEnabled: true,
        controllerTurnMode: 'smooth',
        handTurnMode: 'snap'
    };
    try {
        const current = readCookie(XR_PREFS_COOKIE);
        const raw = current ?? readCookie(XR_PREFS_COOKIE_PREVIOUS);
        if (!raw) return defaults;
        if (current) lastSavedCookieValue = raw;
        const parsed = JSON.parse(decodeURIComponent(raw)) as SerializedXrPrefs;
        if (!parsed || typeof parsed !== 'object') return defaults;

        if (parsed.v === 0 || parsed.v === 1) {
            observer.set('xr.comfortVignette', parsed.v === 1);
        }
        if (typeof parsed.vs === 'number' && Number.isFinite(parsed.vs)) {
            observer.set('xr.vignetteStrength', Number(clamp(parsed.vs, 0.2, 1.0).toFixed(2)));
        }
        if (parsed.tm === 'smooth' || parsed.tm === 'mixed' || parsed.tm === 'snap') {
            defaults.controllerTurnMode = parsed.tm;
            observer.set('xr.turnMode', parsed.tm);
        }
        if (parsed.htm === 'smooth' || parsed.htm === 'mixed' || parsed.htm === 'snap') {
            defaults.handTurnMode = parsed.htm;
        }
        if (typeof parsed.ms === 'number' && Number.isFinite(parsed.ms)) {
            observer.set('xr.moveSpeed', Number(clamp(parsed.ms, 0.6, 5.0).toFixed(1)));
        }
        if (current && (parsed.hg === 0 || parsed.hg === 1)) {
            observer.set('xr.handGestures', parsed.hg === 1);
        }
        if (parsed.lf === 0 || parsed.lf === 1) {
            observer.set('xr.lodFade', parsed.lf === 1);
        }
        if (parsed.td === 0 || parsed.td === 1) {
            observer.set('xr.texelDensityCap', parsed.td === 1);
        }
        if (parsed.sp === 0 || parsed.sp === 1) {
            observer.set('xr.showPois', parsed.sp === 1);
        }
        if (parsed.dh === 'left' || parsed.dh === 'right') {
            observer.set('xr.dominantHand', parsed.dh);
        }
        if (parsed.hz === 0 || parsed.hz === 1) {
            observer.set('xr.haze', parsed.hz === 1);
        }
        if (parsed.dm === 0 || parsed.dm === 1) {
            observer.set('xr.dustMotes', parsed.dm === 1);
        }
        if (parsed.aa === 'standard' || parsed.aa === 'high') {
            observer.set('xr.antiAliasing', parsed.aa);
        }
        if (parsed.fr === 'auto' || parsed.fr === 72 || parsed.fr === 90 || parsed.fr === 120) {
            observer.set('xr.frameRate', parsed.fr);
        }
        if (typeof parsed.ho === 'number' && Number.isFinite(parsed.ho)) {
            defaults.heightOffset = Number(clamp(parsed.ho, -0.8, 2.0).toFixed(1));
        }
        if (parsed.mp === 0 || parsed.mp === 1) {
            defaults.mapEnabled = parsed.mp === 1;
        }
    } catch {
        // Ignore malformed or unavailable cookies.
    }
    return defaults;
};

/**
 * Persist user XR preferences in a compact, versioned browser cookie on the headset.
 * Deduplicates identical values to avoid redundant cookie writes.
 *
 * @param observer - Viewer observer instance.
 * @param extra - Controller-owned preferences (`heightOffset`, `mapEnabled`).
 */
export const saveXrPrefsCookie = (observer: Observer, extra: XrExtraPrefs) => {
    try {
        if (typeof document === 'undefined') return;
        const payload: SerializedXrPrefs = {
            v: observer.get('xr.comfortVignette') !== false ? 1 : 0,
            vs: Number(clamp(Number(observer.get('xr.vignetteStrength') ?? 0.75), 0.2, 1.0).toFixed(2)),
            tm: extra.controllerTurnMode,
            htm: extra.handTurnMode,
            ms: Number(clamp(Number(observer.get('xr.moveSpeed') ?? 1.8), 0.6, 5.0).toFixed(1)),
            ho: Number(clamp(extra.heightOffset, -0.8, 2.0).toFixed(1)),
            hg: observer.get('xr.handGestures') !== false ? 1 : 0,
            lf: observer.get('xr.lodFade') !== false ? 1 : 0,
            td: observer.get('xr.texelDensityCap') === true ? 1 : 0,
            mp: extra.mapEnabled ? 1 : 0,
            sp: observer.get('xr.showPois') !== false ? 1 : 0,
            dh: observer.get('xr.dominantHand') === 'left' ? 'left' : 'right',
            hz: observer.get('xr.haze') !== false ? 1 : 0,
            dm: observer.get('xr.dustMotes') === true ? 1 : 0,
            aa: observer.get('xr.antiAliasing') === 'high' ? 'high' : 'standard',
            fr: (() => {
                const raw = observer.get('xr.frameRate');
                return raw === 72 || raw === 90 || raw === 120 ? raw : 'auto';
            })()
        };
        const encoded = encodeURIComponent(JSON.stringify(payload));
        if (encoded === lastSavedCookieValue) return;
        const secureSuffix = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = `${XR_PREFS_COOKIE}=${encoded}; Max-Age=${XR_PREFS_COOKIE_MAX_AGE}; Path=/; SameSite=Lax${secureSuffix}`;
        lastSavedCookieValue = encoded;
    } catch {
        // Cookies unavailable (e.g. sandboxed iframe).
    }
};

const XR_SKY_COOKIE = 'model-viewer-xr-sky-v1';
const XR_SKY_MAX_SCENES = 8;

type SerializedSceneSky = {
    v?: string;
    bg?: string;
    bl?: number;
    ex?: number;
    bc?: [number, number, number];
};

let lastSavedSkyCookie: string | null = null;

/**
 * Derive a short 8-char deterministic key for the currently opened scene from URL params.
 *
 * @returns Compact 8-hex-character scene identifier.
 */
const getCurrentSceneKey = (): string => {
    try {
        if (typeof window === 'undefined') return 'default';
        const url = new URL(window.location.href);
        const target = url.searchParams.get('load') ??
            url.searchParams.get('url') ??
            url.searchParams.get('project') ??
            url.searchParams.get('dataset') ??
            url.pathname;
        // FNV-1a 32-bit hash -> 8 hex chars.
        let hash = 0x811c9dc5;
        for (let i = 0; i < target.length; i++) {
            hash ^= target.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    } catch {
        return 'default';
    }
};

const readSkyCookieMap = (): Record<string, SerializedSceneSky> => {
    try {
        const raw = readCookie(XR_SKY_COOKIE);
        if (!raw) return {};
        const parsed = JSON.parse(decodeURIComponent(raw)) as Record<string, SerializedSceneSky>;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

/**
 * Restore saved per-scene HDRI & sky display settings for the current scene from cookie.
 *
 * @param observer - Viewer observer instance.
 * @returns `true` if saved sky settings were found and applied for this scene.
 */
export const loadXrSceneSkyCookie = (observer: Observer): boolean => {
    try {
        const map = readSkyCookieMap();
        const key = getCurrentSceneKey();
        const entry = map[key];
        if (!entry || typeof entry !== 'object') return false;

        if (typeof entry.v === 'string' && entry.v.length > 0) {
            observer.set('skybox.value', entry.v);
        }
        if (entry.bg === 'Solid Color' || entry.bg === 'Infinite Sphere' || entry.bg === 'Projective Dome' || entry.bg === 'Projective Box') {
            observer.set('skybox.background', entry.bg);
        }
        if (typeof entry.bl === 'number' && Number.isFinite(entry.bl)) {
            observer.set('skybox.blur', Math.round(clamp(entry.bl, 0, 5)));
        }
        if (typeof entry.ex === 'number' && Number.isFinite(entry.ex)) {
            observer.set('skybox.exposure', Number(clamp(entry.ex, -4, 4).toFixed(1)));
        }
        if (
            Array.isArray(entry.bc) &&
            entry.bc.length === 3 &&
            entry.bc.every(n => typeof n === 'number' && Number.isFinite(n))
        ) {
            observer.set('skybox.backgroundColor', {
                r: clamp(entry.bc[0], 0, 1),
                g: clamp(entry.bc[1], 0, 1),
                b: clamp(entry.bc[2], 0, 1)
            });
        }
        return true;
    } catch {
        return false;
    }
};

/**
 * Save the current scene's HDRI map and sky display settings into a compact LRU cookie
 * (retains up to 8 recent scenes so cookie size stays well below the 4 KB browser limit).
 *
 * @param observer - Viewer observer instance.
 */
export const saveXrSceneSkyCookie = (observer: Observer) => {
    try {
        if (typeof document === 'undefined') return;
        const key = getCurrentSceneKey();
        const map = readSkyCookieMap();
        // Re-insert key at the end to keep LRU order.
        delete map[key];
        const rawBg = observer.get('skybox.backgroundColor') as { r?: number; g?: number; b?: number } | undefined;
        const bc: [number, number, number] | undefined =
            rawBg && Number.isFinite(rawBg.r) && Number.isFinite(rawBg.g) && Number.isFinite(rawBg.b) ?
                [
                    Number(clamp(Number(rawBg.r), 0, 1).toFixed(3)),
                    Number(clamp(Number(rawBg.g), 0, 1).toFixed(3)),
                    Number(clamp(Number(rawBg.b), 0, 1).toFixed(3))
                ] :
                undefined;
        map[key] = {
            v: String(observer.get('skybox.value') ?? 'None'),
            bg: String(observer.get('skybox.background') ?? 'Solid Color'),
            bl: Math.round(clamp(Number(observer.get('skybox.blur') ?? 1), 0, 5)),
            ex: Number(clamp(Number(observer.get('skybox.exposure') ?? 0), -4, 4).toFixed(1)),
            ...(bc ? { bc } : {})
        };
        const keys = Object.keys(map);
        while (keys.length > XR_SKY_MAX_SCENES) {
            const oldest = keys.shift();
            if (oldest) delete map[oldest];
        }
        const encoded = encodeURIComponent(JSON.stringify(map));
        if (encoded === lastSavedSkyCookie) return;
        const secureSuffix = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = `${XR_SKY_COOKIE}=${encoded}; Max-Age=${XR_PREFS_COOKIE_MAX_AGE}; Path=/; SameSite=Lax${secureSuffix}`;
        lastSavedSkyCookie = encoded;
    } catch {
        // Cookies unavailable.
    }
};
