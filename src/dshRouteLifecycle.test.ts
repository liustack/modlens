import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Issue #136: dsh's webServer.register hands back a bare disposer and throws on
 * a duplicate path. A route registered without handing that disposer to the
 * webServer scope outlives the plugin, so turning modlens off left the old
 * handlers answering, and turning it back on hit "duplicate exact route".
 */
describe('host routes follow the plugin on and off (#136)', () => {
    let home: string;
    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'modlens-routes-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(home, { recursive: true, force: true });
    });

    /** Same contract as dsh-host-webserver: throws on a duplicate, returns the remover. */
    function webServer() {
        const exact = new Map<string, unknown>();
        return {
            exact,
            register(route: { kind: string; path: string }) {
                if (exact.has(route.path)) {
                    throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
                }
                exact.set(route.path, route);
                return () => {
                    exact.delete(route.path);
                };
            },
        };
    }

    /** A cordis-shaped scope: effects and listeners end when the scope does. */
    function scope(services: Record<string, unknown>) {
        const cleanups: Array<() => void> = [];
        const listeners = new Map<string, Set<() => void>>();
        return {
            listeners,
            ctx: {
                ...services,
                effect(run: () => () => void) {
                    const dispose = run();
                    cleanups.push(dispose);
                    return dispose;
                },
                on(event: string, handler: () => void) {
                    if (!listeners.has(event)) listeners.set(event, new Set());
                    listeners.get(event)?.add(handler);
                    const off = () => listeners.get(event)?.delete(handler);
                    cleanups.push(off);
                    return off;
                },
            },
            dispose() {
                for (const cleanup of cleanups.splice(0).reverse()) cleanup();
            },
        };
    }

    async function enable(server: ReturnType<typeof webServer>) {
        // @ts-expect-error The shipped DSH plugin is intentionally plain JavaScript.
        const plugin = (await import('../dsh/index.js')) as {
            apply: (ctx: unknown, config?: Record<string, unknown>) => void;
        };
        const root = scope({
            tools: { register: () => {} },
            attachments: {},
            llm: {
                listProviders: () => [],
                listModels: async () => [],
                registerAdapter: () => () => {},
            },
        });
        const web = scope({ webServer: server });
        const errors: unknown[] = [];
        const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
            errors.push(args.join(' '));
        });
        plugin.apply({
            ...root.ctx,
            inject: (deps: string[], run: (s: unknown) => void) => {
                if (deps.length === 1 && deps[0] === 'webServer') run(web.ctx);
            },
        } as never);
        spy.mockRestore();
        return {
            errors,
            web,
            root,
            disable() {
                web.dispose();
                root.dispose();
            },
        };
    }

    const PATHS = ['/modlens/paste', '/modlens/config', '/modlens/sponsor.jpg'];

    it('removes every route when the plugin is turned off', async () => {
        const server = webServer();
        const first = await enable(server);
        expect([...server.exact.keys()].sort()).toEqual([...PATHS].sort());
        first.disable();
        expect(server.exact.size).toBe(0);
    });

    it('registers again on the way back on, with no duplicate-route error', async () => {
        const server = webServer();
        (await enable(server)).disable();
        const second = await enable(server);
        expect(second.errors.filter((e) => String(e).includes('duplicate'))).toEqual([]);
        expect([...server.exact.keys()].sort()).toEqual([...PATHS].sort());
    });

    it('keeps the topology listener on the webServer scope, not the plugin root', async () => {
        const server = webServer();
        const run = await enable(server);
        expect(run.web.listeners.get('llm/adapters-updated')?.size).toBe(1);
        run.web.dispose();
        expect(run.web.listeners.get('llm/adapters-updated')?.size).toBe(0);
    });
});
