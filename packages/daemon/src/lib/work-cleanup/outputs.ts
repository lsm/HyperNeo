import { homedir } from 'node:os';
import { findCodexStatePath } from '../../storage/codex-desktop-read.ts';
import { bunCacheDirectory, cargoBuildDirectory, outputOwner } from '../work-locations.ts';
import { tryOutputRemoval } from './output-lease.ts';
import { retainedNpmExecSources } from './npm-exec-manifest.ts';
import { inspectNpmExecOutputs } from './npm-exec-output.ts';
import { OpenSessionPathLookupTimeout, OpenSessionPathPermissionDenied } from './session-paths.ts';
import { outsideCleanupScope, scopedCleanupPath } from './path-scope.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { open, rename, lstat, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { identity, registry, receipt, outputs } from './output-ownership.ts';
import { unverifiedWorkerIdentity } from '../worker-file-identity.ts';
import type { Database } from '../../storage/database.ts';
import {
  workCleanupReads,
  workCleanupWrites,
} from '../../storage/repositories/work-cleanup-worker.ts';
import type { WorkRef } from '../drivers/types.ts';
import { folderInUse } from '../drivers/work-placement.ts';

type SessionCheck = (
  path: string,
  workspace: string | undefined,
  originalRoot?: string,
  owners?: WorkRef[]
) => Promise<boolean>;
export type OutputObservation = { directory: string; files: number; bytes: number; reason: string };
type ObserveOutput = (observation: OutputObservation) => void;
const outputObservation = new AsyncLocalStorage<{ db: Database; observe: ObserveOutput }>();
export function withOutputObservation<T>(db: Database, observe: ObserveOutput, run: () => T): T {
  return outputObservation.run({ db, observe }, run);
}
const sessionChecks = new WeakMap<Database['gateway'], SessionCheck>();
export function setOutputSessionCheck(db: Database, check: SessionCheck) {
  sessionChecks.set(db.gateway, check);
}

async function missing(path: string) {
  return lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
}

const protectedName =
  /^(\.|.*(?:backup|draft|source|model|evidence|fixture|rollback|archive|snapshot|\.bak|\.keep|\.app))/i;
const protectedDirectory =
  /\.(?:xcresult|xcframework|framework|dsym|xctest|bundle|pkg|ipa|apk|aab)$/i;
const compilerFile =
  /\.(?:o|pcm|swiftmodule|swiftdoc|swiftsourceinfo|rmeta|rlib|class|pyc|tsbuildinfo)$/;
const bunPackageDirectory = /^[\w.-]+@\d+\.\d+\.\d+[^/]*@@@\d+$/;
const bunScopeDirectory = /^@[\w.-]+$/;
const cargoTag = 'CACHEDIR.TAG';
const cargoTagSignature = Buffer.from('Signature: 8a477f597d28d172789f06886806bc55');
const cargoMetadata = new Set(['.rustc_info.json', '.cargo-build-lock']);
const goDownloads =
  /^cache\/download\/(?:[\w.!~-]+\/)+@v\/v\d+\.\d+\.\d+[\w.+-]*\.(?:zip|ziphash|mod|info|lock)$/;
const npmCacheFiles =
  /^_cacache\/(?:content-v2\/sha512\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{124}|index-v5\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{60})$/;
const cacheFiles = new Map([
  ['go-build', /^([a-f0-9]{2})\/\1[a-f0-9]{62}-[ad]$/],
  ['go-mod', goDownloads],
  ['npm', npmCacheFiles],
  ['pnpm-store', /^v\d+\/files\/[a-f0-9]{2}\/[a-f0-9]{126}(?:-exec)?$/],
]);
const generatedFiles = {
  transpiler: /^[a-f0-9]{16}\.pile$/,
  modules: /(?:\.pcm$|^(?:modules)?\.timestamp$)/,
  stats: /\.sdkstatcache$/,
  intermediates: /\.(?:o|pcm|d|dia|swiftdeps|swiftmodule|swiftdoc|swiftsourceinfo)$/,
  resources: /\.flat$/,
  bun: /^[a-f0-9]{16}(?:-[a-f0-9]{16})?\.npm$/,
  packageFiles: /./,
  cargo: /./,
};
type GeneratedFiles = keyof typeof generatedFiles | RegExp;

function generatedChild(name: string, parent: string, generated?: GeneratedFiles) {
  if (generated === 'transpiler') return null;
  if (generated === 'bun') {
    if (bunPackageDirectory.test(name)) return 'packageFiles';
    if (basename(parent) === bunCacheDirectory && bunScopeDirectory.test(name)) return 'bun';
    return null;
  }
  if (generated === 'packageFiles') return generated;
  if (generated === 'cargo' && name === '.fingerprint') return generated;
  const checked = generated === 'resources' ? name.replace(/^(merge\w+)Resources$/, '$1') : name;
  return protectedName.test(checked) || protectedDirectory.test(checked) ? null : generated;
}

function generatedFilesIn(path: string, root: string, perJob: boolean): GeneratedFiles | undefined {
  const name = basename(path);
  const parent = dirname(path);
  if (parent === root && basename(dirname(root)) === 'builds') {
    if (name === bunCacheDirectory) return 'bun';
    if (name === cargoBuildDirectory) return 'cargo';
  }
  if (!perJob) return;
  if (
    basename(dirname(root)) === 'scratch' &&
    (path === join(root, 'cache', 'bun', '@t@') ||
      path.endsWith(join(sep, 'Library', 'Caches', 'bun', '@t@')))
  )
    return 'transpiler';
  if (basename(dirname(root)) === 'builds' && (parent === root || dirname(parent) === root)) {
    const cache = cacheFiles.get(name === 'cache' ? 'go-build' : name === 'mod' ? 'go-mod' : name);
    if (cache) return cache;
  }
  if (name === 'SDKExplicitPrecompiledModules' || name === 'ModuleCache.noindex') return 'modules';
  if (name === 'SDKStatCaches.noindex') return 'stats';
  if (name === 'Intermediates.noindex' && basename(parent) === 'Build') return 'intermediates';
  if (
    name === 'merged_res' &&
    basename(parent) === 'intermediates' &&
    basename(dirname(parent)) === 'build'
  )
    return 'resources';
}

async function outsideCheckout(root: string, path: string) {
  for (let directory = path; ; directory = dirname(directory)) {
    if (!(await missing(join(directory, '.git')))) return false;
    if (directory === root) return true;
  }
}

async function compileCache(path: string, name: string, original: string) {
  if (
    !/^[a-f0-9]{8}(?:[a-f0-9]{8})?$/.test(name) ||
    !/^v\d+\.\d+\.\d+-[a-z0-9_]+-[a-f0-9]+-\d+$/.test(basename(original)) ||
    basename(dirname(original)) !== 'node-compile-cache'
  )
    return false;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(4);
    if ((await handle.read(header)).bytesRead !== 4) return false;
    return header.readUInt32LE() === (name.length === 16 ? 0xb0bcace2 : 0x8adfdbb2);
  } finally {
    await handle.close();
  }
}

async function bunTranspilerCache(path: string, name: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat({ bigint: true });
    if (!file.isFile()) return false;
    const header = Buffer.alloc(102);
    if ((await handle.read(header)).bytesRead !== header.length) return false;
    const codeEnd = header.readBigUInt64LE(54);
    return (
      header.readUInt32LE(0) === 69 &&
      header.toString('hex', 22, 30) === name.slice(0, 16) &&
      header.readBigUInt64LE(30) === BigInt(header.length) &&
      header.readBigUInt64LE(38) + BigInt(header.length) === codeEnd &&
      codeEnd + header.readBigUInt64LE(62) === file.size
    );
  } finally {
    await handle.close();
  }
}

async function taggedCargoCache(path: string) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(() => null);
  if (!handle) return false;
  try {
    if (!(await handle.stat()).isFile()) return false;
    const header = Buffer.alloc(cargoTagSignature.length);
    return (
      (await handle.read(header)).bytesRead === header.length && header.equals(cargoTagSignature)
    );
  } finally {
    await handle.close();
  }
}

async function matchesGoModule(root: string, path: string, files: Map<string, string>) {
  const name = relative(root, path).split(sep).join('/');
  const match = /^([\w.!~-]+(?:\/[\w.!~-]+)*)@(v\d+\.\d+\.\d+[\w.+!-]*)$/.exec(name);
  if (!match) return false;
  const marker = join(root, 'cache/download', match[1], '@v', match[2] + '.ziphash');
  const stat = await lstat(marker).catch(() => null);
  if (
    !stat?.isFile() ||
    stat.size !== 47 ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (await realpath(marker)) !== marker
  )
    return false;
  const prefix = name.replace(/!([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const sum = createHash('sha256');
  for (const file of [...files.keys()].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b))
  )) {
    if (file.includes('\n')) return false;
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const hash = createHash('sha256');
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    } finally {
      await handle.close();
    }
    sum.update(
      hash.digest('hex') + '  ' + prefix + '/' + relative(path, file).split(sep).join('/') + '\n'
    );
  }
  return (await readFile(marker, 'utf8')) === 'h1:' + sum.digest('base64');
}

async function disposable(
  path: string,
  files: Map<string, string>,
  directories: string[],
  device: bigint,
  original = path,
  generated?: GeneratedFiles,
  signal?: AbortSignal,
  cacheRoot = path,
  retainedNpmSources?: Set<string> | null
): Promise<boolean> {
  signal?.throwIfAborted();
  const dir = await lstat(path, { bigint: true });
  if (
    dir.dev !== device ||
    Number(dir.uid) !== process.getuid?.() ||
    !dir.isDirectory() ||
    (await realpath(path)) !== path ||
    (generated && !(await missing(join(path, '.git'))))
  )
    return false;
  const tag =
    generated === 'cargo' && basename(original) === cargoBuildDirectory
      ? join(path, cargoTag)
      : undefined;
  if (tag && !(await taggedCargoCache(tag))) return false;
  let whole = true;
  const start = files.size;
  if (generated === npmCacheFiles && path === cacheRoot) {
    retainedNpmSources = await retainedNpmExecSources(path, dir, signal);
    const npm = await inspectNpmExecOutputs(path, dir, signal);
    for (const [file, metadata] of npm.files) files.set(file, metadata);
    directories.push(...npm.directories);
    if (npm.kept) whole = false;
  }
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (generated === npmCacheFiles && path === cacheRoot && entry.name === '_npx') continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      if (generated === goDownloads && /@v\d+\./.test(entry.name)) {
        const moduleFiles = new Map<string, string>();
        const dirs: string[] = [];
        if (
          (await disposable(child, moduleFiles, dirs, device, child, 'packageFiles', signal)) &&
          (await matchesGoModule(cacheRoot, child, moduleFiles))
        ) {
          for (const [file, stamp] of moduleFiles) files.set(file, stamp);
          directories.push(...dirs);
          continue;
        }
        whole = false;
        continue;
      }
      const childKind = generatedChild(entry.name, original, generated);
      if (
        childKind !== null &&
        (await disposable(
          child,
          files,
          directories,
          device,
          join(original, entry.name),
          childKind,
          signal,
          cacheRoot,
          retainedNpmSources
        ))
      )
        continue;
    } else if (entry.isFile()) {
      if (generated === npmCacheFiles) {
        const candidate = relative(cacheRoot, child).split(sep).join('/');
        if (
          retainedNpmSources === null
            ? candidate.startsWith('_cacache/content-v2/')
            : retainedNpmSources?.has(candidate)
        ) {
          whole = false;
          continue;
        }
      }
      const name = entry.name.replace(/\.swiftsourceinfo$/, '');
      const marker =
        (generated === 'modules' && name === '.timestamp') ||
        (generated === 'cargo' && cargoMetadata.has(entry.name));
      if (
        (generated === 'packageFiles' || marker || !protectedName.test(name)) &&
        (generated
          ? generated instanceof RegExp
            ? generated.test(relative(cacheRoot, child).split(sep).join('/'))
            : generatedFiles[generated].test(entry.name)
          : compilerFile.test(entry.name) || (await compileCache(child, entry.name, original)))
      ) {
        const file = await lstat(child, { bigint: true });
        if (file.isFile() && file.nlink === 1n && file.uid === dir.uid && file.dev === device) {
          if (generated === 'transpiler' && !(await bunTranspilerCache(child, entry.name))) {
            whole = false;
            continue;
          }
          files.set(child, [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':'));
          continue;
        }
      }
    }
    if (!generated) return false;
    whole = false;
  }
  if (tag && !whole) files.delete(tag);
  if (!whole || (generated && files.size === start)) return false;
  directories.push(path);
  return true;
}

async function* candidates(
  root: string,
  device: bigint,
  perJob: boolean,
  cargoOnly: boolean,
  signal?: AbortSignal
) {
  const start = cargoOnly ? join(root, cargoBuildDirectory) : root;
  if (cargoOnly && (await missing(start))) return;
  const pending = [{ path: start, ordinary: !cargoOnly }];
  for (const { path, ordinary } of pending) {
    signal?.throwIfAborted();
    const { dev, ino, uid } = await lstat(path, { bigint: true });
    if (dev !== device || Number(uid) !== process.getuid?.() || (await realpath(path)) !== path)
      continue;
    const generated = generatedFilesIn(path, root, perJob);
    if (ordinary || generated) {
      const files = new Map<string, string>();
      const directories: string[] = [];
      const whole = await disposable(path, files, directories, dev, path, generated, signal);
      if (whole || (generated && files.size)) {
        if (path === root || files.size)
          yield { canonical: path, files, directories, ino, generated, whole };
        continue;
      }
    }
    if (generated || !(await missing(join(path, '.git')))) continue;
    const discoverGenerated = perJob && basename(path) !== 'node_modules';
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        protectedName.test(entry.name) ||
        protectedDirectory.test(entry.name)
      )
        continue;
      const direct =
        path === root || (dirname(path) === root && entry.name === 'node-compile-cache');
      if (direct || (discoverGenerated && entry.name !== 'node_modules'))
        pending.push({ path: join(path, entry.name), ordinary: direct });
    }
  }
}

type OutputSweep = {
  signal?: AbortSignal;
  completed: Set<string>;
  deferred: Set<string>;
  timed<T>(operation: string, path: string, run: () => Promise<T>): Promise<T>;
  checkpoint(path: string): Promise<void>;
};

async function readOutputReceipt(path: string) {
  const entry = await lstat(path, { bigint: true });
  const uid = process.getuid?.();
  if (!entry.isFile() || entry.nlink !== 1n || (uid !== undefined && Number(entry.uid) !== uid))
    return null;
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.uid !== entry.uid ||
      stat.dev !== entry.dev ||
      stat.ino !== entry.ino ||
      stat.size < 1n ||
      stat.size > 32_768n
    )
      return null;
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    const { bytesRead } = await handle.read(buffer);
    const after = await handle.stat({ bigint: true });
    if (
      BigInt(bytesRead) !== stat.size ||
      after.nlink !== 1n ||
      after.size !== stat.size ||
      after.ctimeNs !== stat.ctimeNs ||
      after.mtimeNs !== stat.mtimeNs
    )
      return null;
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function reconcileInterruptedArchives(db: Database) {
  const interrupted = await db.gateway.call(workCleanupReads, 'interruptedArchives');
  if (!interrupted.length) return;
  const state = await findCodexStatePath(homedir(), true).catch(() => null);
  if (!state) return;
  const threads = await Promise.all(
    interrupted.map(({ id }) => db.readCodexThreadAsync(state, id).catch(() => null))
  );
  for (const [index, { id, directory }] of interrupted.entries()) {
    const thread = threads[index]?.thread;
    if (thread?.archived === 1 && thread.id === id && thread.folder === directory)
      await db.gateway.call(workCleanupWrites, 'reconcileCodexArchive', id, directory);
  }
}

export const releaseWorkerOutputs = (superpipe({})('work.outputs.release') as PipelineAPI)
  .input(['db', 'ref', 'observe', 'sweep'])
  .pipe(
    async (
      db: Database,
      ref: WorkRef | undefined,
      observe?: ObserveOutput,
      sweep?: OutputSweep
    ) => {
      const signal = sweep?.signal;
      const context = outputObservation.getStore();
      observe ??= context?.db.gateway === db.gateway ? context.observe : undefined;
      const occupied = sessionChecks.get(db.gateway);
      if (!occupied) return;
      const finished = (path?: string, workspace?: string) =>
        db.gateway.call(workCleanupReads, 'finishedOutputs', ref, path, workspace);
      const timeout = new Error('session_timeout');
      const timed =
        sweep?.timed ?? (<T>(_operation: string, _path: string, run: () => Promise<T>) => run());
      const { names, rows } = await timed('inventory', registry(), async () => {
        const names = new Set(await readdir(registry()).catch(() => []));
        if (!ref) await reconcileInterruptedArchives(db);
        return { names, rows: await finished() };
      });
      for (const { folder, job, owners } of rows) {
        const key = outputOwner(folder, job);
        for (const path of outputs(folder, job)) {
          signal?.throwIfAborted();
          if (sweep?.completed.has(path)) continue;
          if (sweep?.deferred.has(path)) {
            observe?.({ directory: path, files: 0, bytes: 0, reason: 'interrupted' });
            continue;
          }
          const claim = receipt(path);
          const cargoOnly = !names.has(basename(claim));
          if (cargoOnly && (job || basename(dirname(path)) !== 'builds')) {
            observe?.({ directory: path, files: 0, bytes: 0, reason: 'no_receipt' });
            continue;
          }
          let timedOut = false;
          let permissionDenied = false;
          let release: (() => void) | undefined;
          const observation = {
            directory: path,
            files: 0,
            bytes: 0,
            reason: 'no_disposable_files',
          };
          try {
            const owner = cargoOnly ? null : await readOutputReceipt(claim);
            if (!cargoOnly && owner === null) {
              observation.reason = 'invalid_receipt';
              continue;
            }
            const claimMatches = async () =>
              owner === null ? missing(claim) : owner === (await readOutputReceipt(claim));
            if (owner !== null && !owner.startsWith(key + '\n')) {
              observation.reason = 'receipt_owner_mismatch';
              continue;
            }
            const readRoot = async () => {
              if (process.platform === 'darwin') await scopedCleanupPath(path);
              return lstat(path, { bigint: true });
            };
            const present = await readRoot().catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });
            if (!present) {
              observation.reason = 'missing';
              if (cargoOnly) continue;
              release = tryOutputRemoval();
              if (!release) continue;
              if (await claimMatches()) await unlink(claim);
              continue;
            }
            if (owner === `${key}\n${unverifiedWorkerIdentity}`) {
              observation.reason = 'volume_binding_unverified';
              continue;
            }
            if (sweep) {
              sweep.deferred.add(path);
              await sweep.checkpoint(path);
            }
            const rootIdentity = await identity(key, path, scopedCleanupPath);
            if (!rootIdentity || (owner !== null && owner !== rootIdentity)) {
              observation.reason = 'identity_mismatch';
              continue;
            }
            const root = await scopedCleanupPath(path);
            const stillFinished = async () =>
              (await finished(path, folder)).some(
                (row) =>
                  row.folder === folder &&
                  row.job === job &&
                  (!job || JSON.stringify(row.owners) === JSON.stringify(owners))
              );
            const openFiles = (candidate: string) =>
              timed('open_files', path, () => folderInUse(candidate, true));
            const inSession = (candidate: string, original?: string) =>
              timed('sessions', path, async () => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                  return await Promise.race([
                    occupied(
                      candidate,
                      job ? undefined : folder,
                      original,
                      job ? owners : undefined
                    ),
                    new Promise<never>((_, reject) => {
                      timer = setTimeout(() => reject(timeout), 10_000);
                    }),
                  ]);
                } finally {
                  clearTimeout(timer);
                }
              });
            const jobs = candidates(root, present.dev, Boolean(job), cargoOnly, signal);
            for (;;) {
              const next = await timed('candidate_scan', path, () => jobs.next());
              if (next.done) break;
              const { canonical, files, directories, ino, generated, whole } = next.value;
              signal?.throwIfAborted();
              if ((await openFiles(root)) || (await inSession(root))) {
                observation.reason = 'in_use';
                break;
              }
              release = tryOutputRemoval();
              if (!release) {
                observation.reason = 'removal_busy';
                break;
              }
              if (
                !(await stillFinished()) ||
                rootIdentity !== (await identity(key, path, scopedCleanupPath)) ||
                !(await claimMatches()) ||
                (await scopedCleanupPath(canonical)) !== canonical ||
                !(await outsideCheckout(root, canonical))
              ) {
                observation.reason = 'changed_or_referenced';
                break;
              }
              const isolated = join(
                dirname(root),
                '.' + basename(path) + '-' + crypto.randomUUID()
              );
              signal?.throwIfAborted();
              await rename(canonical, isolated);
              try {
                const moved = await lstat(isolated, { bigint: true });
                if (
                  !moved.isDirectory() ||
                  moved.dev !== present.dev ||
                  moved.ino !== ino ||
                  (await openFiles(isolated))
                ) {
                  observation.reason = 'changed_or_in_use';
                  continue;
                }
                const current = new Map<string, string>();
                const dirs: string[] = [];
                if (
                  (await disposable(
                    isolated,
                    current,
                    dirs,
                    moved.dev,
                    canonical,
                    generated,
                    signal
                  )) !== whole ||
                  current.size !== files.size ||
                  dirs.length !== directories.length ||
                  [...current].some(
                    ([file, stamp]) => files.get(canonical + file.slice(isolated.length)) !== stamp
                  ) ||
                  !(await stillFinished())
                ) {
                  observation.reason = 'changed_or_referenced';
                  continue;
                }
                if (await inSession(isolated, root)) {
                  observation.reason = 'in_use';
                  break;
                }
                signal?.throwIfAborted();
                if (generated === goDownloads) {
                  for (const directory of dirs) {
                    if (!/@v\d+\./.test(relative(isolated, directory))) continue;
                    const handle = await open(
                      directory,
                      constants.O_DIRECTORY | constants.O_NOFOLLOW
                    );
                    try {
                      const { mode } = await handle.stat();
                      if (!(mode & 0o200)) await handle.chmod(mode | 0o200);
                    } finally {
                      await handle.close();
                    }
                  }
                }
                signal?.throwIfAborted();
                for (const [file, stamp] of current) {
                  await unlink(file);
                  observation.files++;
                  observation.bytes += Number(stamp.split(':')[2]);
                }
                for (const directory of dirs) await rmdir(directory);
                if (root === canonical) await unlink(claim);
                if (['no_disposable_files', 'retained_contents'].includes(observation.reason))
                  observation.reason = root === canonical ? 'removed' : 'retained_contents';
              } finally {
                if ((await missing(canonical)) && !(await missing(isolated)))
                  await rename(isolated, canonical);
                release();
                release = undefined;
              }
            }
          } catch (error) {
            timedOut = error === timeout || error instanceof OpenSessionPathLookupTimeout;
            permissionDenied = error instanceof OpenSessionPathPermissionDenied;
            observation.reason = outsideCleanupScope(error)
              ? 'outside_cleanup_scope'
              : timedOut
                ? 'session_timeout'
                : permissionDenied
                  ? 'session_permission_denied'
                  : 'error';
          } finally {
            release?.();
            if (
              observation.files &&
              observation.reason !== 'removed' &&
              observation.reason !== 'retained_contents'
            )
              observation.reason = `partially_removed_${observation.reason}`;
            observe?.(observation);
            if (sweep && !signal?.aborted) {
              const scanned = sweep.deferred.has(path);
              if (!timedOut) {
                sweep.deferred.delete(path);
                if (!permissionDenied && !observation.reason.endsWith('removal_busy'))
                  sweep.completed.add(path);
              }
              if (scanned || sweep.completed.size % 16 === 0) await sweep.checkpoint(path);
            }
          }
        }
      }
    },
    ['db', 'ref', 'observe', 'sweep'],
    'released'
  )
  .endAsync('released') as (
  db: Database,
  ref?: WorkRef,
  observe?: ObserveOutput,
  sweep?: OutputSweep
) => Promise<void>;
