import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import nunjucks from 'nunjucks';
import Red from '@node-red/util';
import fnetConfig from '@fnet/config';

export default async function deployToNodeRed({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, buildId, packageDependencies, njEnv }) {

    await setProgress({ message: "Deploying it as node-red flow." });
    
    const projectDir = context.projectDir;
    const templateDir = context.templateDir;

    const PREFIX = atom.type === 'workflow' ? 'WF' : 'LIB';

    let tmpContext;

    if (target.deploy.template === 'simple') {
        tmpContext = {
            atom,
            packageDependencies: packageDependencies,
            red: {
                tab: {
                    id: target.deploy.id || Red.util.generateId(),
                    label: `${PREFIX}/${atom.id ? atom.id : os.hostname()}/${atom.name}/${target.deploy.name || target.deploy.template}`
                },
                function: {
                    id: Red.util.generateId(),
                    name: atom.doc.name,
                    initialize: {
                        content: fs.readFileSync(path.resolve(projectDir, 'dist/default/iife/index.js'), { encoding: 'utf8', flag: 'r' }),
                        var: atom.doc.bundleName
                    }
                },
                inject: {
                    id: Red.util.generateId(),
                    ...target.params?.inject,
                    payload: target.params?.inject?.payloadType === 'json' ? `'${JSON.stringify(target.params?.inject?.payload)}'` : target.params?.inject?.payload
                },
                debug: {
                    id: Red.util.generateId()
                }
            }
        }
    }
    else if (target.deploy.template === 'cronjob') {
        let schedulesCloned = target.params?.schedules ? cloneDeep(target.params?.schedules) : undefined;

        schedulesCloned?.forEach(schedule => {
            if (schedule.payloadType === 'json')
                schedule.payload = `'${JSON.stringify(schedule.payload)}'`;
        });

        tmpContext = {
            atom,
            packageDependencies: packageDependencies,
            red: {
                tab: {
                    id: target.deploy.id || Red.util.generateId(),
                    label: `${PREFIX}/${atom.id ? atom.id : os.hostname()}/${target.deploy.name || target.deploy.template}`
                },
                function: {
                    id: Red.util.generateId(),
                    name: atom.doc.name,
                    initialize: {
                        content: fs.readFileSync(path.resolve(projectDir, 'dist/default/iife/index.js'), { encoding: 'utf8', flag: 'r' }),
                        var: atom.doc.bundleName
                    }
                },
                cronjob: {
                    id: Red.util.generateId(),
                    schedules: schedulesCloned
                },
                debug: {
                    id: Red.util.generateId()
                }
            }
        }
    }
    else if (target.deploy.template === 'http') {
        tmpContext = {
            atom,
            packageDependencies: packageDependencies,
            red: {
                tab: {
                    id: target.deploy.id || Red.util.generateId(),
                    label: `${PREFIX}/${atom.id ? atom.id : os.hostname()}/${target.deploy.name || target.deploy.template}`
                },
                function: {
                    id: Red.util.generateId(),
                    name: atom.doc.name,
                    initialize: {
                        content: fs.readFileSync(path.resolve(projectDir, 'dist/default/iife/index.js'), { encoding: 'utf8', flag: 'r' }),
                        var: atom.doc.bundleName
                    }
                },
                httpin: {
                    id: Red.util.generateId(),
                    method: target.params.method || "get",
                    url: target.params.url
                },
                httpout: {
                    id: Red.util.generateId(),
                },
                debug: {
                    id: Red.util.generateId()
                }
            }
        }
    }

    else return;

    const template = nunjucks.compile(
        fs.readFileSync(path.resolve(templateDir, `deploy/node-red/${target.deploy.template}.yaml.njk`), "utf8"),
        njEnv
    );


    let templateRendered = template.render(tmpContext);
    fs.writeFileSync(path.resolve(projectDir, `node-red.yaml`), templateRendered);

    templateRendered = yaml.load(templateRendered);

    if (target.dryRun === true) return;

    deploymentProject.isDirty = true;

    const redConfig = (await fnetConfig({ name: context.redConfig || "red", dir: context.projectDir, tags: context.tags }))?.data;

    const redUrl = target.deploy.url || redConfig.env.RED_URL;
    
    const headers = {};
    if (target.deploy.auth !== false) {
        // The token was that of the earlier Atom, which the CLI no longer signs in to (1.36.0).
        throw new Error(`The target '${target.name}' (red) signed in with a token of the earlier Atom, which the Flownet CLI no longer has. For a service that asks no sign-in, write deploy.auth: false.`);
    }

    if (!target.deploy.id) {
        // create
        const response = await fetch(`${redUrl}/flow`, {
            method: "POST",
            headers: {
                ...headers,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(templateRendered)
        });

        if (!response.ok) {
            throw new Error(`Failed to create flow: ${response.statusText}`);
        }

        const data = await response.json();
        target.deploy.id = data.id;
    }
    else {
        if (target.actions?.delete === true) {
            // update
            const response = await fetch(`${redUrl}/flow/${target.deploy.id}`, {
                method: "DELETE",
                headers
            });

            if (!response.ok) {
                throw new Error(`Failed to delete flow: ${response.statusText}`);
            }

            delete target.actions.delete;
            delete target.deploy.id;
            target.enabled = false;
        }
        else {
            // update
            const response = await fetch(`${redUrl}/flow/${target.deploy.id}`, {
                method: "PUT",
                headers: {
                    ...headers,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(templateRendered)
            });

            if (!response.ok) {
                throw new Error(`Failed to update flow: ${response.statusText}`);
            }
        }
    }
}