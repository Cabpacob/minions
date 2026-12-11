// What a project sets for its container in `.minions/box.json` of the owner's checkout (docs/design/boxes.md,
// "Architecture"). Only what cannot widen the box: its limits, ports on this machine's loopback, and one more
// path for the project's clone.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MinionsError } from '../core/errors.js';

export interface BoxConfig { repo?: string; ports?: number[]; memory?: string; cpus?: number; shm?: string }

export const CONFIG_FILE = '.minions/box.json';
const KEYS = ['repo', 'ports', 'memory', 'cpus', 'shm'];
// A path of the image or of the box's own mounts cannot be given to the clone.
const TAKEN = new Set(['bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib32', 'lib64', 'libx32', 'media', 'mnt', 'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var', 'workspace']);
const SIZE = /^[1-9]\d{0,5}[mg]$/;

const refuse = (why: string): never => {
  throw new MinionsError('PRECONDITION', `${CONFIG_FILE}: ${why}.`, 'See docs/design/boxes.md, "Architecture", for what the file may hold.');
};

export function parseBoxConfig(text: string): BoxConfig {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { refuse('not valid JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) refuse('expected an object');
  const raw = doc as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (unknown.length) refuse(`unknown key ${unknown.join(', ')}`);
  const out: BoxConfig = {};
  if (raw.repo !== undefined) {
    const repo = raw.repo;
    if (typeof repo !== 'string' || !/^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(repo) || TAKEN.has(repo.split('/')[1]!)) refuse('`repo` must be an absolute path outside the system folders, like /app');
    out.repo = repo as string;
  }
  if (raw.ports !== undefined) {
    const ports = raw.ports;
    if (!Array.isArray(ports) || ports.length > 16 || new Set(ports).size !== ports.length || !ports.every((p) => Number.isInteger(p) && p >= 1024 && p <= 65535)) refuse('`ports` must be a list of different port numbers from 1024 to 65535');
    if ((ports as number[]).length) out.ports = [...(ports as number[])].sort((a, b) => a - b);
  }
  for (const key of ['memory', 'shm'] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || !SIZE.test(raw[key] as string)) refuse(`\`${key}\` must be a size like 512m or 8g`);
    out[key] = raw[key] as string;
  }
  if (raw.cpus !== undefined) {
    if (typeof raw.cpus !== 'number' || !(raw.cpus > 0 && raw.cpus <= 512)) refuse('`cpus` must be a number above 0');
    out.cpus = raw.cpus as number;
  }
  return out;
}

export async function readBoxConfig(repoPath: string): Promise<BoxConfig> {
  const text = await readFile(join(repoPath, CONFIG_FILE), 'utf8').catch(() => null);
  return text === null ? {} : parseBoxConfig(text);
}

// What a container was started with; empty for a box without settings of its own.
export const configStamp = (c: BoxConfig): string => (Object.keys(c).length ? JSON.stringify(c) : '');

export function stampedRepo(stamp: string): string | undefined {
  try { return (JSON.parse(stamp) as BoxConfig).repo; } catch { return undefined; }
}
