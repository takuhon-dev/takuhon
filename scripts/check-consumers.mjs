#!/usr/bin/env node

/**
 * Checks the packages from the side of a project that installs them.
 *
 * The workspace builds, typechecks and tests against symlinked packages, so a
 * broken declaration file, a file missing from a tarball or a dependency range
 * that does not resolve can pass every other check. This script packs the
 * publishable packages, serves the tarballs from a local registry, installs them
 * with npm in throwaway projects outside the workspace, and typechecks, builds
 * and requests pages there.
 *
 * Usage, after `pnpm build`:
 *
 *   node scripts/check-consumers.mjs [case ...] [--keep]
 *
 * Without a case name it runs every case in parallel. `--keep` leaves the
 * projects on disk. Everything except the takuhon packages comes from the npm
 * registry, at the version npm picks for the range, as in a new project. Some
 * cases pin the lowest supported version instead.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const PROFILE = join(REPO, 'examples/minimal-profile/takuhon.json');
const PROFILE_NAME = 'Sam Lee';

/** The compilers a project may use. The scaffolds start at TypeScript 5.7. */
const TYPESCRIPT = { ts5: '5.7.3', ts6: '^6.0.3', ts7: '^7.1.2' };

const CASES = {
  exports: checkExports,
  'api-alone': checkApiAlone,
  'cloudflare-alone': checkCloudflareAlone,
  'cloudflare-scaffold': checkCloudflareScaffold,
  'vercel-scaffold': checkVercelScaffold,
  // The route a project set up from 1.4 has, at the lowest supported Hono 4.
  'vercel-hono-4': (ctx) => checkVercelRoute(ctx, { hono: '4.12.25' }, 'hono/vercel'),
  // The current route, at the lowest supported Hono 5.
  'vercel-hono-5': (ctx) =>
    checkVercelRoute(ctx, { hono: '5.0.0', '@hono/vercel': '^1.0.1' }, '@hono/vercel'),
};

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

/** Every executable runs, and every entry point loads in Node.js and typechecks. */
async function checkExports(ctx) {
  const entries = [];
  for (const { name, manifest } of ctx.packages.values()) {
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      if (typeof target === 'object') entries.push(name + subpath.slice(1));
    }
  }
  await ctx.install({
    ...ctx.takuhon(...ctx.packages.keys()),
    ...Object.fromEntries(
      Object.entries(TYPESCRIPT).map(([alias, range]) => [alias, `npm:typescript@${range}`]),
    ),
    '@cloudflare/workers-types': '^5.0.0',
    '@types/node': '^22.0.0',
    '@types/react': '^19.0.0',
    '@types/react-dom': '^19.0.0',
    react: '^19.0.0',
    'react-dom': '^19.0.0',
  });

  // Each in a project of its own: here the other packages would bring along a
  // dependency that its manifest lacks.
  for (const { name, manifest } of ctx.packages.values()) {
    if (!manifest.bin) continue;
    const alone = ctx.sibling(name.split('/').pop());
    await alone.install(alone.takuhon(name));
    for (const command of Object.keys(manifest.bin)) {
      const output = await alone.runBin(name, command, ['--help']);
      if (!new RegExp(`Usage:\\s+${command} `).test(output)) {
        throw new Error(`${command} of ${name} did not print its help: ${output.slice(0, 200)}`);
      }
    }
  }

  // `@takuhon/ui` imports its stylesheet, so only a bundler can load it.
  const loadable = entries.filter((entry) => !entry.startsWith('@takuhon/ui'));
  await ctx.write(
    'load.mjs',
    `for (const entry of ${JSON.stringify(loadable)}) {
  const names = Object.keys(await import(entry));
  if (names.length === 0) throw new Error(entry + ' exports nothing');
}
`,
  );
  await ctx.run('node', ['load.mjs']);

  // Workers and DOM globals conflict, so the Workers package gets its own file.
  const isWorkers = (entry) => entry.startsWith('@takuhon/cloudflare');
  const imports = (list) =>
    list.map((entry, i) => `import * as m${i} from '${entry}';\nvoid m${i};\n`).join('');
  await ctx.write('src/workers.ts', imports(entries.filter(isWorkers)));
  await ctx.write(
    'src/main.ts',
    `${imports(entries.filter((entry) => !isWorkers(entry)))}
import { schema, type Schema } from '@takuhon/core';
import schemaJson from '@takuhon/core/schema.json';

// The declaration bundler can rename keys when it inlines the JSON schema.
type Same<X, Y> = [X] extends [Y] ? ([Y] extends [X] ? true : false) : false;
export const schemaValue: Same<typeof schema, typeof schemaJson> = true;
export const schemaType: Same<Schema, typeof schemaJson> = true;
`,
  );
  const projects = {
    main: { file: 'src/main.ts', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: ['node', 'react'] },
    workers: { file: 'src/workers.ts', lib: ['ES2022'], types: ['@cloudflare/workers-types'] },
  };
  const configs = [];
  for (const [project, { file, lib, types }] of Object.entries(projects)) {
    for (const skipLibCheck of [true, false]) {
      const config = `tsconfig.${project}.${skipLibCheck ? 'skip' : 'full'}.json`;
      await ctx.write(config, tsconfig({ lib, types, skipLibCheck }, [file]));
      configs.push(config);
    }
  }
  const checks = await Promise.allSettled(
    configs.flatMap((config) =>
      Object.keys(TYPESCRIPT).map((alias) =>
        ctx.typecheck(config, { compiler: join(ctx.dir, 'node_modules', alias) }),
      ),
    ),
  );
  const failures = checks.filter(({ status }) => status === 'rejected');
  if (failures.length > 0) {
    throw new Error(failures.map(({ reason }) => reason.message).join('\n'));
  }
}

/** `@takuhon/api` as the only dependency: npm installs the Hono peer. */
async function checkApiAlone(ctx) {
  await ctx.install({ ...ctx.takuhon('@takuhon/api'), ...NODE_TYPES });
  await ctx.singleHono('5');
  await ctx.write(
    'main.ts',
    `import { createPublicApp } from '@takuhon/api';

type Storage = Parameters<typeof createPublicApp>[0]['storage'];

export const app = (storage: Storage) => createPublicApp({ storage });
`,
  );
  await ctx.write('tsconfig.json', tsconfig({}, ['main.ts']));
  await ctx.typecheck('tsconfig.json');

  await ctx.write(
    'main.mjs',
    `import { createPublicApp } from '@takuhon/api';

export const app = (storage) => createPublicApp({ storage });
`,
  );
  const { app } = await ctx.import('main.mjs');
  const data = JSON.parse(await readFile(PROFILE, 'utf8'));
  const api = app({ getProfile: () => Promise.resolve({ data, version: '1' }) });
  await expectProfile((path) => api.request(path));
}

/** `@takuhon/cloudflare` as the only takuhon dependency. */
async function checkCloudflareAlone(ctx) {
  await ctx.install({
    ...ctx.takuhon('@takuhon/cloudflare'),
    '@cloudflare/workers-types': '^5.0.0',
    ...NODE_TYPES,
  });
  await ctx.singleHono('5');
  await ctx.write(
    'src/index.ts',
    `import { createTakuhonWorker } from '@takuhon/cloudflare';

export default createTakuhonWorker({
  fallback: () => {
    throw new Error('no profile');
  },
}) satisfies ExportedHandler<never>;
`,
  );
  await ctx.write(
    'tsconfig.json',
    tsconfig({ lib: ['ES2022'], types: ['@cloudflare/workers-types'] }, ['src/index.ts']),
  );
  await ctx.typecheck('tsconfig.json');
}

/** The project `create-takuhon` writes for Cloudflare, bundled by Wrangler. */
async function checkCloudflareScaffold(ctx) {
  await ctx.scaffold('cloudflare');
  await ctx.singleHono('5');
  await ctx.run('npx', ['--no-install', 'wrangler', 'deploy', '--dry-run', '--outdir', 'out']);
  await ctx.typecheck('tsconfig.json', { compiler: await ctx.typescript() });

  // The bundle needs no Workers module, so Node.js can answer for the Worker.
  // An empty KV makes it serve the profile in the project.
  const { default: worker } = await ctx.import('out/index.js');
  const TAKUHON_KV = {
    getWithMetadata: () => Promise.resolve({ value: null, metadata: null }),
  };
  await expectProfile((path) =>
    worker.fetch(new Request(`http://localhost${path}`), { TAKUHON_KV }),
  );
}

/** The project `create-takuhon` writes for Vercel, built and served by Next.js. */
async function checkVercelScaffold(ctx) {
  await ctx.scaffold('vercel');
  await ctx.singleHono('5');
  await ctx.run('npm', ['run', 'build']);
  // With port 0 Next.js takes a free port and prints the address it listens on.
  await ctx.serve('npm', ['run', 'start', '--', '--port', '0'], (origin) =>
    expectProfile((path) => fetch(origin + path)),
  );
}

/** The route from the `@takuhon/vercel` README, without Next.js. */
async function checkVercelRoute(ctx, dependencies, handleFrom) {
  await ctx.install({ ...ctx.takuhon('@takuhon/vercel'), ...dependencies, ...NODE_TYPES });
  await ctx.singleHono(dependencies.hono);
  await ctx.copyProfile();
  const route = (
    attributes,
  ) => `import { BundledTakuhonStorage, createTakuhonVercelApp } from '@takuhon/vercel';
import { handle } from '${handleFrom}';
import profile from './takuhon.json'${attributes};

const app = createTakuhonVercelApp({ storage: new BundledTakuhonStorage(profile) });

export const GET = handle(app);
`;
  await ctx.write('route.ts', route(''));
  await ctx.write('tsconfig.json', tsconfig({ lib: ['ES2022', 'DOM'] }, ['route.ts']));
  await ctx.typecheck('tsconfig.json');

  await ctx.write('route.mjs', route(` with { type: 'json' }`));
  const { GET } = await ctx.import('route.mjs');
  await expectProfile((path) => GET(new Request(`http://localhost${path}`)));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NODE_TYPES = { '@types/node': '^22.0.0', typescript: '^5.7.0' };

function tsconfig(compilerOptions, files) {
  return JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      resolveJsonModule: true,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node'],
      ...compilerOptions,
    },
    files,
  });
}

/** The page, through its JSON-LD, and the read API answer with the profile. */
async function expectProfile(request) {
  const expectName = async (path, expectedType, nameIn) => {
    const response = await request(path);
    const type = response.headers.get('content-type') ?? 'no content type';
    const body = await response.text();
    let name;
    try {
      name = nameIn(body);
    } catch {
      // Not the expected format, so there is no name to compare.
    }
    if (response.status !== 200 || !type.startsWith(expectedType) || name !== PROFILE_NAME) {
      throw new Error(`GET ${path} answered ${response.status}, ${type}: ${body.slice(0, 200)}`);
    }
  };
  await expectName('/', 'text/html', (html) => {
    const [, jsonLd] = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html);
    return JSON.parse(jsonLd)[0].mainEntity.name;
  });
  await expectName(
    '/api/profile',
    'application/json',
    (json) => JSON.parse(json).data.profile.displayName,
  );
}

const ENV = {
  ...process.env,
  CI: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  WRANGLER_SEND_METRICS: 'false',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_ignore_scripts: 'true',
};

/** Runs a command and resolves with its output, or rejects with it. */
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}\n${output}`));
    });
  });
}

/** Signals a detached command together with the processes it started. */
function stopGroup({ pid }, signal) {
  if (pid === undefined) return; // It never started.
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error; // ESRCH: all of them have ended.
  }
}

/** Packs every publishable package and returns its tarball and packed manifest. */
async function pack(destination) {
  const packages = new Map();
  for (const group of ['packages', 'adapters']) {
    for (const entry of await readdir(join(REPO, group))) {
      const dir = join(REPO, group, entry);
      // Not everything here is a package: macOS leaves .DS_Store files.
      if (!existsSync(join(dir, 'package.json'))) continue;
      const source = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (source.private) continue;
      await run('pnpm', ['pack', '--pack-destination', destination], dir);
      const file = `${source.name.replace('@', '').replace('/', '-')}-${source.version}.tgz`;
      // In the packed manifest pnpm has replaced the workspace ranges.
      const manifest = await run('tar', ['-xOzf', file, 'package/package.json'], destination);
      packages.set(source.name, {
        name: source.name,
        manifest: JSON.parse(manifest),
        file,
        content: await readFile(join(destination, file)),
      });
    }
  }
  return packages;
}

/**
 * Serves the packed `@takuhon/*` packages as the npm registry would after a
 * release, so npm resolves the ranges that the packages and scaffolds ask for.
 */
async function serveRegistry(packages) {
  const files = new Map([...packages.values()].map(({ file, content }) => [file, content]));
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url.slice(1));
    if (files.has(path)) {
      response.end(files.get(path));
    } else if (packages.has(path)) {
      const { name, manifest, file, content } = packages.get(path);
      const integrity = `sha512-${createHash('sha512').update(content).digest('base64')}`;
      const { version } = manifest;
      const dist = { tarball: `${registry}/${file}`, integrity };
      // npm must not reuse this answer in a later run on the same port.
      response.setHeader('cache-control', 'no-store');
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: version },
          versions: { [version]: { ...manifest, dist } },
        }),
      );
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const registry = `http://127.0.0.1:${server.address().port}`;
  return {
    registry,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

class Context {
  constructor(name, root, packages, registry) {
    this.name = name;
    this.root = root;
    this.dir = join(root, name);
    this.packages = packages;
    this.registry = registry;
  }

  /** Another project, for a tool that must not end up in this one. */
  sibling(suffix) {
    return new Context(`${this.name}-${suffix}`, this.root, this.packages, this.registry);
  }

  /**
   * Dependency entries for the packed versions of the named packages. The local
   * registry covers the scope, so the unscoped packages come from their file.
   */
  takuhon(...names) {
    return Object.fromEntries(
      names.map((name) => {
        const { manifest, file } = this.packages.get(name);
        return [name, name.startsWith('@') ? manifest.version : `file:${join(this.root, file)}`];
      }),
    );
  }

  run(command, args) {
    return run(command, args, this.dir);
  }

  /**
   * Runs an executable of an installed package. `npx` could run another one: the
   * bare-name packages and `@takuhon/cli` provide the same commands, and npm
   * links only one of them.
   */
  async runBin(name, command, args) {
    const file = join(
      this.dir,
      'node_modules',
      name,
      this.packages.get(name).manifest.bin[command],
    );
    // As npm does when it links the command.
    await chmod(file, 0o755);
    return this.run(file, args);
  }

  async write(path, content) {
    await mkdir(dirname(join(this.dir, path)), { recursive: true });
    await writeFile(join(this.dir, path), content);
  }

  async copyProfile() {
    await this.write('takuhon.json', await readFile(PROFILE, 'utf8'));
  }

  /** Writes a project with the dependencies, then installs it. */
  async install(dependencies) {
    await this.write(
      'package.json',
      JSON.stringify({ private: true, type: 'module', dependencies }),
    );
    await this.npmInstall();
  }

  async npmInstall() {
    await this.run('npm', ['install', `--@takuhon:registry=${this.registry}`]);
  }

  /** Writes a project with the packed `create-takuhon`, then installs it. */
  async scaffold(platform) {
    const tool = this.sibling('tool');
    await tool.install(tool.takuhon('create-takuhon'));
    await tool.runBin('create-takuhon', 'create-takuhon', [
      this.dir,
      '--platform',
      platform,
      '--license',
      'CC-BY-4.0',
    ]);
    await this.npmInstall();
  }

  /** Loads a module of the project into this process. */
  import(path) {
    return import(pathToFileURL(join(this.dir, path)).href);
  }

  /** Installs a compiler next to the project, for scaffolds that bring none. */
  async typescript() {
    const tool = this.sibling('typescript');
    await tool.install({ typescript: NODE_TYPES.typescript });
    return join(tool.dir, 'node_modules/typescript');
  }

  /**
   * The project and the takuhon packages must share one Hono: apps made with
   * two copies do not fit together. Other packages may bring their own, as the
   * MCP SDK does.
   */
  async singleHono(version) {
    // `--long` adds the path of each copy: two of them can have the same version.
    const tree = JSON.parse(await this.run('npm', ['ls', 'hono', '--all', '--json', '--long']));
    const found = new Map();
    const visit = ({ dependencies = {} }, shares) => {
      for (const [name, node] of Object.entries(dependencies)) {
        if (name === 'hono' && shares) found.set(node.path, node.version);
        visit(node, this.packages.has(name));
      }
    };
    visit(tree, true);
    const [only] = found.values();
    if (found.size !== 1 || !`${only}.`.startsWith(`${version}.`)) {
      const copies = [...found].map(([path, copy]) => `${copy} at ${path}`);
      throw new Error(`expected one Hono ${version}, found ${copies.join(', ') || 'none'}`);
    }
  }

  async typecheck(config, { compiler = join(this.dir, 'node_modules/typescript') } = {}) {
    await this.run('node', [join(compiler, 'bin/tsc'), '-p', config]);
  }

  /**
   * Starts a Next.js server, runs `check` with the address it prints, then stops
   * it. The server must keep running and the check must finish within 30 seconds.
   */
  async serve(command, args, check) {
    const child = spawn(command, args, {
      cwd: this.dir,
      env: ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let output = '';
    child.stderr.on('data', (chunk) => (output += chunk));
    const origin = new Promise((resolve) => {
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
        stdout += chunk;
        const [, printed] = /- Local: +(http:\/\/localhost:\d+)\s/.exec(stdout) ?? [];
        if (printed) resolve(printed);
      });
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    let timer;
    try {
      await Promise.race([
        origin.then(check),
        new Promise((_, reject) => child.once('error', reject)),
        closed.then(() => Promise.reject(new Error('the server stopped'))),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('no answer within 30 seconds')), 30_000);
        }),
      ]);
    } catch (error) {
      throw new Error(`${command} ${args.join(' ')}: ${error.message}\n${output}`);
    } finally {
      clearTimeout(timer);
      stopGroup(child, 'SIGTERM');
      timer = setTimeout(() => stopGroup(child, 'SIGKILL'), 5_000);
      await closed;
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const selected = [...new Set(args.filter((arg) => arg !== '--keep'))];
const unknown = selected.filter((name) => !Object.hasOwn(CASES, name));
if (unknown.length > 0) {
  console.error(`Unknown case: ${unknown.join(', ')}. Cases: ${Object.keys(CASES).join(', ')}`);
  process.exit(2);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'takuhon-consumers-')));
let failed = 0;
let server;
try {
  const packages = await pack(root);
  server = await serveRegistry(packages);
  const names = selected.length > 0 ? selected : Object.keys(CASES);
  await Promise.all(
    names.map(async (name) => {
      const started = Date.now();
      const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
      try {
        await CASES[name](new Context(name, root, packages, server.registry));
        console.log(`ok    ${name} (${seconds()})`);
      } catch (error) {
        failed += 1;
        console.error(`FAIL  ${name} (${seconds()})\n${error.message}\n`);
      }
    }),
  );
} finally {
  server?.close();
  if (keep) console.log(`Projects kept in ${root}`);
  else await rm(root, { recursive: true, force: true });
}
process.exitCode = failed > 0 ? 1 : 0;
