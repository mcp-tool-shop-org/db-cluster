/**
 * Regression suite for the 7 non-security Stitch health findings:
 *  - [f4db5214] Dashboard map overlaps labels and sidebar clips names
 *  - [e54be44a] Dashboard drawer switches break keyboard focus order
 *  - [3cee1785] Dashboard pulses status dot without motion control
 *  - [c2ebd62d] MCP tools strip empty metadata and schema fields
 *  - [3a9657c9] + [9f477d7a] + [f3158215] Starlight handbook search WCAG 2.2 AA
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { createLocalCluster } from '../src/adapters/local/index.js';
import { ClusterKernel } from '../src/kernel/cluster-kernel.js';
import { ClusterSDK } from '../src/sdk/cluster-sdk.js';
import { handleTool, TOOLS } from '../src/mcp/server.js';
import type { Policy, Principal } from '../src/types/policy.js';

const ROOT = resolve(import.meta.dirname, '..');

function hexToRgb(hex: string): [number, number, number] {
    const clean = hex.replace('#', '');
    return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16),
    ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
    const toLin = (v: number) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
    const l1 = relativeLuminance(hexToRgb(fgHex));
    const l2 = relativeLuminance(hexToRgb(bgHex));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// ─── Dashboard findings ([f4db5214], [e54be44a], [3cee1785]) ────────────────

describe('Dashboard WCAG & layout fixes ([f4db5214], [e54be44a], [3cee1785])', () => {
    const inspectorSrc = readFileSync(join(ROOT, 'dashboard', 'ClusterTruthInspector.jsx'), 'utf-8');
    const indexHtmlSrc = readFileSync(join(ROOT, 'dashboard', 'index.html'), 'utf-8');

    it('[f4db5214] StoreLanesMap separates lane headers, node labels, multi-lane edge labels, and legend', () => {
        const mapStart = inspectorSrc.indexOf('function StoreLanesMap');
        const mapEnd = inspectorSrc.indexOf('function shortLabel');
        const mapSrc = inspectorSrc.slice(mapStart, mapEnd);

        // Legend is rendered outside the SVG, never positioned absolute over the swim lanes
        expect(mapSrc).not.toMatch(/absolute\s+right-3\s+top-2/);
        expect(mapSrc).toContain('justifyContent: \'flex-end\'');

        // Adequate lane header width and plot margins for centered node labels under SC 1.4.12
        expect(mapSrc).toMatch(/const laneHeaderW\s*=\s*140;/);
        expect(mapSrc).toMatch(/const xStart\s*=\s*laneHeaderW\s*\+\s*100;/);
        expect(mapSrc).toMatch(/const xEnd\s*=\s*width\s*-\s*100;/);

        // Multi-lane edges route clear of intermediate nodes and compute exact Bezier midpoint
        expect(mapSrc).toContain('spansMultipleLanes');
        expect(mapSrc).toMatch(/const lx\s*=\s*0\.125 \* a\.x/);
        expect(mapSrc).toMatch(/const ly\s*=\s*0\.125 \* a\.y/);
    });

    it('[f4db5214] Sidebar .truncate rows expose full-name title tooltips', () => {
        expect(inspectorSrc).toMatch(/title=\{`\$\{r\.edge\}: \$\{shortLabel\(o\)\} \(\$\{r\.uri\}\)`\}/);
        expect(inspectorSrc).toMatch(/<span title=\{shortLabel\(o\)\} className=\{`mono text-\[11px\] \$\{STORE_TEXT\[o\.owner\]\} truncate min-w-0`\}>/);
    });

    it('[e54be44a] Drawer switches preserve trigger focus and only restore focus when closing to null', () => {
        const effectStart = inspectorSrc.indexOf('const drawerTriggerRef');
        const effectEnd = inspectorSrc.indexOf('const [hoverEdge');
        const drawerLogic = inspectorSrc.slice(effectStart, effectEnd);

        expect(drawerLogic).toContain('drawerTriggerRef');
        expect(drawerLogic).toContain('prevDrawerRef');
        expect(drawerLogic).toContain('toggleDrawer');
        // Cleanup must only detach keydown listener, never restore focus during a drawer switch
        const cleanupMatch = drawerLogic.match(/return\s*\(\)\s*=>\s*\{([\s\S]*?)\};/);
        expect(cleanupMatch).toBeTruthy();
        expect(cleanupMatch![1]).toContain('removeEventListener');
        expect(cleanupMatch![1]).not.toContain('.focus()');
    });

    it('[e54be44a] #action-panel is placed immediately after the action bar in DOM order (SC 2.4.3)', () => {
        const actionBarIdx = inspectorSrc.indexOf('safe actions');
        const actionPanelIdx = inspectorSrc.indexOf('id="action-panel"');
        expect(actionBarIdx).toBeGreaterThan(-1);
        expect(actionPanelIdx).toBeGreaterThan(actionBarIdx);
    });

    it('[3cee1785] FreshnessPill has no infinite animate-pulse and index.html honors prefers-reduced-motion', () => {
        const pillStart = inspectorSrc.indexOf('function FreshnessPill');
        const pillEnd = inspectorSrc.indexOf('function KV');
        const pillSrc = inspectorSrc.slice(pillStart, pillEnd);

        expect(pillSrc).not.toContain('animate-pulse');
        expect(pillSrc).toContain('aria-hidden="true"');
        expect(indexHtmlSrc).toContain('@media (prefers-reduced-motion: reduce)');
    });

    it('[5635b5d9][7d7d0a9c][0b3f658e] preserves >=4.5:1 suppressed lane label contrast, keyboard-focusable map wrapper, and object-switch focus + live announcement', () => {
        const mapStart = inspectorSrc.indexOf('function StoreLanesMap');
        const mapEnd = inspectorSrc.indexOf('function shortLabel');
        const mapSrc = inspectorSrc.slice(mapStart, mapEnd);

        // [5635b5d9]: never dim the lane <g> text via opacity={hideLane ? 0.25 : 1}
        expect(mapSrc).not.toMatch(/opacity=\{hideLane\s*\?\s*0\.25/);
        expect(mapSrc).toContain("fill={hideLane ? '#b1baca' : STORE_STROKE[s.id]}");
        expect(contrastRatio('#b1baca', '#0b0d10')).toBeGreaterThanOrEqual(4.5);

        // [7d7d0a9c]: scrollable overflow-x-auto wrapper is keyboard focusable with region label
        expect(mapSrc).toContain('overflow-x-auto');
        expect(mapSrc).toContain('tabIndex={0}');
        expect(mapSrc).toContain('role="region"');
        expect(mapSrc).toContain('aria-label="Cross-store relationships map"');

        // [0b3f658e]: object switches focus the heading and announce via live status region
        expect(inspectorSrc).toContain('const headingRef = React.useRef(null);');
        expect(inspectorSrc).toContain('const selectObject = React.useCallback');
        expect(inspectorSrc).toContain('headingRef.current?.focus();');
        expect(inspectorSrc).toContain('announceNotice(`Inspecting ${next.name}');
        expect(inspectorSrc).toContain('ref={headingRef}');
        expect(inspectorSrc).toContain('tabIndex={-1}');
        expect(inspectorSrc).toContain('<StoreLanesMap focal={focal} onPick={selectObject} sourceOnly={sourceOnly} />');
    });
});

// ─── MCP EmptyResultMeta & cluster_policy_test schema ([c2ebd62d]) ──────────

describe('MCP EmptyResultMeta preservation and cluster_policy_test schema ([c2ebd62d])', () => {
    let tmpDir: string;
    let emptyDir: string;
    let rawSdk: ClusterSDK;
    let emptySdk: ClusterSDK;
    let filteredSdk: ClusterSDK;
    let entityId: string;

    const restrictedPrincipal: Principal = {
        id: 'agent-limited',
        name: 'Limited Agent',
        roles: ['limited-reader'],
        trustZone: 'ai-facing',
    };

    const restrictivePolicies: Policy[] = [
        // Lower priority number = evaluated first. Deny per-resource reads,
        // allow coarse discovery & list gates so every list call returns all_filtered_by_policy.
        {
            id: 'deny-secret-entities',
            name: 'Deny secret entity reads',
            priority: 10,
            decision: 'deny',
            reason: 'Secret notes are denied to limited readers.',
            match: {
                principals: ['limited-reader'],
                capabilities: ['read_owner_truth', 'read_derivative'],
                kinds: ['secret-note'],
            },
        },
        {
            id: 'deny-all-receipt-uris',
            name: 'Deny per-receipt reads',
            priority: 10,
            decision: 'deny',
            reason: 'Per-receipt reads are denied to limited readers.',
            match: {
                principals: ['limited-reader'],
                capabilities: ['read_receipts'],
                uriPatterns: ['cluster://receipt/'],
            },
        },
        {
            id: 'deny-all-command-uris',
            name: 'Deny per-command reads',
            priority: 10,
            decision: 'deny',
            reason: 'Per-command reads are denied to limited readers.',
            match: {
                principals: ['limited-reader'],
                capabilities: ['read_command'],
                uriPatterns: ['cluster://ledger/'],
            },
        },
        {
            id: 'allow-coarse-reads',
            name: 'Allow coarse read capabilities',
            priority: 100,
            decision: 'allow',
            reason: 'Coarse read capabilities allowed for limited readers.',
            match: {
                principals: ['limited-reader'],
                capabilities: [
                    'discover_existence',
                    'read_derivative',
                    'read_owner_truth',
                    'read_receipts',
                    'read_command',
                ],
            },
        },
    ];

    beforeAll(async () => {
        tmpDir = mkdtempSync(join(tmpdir(), 'stitch-wf-db-cluster-data-'));
        emptyDir = mkdtempSync(join(tmpdir(), 'stitch-wf-db-cluster-empty-'));

        // Seed populated cluster
        const stores = createLocalCluster(tmpDir);
        const kernel = new ClusterKernel(stores, { dataDir: tmpDir });
        const created = await kernel.createEntity({
            kind: 'secret-note',
            name: 'AlphaClassified',
            attributes: { body: 'classified-marker' },
            actorId: 'admin',
        });
        entityId = created.entity.id;

        const cmd = await kernel.proposeMutation({
            verb: 'update_entity',
            targetStore: 'canonical',
            payload: { entityId, patch: { attributes: { body: 'classified-v2' } } },
            proposedBy: 'admin',
        });
        await kernel.validateMutation(cmd.id);
        await kernel.commitMutation(cmd.id, 'admin');

        rawSdk = new ClusterSDK({ clusterDir: tmpDir });
        filteredSdk = new ClusterSDK({
            clusterDir: tmpDir,
            policies: restrictivePolicies,
            principal: restrictedPrincipal,
        });

        // Seed empty cluster
        createLocalCluster(emptyDir);
        emptySdk = new ClusterSDK({ clusterDir: emptyDir });
    });

    afterAll(async () => {
        await rawSdk.close();
        await filteredSdk.close();
        await emptySdk.close();
        rmSync(tmpDir, { recursive: true, force: true });
        rmSync(emptyDir, { recursive: true, force: true });
    });

    it('cluster_find_sources preserves EmptyResultMeta remediation_hint and filteredCount', async () => {
        // 1. no_data on empty cluster
        const emptyRes = await handleTool('cluster_find_sources', { query: 'anything' }, emptySdk) as {
            _meta: Record<string, unknown>;
        };
        expect(emptyRes._meta.empty_reason).toBe('no_data');
        expect(typeof emptyRes._meta.remediation_hint).toBe('string');
        expect((emptyRes._meta.remediation_hint as string).length).toBeGreaterThan(0);

        // 2. no_match on populated cluster
        const noMatchRes = await handleTool('cluster_find_sources', { query: 'zz-nonexistent-term-99' }, rawSdk) as {
            _meta: Record<string, unknown>;
        };
        expect(noMatchRes._meta.empty_reason).toBe('no_match');
        expect(typeof noMatchRes._meta.remediation_hint).toBe('string');
        expect((noMatchRes._meta.remediation_hint as string).length).toBeGreaterThan(0);

        // 3. all_filtered_by_policy preserves remediation_hint AND filteredCount
        const filteredRes = await handleTool('cluster_find_sources', { query: 'AlphaClassified' }, filteredSdk) as {
            _meta: Record<string, unknown>;
            indexRecords: unknown[];
            resolvedEntities: unknown[];
        };
        expect(filteredRes.indexRecords).toHaveLength(0);
        expect(filteredRes.resolvedEntities).toHaveLength(0);
        expect(filteredRes._meta.empty_reason).toBe('all_filtered_by_policy');
        expect(typeof filteredRes._meta.remediation_hint).toBe('string');
        expect(filteredRes._meta.filteredCount).toBeGreaterThan(0);
    });

    it('cluster_list_entity_versions preserves all_filtered_by_policy metadata from kernel', async () => {
        const filteredVersions: unknown[] = [];
        Object.defineProperty(filteredVersions, '_meta', {
            value: {
                empty_reason: 'all_filtered_by_policy',
                remediation_hint: '2 entity version(s) existed but were filtered out by policy.',
                filteredCount: 2,
            },
            enumerable: false,
        });
        const stubSdk = Object.assign(Object.create(ClusterSDK.prototype), {
            listEntityVersions: async () => filteredVersions,
        }) as ClusterSDK;

        const filteredRes = await handleTool('cluster_list_entity_versions', { id: entityId }, stubSdk) as {
            _meta: Record<string, unknown>;
            versions: unknown[];
        };
        expect(filteredRes.versions).toHaveLength(0);
        expect(filteredRes._meta.empty_reason).toBe('all_filtered_by_policy');
        expect(filteredRes._meta.remediation_hint).toContain('filtered out by policy');
        expect(filteredRes._meta.filteredCount).toBe(2);

        const emptyRes = await handleTool('cluster_list_entity_versions', { id: 'nonexistent-id' }, emptySdk) as {
            _meta: Record<string, unknown>;
            versions: unknown[];
        };
        expect(emptyRes.versions).toHaveLength(0);
        expect(emptyRes._meta.empty_reason).toBe('no_data');
    });

    it('cluster_list_receipts preserves all_filtered_by_policy metadata from kernel', async () => {
        const filteredReceipts: unknown[] = [];
        Object.defineProperty(filteredReceipts, '_meta', {
            value: {
                empty_reason: 'all_filtered_by_policy',
                remediation_hint: '1 receipt(s) matched but were filtered out by policy.',
                filteredCount: 1,
            },
            enumerable: false,
        });
        const stubSdk = Object.assign(Object.create(ClusterSDK.prototype), {
            listReceipts: async () => filteredReceipts,
        }) as ClusterSDK;

        const filteredRes = await handleTool('cluster_list_receipts', {}, stubSdk) as {
            _meta: Record<string, unknown>;
            receipts: unknown[];
        };
        expect(filteredRes.receipts).toHaveLength(0);
        expect(filteredRes._meta.empty_reason).toBe('all_filtered_by_policy');
        expect(filteredRes._meta.remediation_hint).toContain('filtered out by policy');
        expect(filteredRes._meta.filteredCount).toBe(1);
    });

    it('cluster_list_commands preserves all_filtered_by_policy and distinguishes no_match vs no_data', async () => {
        const filteredCommands: unknown[] = [];
        Object.defineProperty(filteredCommands, '_meta', {
            value: {
                empty_reason: 'all_filtered_by_policy',
                remediation_hint: '1 command(s) matched but were filtered out by policy.',
                filteredCount: 1,
            },
            enumerable: false,
        });
        const stubSdk = Object.assign(Object.create(ClusterSDK.prototype), {
            listCommands: async () => filteredCommands,
        }) as ClusterSDK;

        const filteredRes = await handleTool('cluster_list_commands', {}, stubSdk) as {
            _meta: Record<string, unknown>;
            commands: unknown[];
        };
        expect(filteredRes.commands).toHaveLength(0);
        expect(filteredRes._meta.empty_reason).toBe('all_filtered_by_policy');
        expect(filteredRes._meta.remediation_hint).toContain('filtered out by policy');
        expect(filteredRes._meta.filteredCount).toBeGreaterThanOrEqual(1);

        // Status filter on populated cluster with no matching status -> no_match
        const noMatchRes = await handleTool('cluster_list_commands', { status: 'rejected' }, rawSdk) as {
            _meta: Record<string, unknown>;
            commands: unknown[];
        };
        expect(noMatchRes.commands).toHaveLength(0);
        expect(noMatchRes._meta.empty_reason).toBe('no_match');

        // Status filter on empty cluster -> no_data
        const emptyStatusRes = await handleTool('cluster_list_commands', { status: 'rejected' }, emptySdk) as {
            _meta: Record<string, unknown>;
            commands: unknown[];
        };
        expect(emptyStatusRes.commands).toHaveLength(0);
        expect(emptyStatusRes._meta.empty_reason).toBe('no_data');
    });

    it('cluster_policy_test schema exposes entityKind, expectedDecision, and ownerStore enum, and runtime honors them', async () => {
        const tool = TOOLS.find((t) => t.name === 'cluster_policy_test');
        expect(tool).toBeTruthy();

        const actionsSchema = (tool!.inputSchema.properties as Record<string, Record<string, unknown>>).actions;
        const itemProps = (actionsSchema.items as { properties: Record<string, Record<string, unknown>> }).properties;
        expect(itemProps.ownerStore.enum).toEqual(['canonical', 'artifact', 'index', 'ledger']);
        expect(itemProps.entityKind).toBeDefined();
        expect(itemProps.commandVerb).toBeDefined();
        expect(itemProps.expectedDecision).toBeDefined();
        expect(itemProps.expectedDecision.enum).toEqual(['allow', 'deny']);

        // Runtime evaluates entityKind and compares expectedDecision accurately
        const res = await handleTool('cluster_policy_test', {
            scenario: 'entity-kind-and-expected-decision',
            principal: restrictedPrincipal,
            actions: [
                {
                    capability: 'read_owner_truth',
                    ownerStore: 'canonical',
                    entityKind: 'secret-note',
                    expectedDecision: 'deny',
                },
                {
                    capability: 'read_owner_truth',
                    ownerStore: 'canonical',
                    entityKind: 'public-note',
                    expectedDecision: 'deny',
                },
            ],
        }, filteredSdk) as {
            results: Array<{
                decision: string;
                expectedDecision?: string;
                matchesExpected?: boolean;
            }>;
        };

        expect(res.results).toHaveLength(2);
        expect(res.results[0].decision).toBe('deny');
        expect(res.results[0].expectedDecision).toBe('deny');
        expect(res.results[0].matchesExpected).toBe(true);

        expect(res.results[1].decision).toBe('allow');
        expect(res.results[1].expectedDecision).toBe('deny');
        expect(res.results[1].matchesExpected).toBe(false);
    });
});

// ─── Starlight handbook search WCAG 2.2 AA ([3a9657c9], [9f477d7a], [f3158215]) ─

describe('Starlight handbook search WCAG 2.2 AA ([3a9657c9], [9f477d7a], [f3158215])', () => {
    const cssSrc = readFileSync(join(ROOT, 'site', 'src', 'styles', 'starlight-custom.css'), 'utf-8');
    const searchAstroSrc = readFileSync(join(ROOT, 'site', 'src', 'components', 'Search.astro'), 'utf-8');

    it('[3a9657c9] dark-mode and light-mode search borders meet WCAG 1.4.11 (>= 3.0:1)', () => {
        expect(cssSrc).toMatch(/:root:not\(\[data-theme="light"\]\) site-search button\[data-open-modal\][\s\S]*?border-color:\s*#8b93a7/);
        expect(cssSrc).toMatch(/:root:not\(\[data-theme="light"\]\) #starlight__search\s*\{[\s\S]*?--pagefind-ui-border:\s*#8b93a7/);
        expect(cssSrc).toMatch(/:root:not\(\[data-theme="light"\]\) #starlight__search \.pagefind-ui__search-input\s*\{[\s\S]*?border-color:\s*#8b93a7/);
        expect(cssSrc).toMatch(/:root\[data-theme="light"\] #starlight__search \.pagefind-ui__search-input\s*\{[\s\S]*?border-color:\s*#71717a/);

        // Dark mode border #8b93a7 against Starlight dark surfaces (#17181c and #24272f)
        expect(contrastRatio('#8b93a7', '#17181c')).toBeGreaterThanOrEqual(3.0);
        expect(contrastRatio('#8b93a7', '#24272f')).toBeGreaterThanOrEqual(3.0);
        // Light mode border #71717a against Starlight light surfaces (#ffffff and #f6f6f7)
        expect(contrastRatio('#71717a', '#ffffff')).toBeGreaterThanOrEqual(3.0);
        expect(contrastRatio('#71717a', '#f6f6f7')).toBeGreaterThanOrEqual(3.0);
    });

    it('[9f477d7a] Pagefind search input placeholder sets opacity: 1 and meets WCAG 1.4.3 (>= 4.5:1) in light and dark modes', () => {
        expect(cssSrc).toMatch(/:root\[data-theme="light"\] #starlight__search \.pagefind-ui__search-input::placeholder\s*\{[\s\S]*?color:\s*#52525b;[\s\S]*?opacity:\s*1;/);
        expect(cssSrc).toMatch(/:root:not\(\[data-theme="light"\]\) #starlight__search \.pagefind-ui__search-input::placeholder\s*\{[\s\S]*?color:\s*#a8b1c4;[\s\S]*?opacity:\s*1;/);

        expect(contrastRatio('#52525b', '#ffffff')).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio('#52525b', '#f6f6f7')).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio('#a8b1c4', '#17181c')).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio('#a8b1c4', '#24272f')).toBeGreaterThanOrEqual(4.5);
    });

    it('[f3158215] Search.astro MutationObserver tags .pagefind-ui__message as a polite status live region', () => {
        expect(searchAstroSrc).toContain('MutationObserver');
        expect(searchAstroSrc).toContain('.pagefind-ui__message');
        expect(searchAstroSrc).toContain("setAttribute('role', 'status')");
        expect(searchAstroSrc).toContain("setAttribute('aria-live', 'polite')");
        expect(searchAstroSrc).toContain("setAttribute('aria-atomic', 'true')");
    });
});
