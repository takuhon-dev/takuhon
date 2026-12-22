#!/usr/bin/env node

/**
 * Checks the packages from the side of a project that installs them.
 *
 * The workspace builds, typechecks and tests against symlinked packages, so a
 * broken declaration file, a file missing from a tarball or a dependency range
 * that does not resolve can pass every other check. This script packs the
 * publishable packages, installs the tarballs with npm in throwaway projects
 * outside the workspace, and typechecks, builds and requests pages there.
 *
 * Usage, after `pnpm build`:
 *
 *   node scripts/check-consumers.mjs [case ...] [--keep]
 *
 * Without a case name it runs every case in parallel. `--keep` leaves the
 * projects on disk. Everything except the takuhon packages comes from the npm
 * registry, at the versions a new project would get today.
 */

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const PROFILE = join(REPO, 'examples/minimal-profile/takuhon.json');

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

/** Every entry point of every package loads in Node.js and typechecks. */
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
  const checks = [];
  for (const [project, { file, lib, types }] of Object.entries(projects)) {
    for (const skipLibCheck of [true, false]) {
      const config = `tsconfig.${project}.${skipLibCheck ? 'skip' : 'full'}.json`;
      await ctx.write(config, tsconfig({ lib, types, skipLibCheck }, [file]));
      for (const alias of Object.keys(TYPESCRIPT)) {
        checks.push(ctx.typecheck(config, { compiler: join(ctx.dir, 'node_modules', alias) }));
      }
    }
  }
  await Promise.all(checks);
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
  const port = await freePort();
  await ctx.serve(['npm', ['run', 'start', '--', '--port', String(port)]], async () => {
    await expectProfile((path) => fetch(`http://localhost:${port}${path}`));
  });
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

/** The page and the read API answer with the profile. */
async function expectProfile(request) {
  const page = await request('/');
  const html = await page.text();
  if (page.status !== 200 || !html.includes('application/ld+json')) {
    throw new Error(`GET / answered ${page.status} without the profile page`);
  }
  const api = await request('/api/profile');
  const body = await api.text();
  if (api.status !== 200 || !body.includes('Sam Lee')) {
    throw new Error(`GET /api/profile answered ${api.status}: ${body.slice(0, 200)}`);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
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

/** Packs every publishable package and returns its manifest and tarball. */
async function pack(destination) {
  const packages = new Map();
  for (const group of ['packages', 'adapters']) {
    for (const dir of await readdir(join(REPO, group))) {
      const manifest = JSON.parse(await readFile(join(REPO, group, dir, 'package.json'), 'utf8'));
      if (manifest.private) continue;
      const file = `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`;
      packages.set(manifest.name, {
        name: manifest.name,
        manifest,
        spec: `file:${join(destination, file)}`,
      });
      await run('pnpm', ['pack', '--pack-destination', destination], join(REPO, group, dir));
    }
  }
  return packages;
}

class Context {
  constructor(name, root, packages) {
    this.name = name;
    this.dir = join(root, name);
    this.packages = packages;
  }

  /** Dependency entries that point the named packages at their tarballs. */
  takuhon(...names) {
    return Object.fromEntries(names.map((name) => [name, this.packages.get(name).spec]));
  }

  run(command, args) {
    return run(command, args, this.dir);
  }

  async write(path, content) {
    await mkdir(dirname(join(this.dir, path)), { recursive: true });
    await writeFile(join(this.dir, path), content);
  }

  async copyProfile() {
    await this.write('takuhon.json', await readFile(PROFILE, 'utf8'));
  }

  /**
   * Installs the project. The overrides make the takuhon packages depend on
   * each other's tarballs, not on the versions already published.
   */
  async install(dependencies, manifest = {}) {
    const overrides = this.takuhon(...this.packages.keys());
    await this.write(
      'package.json',
      JSON.stringify({ private: true, type: 'module', ...manifest, dependencies, overrides }),
    );
    await this.run('npm', ['install']);
  }

  /** Writes a project with the packed \`create-takuhon\`, then installs it. */
  async scaffold(platform) {
    const tool = new Context(`${this.name}-tool`, dirname(this.dir), this.packages);
    await tool.install(tool.takuhon('create-takuhon'));
    await tool.run('npx', [
      '--no-install',
      'create-takuhon',
      this.dir,
      '--platform',
      platform,
      '--license',
      'CC-BY-4.0',
    ]);
    const { dependencies, ...manifest } = JSON.parse(
      await readFile(join(this.dir, 'package.json'), 'utf8'),
    );
    const own = Object.keys(dependencies).filter((name) => this.packages.has(name));
    await this.install({ ...dependencies, ...this.takuhon(...own) }, manifest);
  }

  /** Loads a module of the project into this process. */
  import(path) {
    return import(pathToFileURL(join(this.dir, path)).href);
  }

  /** Installs a compiler next to the project, for scaffolds that bring none. */
  async typescript() {
    const tool = new Context(`${this.name}-typescript`, dirname(this.dir), this.packages);
    await tool.install({ typescript: NODE_TYPES.typescript });
    return join(tool.dir, 'node_modules/typescript');
  }

  /**
   * The project and the takuhon packages must share one Hono: apps made with
   * two copies do not fit together. Other packages may bring their own, as the
   * MCP SDK does.
   */
  async singleHono(version) {
    const tree = JSON.parse(await this.run('npm', ['ls', 'hono', '--all', '--json']));
    const found = new Set();
    const visit = ({ dependencies = {} }, shares) => {
      for (const [name, node] of Object.entries(dependencies)) {
        if (name === 'hono' && shares) found.add(node.version);
        visit(node, this.packages.has(name));
      }
    };
    visit(tree, true);
    const [only] = found;
    if (found.size !== 1 || !`${only}.`.startsWith(`${version}.`)) {
      throw new Error(`expected one Hono ${version}, found ${[...found].join(', ') || 'none'}`);
    }
  }

  async typecheck(config, { compiler = join(this.dir, 'node_modules/typescript') } = {}) {
    await this.run('node', [join(compiler, 'bin/tsc'), '-p', config]);
  }

  /** Runs `check` while the command serves, retrying until it answers. */
  async serve([command, args], check) {
    const child = spawn(command, args, { cwd: this.dir, env: ENV, detached: true });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          await check();
          return;
        } catch (error) {
          if (Date.now() > deadline || child.exitCode !== null) {
            throw new Error(`${error.message}\n${output}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    } finally {
      // The negative pid stops the server npm started along with npm itself.
      if (child.exitCode === null) {
        const closed = new Promise((resolve) => child.once('close', resolve));
        process.kill(-child.pid);
        await closed;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const selected = args.filter((arg) => arg !== '--keep');
const unknown = selected.filter((name) => !(name in CASES));
if (unknown.length > 0) {
  console.error(`Unknown case: ${unknown.join(', ')}. Cases: ${Object.keys(CASES).join(', ')}`);
  process.exit(2);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'takuhon-consumers-')));
let failed = 0;
try {
  const packages = await pack(root);
  const names = selected.length > 0 ? selected : Object.keys(CASES);
  await Promise.all(
    names.map(async (name) => {
      const started = Date.now();
      const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
      try {
        await CASES[name](new Context(name, root, packages));
        console.log(`ok    ${name} (${seconds()})`);
      } catch (error) {
        failed += 1;
        console.error(`FAIL  ${name} (${seconds()})\n${error.message}\n`);
      }
    }),
  );
} finally {
  if (keep) console.log(`Projects kept in ${root}`);
  else await rm(root, { recursive: true, force: true });
}
process.exitCode = failed > 0 ? 1 : 0;
