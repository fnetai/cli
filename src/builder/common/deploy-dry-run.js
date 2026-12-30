/**
 * Single dry-run check shared across deploy-to, secret pre-resolution, and every
 * deploy target so `dryRun` and `dry_run` (on either the target or `target.params`)
 * always behave identically.
 */
export function isTargetDryRun(target) {
  return (
    target?.dryRun === true ||
    target?.dry_run === true ||
    target?.params?.dryRun === true ||
    target?.params?.dry_run === true
  );
}
