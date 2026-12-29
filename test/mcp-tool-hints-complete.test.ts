/**
 * M8ven 4-hint completeness — EVERY registered MCP tool must expose ALL FOUR
 * explicit boolean spec hints via `tools/list`.
 *
 * This is the behavior-accurate acceptance test for the annotation pass:
 *
 *   1. 100% coverage — iterate EVERY tool returned by the production
 *      `ListToolsRequestSchema` handler (over an in-memory transport) and prove
 *      each one carries `readOnlyHint`, `destructiveHint`, `idempotentHint` AND
 *      `openWorldHint`, each an EXPLICIT boolean (not undefined, not an implied
 *      default). The tool set under test is the authoritative `TOOLS` export, so
 *      a tool added later without hints fails here.
 *
 *   2. Anti-`Caution` behavior accuracy — `readOnlyHint` is true ONLY on the
 *      strictly read-only handlers and false on every write/mutate/staged
 *      handler (propose/validate/approve/reject/commit/compensate). The spec
 *      hints are cross-checked against the internal classification so they can
 *      never drift from the tool's real behavior, and `openWorldHint` is a
 *      constant `false` (closed-world: tools touch only the cluster's own
 *      stores, never external entities).
 *
 *   3. Spec-shape hygiene — the pure-spec `annotations` object carries EXACTLY
 *      the four hint keys and no internal classification flags leak in.
 *
 * The server reads `DB_CLUSTER_DIR` at import time, so each scenario points it
 * at a fresh tmp dir and `vi.resetModules()` + dynamic-imports a fresh server
 * (listTools never touches the SDK, but this keeps the harness identical to the
 * other production-surface MCP tests). Throwaway temp dirs only — never the
 * repo `.db-cluster/`.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/** The four MCP-spec behavioral hint keys every tool must declare. */
const SPEC_HINT_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;
/** Internal 5-field classification keys that must stay OUT of `annotations`. */
const INTERNAL_FLAGS = ['readOnly', 'writesCluster', 'approvalSensitive', 'stagedOnly', 'requiresExistingCommand'];

interface ListedTool {
    name: string;
    annotations?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
}

const tmpDirs: string[] = [];

afterEach(() => {
    while (tmpDirs.length) {
        const d = tmpDirs.pop();
        if (d) {
            try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
    }
});

/**
 * Spin up the REAL exported MCP `server` over an in-memory transport and return
 * both the connected client and the authoritative `TOOLS` export from the SAME
 * freshly-imported module instance.
 */
async function connectFreshServer(): Promise<{
    client: Client;
    server: { close: () => Promise<void> };
    toolCount: number;
}> {
    const parent = mkdtempSync(join(tmpdir(), 'mcp-hints-'));
    tmpDirs.push(parent);
    const clusterDir = join(parent, '.db-cluster');
    mkdirSync(clusterDir, { recursive: true });
    process.env.DB_CLUSTER_DIR = clusterDir;

    vi.resetModules();
    const mod = await import('../src/mcp/server.js');
    const server = mod.server as unknown as {
        connect: (t: unknown) => Promise<void>;
        close: () => Promise<void>;
    };
    const toolCount = (mod.TOOLS as Array<{ name: string }>).length;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'mcp-hints-complete-test', version: '0.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    return { client, server, toolCount };
}

describe('M8ven — tools/list declares all 4 explicit boolean hints on 100% of registered tools', () => {
    it('EVERY tool carries readOnlyHint, destructiveHint, idempotentHint AND openWorldHint as explicit booleans', async () => {
        const { client, server, toolCount } = await connectFreshServer();
        try {
            const { tools } = await client.listTools() as unknown as { tools: ListedTool[] };

            // The listed set must be the authoritative registered set — no tool
            // silently dropped or added between the export and the wire.
            expect(tools.length).toBe(toolCount);
            expect(tools.length).toBeGreaterThan(0);

            let complete = 0;
            for (const t of tools) {
                expect(t.annotations, `${t.name} has no annotations`).toBeDefined();
                const ann = t.annotations!;
                for (const key of SPEC_HINT_KEYS) {
                    expect(
                        typeof ann[key],
                        `${t.name}.${key} must be an explicit boolean (got ${JSON.stringify(ann[key])})`,
                    ).toBe('boolean');
                }
                complete += 1;
            }
            // 4/4 on EVERY single tool.
            expect(complete).toBe(tools.length);
        } finally {
            await client.close();
            await server.close();
        }
    });

    it('annotations contain EXACTLY the 4 spec hint keys — no internal classification flags leak in', async () => {
        const { client, server } = await connectFreshServer();
        try {
            const { tools } = await client.listTools() as unknown as { tools: ListedTool[] };
            for (const t of tools) {
                const keys = Object.keys(t.annotations!);
                // No internal 5-field flag co-mingled into the spec annotations.
                for (const flag of INTERNAL_FLAGS) {
                    expect(keys, `${t.name} leaked internal flag '${flag}' into annotations`).not.toContain(flag);
                }
                // Every emitted key is one of the four spec hints (the MCP SDK may
                // legally add `title`, which we tolerate; anything else is a leak).
                for (const k of keys) {
                    const allowed = (SPEC_HINT_KEYS as readonly string[]).includes(k) || k === 'title';
                    expect(allowed, `${t.name} annotations carry unexpected key '${k}'`).toBe(true);
                }
            }
        } finally {
            await client.close();
            await server.close();
        }
    });

    it('Anti-Caution: readOnlyHint is accurate per handler and never drifts from behavior', async () => {
        const { client, server } = await connectFreshServer();
        try {
            const { tools } = await client.listTools() as unknown as { tools: ListedTool[] };

            // Every write/mutate/staged handler must report readOnlyHint:false.
            const WRITE_OR_MUTATE = [
                'cluster_propose_mutation',
                'cluster_validate_mutation',
                'cluster_approve_mutation',
                'cluster_reject_mutation',
                'cluster_commit_mutation',
                'cluster_compensate_mutation',
            ];
            for (const name of WRITE_OR_MUTATE) {
                const t = tools.find((x) => x.name === name);
                expect(t, name).toBeDefined();
                expect(t!.annotations!.readOnlyHint, `${name} mutates/stages → readOnlyHint must be false`).toBe(false);
                expect(t!.annotations!.idempotentHint, `${name} is not idempotent`).toBe(false);
            }

            // destructiveHint is true on EXACTLY the two truth-mutating tools.
            const destructive = tools
                .filter((t) => t.annotations!.destructiveHint === true)
                .map((t) => t.name)
                .sort();
            expect(destructive).toEqual(['cluster_commit_mutation', 'cluster_compensate_mutation']);

            // No-drift + closed-world: every hint matches the audited internal
            // classification, and openWorldHint is false everywhere.
            for (const t of tools) {
                const c = t._meta?.['io.dbcluster/classification'] as Record<string, unknown> | undefined;
                expect(c, t.name).toBeDefined();
                expect(t.annotations!.readOnlyHint, t.name).toBe(c!.readOnly);
                expect(t.annotations!.idempotentHint, t.name).toBe(c!.readOnly);
                expect(t.annotations!.destructiveHint, t.name).toBe(c!.writesCluster);
                expect(t.annotations!.openWorldHint, t.name).toBe(false);

                // A readOnlyHint:true tool must never be classified as writing.
                if (t.annotations!.readOnlyHint === true) {
                    expect(c!.writesCluster, `${t.name} is readOnlyHint:true but writesCluster`).toBe(false);
                }
            }
        } finally {
            await client.close();
            await server.close();
        }
    });
});
