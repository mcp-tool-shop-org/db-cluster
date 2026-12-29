#!/usr/bin/env node
/**
 * Manifest & CI parity gate (fd9944fd).
 *
 * Verifies four invariants on every run:
 *   1. Every bare package import in `src/` is declared in `dependencies` or `optionalDependencies`.
 *   2. No `@types/*` package appears in runtime `dependencies`.
 *   3. `engines.node` in `package.json` is at least as strict as every runtime
 *      dependency engine bound in `package-lock.json`.
 *   4. The Node major version in `.github/workflows/release.yml` appears in the
 *      `.github/workflows/ci.yml` test matrix.
 *
 * Usage: node scripts/check-manifest.mjs
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..');

const NODE_BUILTINS = new Set([
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
]);

/** Parse the minimum (major, minor) tuple from a simple >=X[.Y[.Z]] bound. */
export function parseMinNodeVersion(range) {
    if (typeof range !== 'string') return null;
    const match = range.match(/>=\s*(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2] ?? 0)];
}

/** Returns true if `a` >= `b` as [major, minor] tuples. */
export function versionGte(a, b) {
    if (a[0] !== b[0]) return a[0] > b[0];
    return a[1] >= b[1];
}

/** Extract the package name from a bare ESM import specifier. */
export function extractPackageName(specifier) {
    if (
        specifier.startsWith('.') ||
        specifier.startsWith('/') ||
        specifier.startsWith('node:') ||
        NODE_BUILTINS.has(specifier)
    ) {
        return null;
    }
    if (specifier.startsWith('@')) {
        const parts = specifier.split('/');
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
    }
    return specifier.split('/')[0];
}

/** Walk `dir` recursively for `.ts` files. */
function findTsFiles(dir) {
    const out = [];
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = join(entry.parentPath ?? dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...findTsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
            out.push(full);
        }
    }
    return out;
}

/** Extract runtime (non-`import type`) bare import specifiers from a TS file. */
export function extractRuntimeImports(source) {
    const specifiers = new Set();
    // Strip block comments and line comments to avoid matching prose.
    const cleaned = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');

    const staticRe = /\bimport\s+(?!type\b)[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = staticRe.exec(cleaned)) !== null) {
        specifiers.add(m[1]);
    }
    const sideEffectRe = /\bimport\s+['"]([^'"]+)['"]/g;
    while ((m = sideEffectRe.exec(cleaned)) !== null) {
        specifiers.add(m[1]);
    }
    const dynamicRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dynamicRe.exec(cleaned)) !== null) {
        specifiers.add(m[1]);
    }
    return [...specifiers];
}

/** Parse Node matrix majors from ci.yml and release Node major from release.yml. */
export function parseWorkflowNodeVersions(ciYaml, releaseYaml) {
    const ciMajors = new Set();
    const matrixRe = /(?:node|node-version)\s*:\s*\[([^\]]+)\]/g;
    let m;
    while ((m = matrixRe.exec(ciYaml)) !== null) {
        for (const token of m[1].split(',')) {
            const num = Number(token.replace(/['"\s]/g, ''));
            if (Number.isInteger(num) && num > 0) ciMajors.add(num);
        }
    }
    const releaseMatch = releaseYaml.match(/node-version\s*:\s*['"]?(\d+)['"]?/);
    const releaseMajor = releaseMatch ? Number(releaseMatch[1]) : null;
    return { ciMajors: [...ciMajors], releaseMajor };
}

/** Run all four manifest/CI invariants against a repo root directory. */
export function checkManifest(rootDir = DEFAULT_ROOT) {
    const errors = [];
    const pkgPath = join(rootDir, 'package.json');
    const lockPath = join(rootDir, 'package-lock.json');
    const ciPath = join(rootDir, '.github', 'workflows', 'ci.yml');
    const releasePath = join(rootDir, '.github', 'workflows', 'release.yml');

    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    const deps = pkg.dependencies ?? {};
    const optDeps = pkg.optionalDependencies ?? {};
    const declaredRuntime = new Set([...Object.keys(deps), ...Object.keys(optDeps)]);

    // 1. No @types/* in runtime dependencies
    for (const name of Object.keys(deps)) {
        if (name.startsWith('@types/')) {
            errors.push(`Runtime dependency '${name}' must be in devDependencies, not dependencies.`);
        }
    }

    // 2. Every bare runtime import in src/ is declared in dependencies or optionalDependencies
    const srcFiles = findTsFiles(join(rootDir, 'src'));
    for (const file of srcFiles) {
        const content = readFileSync(file, 'utf-8');
        for (const spec of extractRuntimeImports(content)) {
            const pkgName = extractPackageName(spec);
            if (!pkgName) continue;
            if (pkgName === pkg.name) continue;
            if (!declaredRuntime.has(pkgName)) {
                errors.push(`Undeclared runtime import '${pkgName}' in ${file.slice(rootDir.length + 1)}`);
            }
        }
    }

    // 3. engines.node is at least as strict as every runtime dependency engine bound in package-lock.json
    const pkgNodeMin = parseMinNodeVersion(pkg.engines?.node);
    if (!pkgNodeMin) {
        errors.push(`package.json missing parseable engines.node bound (got ${JSON.stringify(pkg.engines?.node)}).`);
    } else if (existsSync(lockPath)) {
        const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
        const packages = lock.packages ?? {};
        for (const depName of declaredRuntime) {
            const entry = packages[`node_modules/${depName}`];
            const depNodeMin = parseMinNodeVersion(entry?.engines?.node);
            if (depNodeMin && !versionGte(pkgNodeMin, depNodeMin)) {
                errors.push(
                    `engines.node '${pkg.engines.node}' is looser than runtime dependency '${depName}' requirement '${entry.engines.node}'.`,
                );
            }
        }
    }

    // 4. Release Node major is present in CI matrix
    if (existsSync(ciPath) && existsSync(releasePath)) {
        const ciYaml = readFileSync(ciPath, 'utf-8');
        const releaseYaml = readFileSync(releasePath, 'utf-8');
        const { ciMajors, releaseMajor } = parseWorkflowNodeVersions(ciYaml, releaseYaml);
        if (releaseMajor !== null && !ciMajors.includes(releaseMajor)) {
            errors.push(
                `release.yml uses Node ${releaseMajor}, which is absent from ci.yml matrix [${ciMajors.join(', ')}].`,
            );
        }
    }

    return { ok: errors.length === 0, errors };
}

const isDirect =
    process.argv[1] &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirect) {
    const res = checkManifest();
    if (!res.ok) {
        console.error('Manifest/CI parity check FAILED:');
        for (const err of res.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }
    console.log('Manifest/CI parity check OK');
}
