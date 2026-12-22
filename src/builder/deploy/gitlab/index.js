import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';

export default async function deployToGitlab({ setProgress, context, deploymentProject, deploymentProjectTarget, buildId }) {

    await setProgress({ message: "Deploying it as gitlab project." });

    const projectDir = context.projectDir;

    const args = [
        `--projectGroupId=${inputs.projectGroupId}`,
        `--projectPath=${projectDir}`,
        `--projectName=${deploymentProjectTarget.params.name}`,
        `--projectBranch=${deploymentProjectTarget.params.branch || 'main'}`,
        `--gitlabHost=${inputs.gitlabHost}`,
        `--gitlabToken=${inputs.gitlabToken}`,
        `--gitlabUsername=${inputs.gitlabUsername}`,
        `--gitlabUserEmail=${inputs.gitlabUserEmail}`,
    ];

    if (deploymentProjectTarget.dryRun === true) return;

    await runProcess('fnet-to-gitlab', args, { stdio: 'stream', throwOnError: true });

    deploymentProject.isDirty = true;
}