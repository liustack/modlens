import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';

// The browser half (dsh/client.js) is a hand-written script in the
// __ModuleLoader__ bundle protocol — no module exports, browser globals only.
// It is evaluated here with those globals stubbed, which pins the contracts
// no host-route test can see: the capture listener takes a paste over ONLY on
// a host-confirmed text-only verdict, a 404 (route off) stands the client
// down entirely, and the cordis effect removes the listeners.
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

interface FetchCall {
    url: string;
    init?: { method?: string; body?: unknown };
}

type PasteTarget = 'composer' | 'child' | 'unwritable';
type ActiveWhich = 'composer' | 'other' | 'unwritable';

interface NodeStub {
    tagName: string;
    value?: string;
    focused?: boolean;
    contentEditable?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => NodeStub | null;
    getAttribute?: (name: string) => string | null;
    focus: () => void;
    dispatchEvent: (event?: unknown) => boolean;
}

function matchesWriteSelector(el: NodeStub, selector: string): boolean {
    return selector
        .split(',')
        .map((part) => part.trim())
        .some((part) => {
            if (part.toLowerCase() === 'textarea') return el.tagName === 'TEXTAREA';
            if (part.toLowerCase() === 'input') return el.tagName === 'INPUT';
            if (part === '[data-composer-input][contenteditable=true]') {
                const attr = el.getAttribute?.('data-composer-input');
                const editable = el.isContentEditable === true || el.contentEditable === 'true';
                return attr != null && editable;
            }
            return false;
        });
}

interface Harness {
    dispatchPaste: (
        files: Array<{ type: string }>,
        target?: PasteTarget,
    ) => {
        prevented: boolean;
        stopped: boolean;
    };
    focusComposer: () => void;
    settle: () => Promise<void>;
    fetchCalls: FetchCall[];
    insertedText: () => string;
    execCommandCalls: Array<[string, boolean, string]>;
    valueSetterCalls: Array<{ tag: string; value: string }>;
    composerFocused: () => boolean;
    otherFocused: () => boolean;
    listeners: () => Record<string, number>;
    dispose: () => void;
    setModelLabel: (label: string) => void;
    setActiveElement: (which: ActiveWhich) => void;
}

function loadClient(options: {
    policy?: (label: string) => { status: number; takeover?: boolean };
    uploadPath?: string;
    postStatus?: number;
    // Per-upload outcome, by POST order; overrides uploadPath and postStatus.
    upload?: (index: number) => { status: number; path?: string };
    composer?: 'textarea' | 'contenteditable';
    execCommand?: true | false | 'throw';
}): Harness {
    const fetchCalls: FetchCall[] = [];
    const policy = options.policy ?? (() => ({ status: 200, takeover: false }));
    const uploadPath = options.uploadPath ?? '/tmp/modlens-test/paste.png';
    const postStatus = options.postStatus ?? 200;
    const upload = options.upload ?? (() => ({ status: postStatus, path: uploadPath }));
    let postCount = 0;
    const kind = options.composer ?? 'textarea';
    const execCommandMode = options.execCommand ?? true;

    let modelLabel = '';
    let inserted = '';
    let composerWasFocused = false;
    let otherWasFocused = false;
    const execCommandCalls: Array<[string, boolean, string]> = [];
    const valueSetterCalls: Array<{ tag: string; value: string }> = [];
    const handlers = new Map<string, Set<(event: unknown) => void>>();
    const addListener = (type: string, fn: (event: unknown) => void) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)?.add(fn);
    };
    const removeListener = (type: string, fn: (event: unknown) => void) => {
        handlers.get(type)?.delete(fn);
    };

    const textarea: NodeStub = {
        tagName: 'TEXTAREA',
        value: '',
        focus: () => {
            composerWasFocused = true;
        },
        dispatchEvent: () => true,
    };

    const editable: NodeStub = {
        tagName: 'DIV',
        contentEditable: 'true',
        isContentEditable: true,
        getAttribute: (name) => (name === 'data-composer-input' ? '' : null),
        closest: (selector) => (matchesWriteSelector(editable, selector) ? editable : null),
        focus: () => {
            composerWasFocused = true;
        },
        dispatchEvent: () => true,
    };

    const composer = kind === 'contenteditable' ? editable : textarea;

    const child: NodeStub = {
        tagName: 'SPAN',
        closest: (selector) => {
            if (typeof composer.closest === 'function') return composer.closest(selector);
            return matchesWriteSelector(composer, selector) ? composer : null;
        },
        focus: () => {},
        dispatchEvent: () => true,
    };

    const unwritable: NodeStub = {
        tagName: 'DIV',
        contentEditable: 'false',
        isContentEditable: false,
        getAttribute: () => null,
        closest: () => null,
        focus: () => {},
        dispatchEvent: () => true,
    };

    const other: NodeStub = {
        tagName: 'TEXTAREA',
        value: '',
        focus: () => {
            otherWasFocused = true;
        },
        dispatchEvent: () => true,
    };

    const documentStub = {
        addEventListener: addListener,
        removeEventListener: removeListener,
        querySelectorAll: () => [
            {
                getAttribute: () => `Select model, current ${modelLabel}`,
            },
        ],
        activeElement: composer as NodeStub,
        execCommand: (cmd: string, ui: boolean, text: string) => {
            execCommandCalls.push([cmd, ui, text]);
            if (execCommandMode === 'throw') throw new Error('execCommand unavailable');
            if (execCommandMode === false) return false;
            inserted += text;
            return true;
        },
    };

    const defineValueProto = (tag: string) => {
        const proto = {};
        Object.defineProperty(proto, 'value', {
            set(value: string) {
                valueSetterCalls.push({ tag, value });
            },
        });
        return proto;
    };

    let disposer: (() => void) | undefined;
    const ctx = {
        effect: (factory: () => () => void) => {
            disposer = factory();
        },
    };

    let loaded:
        | { factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void } }
        | undefined;
    const windowStub = {
        __ModuleLoader__: {
            load: (definition: {
                factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void };
            }) => {
                loaded = definition;
            },
        },
        HTMLTextAreaElement: { prototype: defineValueProto('TEXTAREA') },
        HTMLInputElement: { prototype: defineValueProto('INPUT') },
    };

    const fetchStub = (url: string, init?: { method?: string; body?: unknown }) => {
        fetchCalls.push({ url, init });
        if (init?.method === 'POST') {
            const outcome = upload(postCount++);
            const ok = outcome.status >= 200 && outcome.status < 300;
            return Promise.resolve({
                ok,
                status: outcome.status,
                json: () =>
                    Promise.resolve(
                        ok ? { path: outcome.path } : { error: `gone (${outcome.status})` },
                    ),
            });
        }
        const label = decodeURIComponent(url.split('model=')[1] ?? '');
        const verdict = policy(label);
        return Promise.resolve({
            ok: verdict.status >= 200 && verdict.status < 300,
            status: verdict.status,
            json: () => Promise.resolve({ takeover: verdict.takeover === true }),
        });
    };

    // The script only reaches for window, document, fetch, and Event; handing
    // them in as parameters keeps the stubbing exact and the file untouched.
    const run = new Function('window', 'document', 'fetch', 'Event', SOURCE);
    run(windowStub, documentStub, fetchStub, class {});
    if (!loaded) throw new Error('client.js never called __ModuleLoader__.load');
    loaded.factory(() => ({})).apply(ctx);

    return {
        dispatchPaste: (files, target = 'composer') => {
            const flags = { prevented: false, stopped: false };
            const eventTarget =
                target === 'child' ? child : target === 'unwritable' ? unwritable : composer;
            const event = {
                clipboardData: {
                    items: files.map((file) => ({
                        kind: 'file',
                        getAsFile: () => ({
                            type: file.type,
                            arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
                        }),
                    })),
                },
                preventDefault: () => {
                    flags.prevented = true;
                },
                stopImmediatePropagation: () => {
                    flags.stopped = true;
                },
                target: eventTarget,
            };
            for (const fn of handlers.get('paste') ?? []) fn(event);
            return flags;
        },
        focusComposer: () => {
            for (const fn of handlers.get('focusin') ?? []) fn({});
        },
        settle: async () => {
            // Drain the promise chains the client starts (policy fetch,
            // upload, insert) without real timers.
            for (let i = 0; i < 10; i++) {
                await Promise.resolve();
            }
        },
        fetchCalls,
        insertedText: () => inserted,
        execCommandCalls,
        valueSetterCalls,
        composerFocused: () => composerWasFocused,
        otherFocused: () => otherWasFocused,
        listeners: () => {
            const counts: Record<string, number> = {};
            for (const [type, set] of handlers) counts[type] = set.size;
            return counts;
        },
        dispose: () => disposer?.(),
        setModelLabel: (label) => {
            modelLabel = label;
        },
        setActiveElement: (which) => {
            documentStub.activeElement =
                which === 'other' ? other : which === 'unwritable' ? unwritable : composer;
        },
    };
}

const IMAGE = [{ type: 'image/png' }];

describe('dsh paste-to-path browser half', () => {
    it('takes a paste over only after the host confirms a text-only model', async () => {
        const harness = loadClient({
            policy: (label) => ({ status: 200, takeover: label.includes('DeepSeek') }),
        });
        harness.setModelLabel('DeepSeek-V4-Flash');

        // First paste: no cached verdict yet — stays native, kicks the fetch.
        const first = harness.dispatchPaste(IMAGE);
        expect(first.prevented).toBe(false);
        await harness.settle();

        // Second paste: verdict cached true — taken over, uploaded, inserted.
        const second = harness.dispatchPaste(IMAGE);
        expect(second.prevented).toBe(true);
        expect(second.stopped).toBe(true);
        await harness.settle();
        expect(harness.insertedText()).toContain('/tmp/modlens-test/paste.png');
        const posts = harness.fetchCalls.filter((call) => call.init?.method === 'POST');
        expect(posts).toHaveLength(1);
    });

    it('never takes over when the host says the model reads images itself', async () => {
        const harness = loadClient({ policy: () => ({ status: 200, takeover: false }) });
        harness.setModelLabel('Qwen2.5-VL');
        harness.focusComposer();
        await harness.settle();
        const paste = harness.dispatchPaste(IMAGE);
        expect(paste.prevented).toBe(false);
        await harness.settle();
        expect(harness.insertedText()).toBe('');
        expect(harness.fetchCalls.filter((call) => call.init?.method === 'POST')).toHaveLength(0);
    });

    it('stands down entirely when the route is off (404): no takeover, no more requests', async () => {
        const harness = loadClient({ policy: () => ({ status: 404 }) });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const before = harness.fetchCalls.length;
        const paste = harness.dispatchPaste(IMAGE);
        expect(paste.prevented).toBe(false);
        await harness.settle();
        // The 404 marked the route unavailable: later pastes neither take
        // over nor keep polling the dead endpoint.
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.length).toBe(before);
        expect(harness.insertedText()).toBe('');
    });

    it('stands down entirely when the route refuses this origin (403)', async () => {
        // A 403 is the host saying this page's origin is not welcome (a
        // non-loopback Host, or a cross-site page): permanent for this page,
        // so it stands the client down exactly like a 404.
        const harness = loadClient({ policy: () => ({ status: 403 }) });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const before = harness.fetchCalls.length;
        const paste = harness.dispatchPaste(IMAGE);
        expect(paste.prevented).toBe(false);
        await harness.settle();
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.length).toBe(before);
        expect(harness.insertedText()).toBe('');
    });

    it('pastes inside the failure round-trip window are the bounded loss', async () => {
        // Two pastes fired before the 404 settles are both taken (the
        // documented window: one local round-trip); once the failure lands,
        // the client stands down and later pastes go native with no requests.
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            postStatus: 404,
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const first = harness.dispatchPaste(IMAGE);
        const second = harness.dispatchPaste(IMAGE);
        expect(first.prevented).toBe(true);
        expect(second.prevented).toBe(true);
        await harness.settle();
        const before = harness.fetchCalls.length;
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.length).toBe(before);
    });

    it('a POST 404 after a confirmed verdict stands the client down for good', async () => {
        // The route can vanish between the policy GET and the paste (plugin
        // disposed mid-session). That race costs at most the one in-flight
        // paste; afterwards every verdict is forgotten and pastes go native.
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            postStatus: 404,
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const swallowed = harness.dispatchPaste(IMAGE);
        expect(swallowed.prevented).toBe(true);
        await harness.settle();
        expect(harness.insertedText()).toBe('');
        const before = harness.fetchCalls.length;
        const next = harness.dispatchPaste(IMAGE);
        expect(next.prevented).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.length).toBe(before);
    });

    it('a POST 403 after a confirmed verdict stands the client down for good', async () => {
        // A verdict cached a moment ago is no promise the upload lands: a
        // gateway or reverse proxy in front of the route can start refusing,
        // or the page's origin can be judged foreign between the two calls.
        // Like a 404, that costs the one in-flight paste and nothing after it.
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            postStatus: 403,
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const swallowed = harness.dispatchPaste(IMAGE);
        expect(swallowed.prevented).toBe(true);
        await harness.settle();
        expect(harness.insertedText()).toBe('');
        const before = harness.fetchCalls.length;
        const next = harness.dispatchPaste(IMAGE);
        expect(next.prevented).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.length).toBe(before);
    });

    it('one failed upload in a multi-image paste keeps the others (#111)', async () => {
        // The paste is already taken (preventDefault ran), so dropping the
        // images that did land would lose them for good. Only the failed one
        // goes missing, and an ordinary failure leaves the client standing.
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            upload: (index) =>
                index === 1
                    ? { status: 413 }
                    : { status: 200, path: `/tmp/modlens-test/paste-${index}.png` },
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const errors: string[] = [];
        const spy = vi.spyOn(console, 'error').mockImplementation((value?: unknown) => {
            errors.push(String(value));
        });
        try {
            expect(harness.dispatchPaste([...IMAGE, ...IMAGE, ...IMAGE]).prevented).toBe(true);
            await harness.settle();
        } finally {
            spy.mockRestore();
        }
        expect(harness.insertedText()).toBe(
            '/tmp/modlens-test/paste-0.png /tmp/modlens-test/paste-2.png ',
        );
        expect(errors.join('\n')).toContain('gone (413)');
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(true);
    });

    it('a 404 inside a multi-image paste still keeps the uploads that landed and stands down', async () => {
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            upload: (index) =>
                index === 0 ? { status: 200, path: '/tmp/modlens-test/kept.png' } : { status: 404 },
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(harness.dispatchPaste([...IMAGE, ...IMAGE]).prevented).toBe(true);
            await harness.settle();
        } finally {
            spy.mockRestore();
        }
        expect(harness.insertedText()).toBe('/tmp/modlens-test/kept.png ');
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
    });

    it('a verdict past its hard age bound is unknown again, not reused', async () => {
        vi.useFakeTimers();
        try {
            const harness = loadClient({ policy: () => ({ status: 200, takeover: true }) });
            harness.setModelLabel('DeepSeek-V4-Flash');
            harness.focusComposer();
            await harness.settle();
            // Fresh verdict: the takeover works.
            expect(harness.dispatchPaste(IMAGE).prevented).toBe(true);
            await harness.settle();
            // 61s later the cached true is stale: the model behind this label
            // may have changed, so the paste stays native until reconfirmed.
            vi.advanceTimersByTime(61_000);
            expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a host verdict flip reaches the client within one round-trip', async () => {
        // Every focus and paste re-asks the host, so when the model behind an
        // unchanged label turns image-capable (a same-named route mounting),
        // at most the one paste racing the refresh is taken; the next goes
        // native.
        let takeover = true;
        const harness = loadClient({ policy: () => ({ status: 200, takeover }) });
        harness.setModelLabel('Shared Model');
        harness.focusComposer();
        await harness.settle();
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(true);
        await harness.settle();
        takeover = false;
        // This paste still rides the cached true (the documented round-trip
        // window) and triggers the refresh that flips it.
        harness.dispatchPaste(IMAGE);
        await harness.settle();
        expect(harness.dispatchPaste(IMAGE).prevented).toBe(false);
    });

    it('ignores pastes with no image files', async () => {
        const harness = loadClient({ policy: () => ({ status: 200, takeover: true }) });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        const paste = harness.dispatchPaste([{ type: 'text/plain' }]);
        expect(paste.prevented).toBe(false);
    });

    it('the cordis effect removes both listeners on disposal', () => {
        const harness = loadClient({});
        expect(harness.listeners().paste).toBe(1);
        expect(harness.listeners().focusin).toBe(1);
        harness.dispose();
        expect(harness.listeners().paste).toBe(0);
        expect(harness.listeners().focusin).toBe(0);
    });
});

describe('dsh paste-to-path Lexical composer (#100)', () => {
    async function takeoverHarness(
        options: Parameters<typeof loadClient>[0] = {},
    ): Promise<Harness> {
        const harness = loadClient({
            policy: () => ({ status: 200, takeover: true }),
            ...options,
        });
        harness.setModelLabel('DeepSeek-V4-Flash');
        harness.focusComposer();
        await harness.settle();
        return harness;
    }

    it('inserts the upload path into a contenteditable composer via execCommand', async () => {
        const harness = await takeoverHarness({ composer: 'contenteditable' });
        const paste = harness.dispatchPaste(IMAGE, 'child');
        expect(paste.prevented).toBe(true);
        expect(paste.stopped).toBe(true);
        await harness.settle();
        expect(harness.execCommandCalls).toEqual([
            ['insertText', false, '/tmp/modlens-test/paste.png '],
        ]);
        expect(harness.insertedText()).toBe('/tmp/modlens-test/paste.png ');
    });

    it('logs the path when execCommand cannot insert into a contenteditable composer', async () => {
        const errors: string[] = [];
        const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(' '));
        });
        try {
            const harness = await takeoverHarness({
                composer: 'contenteditable',
                execCommand: false,
            });
            const paste = harness.dispatchPaste(IMAGE);
            expect(paste.prevented).toBe(true);
            await harness.settle();
            expect(harness.valueSetterCalls).toEqual([]);
            expect(harness.insertedText()).toBe('');
            const logged = errors.join('\n');
            expect(logged).toMatch(/\[modlens\] paste-to-path:/);
            expect(logged).toContain('/tmp/modlens-test/paste.png');
        } finally {
            spy.mockRestore();
        }
    });

    it('leaves native paste alone when nothing writable is focused', async () => {
        const harness = await takeoverHarness();
        harness.setActiveElement('unwritable');
        const paste = harness.dispatchPaste(IMAGE, 'unwritable');
        expect(paste.prevented).toBe(false);
        expect(paste.stopped).toBe(false);
        await harness.settle();
        expect(harness.fetchCalls.filter((call) => call.init?.method === 'POST')).toHaveLength(0);
        expect(harness.execCommandCalls).toEqual([]);
        expect(harness.insertedText()).toBe('');
    });

    it('writes back to the paste-time composer after focus moves during upload', async () => {
        const harness = await takeoverHarness({ composer: 'contenteditable' });
        const paste = harness.dispatchPaste(IMAGE);
        expect(paste.prevented).toBe(true);
        harness.setActiveElement('other');
        await harness.settle();
        expect(harness.composerFocused()).toBe(true);
        expect(harness.otherFocused()).toBe(false);
        expect(harness.execCommandCalls).toEqual([
            ['insertText', false, '/tmp/modlens-test/paste.png '],
        ]);
    });
});

describe('settings card (#39)', () => {
    // The card half, loaded the same way the paste half is: the script with
    // browser globals handed in. What matters here is that it never mounts
    // where its route is off, and that pending grants survive an engine
    // switch, both found by review rather than by the browser.
    const SOURCE_TEXT = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    it('explains comma-separated key rotation in English and Chinese', () => {
        expect(SOURCE_TEXT).toContain(
            'Separate multiple keys with commas. ModLens rotates to the next key after authentication, rate-limit, or quota failures.',
        );
        expect(SOURCE_TEXT).toContain(
            '多个密钥用英文逗号分隔。鉴权、限流或配额失败时会自动轮换到下一个密钥。',
        );
    });

    function loadCard(configStatus: number) {
        const slotRegistrations: string[] = [];
        const slotSpecs: Array<Record<string, unknown>> = [];
        const injected: string[][] = [];
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      apply: (ctx: unknown) => void;
                      __card: {
                          nextDraft: (s: unknown, p: string, r?: unknown) => unknown;
                          savePayload: (s: unknown, d: unknown) => Record<string, unknown>;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: 'en' },
        };
        const configFetches: string[] = [];
        const fetchStub = (url: string) => {
            if (url.startsWith('/modlens/config')) configFetches.push(url);
            return Promise.resolve({
                ok: configStatus >= 200 && configStatus < 300,
                status: url.startsWith('/modlens/config') ? configStatus : 200,
                json: () => Promise.resolve({}),
            });
        };
        const run = new Function('window', 'document', 'fetch', 'Event', 'navigator', SOURCE_TEXT);
        run(windowStub, documentStub, fetchStub, class {}, { language: 'en' });
        if (!loaded) throw new Error('client.js never called __ModuleLoader__.load');
        const exports = loaded.factory(() => ({
            createElement: () => null,
            useState: (initial: unknown) => [initial, () => {}],
            useEffect: () => {},
            useCallback: (fn: unknown) => fn,
            useRef: (initial: unknown) => ({ current: initial }),
        }));
        exports.apply({
            effect: () => {},
            inject: (deps: string[], fn: (scope: unknown) => void) => {
                injected.push(deps);
                if (deps.includes('slots')) {
                    fn({
                        slots: {
                            inject: (_name: string, gen: () => Generator) => {
                                for (const _entry of gen()) {
                                    // consuming the generator performs the registration
                                }
                            },
                            register: (spec: { name: string }) => {
                                slotRegistrations.push(spec.name);
                                slotSpecs.push(spec as unknown as Record<string, unknown>);
                                return spec;
                            },
                        },
                    });
                }
            },
        });
        return { slotRegistrations, slotSpecs, injected, configFetches, card: exports.__card };
    }

    it('does not mount where its route is off, instead of rendering an error', async () => {
        // settingsCard: false removes the host route. A card that mounted
        // anyway would show a failure where the user asked for nothing.
        const off = loadCard(404);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(off.slotRegistrations).toEqual([]);
    });

    it('does not mount where the route refuses this origin (403)', async () => {
        // The route is fenced to same-origin loopback. A 403 says this page
        // will never be served, so the card stays away rather than mounting
        // an error, and nothing keeps knocking.
        const off = loadCard(403);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(off.slotRegistrations).toEqual([]);
        expect(off.configFetches).toHaveLength(1);
    });

    it('mounts when the route answers', async () => {
        const on = loadCard(200);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(on.slotRegistrations).toEqual(['settings.plugin.item', 'plugins.bundle.config']);
    });

    it('asks for the locale service on its own inject, not beside slots', async () => {
        // ctx.inject waits for every service it names. Naming locale in the
        // slots inject would mean no card at all on a host that ships no
        // locale service, which is the opposite of an optional dependency.
        const on = loadCard(200);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(on.injected).toContainEqual(['locale']);
        expect(on.injected).toContainEqual(['slots']);
        // And the card mounted anyway, with that inject's callback never run.
        expect(on.slotRegistrations).toEqual(['settings.plugin.item', 'plugins.bundle.config']);
    });

    it('registers under the key rc.7 dispatches by and the id rc.6 lists by (#61, #65)', async () => {
        // rc.7 made settings.plugin.item a keyed slot: register throws without
        // options.key, and the card renders only when the key matches a
        // settings namespace the host serves. The host half registers that
        // namespace as 'modlens' (see dshPlugin.test.ts), so the two literals
        // must stay equal. rc.6's list slot required options.id instead, and
        // one client.js serves both, so both ride along.
        const on = loadCard(200);
        await new Promise((resolve) => setTimeout(resolve, 10));

        const spec = on.slotSpecs.find((entry) => entry.name === 'settings.plugin.item');
        expect(spec?.key).toBe('modlens');
        expect(spec?.id).toBe('modlens');
    });

    it('registers on the 0.1.7 Plugins page under the package name (#113)', async () => {
        // dsh 0.1.7 moved plugin configuration out of Settings and onto the
        // Plugins page, whose bundle page renders plugins.bundle.config keyed
        // by the bundle's package name. The key must be the published name,
        // or the page never finds the card.
        const pkg = JSON.parse(
            fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'),
        ) as { name: string };
        const on = loadCard(200);
        await new Promise((resolve) => setTimeout(resolve, 10));

        const spec = on.slotSpecs.find((entry) => entry.name === 'plugins.bundle.config');
        expect(spec?.key).toBe(pkg.name);
        // The Settings card rides along for hosts before 0.1.7.
        expect(on.slotSpecs.map((entry) => entry.name)).toContain('settings.plugin.item');
    });

    it('sends only what the save is about', async () => {
        // A reuse-only save that carried the engine fields wrote the values
        // the card loaded back over whatever the file holds now, and one that
        // carried the provider pinned an engine nobody chose.
        const { card } = loadCard(200);
        const summary = {
            provider: 'openai',
            engines: { openai: { baseUrl: 'https://a', model: 'a', hasKey: true } },
            reuse: { claude: true, codex: false, opencode: false, pi: false, grok: false },
        };
        const untouched = card.nextDraft(summary, 'openai') as Record<string, unknown> & {
            reuse: Record<string, boolean>;
        };

        // Only a grant moved: no provider, no engine, no engine fields.
        const grantOnly = card.savePayload(summary, {
            ...untouched,
            reuse: { ...untouched.reuse, pi: true },
        });
        expect(grantOnly).toEqual({ reuse: { pi: true } });

        // An edited field brings the engine with it.
        const edited = card.savePayload(summary, { ...untouched, model: 'b' });
        expect(edited).toEqual({ reuse: {}, engine: 'openai', model: 'b' });

        // Moving the select sends the pin, and unpinning sends the empty.
        const repinned = card.savePayload(summary, {
            ...(card.nextDraft(summary, '') as Record<string, unknown>),
        });
        expect(repinned.provider).toBe('');
        expect(repinned.engine).toBeUndefined();
    });

    it('keeps pending reuse grants when the engine changes', async () => {
        // The grants answer "may a read borrow this harness", which has
        // nothing to do with which engine reads the image; dropping them on
        // an engine switch silently discarded the user's answers.
        const { card } = loadCard(200);
        const summary = {
            provider: 'openai',
            engines: {
                openai: { baseUrl: 'https://a', model: 'a', hasKey: true },
                'gemini-api': { baseUrl: '', model: 'g', hasKey: false },
            },
            reuse: { claude: true, codex: false },
        };
        const pending = { claude: true, codex: true };
        const next = card.nextDraft(summary, 'gemini-api', pending) as {
            provider: string;
            model: string;
            baseUrl: string;
            apiKey: string;
            reuse: Record<string, boolean>;
        };
        expect(next.provider).toBe('gemini-api');
        expect(next.model).toBe('g');
        expect(next.baseUrl).toBe('');
        expect(next.apiKey).toBe('');
        expect(next.reuse).toEqual(pending);
        // Without a pending set it falls back to what is stored.
        expect(
            (card.nextDraft(summary, 'openai') as { reuse: Record<string, boolean> }).reuse,
        ).toEqual(summary.reuse);
    });

    it('builds a proxy draft from the mode without receiving the stored URL (#97)', async () => {
        const { card } = loadCard(200);
        const summary = {
            provider: 'openai',
            engines: {
                openai: {
                    baseUrl: 'https://gateway.example/v1',
                    model: 'm',
                    hasKey: true,
                    proxyMode: 'custom',
                },
            },
            reuse: {},
        };
        const draft = card.nextDraft(summary, 'openai') as Record<string, unknown>;
        expect(draft.proxyMode).toBe('custom');
        expect(draft.proxy).toBe('');
        expect(JSON.stringify(draft)).not.toContain('proxy.example');
    });

    it('sends proxy routing only when its mode or custom URL changes (#97)', async () => {
        const { card } = loadCard(200);
        const summary = {
            provider: 'openai',
            engines: {
                openai: {
                    baseUrl: 'https://gateway.example/v1',
                    model: 'm',
                    hasKey: true,
                    proxyMode: 'inherit',
                },
            },
            reuse: {},
        };
        const draft = card.nextDraft(summary, 'openai') as Record<string, unknown>;

        expect(card.savePayload(summary, draft)).toEqual({ reuse: {} });
        expect(card.savePayload(summary, { ...draft, proxyMode: 'direct' })).toEqual({
            reuse: {},
            engine: 'openai',
            proxyMode: 'direct',
            proxy: '',
        });
        expect(
            card.savePayload(summary, {
                ...draft,
                proxyMode: 'custom',
                proxy: 'http://127.0.0.1:7890',
            }),
        ).toEqual({
            reuse: {},
            engine: 'openai',
            proxyMode: 'custom',
            proxy: 'http://127.0.0.1:7890',
        });
        expect(
            card.savePayload(summary, {
                ...draft,
                proxyMode: 'direct',
                proxy: 'http://proxy-user:proxy-pass@127.0.0.1:7890',
            }),
        ).toEqual({
            reuse: {},
            engine: 'openai',
            proxyMode: 'direct',
            proxy: '',
        });
    });
});

describe('the API key field is masked without being a password field (#56)', () => {
    // Safari's iCloud Keychain offers to enable autofill for any site with a
    // password input, then pops its bubble on every focus, for a field that
    // is always empty here: the key lives in the config file and the host
    // sends only whether one is stored. autocomplete cannot turn that off,
    // because WebKit ignores it on password fields on purpose.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    function secretProps(css: unknown): Record<string, unknown> {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: { secretFieldProps: () => Record<string, unknown> };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: 'en' },
        };
        new Function('window', 'document', 'CSS', 'fetch', SOURCE)(
            windowStub,
            documentStub,
            css,
            () => Promise.resolve(),
        );
        const card = (loaded as NonNullable<typeof loaded>).factory(() => ({})).__card;
        return card.secretFieldProps();
    }

    it('masks with text-security where the browser supports it', () => {
        const props = secretProps({ supports: (name: string) => name === '-webkit-text-security' });
        expect(props.type).toBe('text');
        expect((props.style as Record<string, unknown>).WebkitTextSecurity).toBe('disc');
        expect(props.autoComplete).toBe('off');
    });

    it('falls back to a password field rather than showing the key', () => {
        // The nuisance is worth more than the alternative, which is somebody's
        // API key in clear text while they type it.
        expect(secretProps({ supports: () => false }).type).toBe('password');
        expect(secretProps(undefined).type).toBe('password');
    });
});

describe('the card as a Plugins page body (#113)', () => {
    // On the 0.1.7 Plugins page the host draws the title and the crumb and
    // hands the entry view: 'page'. A collapsed card with its own header
    // there would be a second title and a click standing between the user
    // and the form they opened the page for.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    function render(props: Record<string, unknown>, opened = false) {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: {
                          ConfigCard: (react: unknown, ui: unknown) => (p?: unknown) => unknown;
                      };
                  };
              }
            | undefined;
        const fetched: string[] = [];
        new Function('window', 'document', 'fetch', SOURCE)(
            {
                __ModuleLoader__: {
                    load: (definition: typeof loaded) => {
                        loaded = definition;
                    },
                },
            },
            {
                addEventListener: () => {},
                removeEventListener: () => {},
                querySelectorAll: () => [],
                documentElement: { lang: 'en' },
            },
            (url: string) => {
                fetched.push(url);
                return new Promise(() => {});
            },
        );
        const built: Array<{ type: unknown; props: Record<string, unknown>; kids: unknown[] }> = [];
        const react = {
            createElement: (type: unknown, p: Record<string, unknown>, ...kids: unknown[]) => {
                built.push({ type, props: p ?? {}, kids });
                return { type, props: p, kids };
            },
            // Every state at its initial value: collapsed, nothing loaded.
            // `opened` flips the first one, the card's open state, so the
            // Settings card can be read expanded.
            useState: (initial: unknown) => {
                const value = opened && useStateCalls === 0 ? true : initial;
                useStateCalls += 1;
                return [value, () => {}];
            },
            useEffect: (fn: () => void) => fn(),
            useCallback: (fn: unknown) => fn,
            useRef: (initial: unknown) => ({ current: initial }),
        };
        let useStateCalls = 0;
        const Card = (loaded as NonNullable<typeof loaded>)
            .factory(() => ({}))
            .__card.ConfigCard(react, { Input: () => null });
        Card(props);
        return { built, fetched };
    }

    const APP_LINK =
        'https://modelgo.ai/?utm_source=modlens&utm_medium=sponsorship&utm_content=app&campaign_id=modlens&ad_group_id=app';

    const sponsorLinks = (built: Array<{ type: unknown; props: Record<string, unknown> }>) =>
        built.filter((node) => node.type === 'a' && String(node.props.rel).includes('sponsored'));

    it('keeps the collapsible header in Settings', () => {
        const { built, fetched } = render({});
        expect(built.some((node) => 'aria-expanded' in node.props)).toBe(true);
        expect(fetched).toEqual([]);
    });

    it('opens straight to the form, without a header of its own, on the page', () => {
        const { built, fetched } = render({ view: 'page' });
        expect(built.some((node) => 'aria-expanded' in node.props)).toBe(false);
        expect(fetched).toContain('/modlens/config');
    });

    it('shows the sponsor banner with the in-app link, not the README one', () => {
        const { built } = render({ view: 'page' });
        const links = sponsorLinks(built);
        expect(links).toHaveLength(1);
        expect(links[0].props.href).toBe(APP_LINK);
        expect(links[0].props.target).toBe('_blank');
        // The image path is the one the host route serves (dsh/index.js).
        expect(
            built.some((node) => node.type === 'img' && node.props.src === '/modlens/sponsor.jpg'),
        ).toBe(true);
    });

    it('shows the sponsor banner in an expanded Settings card', () => {
        const { built } = render({}, true);
        expect(built.some((node) => 'aria-expanded' in node.props)).toBe(true);
        expect(sponsorLinks(built).map((node) => node.props.href)).toEqual([APP_LINK]);
    });

    it('says in words that the banner is a sponsorship', () => {
        const { built } = render({ view: 'page' });
        expect(built.some((node) => node.kids.includes('ModLens is sponsored by ModelGo'))).toBe(
            true,
        );
    });

    it('keeps the sponsor banner out of a collapsed Settings card', () => {
        const { built } = render({});
        expect(sponsorLinks(built)).toEqual([]);
    });
});

describe('the rendered API key field, not just the helper (#56)', () => {
    // The previous version of these tests only exercised the props helper.
    // An independent review mutated the call site to ask for a plain text
    // field, and every test stayed green while the key rendered in clear
    // text. What has to be pinned is the field the card actually builds.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    /** Every element the card built, flattened, with its props. */
    function renderCard(css: unknown): Array<{ type: unknown; props: Record<string, unknown> }> {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: {
                          ConfigCard: (react: unknown, ui: unknown) => (props: unknown) => unknown;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: 'en' },
        };
        new Function('window', 'document', 'CSS', 'fetch', SOURCE)(
            windowStub,
            documentStub,
            css,
            () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
        );

        const built: Array<{ type: unknown; props: Record<string, unknown> }> = [];
        // A state stub that hands back what the card needs to reach the
        // engine fields: expanded, with a summary and a draft naming openai.
        const summary = {
            provider: 'openai',
            engines: { openai: { baseUrl: '', model: '', hasKey: true, source: 'file' } },
            keyless: [],
            reuse: {},
        };
        const draft = { provider: 'openai', apiKey: '', baseUrl: '', model: '', reuse: {} };
        const states = [true, summary, draft, ''];
        let index = 0;
        const react = {
            createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
                built.push({ type, props: props ?? {} });
                return { type, props, kids };
            },
            useState: () => [states[index++ % states.length], () => {}],
            useEffect: () => {},
            useCallback: (fn: unknown) => fn,
            useRef: (initial: unknown) => ({ current: initial }),
        };
        const Input = function Input() {
            return null;
        };
        const Card = (loaded as NonNullable<typeof loaded>)
            .factory(() => ({}))
            .__card.ConfigCard(react, { Input });
        Card({});
        return built.filter((node) => node.type === Input);
    }

    function apiKeyField(css: unknown): Record<string, unknown> | undefined {
        // The key field is the one whose placeholder is the stored-key hint.
        return renderCard(css).find((node) =>
            String(node.props.placeholder ?? '').match(/留空|leave empty/),
        )?.props;
    }

    it('renders masked rather than as a password field', () => {
        const props = apiKeyField({ supports: () => true });
        expect(props).toBeDefined();
        expect(props?.type).toBe('text');
        expect((props?.style as Record<string, unknown> | undefined)?.WebkitTextSecurity).toBe(
            'disc',
        );
    });

    it('renders a password field where masking is unavailable', () => {
        expect(apiKeyField({ supports: () => false })?.type).toBe('password');
    });

    it('never renders the key field as a plain visible input', () => {
        for (const css of [{ supports: () => true }, { supports: () => false }, undefined]) {
            const props = apiKeyField(css);
            const masked =
                props?.type === 'password' ||
                (props?.style as Record<string, unknown> | undefined)?.WebkitTextSecurity ===
                    'disc';
            expect(masked).toBe(true);
        }
    });
});

describe('a failed load or save speaks the reader’s language', () => {
    // The footer note lands in a role="status" region, so it is read aloud.
    // The two failure paths used to hard-code English fallbacks, which put
    // "load failed" under a Chinese card. What the server said still travels
    // untranslated: that is the diagnosis, not the card's copy.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    interface Node {
        type: unknown;
        props: Record<string, unknown>;
        kids: unknown[];
    }

    /** Render the card once, with the given states and a failing route. */
    function render(options: { lang: string; states: unknown[]; detail?: string }): {
        notes: string[];
        nodes: Node[];
    } {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: {
                          ConfigCard: (react: unknown, ui: unknown) => (props: unknown) => unknown;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: options.lang },
        };
        // Every /modlens/config request fails; the body carries a server
        // detail only where the test asked for one.
        const fetchStub = () =>
            Promise.resolve({
                ok: false,
                status: 500,
                json: () => Promise.resolve(options.detail ? { error: options.detail } : {}),
            });
        new Function('window', 'document', 'CSS', 'fetch', 'navigator', SOURCE)(
            windowStub,
            documentStub,
            undefined,
            fetchStub,
            { language: options.lang },
        );

        // The note is the fourth useState in the card, after open, summary
        // and draft; only its setter is worth recording.
        const notes: string[] = [];
        const nodes: Node[] = [];
        let index = 0;
        const react = {
            createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
                const node = { type, props: props ?? {}, kids };
                nodes.push(node);
                return node;
            },
            useState: () => {
                const slot = index++;
                return [
                    options.states[slot],
                    (value: unknown) => {
                        if (slot === 3) notes.push(String(value));
                    },
                ];
            },
            useEffect: (fn: () => void) => {
                fn();
            },
            useCallback: (fn: unknown) => fn,
            useRef: (initial: unknown) => ({ current: initial }),
        };
        const Input = function Input() {
            return null;
        };
        const Card = (loaded as NonNullable<typeof loaded>)
            .factory(() => ({}))
            .__card.ConfigCard(react, { Input });
        Card({});
        return { notes, nodes };
    }

    /** A drained microtask queue: the card's fetch chains are promise-only. */
    async function settle(): Promise<void> {
        for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    // Expanded with nothing loaded yet: the effect fires the load, which fails.
    const loadStates = (): unknown[] => [true, null, null, ''];

    // Expanded with a summary whose draft was edited, so save is enabled.
    const saveStates = (): unknown[] => [
        true,
        {
            provider: 'openai',
            engines: { openai: { baseUrl: 'https://a', model: 'a', hasKey: true } },
            keyless: [],
            reuse: {},
        },
        { provider: 'openai', apiKey: '', baseUrl: 'https://a', model: 'b', reuse: {} },
        '',
    ];

    function clickSave(nodes: Node[], label: string): void {
        const button = nodes.find((node) => node.type === 'button' && node.kids.includes(label));
        if (!button) throw new Error(`no save button labelled ${label}`);
        (button.props.onClick as () => void)();
    }

    it('falls back to a localized line when the server said nothing', async () => {
        const zh = render({ lang: 'zh-CN', states: loadStates() });
        await settle();
        expect(zh.notes).toEqual(['加载失败']);

        const en = render({ lang: 'en', states: loadStates() });
        await settle();
        expect(en.notes).toEqual(['load failed']);
    });

    it('says so in the reader’s language when a save fails', async () => {
        const zh = render({ lang: 'zh-CN', states: saveStates() });
        clickSave(zh.nodes, '保存');
        await settle();
        expect(zh.notes).toEqual(['保存中…', '保存失败']);

        const en = render({ lang: 'en', states: saveStates() });
        clickSave(en.nodes, 'Save');
        await settle();
        expect(en.notes).toEqual(['saving...', 'save failed']);
    });

    it('shows what the server said rather than translating it', async () => {
        // 'unknown engine: x' and path errors are the diagnosis. Mapping them
        // to error codes would buy a translation table for a dozen strings.
        const zh = render({ lang: 'zh-CN', states: loadStates(), detail: 'unknown engine: x' });
        await settle();
        expect(zh.notes).toEqual(['unknown engine: x']);
    });
});

describe('the card follows dsh’s own interface language', () => {
    // dsh 0.1.0-rc.7 ships `<html lang="zh-CN">` frozen into the built
    // index.html and never rewrites it, so a user whose dsh is set to English
    // still got a Chinese card. The locale service knows the real answer, so
    // it is asked first and the page language is only the fallback.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    /** A stand-in for dsh's LocaleRuntime, read side plus a switch. */
    class FakeLocale {
        private snapshot: { active: string; locales: unknown[]; revision: number };
        private readonly listeners = new Set<() => void>();
        public subscribeCalls = 0;

        constructor(active: string) {
            this.snapshot = { active, locales: [], revision: 1 };
        }

        getSnapshot(): { active: string; locales: unknown[]; revision: number } {
            return this.snapshot;
        }

        getLocale(): { active: string; locales: unknown[]; revision: number } {
            return this.snapshot;
        }

        subscribe(fn: () => void): () => void {
            this.subscribeCalls += 1;
            this.listeners.add(fn);
            return () => this.listeners.delete(fn);
        }

        setLocale(active: string): void {
            this.snapshot = { active, locales: [], revision: this.snapshot.revision + 1 };
            for (const fn of this.listeners) fn();
        }
    }

    interface Mounted {
        /** Every string child the latest render produced. */
        texts: string[];
        /** How many times the card re-rendered after the first. */
        renders: number;
    }

    /**
     * Render the collapsed card once and keep re-rendering it the way React
     * would: whatever useSyncExternalStore subscribed with is the re-render.
     */
    function mount(options: { lang: string; locale?: FakeLocale }): Mounted {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: {
                          ConfigCard: (
                              react: unknown,
                              ui: unknown,
                              localeRef?: unknown,
                          ) => (props: unknown) => unknown;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: options.lang },
        };
        new Function('window', 'document', 'CSS', 'fetch', 'navigator', SOURCE)(
            windowStub,
            documentStub,
            undefined,
            () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
            { language: options.lang },
        );

        const state: Mounted = { texts: [], renders: 0 };
        let subscribed = false;
        const react = {
            createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
                for (const kid of kids) if (typeof kid === 'string') state.texts.push(kid);
                return { type, props: props ?? {}, kids };
            },
            useState: (initial: unknown) => [initial, () => {}],
            useEffect: () => {},
            useCallback: (fn: unknown) => fn,
            useRef: (initial: unknown) => ({ current: initial }),
            useSyncExternalStore: (
                subscribe: (onChange: () => void) => () => void,
                getSnapshot: () => unknown,
            ) => {
                // React subscribes once per mount and re-renders on notice.
                if (!subscribed) {
                    subscribed = true;
                    subscribe(() => {
                        state.renders += 1;
                        state.texts = [];
                        Card({});
                    });
                }
                return getSnapshot();
            },
        };
        const Input = function Input() {
            return null;
        };
        const Card = (loaded as NonNullable<typeof loaded>)
            .factory(() => ({}))
            .__card.ConfigCard(
                react,
                { Input },
                options.locale ? { current: options.locale } : undefined,
            );
        Card({});
        return state;
    }

    const ZH_TITLE = '视觉引擎（ModLens）';
    const EN_TITLE = 'Vision engine (ModLens)';

    it('speaks English where dsh is set to English under a zh-CN page', () => {
        // The reported bug: locale.preference: en, but <html lang="zh-CN">.
        const card = mount({ lang: 'zh-CN', locale: new FakeLocale('en') });
        expect(card.texts).toContain(EN_TITLE);
        expect(card.texts).not.toContain(ZH_TITLE);
    });

    it('speaks Chinese where dsh is set to Chinese under an English page', () => {
        const card = mount({ lang: 'en-US', locale: new FakeLocale('zh') });
        expect(card.texts).toContain(ZH_TITLE);
        expect(card.texts).not.toContain(EN_TITLE);
    });

    it('falls back to the page language where the host serves no locale service', () => {
        // Older dsh and every non-web profile: nothing to ask, so the old
        // chain stands unchanged.
        expect(mount({ lang: 'zh-CN' }).texts).toContain(ZH_TITLE);
        expect(mount({ lang: 'en-US' }).texts).toContain(EN_TITLE);
    });

    it('switches copy when the user switches language mid-session', () => {
        const locale = new FakeLocale('zh');
        const card = mount({ lang: 'zh-CN', locale });
        expect(card.texts).toContain(ZH_TITLE);
        expect(locale.subscribeCalls).toBe(1);

        locale.setLocale('en');
        expect(card.renders).toBe(1);
        expect(card.texts).toContain(EN_TITLE);
        expect(card.texts).not.toContain(ZH_TITLE);
    });
});

describe('settings card progressive discovery (#83)', () => {
    // Expanding used to wait on `doctor --json` before any field appeared.
    // The form is the config GET. The auto-mode section is a later probe.
    const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'client.js'), 'utf-8');

    const CONFIG = {
        provider: 'openai',
        engines: {
            openai: {
                baseUrl: '',
                model: '',
                hasKey: true,
                source: 'file',
                proxyMode: 'inherit',
            },
        },
        keyless: [] as string[],
        reuse: { claude: false, codex: false, opencode: false, pi: false, grok: false },
    };

    const CLAUDE_PROBE = {
        harness: 'claude',
        cliFound: true,
        loggedIn: true,
        cliPath: '/usr/bin/claude',
    };

    interface Node {
        type: unknown;
        props: Record<string, unknown>;
        kids: unknown[];
    }

    interface Progressive {
        texts: () => string[];
        expand: () => void;
        collapse: () => void;
        changeProvider: (provider: string) => void;
        changeProxyMode: (mode: string) => void;
        setCustomProxy: (url: string) => void;
        save: () => void;
        fetchCalls: FetchCall[];
        selectedProvider: () => string;
        selectedProxyMode: () => string;
        buttonDisabled: (label: string) => boolean;
        resolveConfig: (request: number, body: unknown) => void;
        rejectConfig: (request: number, error: Error) => void;
        resolveDiscover: (body: unknown) => void;
        resolveSave: (body: unknown) => void;
        clickButton: (label: string) => void;
        /** A second instance of the same built card, with hooks of its own. */
        twin: (props?: Record<string, unknown>) => { texts: () => string[]; expand: () => void };
    }

    function depsEqual(left?: unknown[], right?: unknown[]): boolean {
        if (left === right) return true;
        if (!left || !right || left.length !== right.length) return false;
        return left.every((item, index) => Object.is(item, right[index]));
    }

    function walk(node: unknown, visit: (el: Node) => void): void {
        if (node == null || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const child of node) walk(child, visit);
            return;
        }
        const el = node as Node;
        visit(el);
        walk(el.kids, visit);
    }

    function textsOf(root: unknown): string[] {
        const texts: string[] = [];
        const take = (node: unknown): void => {
            if (node == null || node === false) return;
            if (typeof node === 'string') {
                texts.push(node);
                return;
            }
            if (typeof node === 'number') {
                texts.push(String(node));
                return;
            }
            if (Array.isArray(node)) {
                for (const child of node) take(child);
                return;
            }
            if (typeof node === 'object' && node !== null && 'kids' in node) {
                take((node as Node).kids);
            }
        };
        take(root);
        return texts;
    }

    function findToggle(root: unknown): Node | undefined {
        let found: Node | undefined;
        walk(root, (el) => {
            if (found) return;
            if (el.type === 'button' && el.props && 'aria-expanded' in el.props) found = el;
        });
        return found;
    }

    async function flush(): Promise<void> {
        for (let i = 0; i < 20; i++) await Promise.resolve();
    }

    function mount(
        options: {
            deferConfig?: boolean;
            deferSave?: boolean;
            props?: Record<string, unknown>;
        } = {},
    ): Progressive {
        let loaded:
            | {
                  factory: (require: (id: string) => unknown) => {
                      __card: {
                          ConfigCard: (react: unknown, ui: unknown) => (props: unknown) => unknown;
                      };
                  };
              }
            | undefined;
        const windowStub = {
            __ModuleLoader__: {
                load: (definition: typeof loaded) => {
                    loaded = definition;
                },
            },
        };
        const documentStub = {
            addEventListener: () => {},
            removeEventListener: () => {},
            querySelectorAll: () => [],
            documentElement: { lang: 'en' },
        };

        const fetchCalls: FetchCall[] = [];
        let resolveDiscover!: (body: unknown) => void;
        const discover = new Promise<unknown>((resolve) => {
            resolveDiscover = resolve;
        });
        let resolveSave!: (body: unknown) => void;
        const save = new Promise<unknown>((resolve) => {
            resolveSave = resolve;
        });
        const configResolvers: Array<(body: unknown) => void> = [];
        const configRejecters: Array<(error: Error) => void> = [];

        const fetchStub = (url: string, init?: { method?: string; body?: unknown }) => {
            fetchCalls.push({ url, init });
            if (init?.method === 'POST') {
                const body = options.deferSave ? save : Promise.resolve({ ...CONFIG });
                return body.then((next) => ({
                    ok: true,
                    json: () => Promise.resolve(next),
                }));
            }
            if (String(url).includes('discover=')) {
                return discover.then((body) => ({
                    ok: true,
                    json: () => Promise.resolve(body),
                }));
            }
            const body = options.deferConfig
                ? new Promise<unknown>((resolve, reject) => {
                      configResolvers.push(resolve);
                      configRejecters.push(reject);
                  })
                : Promise.resolve({ ...CONFIG });
            return body.then((next) => ({
                ok: true,
                json: () => Promise.resolve(next),
            }));
        };

        new Function('window', 'document', 'CSS', 'fetch', 'navigator', SOURCE)(
            windowStub,
            documentStub,
            undefined,
            fetchStub,
            { language: 'en' },
        );

        type Hook = { value: unknown; deps?: unknown[] };
        // One hook list per mounted instance. The react stub is handed to
        // ConfigCard once, as dsh does, so it reads the instance being
        // rendered through `current`.
        interface Instance {
            hooks: Hook[];
            hookIndex: number;
            pendingEffects: Array<{ index: number; fn: () => void; deps?: unknown[] }>;
            root: unknown;
            props?: Record<string, unknown>;
        }
        let current!: Instance;
        let Card: (props?: Record<string, unknown>) => unknown;

        const rerender = (instance: Instance) => {
            const previous = current;
            current = instance;
            instance.hookIndex = 0;
            instance.pendingEffects.length = 0;
            instance.root = Card(instance.props);
            const scheduled = instance.pendingEffects.slice();
            instance.pendingEffects.length = 0;
            for (const effect of scheduled) {
                const prev = instance.hooks[effect.index];
                const changed = !prev || !depsEqual(prev.deps, effect.deps);
                instance.hooks[effect.index] = { value: undefined, deps: effect.deps };
                if (changed) effect.fn();
            }
            current = previous ?? instance;
        };

        const react = {
            createElement: (type: unknown, props: Record<string, unknown>, ...kids: unknown[]) => {
                const node: Node = { type, props: props ?? {}, kids };
                return node;
            },
            useState: (initial: unknown) => {
                const instance = current;
                const index = instance.hookIndex++;
                if (instance.hooks[index] === undefined) instance.hooks[index] = { value: initial };
                const setState = (update: unknown) => {
                    const prev = instance.hooks[index].value;
                    instance.hooks[index].value =
                        typeof update === 'function'
                            ? (update as (p: unknown) => unknown)(prev)
                            : update;
                    rerender(instance);
                };
                return [instance.hooks[index].value, setState];
            },
            useRef: (initial: unknown) => {
                const instance = current;
                const index = instance.hookIndex++;
                if (instance.hooks[index] === undefined) {
                    instance.hooks[index] = { value: { current: initial } };
                }
                return instance.hooks[index].value;
            },
            useCallback: (fn: unknown, deps?: unknown[]) => {
                const instance = current;
                const index = instance.hookIndex++;
                const prev = instance.hooks[index];
                if (prev && depsEqual(prev.deps, deps)) return prev.value;
                instance.hooks[index] = { value: fn, deps };
                return fn;
            },
            useEffect: (fn: () => void, deps?: unknown[]) => {
                const instance = current;
                const index = instance.hookIndex++;
                instance.pendingEffects.push({ index, fn, deps });
            },
        };

        const Input = function Input() {
            return null;
        };
        Card = (loaded as NonNullable<typeof loaded>)
            .factory(() => ({}))
            .__card.ConfigCard(react, {
                Input,
            });
        const newInstance = (props?: Record<string, unknown>): Instance => ({
            hooks: [],
            hookIndex: 0,
            pendingEffects: [],
            root: undefined,
            props: props ?? {},
        });
        const main = newInstance(options.props);
        rerender(main);

        const clickToggle = () => {
            const button = findToggle(main.root);
            if (!button) throw new Error('no expand/collapse button');
            (button.props.onClick as () => void)();
        };
        const find = (predicate: (node: Node) => boolean, message: string): Node => {
            let found: Node | undefined;
            walk(main.root, (node) => {
                if (!found && predicate(node)) found = node;
            });
            if (!found) throw new Error(message);
            return found;
        };

        return {
            texts: () => textsOf(main.root),
            expand: clickToggle,
            collapse: clickToggle,
            changeProvider: (provider: string) => {
                const select = find((node) => node.type === 'select', 'no engine select');
                (select.props.onChange as (event: unknown) => void)({
                    target: { value: provider },
                });
            },
            changeProxyMode: (mode: string) => {
                const select = find(
                    (node) => node.type === 'select' && node.props.name === 'proxyMode',
                    'no proxy mode select',
                );
                (select.props.onChange as (event: unknown) => void)({
                    target: { value: mode },
                });
            },
            setCustomProxy: (url: string) => {
                const input = find(
                    (node) =>
                        node.type === Input &&
                        String(node.props.placeholder ?? '').includes('127.0.0.1'),
                    'no custom proxy input',
                );
                (input.props.onChange as (event: unknown) => void)({ target: { value: url } });
            },
            save: () => {
                const button = find(
                    (node) => node.type === 'button' && textsOf(node.kids).includes('Save'),
                    'no save button',
                );
                (button.props.onClick as () => void)();
            },
            fetchCalls,
            selectedProvider: () => {
                const select = find((node) => node.type === 'select', 'no engine select');
                return String(select.props.value);
            },
            selectedProxyMode: () => {
                const select = find(
                    (node) => node.type === 'select' && node.props.name === 'proxyMode',
                    'no proxy mode select',
                );
                return String(select.props.value);
            },
            buttonDisabled: (label: string) => {
                const button = find(
                    (node) => node.type === 'button' && textsOf(node.kids).includes(label),
                    `no ${label} button`,
                );
                return Boolean(button.props.disabled);
            },
            resolveConfig: (request: number, body: unknown) => {
                const resolve = configResolvers[request];
                if (!resolve) throw new Error(`no config request ${request}`);
                resolve(body);
            },
            rejectConfig: (request: number, error: Error) => {
                const reject = configRejecters[request];
                if (!reject) throw new Error(`no config request ${request}`);
                reject(error);
            },
            resolveDiscover: (body: unknown) => resolveDiscover(body),
            resolveSave: (body: unknown) => resolveSave(body),
            clickButton: (label: string) => {
                const button = find(
                    (node) => node.type === 'button' && textsOf(node.kids).includes(label),
                    `no ${label} button`,
                );
                (button.props.onClick as () => void)();
            },
            twin: (props?: Record<string, unknown>) => {
                const other = newInstance(props);
                rerender(other);
                return {
                    texts: () => textsOf(other.root),
                    expand: () => {
                        const button = findToggle(other.root);
                        if (!button) throw new Error('no expand/collapse button');
                        (button.props.onClick as () => void)();
                    },
                };
            },
        };
    }

    it('keeps each mounted card’s load its own', async () => {
        // One built card is registered into two slots. A load counter shared
        // by every instance let a second card's load void the first card's,
        // which then showed "loading" for good.
        const card = mount({ deferConfig: true });
        card.expand();
        const other = card.twin();
        other.expand();

        card.resolveConfig(0, { ...CONFIG });
        card.resolveConfig(1, { ...CONFIG });
        await flush();

        expect(card.texts()).toContain('Engine');
        expect(other.texts()).toContain('Engine');
    });

    it('offers a retry after a failed load, where there is no header to reopen', async () => {
        // On the 0.1.7 Plugins page the form is open from the start, so the
        // collapse-and-expand that used to retry a failed load does not exist.
        const card = mount({ deferConfig: true, props: { view: 'page' } });
        // Nothing has failed yet, so there is nothing to retry.
        expect(card.texts()).toContain('loading...');
        expect(card.texts()).not.toContain('Retry');
        card.rejectConfig(0, new Error('config file is not valid JSON'));
        await flush();

        expect(card.texts()).toContain('config file is not valid JSON');
        card.clickButton('Retry');
        // The retry is under way: the old failure and its control step aside.
        expect(card.texts()).toContain('loading...');
        expect(card.texts()).not.toContain('Retry');
        expect(card.texts()).not.toContain('config file is not valid JSON');
        card.resolveConfig(1, { ...CONFIG });
        await flush();

        expect(card.texts()).toContain('Engine');
        expect(card.texts()).not.toContain('Retry');
    });

    it('renders the engine form while local-agent discovery is still in flight', async () => {
        const card = mount();
        card.expand();
        await flush();

        expect(card.fetchCalls.map((call) => call.url)).toEqual([
            '/modlens/config',
            '/modlens/config?discover=1',
        ]);

        const texts = card.texts();
        expect(texts).toContain('Engine');
        expect(texts).toContain('API key');
        expect(texts).toContain('Model');
        expect(texts).toContain('Save');
        expect(texts).toContain('loading...');
        expect(texts).not.toContain('claude');
        expect(texts).not.toContain('codex');
    });

    it('lets an API provider bypass inherited proxies and posts that choice (#97)', async () => {
        const card = mount();
        card.expand();
        await flush();

        expect(card.selectedProxyMode()).toBe('inherit');
        card.changeProxyMode('direct');
        expect(card.selectedProxyMode()).toBe('direct');
        card.save();
        await flush();

        const post = card.fetchCalls.find((call) => call.init?.method === 'POST');
        expect(JSON.parse(String(post?.init?.body))).toMatchObject({
            engine: 'openai',
            proxyMode: 'direct',
        });
    });

    it('accepts a provider-specific proxy URL from the settings card (#97)', async () => {
        const card = mount();
        card.expand();
        await flush();

        card.changeProxyMode('custom');
        card.setCustomProxy('http://proxy-user:proxy-pass@127.0.0.1:7890');
        card.save();
        await flush();

        const post = card.fetchCalls.find((call) => call.init?.method === 'POST');
        expect(JSON.parse(String(post?.init?.body))).toMatchObject({
            engine: 'openai',
            proxyMode: 'custom',
            proxy: 'http://proxy-user:proxy-pass@127.0.0.1:7890',
        });
    });

    it('requires a URL for a new custom route without trapping the discard action (#97)', async () => {
        const card = mount();
        card.expand();
        await flush();

        card.changeProxyMode('custom');
        expect(card.buttonDisabled('Save')).toBe(true);
        expect(card.buttonDisabled('Discard')).toBe(false);
    });

    it('fills the auto-mode section once discovery returns, without hiding the form', async () => {
        const card = mount();
        card.expand();
        await flush();

        card.resolveDiscover({
            ...CONFIG,
            discovery: [CLAUDE_PROBE],
        });
        await flush();

        const texts = card.texts();
        expect(texts).toContain('Engine');
        expect(texts).toContain('API key');
        expect(texts).toContain('Model');
        expect(texts).toContain('Save');
        expect(texts).toContain('claude');
        expect(texts).not.toContain('codex');
        expect(texts).not.toContain('loading...');
    });

    it('falls back to the full grant list when discovery returns null', async () => {
        const card = mount();
        card.expand();
        await flush();

        card.resolveDiscover({
            ...CONFIG,
            discovery: null,
        });
        await flush();

        expect(card.texts()).toEqual(
            expect.arrayContaining(['claude', 'codex', 'opencode', 'pi', 'grok']),
        );
        expect(card.texts()).not.toContain('loading...');
    });

    it('ignores an older config load that lands after collapse and reopen', async () => {
        const card = mount({ deferConfig: true });
        card.expand();
        await flush();
        card.collapse();
        card.resolveConfig(0, { ...CONFIG, provider: '' });
        await flush();
        card.expand();
        await flush();

        expect(card.fetchCalls.filter((call) => call.url === '/modlens/config')).toHaveLength(2);
        card.resolveConfig(1, { ...CONFIG });
        await flush();
        expect(card.selectedProvider()).toBe('openai');
        expect(
            card.fetchCalls.filter((call) => call.url === '/modlens/config?discover=1'),
        ).toHaveLength(1);
    });

    it('keeps discovery that lands while an earlier save is still in flight', async () => {
        const card = mount({ deferSave: true });
        card.expand();
        await flush();

        card.changeProvider('');
        card.save();
        await flush();

        card.resolveDiscover({
            ...CONFIG,
            discovery: [CLAUDE_PROBE],
        });
        await flush();
        expect(card.texts()).toContain('claude');
        expect(card.texts()).not.toContain('codex');

        card.resolveSave({ ...CONFIG });
        await flush();

        expect(card.texts()).toContain('saved');
        expect(card.texts()).toContain('claude');
        expect(card.texts()).not.toContain('codex');
    });

    it('keeps an in-flight discovery across collapse and reopen without probing twice', async () => {
        const card = mount();
        card.expand();
        await flush();
        card.changeProvider('');
        card.collapse();
        card.expand();
        await flush();
        expect(card.selectedProvider()).toBe('');

        card.resolveDiscover({
            ...CONFIG,
            discovery: [CLAUDE_PROBE],
        });
        await flush();

        const texts = card.texts();
        expect(texts).toContain('claude');
        expect(texts).not.toContain('codex');
        expect(texts).not.toContain('loading...');
        expect(card.selectedProvider()).toBe('');
        expect(card.fetchCalls.map((call) => call.url)).toEqual([
            '/modlens/config',
            '/modlens/config?discover=1',
        ]);
    });
});
