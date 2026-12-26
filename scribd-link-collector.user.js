// ==UserScript==
// @name         Scribd Link Collector
// @namespace    local.scribd.link-collector
// @version      1.6.0
// @description  Save links from Scribd search results, profiles, uploads, and recommendations to one CSV.
// @match        https://*.scribd.com/search*
// @match        https://*.scribd.com/document/*
// @match        https://*.scribd.com/doc/*
// @match        https://*.scribd.com/presentation/*
// @match        https://*.scribd.com/user/*
// @run-at       document-idle
// @noframes
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// ==/UserScript==

(() => {
    'use strict';

    const RECORD = 'link:';
    const REVISION = 'revision';
    const FILE_NAME = 'csv-filename';
    const SELECT_ONLY = 'select-only';
    const TAIL_SIZE = 'recommendation-tail-size';
    const SEARCH_ROOT = '[data-e2e="ugc-search-results"]';
    const RECOMMENDER = '[data-e2e="recommender-list"]';
    const UPLOADS_ROOT = '.auto__profiles_view_all';
    const PROFILE_ROOT = '.auto__profiles_show';
    const ROOTS = `${SEARCH_ROOT}, ${RECOMMENDER}, ${UPLOADS_ROOT}, ${PROFILE_ROOT}`;
    const CSV_FIELDS = ['title', 'uploader', 'upload_date', 'url'];
    const DEFAULT_TAIL_SIZE = 20;
    const PICKER_OPTIONS = {
        id: 'scribd-links',
        types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }],
    };

    function documentLink(href) {
        try {
            const url = new URL(href, location.href);
            const match = url.pathname.match(/^\/(?:document|doc|presentation)\/(\d+)(?:\/|$)/);
            const validHost = url.hostname === 'scribd.com' || url.hostname.endsWith('.scribd.com');
            if (!match || !validHost || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
                return null;
            }
            url.hash = '';
            url.search = '';
            return { id: match[1], url: url.href };
        } catch {
            return null;
        }
    }

    function parseCsv(text) {
        const rows = [];
        let row = [];
        let cell = '';
        let quoted = false;
        const input = text.replace(/^\uFEFF/, '');
        for (let index = 0; index < input.length; index++) {
            const char = input[index];
            if (quoted) {
                if (char === '"' && input[index + 1] === '"') {
                    cell += '"';
                    index++;
                } else if (char === '"') {
                    quoted = false;
                } else {
                    cell += char;
                }
            } else if (char === '"' && !cell) {
                quoted = true;
            } else if (char === ',' || char === '\r' || char === '\n') {
                row.push(cell);
                cell = '';
                if (char !== ',') {
                    if (char === '\r' && input[index + 1] === '\n') index++;
                    if (row.some(value => value.trim())) rows.push(row);
                    row = [];
                }
            } else {
                cell += char;
            }
        }
        if (quoted) throw new Error('CSV에서 닫히지 않은 따옴표를 발견했습니다.');
        row.push(cell);
        if (row.some(value => value.trim())) rows.push(row);
        return rows;
    }

    function readCsv(text, master = false) {
        const [header, ...rows] = parseCsv(text);
        if (!header && master) return [];
        const fields = new Map((header ?? []).map((value, index) => [value.trim().toLowerCase(), index]));
        const urlField = fields.has('url') ? 'url' : 'recommended_url';
        if (!fields.has(urlField)) throw new Error('CSV에 url 열이 없습니다.');
        if (master && (urlField !== 'url' || fields.size !== header.length || [...fields.keys()].some(field => !CSV_FIELDS.includes(field)))) {
            throw new Error('이 CSV는 가져오기에서 읽을 수 있습니다. 누적 저장용 CSV는 별도로 연결해 주세요.');
        }
        return rows.flatMap((row, index) => {
            const value = field => (row[fields.get(field)] ?? '').trim();
            const href = value(urlField);
            const link = href && documentLink(href);
            if (!link && master && row.some(field => field.trim())) {
                throw new Error(`CSV ${index + 2}행에 유효한 Scribd 문서 링크가 없습니다.`);
            }
            if (!link || value('status').toLowerCase() === 'excluded') return [];
            return [{
                ...link,
                title: value(urlField === 'url' ? 'title' : 'recommended_title'),
                uploader: value('uploader'),
                upload_date: value('upload_date'),
            }];
        });
    }

    function writeCsv(records) {
        const cell = value => {
            const text = String(value ?? '');
            const safe = /^\s*[=+@-]/.test(text) ? `'${text}` : text;
            return `"${safe.replace(/"/g, '""')}"`;
        };
        const lines = records.map(record => CSV_FIELDS.map(field => cell(record[field])).join(','));
        return `\uFEFF${[CSV_FIELDS.join(','), ...lines].join('\r\n')}\r\n`;
    }

    function stored(id) {
        return GM_getValue(RECORD + id, null);
    }

    function cardStatus(id) {
        return stored(id)?.status ?? (heldRecommendations.has(id) ? 'held' : 'new');
    }

    function canQueue(status, selectOnly) {
        return status === 'held' || status === 'queued' || (status === 'new' && selectOnly);
    }

    function changed() {
        queuedRecords = null;
        GM_setValue(REVISION, `${Date.now()}:${Math.random()}`);
        render();
    }

    function mergeSaved(master, ...groups) {
        const records = new Map();
        const onDisk = new Set(master.map(record => record.id));
        for (const group of [master, ...groups]) {
            for (const record of group) {
                if (!onDisk.has(record.id) && stored(record.id)?.status === 'excluded') continue;
                const existing = records.get(record.id);
                records.set(record.id, {
                    id: record.id,
                    status: 'saved',
                    ...Object.fromEntries(CSV_FIELDS.map(field => [field, existing?.[field] || record[field] || ''])),
                });
            }
        }
        return [...records.values()];
    }

    function rememberSaved(records, master = []) {
        const onDisk = new Set(master.map(record => record.id));
        for (const record of records) {
            const before = stored(record.id);
            if (before?.status === 'excluded' && !onDisk.has(record.id)) continue;
            if (before?.status !== 'saved' || CSV_FIELDS.some(field => before[field] !== record[field])) {
                GM_setValue(RECORD + record.id, record);
            }
        }
    }

    function recordsWithStatus(status) {
        return GM_listValues().filter(key => key.startsWith(RECORD)).map(key => GM_getValue(key))
            .filter(record => record?.status === status);
    }

    function savedRecords() {
        return recordsWithStatus('saved');
    }

    function pendingRecords(selectOnly, states) {
        queuedRecords ??= recordsWithStatus('queued');
        if (selectOnly) return queuedRecords;
        const pending = new Map(queuedRecords.map(record => [record.id, record]));
        for (const [id, record] of pageCards) {
            const status = states ? states.get(id) : cardStatus(id);
            if (status === 'new') pending.set(id, record);
        }
        return [...pending.values()];
    }

    function fileHandleStorage(handle) {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('scribd-link-collector', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('files');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const database = request.result;
                try {
                    const transaction = database.transaction('files', handle ? 'readwrite' : 'readonly');
                    const store = transaction.objectStore('files');
                    const operation = handle ? store.put(handle, 'master') : store.get('master');
                    transaction.oncomplete = () => {
                        database.close();
                        resolve(operation.result);
                    };
                    transaction.onabort = () => {
                        database.close();
                        reject(transaction.error);
                    };
                } catch (error) {
                    database.close();
                    reject(error);
                }
            };
        });
    }

    let fileHandle;
    let busy = false;
    let currentPage = '';
    let pageCards = new Map();
    let heldRecommendations = new Set();
    let tailSizeDraft;
    let queuedRecords = null;
    const initialStatus = new Map();
    const overlays = new Map();

    function cardText(element) {
        return (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
    }

    function searchDate(author, byline) {
        const time = byline?.querySelector('time[datetime]');
        if (time) return time.dateTime.split('T')[0];
        if (!author) return '';
        let text = '';
        for (let sibling = author.nextSibling; sibling; sibling = sibling.nextSibling) text += sibling.textContent;
        const date = text.replace(/\s+/g, ' ').trim().replace(/^on\s+/i, '');
        const parsed = /[a-z]+ \d{1,2}, \d{4}/i.test(date) ? Date.parse(`${date} UTC`) : NaN;
        return Number.isNaN(parsed) ? date : new Date(parsed).toISOString().slice(0, 10);
    }

    function pageType(pathname) {
        if (pathname === '/search') return 'search';
        if (/^\/user\/\d+(?:\/[^/]+)?\/uploads\/?$/.test(pathname)) return 'uploads';
        if (/^\/user\/\d+(?:\/[^/]+)?\/?$/.test(pathname)) return 'profile';
        if (/^\/(?:document|doc|presentation)\/\d+(?:\/|$)/.test(pathname)) return 'recommendations';
        return null;
    }

    function pageEntries(type) {
        if (type === 'search') {
            return [...document.querySelectorAll(`${SEARCH_ROOT} [data-e2e="list_item"]`)].flatMap(card => {
                const title = card.querySelector('[data-e2e="title"]');
                const anchor = title?.closest('a[href]') ?? card.querySelector('a[class*="ListItem-module_linkOverlay"][href]');
                const link = anchor && documentLink(anchor.href);
                if (!link) return [];
                const byline = card.querySelector('[class*="SingleAuthorByline-module_documentLabelAndByline"]');
                const author = byline?.querySelector('a[href*="/users/"]');
                return [{ card, record: { ...link, title: cardText(title ?? anchor), uploader: cardText(author), upload_date: searchDate(author, byline) } }];
            });
        }
        if (type === 'uploads') {
            const uploader = cardText(document.querySelector(`${UPLOADS_ROOT} h1 a[href*="/user/"]`));
            return [...document.querySelectorAll(`${UPLOADS_ROOT} .document_cells li.document_cell > a.doc_link[href]`)].flatMap(anchor => {
                const link = documentLink(anchor.href);
                if (!link) return [];
                const title = cardText(anchor.querySelector('.under_title')) || anchor.querySelector('.thumb img[alt]')?.alt || cardText(anchor);
                const timestamp = anchor.querySelector('time[datetime]');
                return [{
                    card: anchor.parentElement,
                    record: {
                        ...link,
                        title,
                        uploader: cardText(anchor.querySelector('.uploader')) || uploader,
                        upload_date: timestamp?.dateTime.split('T')[0] ?? '',
                    },
                }];
            });
        }
        if (type === 'profile') {
            const uploader = cardText(document.querySelector(`${PROFILE_ROOT} h1.profile_name`));
            return [...document.querySelectorAll(`${PROFILE_ROOT} [data-e2e="carousel-wrap"]`)].flatMap(section => {
                const heading = section.querySelector('[data-e2e="carousel-title"]');
                if (cardText(heading).toLowerCase() !== 'uploads') return [];
                return [...section.querySelectorAll('[data-e2e="cell"]')].flatMap(card => {
                    for (const anchor of card.querySelectorAll('a[href]')) {
                        const link = documentLink(anchor.href);
                        if (!link) continue;
                        const timestamp = card.querySelector('time[datetime]');
                        return [{
                            card,
                            record: {
                                ...link,
                                title: cardText(anchor) || anchor.getAttribute('aria-label') || '',
                                uploader: cardText(card.querySelector('[data-e2e="author"]')) || uploader,
                                upload_date: timestamp?.dateTime.split('T')[0] ?? '',
                            },
                        }];
                    }
                    return [];
                });
            });
        }
        if (type !== 'recommendations') return [];
        return [...document.querySelectorAll(RECOMMENDER)].flatMap(section => {
            const heading = section.querySelector('[data-e2e="list-title"], h2, h3');
            if (cardText(heading).toLowerCase() !== 'you might also like') return [];
            return [...section.querySelectorAll('a[data-e2e="list-item-link"][href]')].flatMap(anchor => {
                const link = documentLink(anchor.href);
                const card = anchor.closest('[data-e2e="document-list-item"]');
                const title = anchor.parentElement?.querySelector('[data-e2e="doc-info-title"]');
                return link && card ? [{ card, record: { ...link, title: cardText(title ?? anchor) } }] : [];
            });
        });
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        if (tag === 'button') node.type = 'button';
        return node;
    }

    GM_addStyle(`
        #slc-panel { position: fixed; z-index: 9999; right: 16px; bottom: 16px; width: min(340px, calc(100vw - 32px)); box-sizing: border-box; padding: 12px; border: 1px solid #cbd5e1; border-radius: 10px; background: #fff; color: #172634; box-shadow: 0 5px 20px #10283933; font: 14px/1.45 system-ui, sans-serif; }
        #slc-panel[hidden] { display: none; }
        #slc-panel p { margin: 4px 0; overflow-wrap: anywhere; }
        #slc-panel .slc-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
        #slc-panel button, .slc-mark, .slc-queue, .slc-badge { border: 1px solid #cbd5e1; border-radius: 5px; padding: 4px 7px; background: #fff; color: #172634; font: 600 12px/1.4 system-ui, sans-serif; }
        #slc-panel button, .slc-mark, .slc-queue { cursor: pointer; }
        #slc-panel .slc-mode { display: flex; align-items: center; gap: 6px; margin: 6px 0; cursor: pointer; }
        #slc-panel .slc-mode[hidden] { display: none; }
        #slc-panel .slc-mode input[type="checkbox"] { appearance: auto; accent-color: #125c60; margin: 0; }
        #slc-panel .slc-tail-size { flex: 1; min-width: 0; margin: 0; appearance: auto; accent-color: #125c60; }
        #slc-panel .slc-save { background: #125c60; color: white; border-color: #125c60; }
        #slc-panel button:disabled { cursor: default; opacity: .58; }
        .slc-position { position: relative; }
        .slc-overlay { position: absolute; top: 5px; right: 5px; z-index: 5; display: flex; align-items: center; gap: 4px; white-space: nowrap; pointer-events: none; }
        .slc-overlay > [hidden] { display: none; }
        .slc-mark, .slc-queue { margin: 0; pointer-events: auto; }
        .slc-queue { color: #125c60; border-color: #75aca6; }
        .slc-badge { background: #e4f3ef; color: #144b40; border-color: #a4cec4; }
        .slc-overlay[data-status="saved"] .slc-badge { background: #125c60; color: white; border-color: #125c60; }
        .slc-overlay[data-status="held"] .slc-badge { background: #f1f5f9; color: #475569; border-color: #cbd5e1; }
        .slc-mark[data-status="excluded"] { background: #344054; color: white; border-color: #344054; }
    `);

    const panel = element('section');
    panel.id = 'slc-panel';
    panel.dataset.slcUi = '';
    panel.setAttribute('aria-label', 'Scribd 링크 수집');
    const coverage = element('p');
    const modeLabel = element('label', 'slc-mode');
    const mode = element('input', 'slc-select-only');
    mode.type = 'checkbox';
    modeLabel.append(mode, '선택한 신규만 저장');
    mode.addEventListener('change', () => {
        GM_setValue(SELECT_ONLY, mode.checked);
        changed();
    });
    const tailSizeLabel = element('label', 'slc-mode');
    const tailSizeText = element('span');
    const tailSizeControl = element('input', 'slc-tail-size');
    tailSizeControl.type = 'range';
    tailSizeControl.min = '0';
    tailSizeControl.step = '1';
    tailSizeControl.addEventListener('input', () => {
        tailSizeDraft = tailSizeControl.valueAsNumber;
        schedule();
    });
    tailSizeControl.addEventListener('change', () => {
        GM_setValue(TAIL_SIZE, tailSizeControl.valueAsNumber);
        tailSizeDraft = undefined;
        changed();
    });
    tailSizeLabel.append(tailSizeText, tailSizeControl);
    const tailLabel = element('label', 'slc-mode');
    const includeTail = element('input', 'slc-include-tail');
    const tailText = element('span');
    includeTail.type = 'checkbox';
    includeTail.addEventListener('change', () => render());
    tailLabel.append(includeTail, tailText);
    const counts = element('p');
    const message = element('p');
    message.setAttribute('role', 'status');
    const actions = element('div', 'slc-actions');
    const save = element('button', 'slc-save', 'CSV 업데이트');
    const connect = element('button', '', '기존 CSV 연결');
    const importButton = element('button', '', '목록 가져오기');
    const input = element('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.csv,.txt';
    input.hidden = true;
    actions.append(save, connect, importButton);
    panel.append(coverage, modeLabel, tailSizeLabel, tailLabel, counts, actions, message, input);
    document.body.append(panel);

    function render() {
        if (currentPage !== location.href) {
            if (!currentPage || new URL(currentPage).pathname !== location.pathname) {
                includeTail.checked = false;
                tailSizeDraft = undefined;
            }
            currentPage = location.href;
            initialStatus.clear();
            if (!busy) message.textContent = '';
        }
        pageCards = new Map();
        const activeCards = new Set();
        const states = new Map();
        const selectOnly = GM_getValue(SELECT_ONLY, false);
        const type = pageType(location.pathname);
        panel.hidden = !type;
        const entries = pageEntries(type);
        for (const { record } of entries) {
            if (!pageCards.has(record.id)) pageCards.set(record.id, record);
        }
        const ids = [...pageCards.keys()];
        const recommendationCount = type === 'recommendations' ? ids.length : 0;
        const tailSize = tailSizeDraft ?? GM_getValue(TAIL_SIZE, DEFAULT_TAIL_SIZE);
        const tailCount = Math.min(recommendationCount, tailSize);
        const tailIds = tailCount ? ids.slice(-tailCount) : [];
        if (!tailCount) includeTail.checked = false;
        heldRecommendations = new Set(includeTail.checked ? [] : tailIds);
        for (const { card, record } of entries) {
            const { id } = record;
            if (!states.has(id)) states.set(id, cardStatus(id));
            const status = states.get(id);
            if (!initialStatus.has(id)) initialStatus.set(id, status);
            activeCards.add(card);
            let overlay = overlays.get(card);
            if (!overlay || !card.contains(overlay.node)) {
                const node = element('div', 'slc-overlay');
                const badge = element('span', 'slc-badge');
                const queueButton = element('button', 'slc-queue');
                const button = element('button', 'slc-mark');
                node.dataset.slcUi = '';
                queueButton.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    const currentId = node.dataset.id;
                    const record = pageCards.get(currentId);
                    const status = cardStatus(currentId);
                    if (busy || !record || !canQueue(status, GM_getValue(SELECT_ONLY, false))) return;
                    if (status === 'queued') GM_deleteValue(RECORD + currentId);
                    else GM_setValue(RECORD + currentId, { ...record, status: 'queued' });
                    changed();
                });
                button.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    const currentId = node.dataset.id;
                    const current = stored(currentId);
                    if (busy || current?.status === 'saved' || cardStatus(currentId) === 'held') return;
                    if (current?.status === 'excluded') GM_deleteValue(RECORD + currentId);
                    else GM_setValue(RECORD + currentId, { id: currentId, status: 'excluded' });
                    changed();
                });
                if (getComputedStyle(card).position === 'static') card.classList.add('slc-position');
                node.append(badge, queueButton, button);
                card.append(node);
                overlay = { node, badge, queueButton, button };
                overlays.set(card, overlay);
            }
            const { node, badge, queueButton, button } = overlay;
            node.dataset.id = id;
            if (node.dataset.status !== status) {
                node.dataset.status = status;
                badge.hidden = status === 'excluded';
                badge.textContent = { saved: '저장됨', new: '신규', queued: '추가 대기', held: '하위 추천 · 보류' }[status] ?? '';
                queueButton.textContent = status === 'queued' ? '추가 취소' : '추가';
                button.hidden = status === 'saved' || status === 'held';
                button.textContent = status === 'excluded' ? '제외됨 · 복원' : '제외';
            }
            queueButton.hidden = !canQueue(status, selectOnly);
            queueButton.setAttribute('aria-label', record.title ? `${queueButton.textContent}: ${record.title}` : queueButton.textContent);
            button.setAttribute('aria-label', record.title ? `${button.textContent}: ${record.title}` : button.textContent);
        }
        for (const [card, { node }] of overlays) {
            if (activeCards.has(card)) continue;
            node.remove();
            card.classList.remove('slc-position');
            overlays.delete(card);
        }
        const initialSaved = ids.filter(id => initialStatus.get(id) === 'saved').length;
        const excluded = ids.filter(id => states.get(id) === 'excluded').length;
        const saved = ids.filter(id => states.get(id) === 'saved').length;
        const held = ids.filter(id => states.get(id) === 'held').length;
        const pending = pendingRecords(selectOnly, states);
        const offPage = pending.filter(record => !pageCards.has(record.id)).length;
        const percent = ids.length ? Math.round(100 * initialSaved / ids.length) : 0;
        coverage.textContent = ids.length ? `처음 표시된 링크 ${ids.length}개 중 기존 저장 ${initialSaved}개 (${percent}%)` : '이 페이지에 수집할 링크가 없습니다.';
        const waiting = offPage ? ` (다른 페이지 ${offPage}개 포함)` : '';
        const heldCount = held ? ` · 하위 보류 ${held}개` : '';
        counts.textContent = `이번에 추가할 링크 ${pending.length}개${waiting} · 제외 ${excluded}개 · 저장됨 ${saved}개${heldCount}`;
        mode.checked = selectOnly;
        mode.disabled = busy;
        tailSizeLabel.hidden = recommendationCount === 0;
        tailSizeText.textContent = `하위 보류 개수 ${tailSize}개`;
        tailSizeControl.max = String(Math.max(DEFAULT_TAIL_SIZE, recommendationCount, tailSize));
        tailSizeControl.value = String(tailSize);
        tailSizeControl.disabled = busy;
        tailLabel.hidden = tailCount === 0;
        tailText.textContent = `하위 ${tailCount}개 포함`;
        includeTail.disabled = busy;
        save.disabled = busy;
        connect.disabled = busy;
        importButton.disabled = busy;
    }

    async function action(work) {
        if (busy) return;
        busy = true;
        render();
        try {
            message.textContent = await work();
        } catch (error) {
            if (error.name !== 'AbortError') message.textContent = error.message;
        } finally {
            busy = false;
            render();
        }
    }

    async function attach(handle) {
        fileHandle = handle;
        GM_setValue(FILE_NAME, handle.name);
        try {
            await fileHandleStorage(handle);
        } catch {
            // A session can still use the handle if this browser cannot retain it.
        }
    }

    function pickFile(method, options) {
        // Tampermonkey's window proxy does not pass the picker's native receiver check.
        const pageWindow = document.defaultView;
        const picker = pageWindow?.[method];
        if (typeof picker !== 'function') throw new Error('이 브라우저 환경에서는 파일 선택기를 사용할 수 없습니다.');
        return Reflect.apply(picker, pageWindow, [options]);
    }

    async function pickExisting() {
        const [handle] = await pickFile('showOpenFilePicker', PICKER_OPTIONS);
        return handle;
    }

    connect.addEventListener('click', () => action(async () => {
        const handle = await pickExisting();
        const incoming = readCsv(await (await handle.getFile()).text(), true);
        rememberSaved(mergeSaved(incoming, savedRecords()), incoming);
        await attach(handle);
        initialStatus.clear();
        changed();
        return `${handle.name} 연결 완료 · 파일에서 읽은 링크 ${incoming.length}개`;
    }));

    importButton.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
        const files = [...input.files];
        input.value = '';
        if (!files.length) return;
        action(async () => {
            const groups = await Promise.all(files.map(async file => {
                const text = await file.text();
                if (/\.csv$/i.test(file.name)) return readCsv(text);
                return (text.match(/https?:\/\/[^\s<>"']+/g) ?? []).map(documentLink).filter(Boolean);
            }));
            const previous = savedRecords();
            const merged = mergeSaved([], previous, ...groups);
            rememberSaved(merged);
            initialStatus.clear();
            changed();
            return `신규 목록 ${merged.length - previous.length}개 가져오기 완료 · CSV 업데이트로 파일에 반영`;
        });
    });

    save.addEventListener('click', () => action(async () => {
        const selectOnly = GM_getValue(SELECT_ONLY, false);
        const visibleIds = new Set(pageCards.keys());
        const pending = pendingRecords(selectOnly);
        const existingName = GM_getValue(FILE_NAME, '');
        let handle = fileHandle;
        if (!handle) {
            if (existingName) {
                handle = await pickExisting();
            } else {
                handle = await pickFile('showSaveFilePicker', { ...PICKER_OPTIONS, suggestedName: 'scribd-links.csv' });
            }
        }
        if (await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') {
            throw new Error('CSV에 쓰려면 브라우저의 파일 권한을 허용해 주세요.');
        }

        const stream = await handle.createWritable({ mode: 'exclusive' });
        let records;
        let added;
        let existing;
        try {
            existing = readCsv(await (await handle.getFile()).text(), true);
            const prior = mergeSaved(existing, savedRecords());
            const visibleSaved = [...pageCards.values()].filter(record => stored(record.id)?.status === 'saved');
            const stillPending = pending.filter(({ id }) => {
                const status = stored(id)?.status;
                return status === 'queued' || (!selectOnly && visibleIds.has(id) && !status);
            });
            records = mergeSaved(existing, prior, visibleSaved, stillPending);
            added = records.length - prior.length;
            await stream.write(writeCsv(records));
            await stream.close();
        } catch (error) {
            await stream.abort().catch(() => {});
            throw error;
        }
        rememberSaved(records, existing);
        await attach(handle);
        changed();
        return `${handle.name}에 총 ${records.length}개 저장 · 신규 ${added}개 추가`;
    }));

    let scheduled = false;
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            render();
        });
    }

    new MutationObserver(records => {
        if (currentPage !== location.href || records.some(({ target, addedNodes, removedNodes }) => {
            if (target.closest?.('[data-slc-ui]')) return false;
            const affected = [...addedNodes, ...removedNodes];
            if (affected.length && affected.every(node => node.nodeType === 1 && node.hasAttribute('data-slc-ui'))) return false;
            return target.closest?.(ROOTS) || affected.some(node => node.nodeType === 1 && (node.matches(ROOTS) || node.querySelector(ROOTS)));
        })) schedule();
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    window.addEventListener('popstate', schedule);
    window.navigation?.addEventListener('currententrychange', schedule);
    GM_addValueChangeListener(REVISION, (_key, _previous, _current, remote) => {
        if (remote) {
            queuedRecords = null;
            schedule();
        }
    });
    fileHandleStorage().then(handle => { fileHandle ??= handle; }).catch(() => {});
    render();
})();
