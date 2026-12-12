import assert from 'node:assert/strict';
import './setup.js';
import {
    transformOdsCftTableName,
    collectExtractOdsTables,
    formatExtractListString,
    toggleNewDataSource,
    resetRebuildFlow,
    openExtractModal,
} from '../src/lineage/tableLineageRebuild.js';

function createMockClassList(el) {
    const set = new Set(
        (el._className || '')
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)
    );
    const sync = () => {
        el._className = Array.from(set).join(' ');
    };
    return {
        add(...names) {
            names.forEach((n) => set.add(n));
            sync();
        },
        remove(...names) {
            names.forEach((n) => set.delete(n));
            sync();
        },
        toggle(name, force) {
            if (force === undefined) {
                if (set.has(name)) set.delete(name);
                else set.add(name);
            } else if (force) {
                set.add(name);
            } else {
                set.delete(name);
            }
            sync();
        },
        contains(name) {
            return set.has(name);
        },
    };
}

function createMockElement(tagName = 'div') {
    const el = {
        tagName: String(tagName).toUpperCase(),
        id: '',
        _className: '',
        _innerHTML: '',
        textContent: '',
        innerText: '',
        value: '',
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        parentNode: null,
        listeners: new Map(),
        disabled: false,
        _virtualCache: new Map(),
        get className() {
            return this._className;
        },
        set className(val) {
            this._className = String(val || '');
            this.classList = createMockClassList(this);
        },
        get innerHTML() {
            return this._innerHTML;
        },
        set innerHTML(val) {
            this._innerHTML = String(val || '');
            this._virtualCache.clear();
        },
        appendChild(child) {
            if (!child) return child;
            child.parentNode = this;
            this.children.push(child);
            return child;
        },
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx >= 0) {
                this.children.splice(idx, 1);
                child.parentNode = null;
            }
            return child;
        },
        remove() {
            if (this.parentNode) {
                this.parentNode.removeChild(this);
            }
        },
        setAttribute(k, v) {
            this.attributes[k] = String(v);
            if (k === 'id') this.id = String(v);
            if (k === 'class') this.className = String(v);
        },
        getAttribute(k) {
            if (k === 'id') return this.id || null;
            return this.attributes[k] ?? null;
        },
        removeAttribute(k) {
            delete this.attributes[k];
        },
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            if (this.listeners.has(type)) this.listeners.get(type).delete(fn);
        },
        dispatchEvent(evt) {
            if (evt.type === 'click' && typeof this.onclick === 'function') {
                this.onclick(evt);
            }
            const handlers = Array.from(this.listeners.get(evt.type) || []);
            handlers.forEach((fn) => fn(evt));
        },
        focus() {},
        select() {},
        setSelectionRange() {},
        closest(selector) {
            let cur = this;
            while (cur) {
                if (matchesSelector(cur, selector)) return cur;
                cur = cur.parentNode;
            }
            return null;
        },
        querySelector(selector) {
            const found = this.querySelectorAll(selector);
            return found[0] || null;
        },
        querySelectorAll(selector) {
            const results = [];
            const visit = (node) => {
                for (const child of node.children || []) {
                    if (matchesSelector(child, selector)) results.push(child);
                    visit(child);
                }
            };
            visit(this);
            // Fallback: materialize persistent virtual element from innerHTML if queried by #id or .class
            if (results.length === 0 && this._innerHTML) {
                if (this._virtualCache.has(selector)) {
                    results.push(this._virtualCache.get(selector));
                } else {
                    const virtual = createVirtualMatchFromHtml(this._innerHTML, selector, this);
                    if (virtual) {
                        this._virtualCache.set(selector, virtual);
                        results.push(virtual);
                    }
                }
            }
            return results;
        },
    };
    el.classList = createMockClassList(el);
    return el;
}

function matchesSelector(el, selector) {
    if (!selector) return false;
    if (selector.startsWith('#')) {
        return el.id === selector.slice(1);
    }
    if (selector.startsWith('.')) {
        return el.classList.contains(selector.slice(1));
    }
    return el.tagName.toLowerCase() === selector.toLowerCase();
}

function createVirtualMatchFromHtml(html, selector, parent) {
    if (selector.startsWith('#')) {
        const id = selector.slice(1);
        if (!html.includes(`id="${id}"`) && !html.includes(`id='${id}'`)) return null;
        const v = createMockElement('div');
        v.id = id;
        v.parentNode = parent;
        return v;
    }
    if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        const re = new RegExp(`class=["'][^"']*\\b${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        if (!re.test(html)) return null;
        const v = createMockElement('div');
        v.className = cls;
        v.parentNode = parent;
        return v;
    }
    return null;
}

function buildSyntheticCatalog() {
    return {
        ods: {
            core: {
                cft_z_product: {
                    sql: '',
                    lineage: { upstream: [], downstream: ['dds.core.dim_prod', 'dds.core.a'] },
                },
                cft_z_account: {
                    sql: '',
                    lineage: { upstream: [], downstream: ['dds.core.account_detail'] },
                },
                abs_card: {
                    sql: '',
                    lineage: { upstream: [], downstream: ['dds.core.account_detail', 'dds.core.only_abs'] },
                },
            },
        },
        dds: {
            core: {
                a: {
                    sql: 'SELECT 1;',
                    lineage: {
                        upstream: ['dds.core.b', 'ods.core.cft_z_product'],
                        downstream: ['dds.core.b', 'dds.core.account_detail'],
                    },
                },
                b: {
                    sql: 'SELECT 1;',
                    lineage: { upstream: ['dds.core.a'], downstream: ['dds.core.a'] },
                },
                dim_prod: {
                    sql: 'SELECT * FROM ods.core.cft_z_product;',
                    lineage: { upstream: ['ods.core.cft_z_product'], downstream: ['dm.core.mart'] },
                },
                account_detail: {
                    sql: 'SELECT * FROM ods.core.cft_z_account;',
                    lineage: {
                        upstream: ['ods.core.cft_z_account', 'ods.core.abs_card', 'dds.core.a'],
                        downstream: ['dm.core.mart'],
                    },
                },
                only_abs: {
                    sql: 'SELECT * FROM ods.core.abs_card;',
                    lineage: { upstream: ['ods.core.abs_card'], downstream: [] },
                },
            },
        },
        dm: {
            core: {
                mart: {
                    sql: 'SELECT 1;',
                    lineage: {
                        upstream: ['dds.core.dim_prod', 'dds.core.account_detail'],
                        downstream: [],
                    },
                },
            },
        },
    };
}

async function withTestEnv(uid, fn) {
    const prevCatalogData = global.window.catalogData;
    const prevBody = global.document.body;
    const prevGetElementById = global.document.getElementById;
    const prevCreateElement = global.document.createElement;
    const prevQuerySelector = global.document.querySelector;
    const prevQuerySelectorAll = global.document.querySelectorAll;
    const prevWindowAdd = global.window.addEventListener;
    const prevWindowRemove = global.window.removeEventListener;
    const prevExecCommand = global.document.execCommand;
    const prevNavigator = global.navigator;

    const body = createMockElement('body');
    const canvas = createMockElement('div');
    canvas.id = `canvas-${uid}`;
    canvas.className = 'lineage-canvas';
    const pane = createMockElement('div');
    pane.id = `lineage-pane-${uid}`;
    pane.className = 'pane-lineage';
    pane.appendChild(canvas);
    body.appendChild(pane);

    const elementsById = new Map([
        [canvas.id, canvas],
        [pane.id, pane],
    ]);

    const windowListeners = new Map();
    const clipboardWrites = [];

    global.window.catalogData = buildSyntheticCatalog();
    global.document.body = body;
    global.document.createElement = (tag) => {
        const el = createMockElement(tag);
        // Wrap id setter? Elements created without pre-registration can still be found inside body
        return el;
    };
    global.document.getElementById = (id) => {
        if (elementsById.has(id)) return elementsById.get(id);
        const searchTree = (node) => {
            if (node.id === id) return node;
            for (const c of node.children || []) {
                const hit = searchTree(c);
                if (hit) return hit;
            }
            if (node._innerHTML && (node._innerHTML.includes(`id="${id}"`) || node._innerHTML.includes(`id='${id}'`))) {
                return node.querySelector(`#${id}`);
            }
            return null;
        };
        return searchTree(body);
    };
    global.document.querySelector = (sel) => body.querySelector(sel);
    global.document.querySelectorAll = (sel) => body.querySelectorAll(sel);
    global.document.execCommand = () => true;

    global.window.addEventListener = (type, handler) => {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(handler);
    };
    global.window.removeEventListener = (type, handler) => {
        if (windowListeners.has(type)) windowListeners.get(type).delete(handler);
    };

    Object.defineProperty(global, 'navigator', {
        configurable: true,
        value: {
            clipboard: {
                writeText: async (txt) => {
                    clipboardWrites.push(txt);
                },
            },
        },
    });

    try {
        return await fn({ body, canvas, pane, windowListeners, clipboardWrites });
    } finally {
        try {
            resetRebuildFlow(uid);
        } catch (_) {
            // ignore cleanup errors
        }
        global.window.catalogData = prevCatalogData;
        global.document.body = prevBody;
        global.document.getElementById = prevGetElementById;
        global.document.createElement = prevCreateElement;
        global.document.querySelector = prevQuerySelector;
        global.document.querySelectorAll = prevQuerySelectorAll;
        global.window.addEventListener = prevWindowAdd;
        global.window.removeEventListener = prevWindowRemove;
        global.document.execCommand = prevExecCommand;
        if (prevNavigator === undefined) {
            delete global.navigator;
        } else {
            Object.defineProperty(global, 'navigator', {
                configurable: true,
                value: prevNavigator,
            });
        }
    }
}

async function runTests() {
    // 1. Name transformation & formatting
    assert.equal(transformOdsCftTableName('ods.core.cft_z_account'), 'Z#ACCOUNT');
    assert.equal(transformOdsCftTableName('ods.core.cft_z_product'), 'Z#PRODUCT');
    assert.equal(transformOdsCftTableName('ODS.CORE.CFT_Z_CLIENT_DOC'), 'Z#CLIENT_DOC');
    assert.equal(transformOdsCftTableName('ods.custom.cft_z_agreement'), 'Z#AGREEMENT');
    assert.equal(transformOdsCftTableName('ods.core.abs_account'), null);
    assert.equal(transformOdsCftTableName('dds.core.cft_z_account'), null);
    assert.equal(transformOdsCftTableName('ods.core.cft_z_'), null);
    assert.equal(transformOdsCftTableName(''), null);
    assert.equal(transformOdsCftTableName(null), null);
    assert.equal(transformOdsCftTableName('invalid'), null);

    assert.equal(formatExtractListString([]), '[]');
    assert.equal(formatExtractListString(['Z#ACCOUNT', 'Z#PRODUCT']), '["Z#ACCOUNT", "Z#PRODUCT"]');

    // 2. Transitive upstream collection across layers, diamonds, cycles, and non-cft_z filtering
    await withTestEnv('extract_collect', () => {
        const items = collectExtractOdsTables(['dm.core.mart'], null);
        assert.deepEqual(
            items.map((x) => x.zName),
            ['Z#ACCOUNT', 'Z#PRODUCT']
        );
        assert.equal(formatExtractListString(items.map((x) => x.zName)), '["Z#ACCOUNT", "Z#PRODUCT"]');

        const emptyItems = collectExtractOdsTables(['dds.core.only_abs'], null);
        assert.deepEqual(emptyItems, []);
    });

    // 3. Dock renders Extract button to the left of stats and opens Extract modal on click
    // Extract учитывает только ODS-таблицы, помеченные "New Data" (активные источники ODS)
    await withTestEnv('extract_dock', ({ body, pane }) => {
        // non-ODS источник (Rebuild) не должен попадать в Extract
        toggleNewDataSource('dm.core.mart', 'extract_dock');
        let dock = pane.querySelector('.ln-rebuild-dock');
        assert.ok(dock, 'Expected .ln-rebuild-dock element to be rendered in pane');
        assert.ok(dock.innerHTML.includes('id="btn-extract-extract_dock"'), 'Expected Extract button id');
        assert.ok(!dock.innerHTML.includes('Extract (2)'), 'Non-ODS source must not be counted in Extract');

        // добавляем ODS "New Data" — теперь в Extract попадает только он
        toggleNewDataSource('ods.core.cft_z_product', 'extract_dock');
        dock = pane.querySelector('.ln-rebuild-dock');
        assert.ok(dock.innerHTML.includes('Extract (1)'), 'Expected Extract (1) for one ODS New Data source');

        const extractIdx = dock.innerHTML.indexOf('btn-extract-extract_dock');
        const statsIdx = dock.innerHTML.indexOf('ln-dock-stats');
        assert.ok(extractIdx >= 0 && statsIdx > extractIdx, 'Expected Extract button before .ln-dock-stats');

        const extractBtn = dock.querySelector('#btn-extract-extract_dock');
        assert.ok(extractBtn, 'Expected clickable Extract button in dock');
        extractBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
        const overlayFromDock = body.querySelector('.rebuild-modal-overlay');
        assert.ok(overlayFromDock, 'Expected clicking dock Extract button to open Extract modal');
        overlayFromDock.querySelector('.rebuild-modal-close-btn').onclick();
    });

    // 4. Modal opens, copies formatted list, handles Escape/close, and handles empty state
    // Модалка строится по ODS-таблицам, помеченным "New Data" (не по downstream-цепочке)
    await withTestEnv('extract_modal', async ({ body, windowListeners, clipboardWrites }) => {
        toggleNewDataSource('ods.core.cft_z_account', 'extract_modal');
        toggleNewDataSource('ods.core.cft_z_product', 'extract_modal');
        openExtractModal('extract_modal');

        const overlay = body.querySelector('.rebuild-modal-overlay');
        assert.ok(overlay, 'Expected Extract modal overlay appended to document.body');
        assert.ok(
            overlay.innerHTML.includes('>GravityFlow<') && !overlay.innerHTML.includes('GravityFlow · Extract'),
            'Expected Extract modal brand title to show only GravityFlow'
        );
        assert.ok(
            overlay.innerHTML.includes('id="rebuild-extract-text-extract_modal"'),
            'Expected Extract text pre block'
        );
        assert.ok(
            overlay.innerHTML.includes('[&quot;Z#ACCOUNT&quot;, &quot;Z#PRODUCT&quot;]'),
            'Expected HTML-escaped Extract array string in modal HTML'
        );

        const copyBtn = overlay.querySelector('#btn-extract-copy-extract_modal');
        assert.ok(copyBtn, 'Expected copy button in Extract modal');
        copyBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
        await Promise.resolve();
        assert.deepEqual(clipboardWrites, ['["Z#ACCOUNT", "Z#PRODUCT"]']);

        const keyHandlers = Array.from(windowListeners.get('keydown') || []);
        assert.equal(keyHandlers.length, 1, 'Expected Escape keydown listener attached');
        keyHandlers[0]({ key: 'Escape' });
        assert.equal(body.querySelector('.rebuild-modal-overlay'), null, 'Expected Escape to remove overlay');
        assert.equal(
            (windowListeners.get('keydown') || new Set()).size,
            0,
            'Expected Escape handler removed cleanly'
        );

        // Empty state: ODS-источник есть, но это не cft_z_*
        resetRebuildFlow('extract_modal');
        toggleNewDataSource('ods.core.abs_card', 'extract_modal');
        openExtractModal('extract_modal');

        const emptyOverlay = body.querySelector('.rebuild-modal-overlay');
        assert.ok(emptyOverlay, 'Expected empty Extract modal overlay');
        assert.ok(emptyOverlay.innerHTML.includes('rebuild-extract-empty'), 'Expected empty state block');
        assert.equal(emptyOverlay.querySelector('#btn-extract-copy-extract_modal'), null, 'No copy button when empty');
    });

    console.log('test_rebuild_extract.js: ALL PASSED');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
