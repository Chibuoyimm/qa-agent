import { lstat, readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { bindingName, parseAllowedOrigins } from './contract.js';
import {
  configureAccounts,
  generateAccounts,
  readAccountRecords,
  type TemporaryAccount
} from './accounts.js';

export type FixtureProfile = {
  id: string;
  name: string;
  description: string;
  origins: string[];
  secret_refs: string[];
  project_id?: string;
  accounts?: TemporaryAccount[];
  sample_accounts?: number;
  record_ids?: string[];
  counts?: string[];
  inspect?: string[];
  transition?: string;
  advance?: string[];
  prepare: string[];
  cleanup: string[];
  environment?: string[];
  timeout_ms?: number;
};
export async function loadFixtures(path?: string): Promise<FixtureProfile[]> {
  if (!path) return [];
  const raw = await readFile(path, 'utf8');
  if (Buffer.byteLength(raw) > 65536) throw new Error('Fixture configuration too large');
  const profiles: unknown = JSON.parse(raw);
  if (!Array.isArray(profiles) || profiles.length > 20)
    throw new Error('Invalid fixture configuration');
  const seen = new Set<string>();
  for (const p of profiles) {
    if (
      !p ||
      typeof p.id !== 'string' ||
      !bindingName.test(p.id) ||
      seen.has(p.id) ||
      typeof p.name !== 'string' ||
      !Array.isArray(p.origins) ||
      !p.origins.length ||
      !Array.isArray(p.secret_refs) ||
      p.secret_refs.length > 50 ||
      p.secret_refs.some(
        (s: unknown) => typeof s !== 'string' || !/^QA_TEST_[A-Z0-9_]{1,92}$/.test(s)
      )
    )
      throw new Error('Invalid fixture profile');
    seen.add(p.id);
    for (const origin of p.origins)
      if (typeof origin !== 'string' || !parseAllowedOrigins(origin).has(origin))
        throw new Error('Invalid fixture origin');
    if (p.accounts !== undefined) {
      configureAccounts(p);
      if (seen.has(p.id)) throw new Error('Duplicate account profile');
      seen.add(p.id);
    } else if (
      p.project_id !== undefined ||
      p.record_ids !== undefined ||
      p.counts !== undefined ||
      p.transition !== undefined ||
      p.sample_accounts !== undefined
    ) {
      throw new Error('Project and record IDs require a temporary account profile');
    }
    if (Boolean(p.counts?.length) !== (p.inspect !== undefined))
      throw new Error('Account counts need an inspector');
    if (Boolean(p.transition) !== (p.advance !== undefined))
      throw new Error('Account transition needs an installed routine');
    const commands = [p.prepare, p.cleanup];
    if (p.counts?.length) commands.push(p.inspect);
    if (p.transition) commands.push(p.advance);
    for (const cmd of commands)
      if (
        !Array.isArray(cmd) ||
        !cmd.length ||
        cmd.length > 30 ||
        !isAbsolute(cmd[0]) ||
        cmd.some(
          (arg: unknown) => typeof arg !== 'string' || arg.length > 4000 || arg.includes('\0')
        )
      )
        throw new Error('Fixture commands must be configured argument arrays');
    if (
      p.environment !== undefined &&
      (!Array.isArray(p.environment) ||
        p.environment.some(
          (key: unknown) =>
            typeof key !== 'string' ||
            !/^QA_FIXTURE_[A-Z0-9_]+$/.test(key) ||
            ['QA_FIXTURE_STATE_DIR', 'QA_FIXTURE_PROFILE_ID', 'QA_FIXTURE_PROJECT_ID'].includes(key)
        ))
    )
      throw new Error('Invalid fixture environment references');
    if (
      p.timeout_ms !== undefined &&
      (!Number.isInteger(p.timeout_ms) || p.timeout_ms < 100 || p.timeout_ms > 60000)
    )
      throw new Error('Invalid fixture timeout');
  }
  return profiles as FixtureProfile[];
}

function command(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal?: AbortSignal,
  input?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '',
      bytes = 0,
      settled = false;
    const child = spawn(args[0], args.slice(1), {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32'
    });
    const fail = () => {
      if (settled) return;
      settled = true;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
      done();
      reject(new Error('Configured test-data routine failed or timed out'));
    };
    const timer = setTimeout(fail, timeout);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', fail);
    }
    signal?.addEventListener('abort', fail, { once: true });
    if (signal?.aborted) fail();
    child.stdin.once('error', fail);
    child.stdin.end(input);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 65536) {
        fail();
        return;
      }
      output += chunk.toString('utf8');
    });
    child.once('error', fail);
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      done();
      if (code !== 0) reject(new Error('Configured test-data routine failed'));
      else resolve(output);
    });
  });
}

export class RunFixture {
  private directory = '';
  private prepared = false;
  private advanced = false;
  ids = new Map<string, string>();
  constructor(
    readonly profile: FixtureProfile,
    readonly runID: string,
    readonly origin: string,
    readonly projectID?: string
  ) {}
  private environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      TMPDIR: process.env.TMPDIR,
      QA_RUN_ID: this.runID,
      QA_TARGET_ORIGIN: this.origin,
      QA_FIXTURE_STATE_DIR: this.directory
    };
    for (const key of this.profile.environment ?? []) {
      if (!process.env[key]) throw new Error('Configured fixture environment is unavailable');
      env[key] = process.env[key];
    }
    if (this.profile.accounts) {
      env.QA_FIXTURE_PROFILE_ID = this.profile.id.slice(0, -17);
      env.QA_FIXTURE_PROJECT_ID = this.projectID;
    }
    return env;
  }
  async prepare(signal: AbortSignal): Promise<Record<string, string>> {
    if (
      this.directory ||
      !this.profile.origins.includes(this.origin) ||
      (this.profile.accounts && (!this.projectID || this.profile.project_id !== this.projectID))
    )
      throw new Error('Fixture is not configured for this project and origin');
    signal.throwIfAborted();
    const generated = this.profile.accounts && generateAccounts(this.profile.accounts);
    this.directory = await mkdtemp(join(tmpdir(), generated ? 'qa-accounts-' : 'qa-fixture-'));
    if (generated) {
      // Crash recovery never needs a password, command or database address.
      // The installed profile ID pins the project, origin and roster.
      await writeFile(
        join(this.directory, '.qa-owner'),
        JSON.stringify({
          profile: this.profile.id,
          run: this.runID
        }),
        { flag: 'wx', mode: 0o600 }
      );
    }
    const raw = await command(
      this.profile.prepare,
      this.environment(),
      this.profile.timeout_ms ?? 30000,
      signal,
      generated?.input
    );
    let output: { env: Record<string, unknown> };
    try {
      output = JSON.parse(raw);
    } catch {
      throw new Error('Invalid fixture output');
    }
    if (generated) {
      this.ids = readAccountRecords(output, this.profile.record_ids ?? []);
      this.prepared = true;
      return generated.env;
    }
    if (
      !output ||
      !output.env ||
      typeof output.env !== 'object' ||
      Array.isArray(output.env) ||
      Object.keys(output).some((k) => k !== 'env')
    )
      throw new Error('Invalid fixture output');
    if (Object.keys(output.env).some((key) => !this.profile.secret_refs.includes(key)))
      throw new Error('Fixture returned an unregistered credential');
    const env: Record<string, string> = {};
    for (const key of this.profile.secret_refs) {
      const value = output.env[key];
      if (typeof value !== 'string' || !value || value.length > 4000)
        throw new Error('Fixture did not provide its registered test credentials');
      env[key] = value;
    }
    return env;
  }
  async advance(name: string, signal: AbortSignal): Promise<void> {
    const { advance, transition } = this.profile;
    if (
      !this.directory ||
      !this.prepared ||
      this.advanced ||
      !advance ||
      !transition ||
      name !== transition
    )
      throw new Error('Temporary account transition is unavailable');
    // A timeout can occur after commit. Never replay a state change in this lease.
    this.advanced = true;
    signal.throwIfAborted();
    const raw = await command(
      advance,
      this.environment(),
      this.profile.timeout_ms ?? 30000,
      signal
    );
    if (raw.trim() !== '{}') throw new Error('Invalid account transition receipt');
  }
  async count(path: string, signal: AbortSignal): Promise<number> {
    const { counts, inspect } = this.profile;
    if (!this.directory || !this.prepared || !inspect || !counts?.includes(path))
      throw new Error('Temporary count is unavailable');
    // No model-provided arguments reach the command. The private receipt
    // identifies the records, and the profile declares the complete response.
    const raw = await command(
      inspect,
      this.environment(),
      this.profile.timeout_ms ?? 30000,
      signal
    );
    let output: Record<string, number>;
    try {
      output = JSON.parse(raw);
    } catch {
      throw new Error('Invalid account counts');
    }
    if (
      !output ||
      typeof output !== 'object' ||
      Array.isArray(output) ||
      Object.keys(output).length !== counts.length ||
      counts.some(
        (key) => !Number.isSafeInteger(output[key]) || output[key] < 0 || output[key] > 99999
      )
    )
      throw new Error('Invalid account counts');
    return output[path];
  }
  async cleanup(): Promise<void> {
    if (!this.directory) return;
    // Preserve the private ownership receipt on failure for a safe retry.
    await command(this.profile.cleanup, this.environment(), this.profile.timeout_ms ?? 30000);
    await rm(this.directory, { recursive: true, force: true });
    this.directory = '';
    this.prepared = false;
    this.ids.clear();
  }

  // The complete run has a ten-minute deadline. Allow time for the last
  // command and normal cleanup before recovering a private, abandoned lease.
  static async recover(profiles: FixtureProfile[], now = Date.now()): Promise<number> {
    if (!profiles.some((p) => p.accounts)) return 0;
    const parent = tmpdir();
    let failures = 0,
      recovered = 0;
    for (const item of await readdir(parent, { withFileTypes: true })) {
      if (!item.isDirectory() || !/^qa-accounts-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
      const directory = join(parent, item.name);
      try {
        const info = await lstat(directory);
        if (
          !info.isDirectory() ||
          (process.getuid && info.uid !== process.getuid()) ||
          (process.platform !== 'win32' && info.mode & 0o077)
        )
          continue;
        const owner = join(directory, '.qa-owner');
        const metadata = await lstat(owner);
        if (!metadata.isFile() || metadata.size > 512 || now - metadata.mtimeMs < 15 * 60_000)
          continue;
        const receipt = JSON.parse(await readFile(owner, 'utf8'));
        const profile = profiles.find((p) => p.accounts && p.id === receipt.profile);
        if (!profile) continue;
        if (typeof receipt.run !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(receipt.run))
          throw new Error('Invalid temporary run ID');
        const fixture = new RunFixture(
          profile,
          receipt.run,
          profile.origins[0],
          profile.project_id
        );
        fixture.directory = directory;
        await fixture.cleanup();
        recovered++;
      } catch (error) {
        // Another worker may already have completed the same cleanup.
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') failures++;
      }
    }
    if (failures) throw new Error('Temporary account cleanup requires attention');
    return recovered;
  }
}
