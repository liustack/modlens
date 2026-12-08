import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

describe('the sponsor banner route', () => {
    type Route = {
        name: string;
        path: string;
        handler: (req: { method: string }, res: unknown) => Promise<void>;
    };

    async function routes(config: Record<string, unknown>): Promise<Route[]> {
        // @ts-expect-error The shipped DSH plugin is intentionally plain JavaScript.
        const plugin = (await import('../dsh/index.js')) as {
            apply: (ctx: unknown, config?: Record<string, unknown>) => void;
        };
        const registered: Route[] = [];
        const webServer = { register: (route: Route) => registered.push(route) };
        plugin.apply(
            {
                tools: { register: () => {} },
                attachments: {},
                on: () => {},
                llm: {
                    listProviders: () => [],
                    listModels: async () => [],
                    registerAdapter: () => () => {},
                },
                inject: (deps: string[], run: (scope: unknown) => void) => {
                    if (deps.every((dep) => dep === 'webServer')) {
                        run({ webServer, effect: (fn: () => unknown) => fn(), on: () => () => {} });
                    }
                },
            } as never,
            { pasteToPath: false, ...config },
        );
        return registered;
    }

    function response() {
        const sent: { status?: number; headers?: Record<string, unknown>; body?: unknown } = {};
        const res = {
            writeHead: (status: number, headers?: Record<string, unknown>) => {
                sent.status = status;
                sent.headers = headers;
                return res;
            },
            end: (body?: unknown) => {
                sent.body = body;
            },
        };
        return { res, sent };
    }

    it('serves the banner the settings card points at', async () => {
        const route = (await routes({})).find((r) => r.path === '/modlens/sponsor.jpg');
        expect(route).toBeDefined();
        const { res, sent } = response();
        await (route as Route).handler({ method: 'GET' }, res);
        expect(sent.status).toBe(200);
        expect(sent.headers?.['content-type']).toBe('image/jpeg');
        const onDisk = fs.readFileSync(path.join(__dirname, '..', 'dsh', 'sponsor-modelgo.jpg'));
        expect(Buffer.compare(sent.body as Buffer, onDisk)).toBe(0);
    });

    it('refuses anything but a read', async () => {
        const route = (await routes({})).find((r) => r.path === '/modlens/sponsor.jpg') as Route;
        const { res, sent } = response();
        await route.handler({ method: 'POST' }, res);
        expect(sent.status).toBe(405);
    });

    it('goes away with the card when settingsCard is off', async () => {
        const registered = await routes({ settingsCard: false });
        expect(registered.some((r) => r.path === '/modlens/sponsor.jpg')).toBe(false);
    });
});
