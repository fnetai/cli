/**
 * Closed, pure, non-mutating Docker view for `template/deploy/to-docker/<variant>/Dockerfile.njk`.
 */
export function buildDockerView(atom) {
  const cli = atom?.doc?.features?.cli || {};
  const hostEnv = cli.host ? cli.serves?.host_env : null;
  return {
    bindAllHostEnv: hostEnv || null,
  };
}
