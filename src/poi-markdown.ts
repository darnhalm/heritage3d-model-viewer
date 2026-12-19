const isSafeHttpUrl = (rawUrl: string): boolean => {
    try {
        const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.href : undefined);
        if (parsed.protocol === 'https:') return true;
        if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
            return true;
        }
        return false;
    } catch {
        return false;
    }
};

const appendInlineMarkdown = (parent: HTMLElement, text: string) => {
    const tokenRe = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\*([^*]+)\*|_([^_]+)_/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > lastIndex) {
            parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }

        if (match[1] !== undefined && match[2] !== undefined) {
            const label = match[1];
            const href = match[2];
            if (isSafeHttpUrl(href)) {
                const a = document.createElement('a');
                a.href = href;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = label;
                parent.appendChild(a);
            } else {
                parent.appendChild(document.createTextNode(label));
            }
        } else if (match[3] !== undefined || match[4] !== undefined) {
            const strong = document.createElement('strong');
            strong.textContent = match[3] ?? match[4];
            parent.appendChild(strong);
        } else if (match[5] !== undefined) {
            const code = document.createElement('code');
            code.textContent = match[5];
            parent.appendChild(code);
        } else if (match[6] !== undefined || match[7] !== undefined) {
            const em = document.createElement('em');
            em.textContent = match[6] ?? match[7];
            parent.appendChild(em);
        }

        lastIndex = tokenRe.lastIndex;
    }

    if (lastIndex < text.length) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
};

const createImageFigure = (alt: string, url: string): HTMLElement | null => {
    if (!isSafeHttpUrl(url)) return null;
    const figure = document.createElement('figure');
    const img = document.createElement('img');
    img.src = url;
    img.alt = alt;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.onerror = () => {
        figure.remove();
    };
    figure.appendChild(img);
    if (alt) {
        const caption = document.createElement('figcaption');
        caption.textContent = alt;
        figure.appendChild(caption);
    }
    return figure;
};

/**
 * Safely render a lightweight Markdown subset (headings, paragraphs, lists, quotes,
 * inline formatting, links, and lazy HTTPS images) into a DOM container without `innerHTML`.
 *
 * @param container - Target DOM element whose contents will be replaced.
 * @param source - Raw Markdown description text.
 */
export const renderPoiMarkdown = (container: HTMLElement, source: string) => {
    const cleaned = source.replace(/\[teleport\]/gi, '').trim();
    const frag = document.createDocumentFragment();
    if (!cleaned) {
        container.replaceChildren();
        return;
    }

    const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
    let paragraph: string[] = [];
    let listEl: HTMLUListElement | HTMLOListElement | null = null;
    let listKind: 'ul' | 'ol' | null = null;

    const flushParagraph = () => {
        if (paragraph.length === 0) return;
        const p = document.createElement('p');
        appendInlineMarkdown(p, paragraph.join(' ').trim());
        frag.appendChild(p);
        paragraph = [];
    };

    const flushList = () => {
        if (listEl) {
            frag.appendChild(listEl);
            listEl = null;
            listKind = null;
        }
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            flushList();
            continue;
        }

        const imgMatch = line.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
        if (imgMatch) {
            flushParagraph();
            flushList();
            const fig = createImageFigure(imgMatch[1].trim(), imgMatch[2].trim());
            if (fig) frag.appendChild(fig);
            continue;
        }

        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
            flushParagraph();
            flushList();
            frag.appendChild(document.createElement('hr'));
            continue;
        }

        const headingMatch = line.match(/^(#{1,3})\s+(\S.*)$/);
        if (headingMatch) {
            flushParagraph();
            flushList();
            const level = headingMatch[1].length;
            const el = document.createElement(level === 1 ? 'h3' : (level === 2 ? 'h4' : 'h5'));
            appendInlineMarkdown(el, headingMatch[2].trim());
            frag.appendChild(el);
            continue;
        }

        const quoteMatch = line.match(/^>\s?(.*)$/);
        if (quoteMatch) {
            flushParagraph();
            flushList();
            const bq = document.createElement('blockquote');
            appendInlineMarkdown(bq, quoteMatch[1].trim());
            frag.appendChild(bq);
            continue;
        }

        const ulMatch = line.match(/^[-*+]\s+(\S.*)$/);
        if (ulMatch) {
            flushParagraph();
            if (listKind !== 'ul') {
                flushList();
                listEl = document.createElement('ul');
                listKind = 'ul';
            }
            const li = document.createElement('li');
            appendInlineMarkdown(li, ulMatch[1].trim());
            listEl!.appendChild(li);
            continue;
        }

        const olMatch = line.match(/^\d+\.\s+(\S.*)$/);
        if (olMatch) {
            flushParagraph();
            if (listKind !== 'ol') {
                flushList();
                listEl = document.createElement('ol');
                listKind = 'ol';
            }
            const li = document.createElement('li');
            appendInlineMarkdown(li, olMatch[1].trim());
            listEl!.appendChild(li);
            continue;
        }

        flushList();

        const inlineImg = line.match(/!\[([^\]]*)\]\(([^)\s]+)\)/);
        if (inlineImg) {
            const before = line.slice(0, inlineImg.index).trim();
            const after = line.slice((inlineImg.index ?? 0) + inlineImg[0].length).trim();
            if (before) paragraph.push(before);
            flushParagraph();
            const fig = createImageFigure(inlineImg[1].trim(), inlineImg[2].trim());
            if (fig) frag.appendChild(fig);
            if (after) paragraph.push(after);
            continue;
        }

        paragraph.push(line);
    }

    flushParagraph();
    flushList();
    container.replaceChildren(frag);
};
