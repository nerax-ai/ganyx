import { openGateway, type ModelGatewayOptions } from './model-gateway';
import { ModelAccess } from './model-access';
import { Administration } from './administration';
import { openDatabase } from './database';
import { IdentityStore } from './identity';
import { SecretBox } from './secrets';
import { AuthService } from './auth';
import { AgentService } from './agents';
import { ConnectionService } from './connections';
import { InstanceService } from './instances';
import type { NetworkPolicy } from './network';
import { RunService, type RunLimits } from './runs';
import { CortxExecutor } from './cortx-executor';
import type { RunExecutor } from './execution';
import { ApplicationService } from './applications';
import { TokenService } from './tokens';
import { SessionService } from './sessions';
import { resolve } from 'node:path';
import { InvocationService } from './invocation';
import { DecisionService, type DecisionOptions } from './decision';
import { ToolConnectionService } from './tool-connections';
import { ResourceService } from './resources';
import { validateMcpReadTools, type McpReadTools } from './plugin-runtime';
import { validateTrustedPluginDigests } from './plugin-trust';
import type { CortxPlugin } from '@cortx/sdk';
import { ExtensionCatalog } from './extensions';
import { ExtensionHostService } from './extension-hosts';
import type { ExtensionAssetReview } from './extension-assets';
import { ChannelService } from './channels';
import { SlackService, type SlackOptions } from './slack';
import { WorkerService, type WorkerOptions } from './workers';
import { createWorkerExtension } from './worker-extension';
import { RunArtifactService } from './artifacts';
import { createArtifactExtension } from './artifact-extension';
import { GiteaService } from './gitea';
import { FailureNotificationService } from './failure-notifications';
import { EnvironmentService } from './environments';

export interface PlatformOptions { databasePath: string; masterKey: Uint8Array; publicOrigin: string; registrationEnabled?: boolean; network?: NetworkPolicy; workspaceRoot?: string; executor?: RunExecutor; limits?: RunLimits; decision?: DecisionOptions; mcpReadTools?: McpReadTools; trustedPluginDigests?: readonly string[]; extensions?: readonly CortxPlugin[]; extensionAssets?: readonly ExtensionAssetReview[]; slack?: SlackOptions; workers?: WorkerOptions; models?:ModelGatewayOptions }

export function createPlatform(options: PlatformOptions) {
  const origin = new URL(options.publicOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== options.publicOrigin) throw new Error('invalid_public_origin');
  const mcpReadTools = validateMcpReadTools(options.mcpReadTools ?? {}, options.network ?? {});
  const trustedPluginDigests = validateTrustedPluginDigests(options.trustedPluginDigests ?? []);
  let extensionHosts: ExtensionHostService | undefined;
  const extensions = new ExtensionCatalog(options.extensions, options.extensionAssets, () => extensionHosts?.revalidate());
  const secretBox = new SecretBox(options.masterKey);
  const db = openPlatformDatabase(options.databasePath, secretBox);
  try {
    const gateway = openGateway(options.models, options.masterKey, options.network ?? {});
    const identity = new IdentityStore(db);
    let activeRuns: RunService | undefined;
    let notifications: FailureNotificationService | undefined;
    const resourceChanged = () => { activeRuns?.revalidateResources(); extensionHosts?.revalidate(); notifications?.revalidate(); };
    const toolConnections = new ToolConnectionService(db, secretBox, options.network ?? {}, resourceChanged, () => extensions.list().flatMap(item => item.connectionRequirement ? [item.connectionRequirement] : []));
    const environments = new EnvironmentService(db, toolConnections, resourceChanged);
    const resources = new ResourceService(db, toolConnections, options.network ?? {}, resourceChanged, trustedPluginDigests, extensions);
    const agents = new AgentService(db, id => { activeRuns?.revalidateAgent(id); extensionHosts?.revalidate(); notifications?.revalidate(); }, (owner, definition) => { resources.resolve(owner, definition.resources, {}, { requireBindings: false }); });
    const tokens = new TokenService(db, agents, (owner, id) => { activeRuns?.invalidateToken(owner, id); notifications?.revalidate(); });
    const admin = new Administration(db,identity,options.registrationEnabled??true,
      owner => { activeRuns?.invalidateOwner(owner); extensionHosts?.revalidate(); notifications?.revalidate(); },
      (kind,id,owner,disabled) => {
        if(kind==='agent')activeRuns?.revalidateAgent(id);
        if(kind==='application'&&disabled)activeRuns?.invalidateApplication(owner,id);
        resourceChanged();
      });
    const auth = new AuthService(identity, origin.origin, new Uint8Array(options.masterKey), options.registrationEnabled, tokens, () => admin.settings().registrationEnabled);
    const connections = new ConnectionService(db, secretBox, options.network ?? {}, (owner, id) => { activeRuns?.invalidateConnection(owner, id); extensionHosts?.revalidate(); notifications?.revalidate(); });
    const models = new ModelAccess(db,gateway.models,admin,connections,options.models?.mode??'embedded',(owner,id)=>{activeRuns?.invalidateConnection(owner,id);resourceChanged();});
    const instances = new InstanceService(db, agents, connections, resources, (owner, id) => activeRuns?.invalidateInstance(owner, id), () => { activeRuns?.revalidatePendingInstances(); activeRuns?.revalidateResources(); extensionHosts?.revalidate(); notifications?.revalidate(); }, environments);
    extensionHosts = new ExtensionHostService(instances, resources, extensions, options.workspaceRoot ?? resolve('data', 'workspaces'));
    const decisions = new DecisionService(options.decision, options.network);
    const executor = options.executor ?? new CortxExecutor(options.workspaceRoot ?? resolve('data', 'workspaces'), options.network ?? {}, mcpReadTools, trustedPluginDigests, extensions, decisions, gateway.models);
    const runs = activeRuns = new RunService(db, agents, instances, connections, resources, executor, options.limits, decisions.policy, environments);
    const artifacts = new RunArtifactService(db, runs);
    extensions.install([createArtifactExtension(artifacts)]);
    const workers = new WorkerService(db, runs, artifacts, options.workers);
    if (workers.enabled) extensions.install([createWorkerExtension(workers)]);
    const applications = new ApplicationService(db,instances,tokens);
    const sessions = new SessionService(db);
    const invocations = new InvocationService(runs, instances, agents, auth, decisions);
    const channels = new ChannelService(db, secretBox, auth, tokens, instances, invocations, runs, options.network);
    const slack = new SlackService(db, channels, runs, options.network, options.slack);
    const gitea = new GiteaService(channels, toolConnections, instances, options.network);
    const failureNotifications = notifications = new FailureNotificationService(db, runs, instances, resources, options.network ?? {});
    const hosts = extensionHosts;
    let closing: Promise<void> | undefined;
    return { db, identity, auth, admin, models, tokens, applications, agents, connections, toolConnections, environments, resources, instances, runs, artifacts, sessions, secretBox, invocations, extensions, channels, slack, gitea, workers, notifications: failureNotifications, extensionHosts: hosts,
      get closing() { return !!closing; },
      close() {
        return closing ??= (async () => {
          const errors: unknown[] = [];
          for (const dispose of [
            () => slack.close(),
            () => gitea.close(),
            () => failureNotifications.close(),
            () => channels.close(),
            () => invocations.close(),
            () => workers.stop(),
            () => runs.close(),
            () => workers.close(),
            () => hosts.close(),
            () => gateway.close(),
            () => identity.close(),
            () => { if (db.open) db.close(); },
          ]) {
            try { await dispose(); }
            catch (error) { errors.push(error); }
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1) throw new AggregateError(errors, 'platform_cleanup_failed');
        })();
      } };
  } catch (error) { db.close(); throw error; }
}
export type Platform = ReturnType<typeof createPlatform>;

export function openPlatformDatabase(path:string,secretBox:SecretBox){
  return openDatabase(path, db => {
    const binding = { ownerId: 'platform', connectionId: 'master-key-verifier-v1' };
    const stored = db.prepare<[], { value: string }>("SELECT value FROM platform_metadata WHERE key = 'master-key-verifier'").get();
    if (stored) {
      try { if (secretBox.open(stored.value, binding) !== 'ganyx-master-key-v1') throw new Error(); }
      catch { throw new Error('invalid_master_key'); }
    } else db.prepare("INSERT INTO platform_metadata VALUES ('master-key-verifier', ?)").run(secretBox.seal('ganyx-master-key-v1', binding));
  });
}
