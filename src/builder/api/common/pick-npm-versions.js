import fnetPickNpmVersions from '@fnet/npm-pick-versions';
import fs from 'node:fs';
import path from 'node:path';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export default async function pickNpmVersions({
  projectDir,
  name,
  setProgress,
  count = 1,
  update = false,
  updatedKeys = null,
  pick = fnetPickNpmVersions,
  log = console.log,
}) {

  let npmVersions;

  const key = ['npm-pick-versions', name, count];
  const cacheKey = new Bun.CryptoHasher('sha256').update(stableStringify(key)).digest('hex');
  const cacheDir = path.join(projectDir, '.cache');
  const cacheFile = path.join(cacheDir, cacheKey + '.json');

  const alreadyUpdated = update && updatedKeys?.has(cacheKey);
  if ((!update || alreadyUpdated) && fs.existsSync(cacheFile)) {
    if (setProgress) setProgress(`Picking npm version of ${name} from cache ...`);
    npmVersions = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  }
  else {
    let previous = null;
    if (update && fs.existsSync(cacheFile)) {
      try {
        previous = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      } catch {
        previous = null;
      }
    }
    if (setProgress) setProgress(`Picking npm version of ${name} ...`);
    // If `pick` throws (e.g. registry unreachable during --update), leave the old cache intact.
    npmVersions = await pick({ name: name, count });
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(npmVersions), 'utf8');
    fs.renameSync(tmpFile, cacheFile);
    if (updatedKeys) updatedKeys.add(cacheKey);
    if (update && previous?.minorRange && previous.minorRange !== npmVersions?.minorRange) {
      log(`${name} ${previous.minorRange} -> ${npmVersions.minorRange}`);
    }
  }

  return npmVersions;
}