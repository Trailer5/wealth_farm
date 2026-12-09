import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseEnv } from 'node:util';

const allowed = [
  'llm_gateway_api_key', 'LLM_API_KEY', 'LLM_SUBSCRIPTION_KEY',
  'llm_gateway_base_url', 'LLM_BASE_URL', 'LLM_API', 'LLM_MODEL', 'LLM_LIGHT_MODEL', 'LLM_REPORTER_MODEL',
  'LLM_REASONING_EFFORT', 'LLM_LIGHT_REASONING_EFFORT', 'LLM_REPORTER_REASONING_EFFORT',
];

function syncEnv(config, sources) {
  if (process.getuid?.() !== 0 || !config || !isAbsolute(config) || !sources.length) {
    throw new Error('Run with Linux root, an absolute Manager config path and one or more dotenv sources.');
  }
  let parsed;
  try {
    parsed = Object.assign(Object.create(null), ...sources.map(source => parseEnv(readFileSync(source, 'utf8'))));
  } catch {
    throw new Error('Cannot read or parse the Manager dotenv source.');
  }
  if (!parsed.llm_gateway_api_key?.trim() && !parsed.LLM_API_KEY?.trim()) {
    throw new Error('Manager dotenv must set llm_gateway_api_key or LLM_API_KEY.');
  }
  if (!parsed.llm_gateway_base_url?.trim() && !parsed.LLM_BASE_URL?.trim()) {
    throw new Error('Manager dotenv must set llm_gateway_base_url or LLM_BASE_URL.');
  }
  const lines = allowed.flatMap((name) => {
    const value = parsed[name];
    if (!value?.trim()) return [];
    if (/[\r\n\0]/.test(value)) throw new Error(`${name} must be a single-line value.`);
    return [`${name}="${value.replace(/[\\"$`]/g, '\\$&')}"`];
  });

  const directory = dirname(config);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022) !== 0) {
    throw new Error('Manager config directory must be owned by root and not writable by other users.');
  }
  const temporary = join(directory, `.manager.env.${randomUUID()}`);
  const destination = join(directory, 'manager.env');
  try {
    writeFileSync(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

try {
  syncEnv(process.argv[2], process.argv.slice(3));
  console.log('Manager gateway environment synchronized (root-only).');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}