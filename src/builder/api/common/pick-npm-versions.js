import fnetPickNpmVersions from '@fnet/npm-pick-versions';
import fs from 'node:fs';
import path from 'node:path';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export default async function pickNpmVersions({ projectDir, name, setProgress, count = 1 }) {

  let npmVersions;

  const key = ['npm-pick-versions', name, count];
  const cacheKey = new Bun.CryptoHasher('sha256').update(stableStringify(key)).digest('hex');
  const cacheDir = path.join(projectDir, '.cache');
  const cacheFile = path.join(cacheDir, cacheKey + '.json');

  if (fs.existsSync(cacheFile)) {
    if (setProgress) setProgress(`Picking npm version of ${name} from cache ...`);
    npmVersions = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  }
  else {
    if (setProgress) setProgress(`Picking npm version of ${name} ...`);
    npmVersions = await fnetPickNpmVersions({ name: name, count });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(npmVersions), 'utf8');
  }

  return npmVersions;
}