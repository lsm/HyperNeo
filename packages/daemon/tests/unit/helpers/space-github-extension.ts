import { GitHubWebhooks } from '../../../../space/src/github/github-webhooks.ts';
import { GitHubEventExtension as DaemonGitHubEventExtension } from '../../../src/lib/external-events/github/github-event-extension.ts';

type Parameters = ConstructorParameters<typeof DaemonGitHubEventExtension>;
type Options = NonNullable<Parameters[2]> & { autoReconcileWebhooks?: boolean };

export class GitHubEventExtension extends DaemonGitHubEventExtension {
  declare readonly webhooks: GitHubWebhooks;

  constructor(db: Parameters[0], githubToken?: Parameters[1], options: Options = {}) {
    super(db, githubToken, {
      ...options,
      createWebhooks: (host) => new GitHubWebhooks(host, options.autoReconcileWebhooks),
    });
  }
}
