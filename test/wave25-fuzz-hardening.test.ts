/**
 * Wave 25 — OpenSSF property-based fuzzing hardening suite.
 *
 * Strengthens fast-check coverage across parser, validator, integrity,
 * redaction, and indexing boundaries:
 *  - ClusterUri round-trip + control/whitespace rejection + parser/predicate agreement
 *  - PolicyConfigValidator total JSON fuzzing + nested prototype-pollution rejection
 *  - Integrity canonicalSerialize + computeIntegrityHash key-order / undefined invariance
 *  - Redactor allowlist closure against arbitrary unknown sidecar fields + path scrubbing
 *  - Tokenizer / extractKeyTerms unicode totality & output invariants
 */

import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
    parseClusterUri,
    formatClusterUri,
    isClusterUri,
    ClusterUriError,
    type ClusterStore,
} from '../src/uri/cluster-uri.js';
import {
    validatePrincipal,
    validatePolicyConfig,
    PolicyConfigError,
} from '../src/mcp/config-validator.js';
import {
    canonicalSerialize,
    computeIntegrityHash,
} from '../src/types/integrity.js';
import {
    redactEntity,
    redactArtifact,
    redactErrorMessage,
    isRedactedMarker,
} from '../src/policy/redactor.js';
import { tokenize, extractKeyTerms, STOP_WORDS } from '../src/indexing/tokenizer.js';
import type { Entity } from '../src/types/entity.js';
import type { Artifact } from '../src/types/artifact.js';

const VALID_STORES: readonly ClusterStore[] = [
    'canonical',
    'artifact',
    'index',
    'ledger',
    'receipt',
];

const PRINTABLE_NON_WS_CHAR = fc
    .integer({ min: 0x21, max: 0xffff })
    .filter((code) => code !== 0x7f && (code < 0xd800 || code > 0xdfff))
    .map((code) => String.fromCharCode(code));

const VALID_URI_ID = fc.array(PRINTABLE_NON_WS_CHAR, { minLength: 1, maxLength: 40 }).map((chars) => chars.join(''));

const CONTROL_OR_SPACE = fc.constantFrom('\x00', '\x07', '\t', '\n', '\r', '\x1f', ' ', '\x7f');

describe('Wave 25 — Property-based fuzz hardening', () => {
    describe('ClusterUri fuzzing', () => {
        it('round-trips arbitrary valid store + printable non-whitespace IDs', () => {
            fc.assert(
                fc.property(fc.constantFrom(...VALID_STORES), VALID_URI_ID, (store, id) => {
                    const uri = formatClusterUri(store, id);
                    expect(isClusterUri(uri)).toBe(true);
                    const parsed = parseClusterUri(uri);
                    expect(parsed.store).toBe(store);
                    expect(parsed.id).toBe(id);
                    expect(parsed.raw).toBe(uri);
                }),
                { numRuns: 300 },
            );
        });

        it('rejects IDs containing ASCII control chars, spaces, or DEL in both format and parse', () => {
            fc.assert(
                fc.property(
                    fc.constantFrom(...VALID_STORES),
                    fc.string({ maxLength: 12 }),
                    CONTROL_OR_SPACE,
                    fc.string({ maxLength: 12 }),
                    (store, prefix, badChar, suffix) => {
                        const badId = `${prefix}${badChar}${suffix}`;
                        expect(() => formatClusterUri(store, badId)).toThrow(ClusterUriError);
                        const rawUri = `cluster://${store}/${badId}`;
                        expect(isClusterUri(rawUri)).toBe(false);
                        expect(() => parseClusterUri(rawUri)).toThrow(ClusterUriError);
                    },
                ),
                { numRuns: 200 },
            );
        });

        it('isClusterUri agrees 100% with parseClusterUri for arbitrary strings', () => {
            fc.assert(
                fc.property(fc.string({ maxLength: 80 }), (candidate) => {
                    const ok = isClusterUri(candidate);
                    if (ok) {
                        expect(() => parseClusterUri(candidate)).not.toThrow();
                    } else {
                        expect(() => parseClusterUri(candidate)).toThrow(ClusterUriError);
                    }
                }),
                { numRuns: 400 },
            );
        });
    });

    describe('PolicyConfigValidator fuzzing', () => {
        it('validatePrincipal is total across arbitrary JSON values and rejects arrays', () => {
            fc.assert(
                fc.property(fc.jsonValue(), (val) => {
                    const res = validatePrincipal(val);
                    expect(typeof res).toBe('boolean');
                    if (Array.isArray(val)) {
                        expect(res).toBe(false);
                    }
                }),
                { numRuns: 300 },
            );
        });

        it('validatePolicyConfig fails closed with PolicyConfigError on arbitrary malformed JSON values', () => {
            fc.assert(
                fc.property(fc.jsonValue(), (val) => {
                    try {
                        const cfg = validatePolicyConfig(val);
                        expect(typeof cfg).toBe('object');
                        expect(cfg).not.toBeNull();
                        expect(Array.isArray(cfg)).toBe(false);
                    } catch (err) {
                        expect(err).toBeInstanceOf(PolicyConfigError);
                    }
                }),
                { numRuns: 300 },
            );
        });

        it('rejects prototype-pollution own-keys at root and nested levels', () => {
            fc.assert(
                fc.property(
                    fc.constantFrom('__proto__', 'constructor', 'prototype'),
                    fc.constantFrom('root', 'policy', 'trustZone', 'principal'),
                    fc.jsonValue(),
                    (badKey, location, payload) => {
                        const makePoison = (): Record<string, unknown> => {
                            const obj: Record<string, unknown> = {};
                            Object.defineProperty(obj, badKey, {
                                value: payload,
                                enumerable: true,
                                configurable: true,
                                writable: true,
                            });
                            return obj;
                        };

                        let doc: Record<string, unknown>;
                        if (location === 'root') {
                            doc = makePoison();
                        } else if (location === 'policy') {
                            const p = makePoison();
                            p.id = 'p1';
                            p.decision = 'allow';
                            doc = { policies: [p] };
                        } else if (location === 'trustZone') {
                            const tz = makePoison();
                            tz.id = 'external';
                            doc = { trustZones: [tz] };
                        } else {
                            const pr = makePoison();
                            pr.id = 'u1';
                            pr.name = 'User';
                            pr.roles = [];
                            pr.trustZone = 'ai-facing';
                            doc = { principal: pr };
                        }

                        expect(() => validatePolicyConfig(doc)).toThrow(PolicyConfigError);
                    },
                ),
                { numRuns: 100 },
            );
        });
    });

    describe('Integrity canonical serialization & hashing fuzzing', () => {
        it('canonicalSerialize emits valid JSON for arbitrary JSON values', () => {
            fc.assert(
                fc.property(fc.jsonValue(), (val) => {
                    const serialized = canonicalSerialize(val);
                    expect(() => JSON.parse(serialized)).not.toThrow();
                }),
                { numRuns: 300 },
            );
        });

        it('computeIntegrityHash is invariant to object key insertion order and existing integrityHash', () => {
            const safeKey = fc
                .string({ minLength: 1, maxLength: 12 })
                .filter((k) => k !== '__proto__' && k !== 'integrityHash');
            fc.assert(
                fc.property(
                    fc.dictionary(safeKey, fc.jsonValue(), { minKeys: 1, maxKeys: 10 }),
                    fc.string({ minLength: 1, maxLength: 64 }),
                    (dict, fakeHash) => {
                        const entries = Object.entries(dict);
                        const reversed = Object.fromEntries([...entries].reverse());
                        const h1 = computeIntegrityHash(dict);
                        const h2 = computeIntegrityHash(reversed);
                        const h3 = computeIntegrityHash({ ...dict, integrityHash: fakeHash });
                        expect(h1).toMatch(/^[0-9a-f]{64}$/);
                        expect(h1).toBe(h2);
                        expect(h1).toBe(h3);
                    },
                ),
                { numRuns: 250 },
            );
        });
    });

    describe('Redactor allowlist & path scrubbing fuzzing', () => {
        it('collapses arbitrary unknown sidecar fields on Entity and Artifact to RedactedMarker', () => {
            const sidecarKey = fc
                .string({ minLength: 1, maxLength: 16 })
                .filter(
                    (k) =>
                        ![
                            '__proto__',
                            'id',
                            'kind',
                            'name',
                            'attributes',
                            'version',
                            'createdAt',
                            'updatedAt',
                            'owner',
                            'filename',
                            'contentHash',
                            'mimeType',
                            'sizeBytes',
                            'storagePath',
                            'ingestedAt',
                        ].includes(k),
                );
            fc.assert(
                fc.property(sidecarKey, fc.jsonValue(), (extraKey, extraVal) => {
                    const baseEntity: Entity = {
                        id: 'e1',
                        kind: 'document',
                        name: 'Doc',
                        attributes: {},
                        version: 1,
                        createdAt: '2026-01-01T00:00:00.000Z',
                        updatedAt: '2026-01-01T00:00:00.000Z',
                        owner: 'canonical',
                    };
                    const dirtyEntity = { ...baseEntity, [extraKey]: extraVal } as Entity;
                    const redactedEntity = redactEntity(dirtyEntity, []) as unknown as Record<string, unknown>;
                    expect(isRedactedMarker(redactedEntity[extraKey])).toBe(true);

                    const baseArtifact: Artifact = {
                        id: 'a1',
                        filename: 'file.txt',
                        contentHash: 'abc',
                        mimeType: 'text/plain',
                        sizeBytes: 10,
                        version: 1,
                        storagePath: '/tmp/a1',
                        ingestedAt: '2026-01-01T00:00:00.000Z',
                        owner: 'artifact',
                    };
                    const dirtyArtifact = { ...baseArtifact, [extraKey]: extraVal } as Artifact;
                    const redactedArtifact = redactArtifact(dirtyArtifact, []) as unknown as Record<string, unknown>;
                    expect(isRedactedMarker(redactedArtifact[extraKey])).toBe(true);
                }),
                { numRuns: 200 },
            );
        });

        it('scrubs generated POSIX, Windows, and UNC filesystem paths from error messages', () => {
            const seg = fc
                .stringMatching(/^[A-Za-z0-9._-]{2,12}$/)
                .filter((s) => s !== '.' && s !== '..');
            fc.assert(
                fc.property(
                    fc.array(seg, { minLength: 2, maxLength: 5 }),
                    fc.constantFrom('posix', 'windows', 'unc'),
                    (segments, kind) => {
                        const pathStr =
                            kind === 'posix'
                                ? `/${segments.join('/')}`
                                : kind === 'windows'
                                  ? `C:\\${segments.join('\\')}`
                                  : `\\\\${segments[0]}\\${segments.slice(1).join('\\')}`;
                        const scrubbed = redactErrorMessage(new Error(`failed at ${pathStr} while reading`));
                        expect(scrubbed).toContain('<path>');
                        expect(scrubbed).not.toContain(pathStr);
                    },
                ),
                { numRuns: 200 },
            );
        });
    });

    describe('Tokenizer fuzzing', () => {
        it('tokenize and extractKeyTerms are total on arbitrary unicode strings and obey invariants', () => {
            fc.assert(
                fc.property(fc.string({ maxLength: 200 }), fc.integer({ min: 0, max: 20 }), (text, maxTerms) => {
                    const tokens = tokenize(text);
                    for (const t of tokens) {
                        expect(t.length).toBeGreaterThan(1);
                    }
                    const terms = extractKeyTerms(text, maxTerms);
                    expect(terms.length).toBeLessThanOrEqual(maxTerms);
                    expect(new Set(terms).size).toBe(terms.length);
                    for (const term of terms) {
                        expect(term.length).toBeGreaterThanOrEqual(3);
                        expect(STOP_WORDS.has(term)).toBe(false);
                    }
                }),
                { numRuns: 250 },
            );
        });
    });
});
