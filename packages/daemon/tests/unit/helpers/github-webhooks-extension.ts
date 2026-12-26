import { GitHubWebhooks } from '../../../../space/src/github/webhooks/github-webhooks';
import { GitHubEventExtension as DaemonGitHubEventExtension } from '../../../src/lib/external-events/github';

type Args = ConstructorParameters<typeof DaemonGitHubEventExtension>;

export class GitHubEventExtension extends DaemonGitHubEventExtension {
  readonly webhooks: GitHubWebhooks;

  constructor(
    db: Args[0],
    token?: Args[1],
    options: NonNullable<Args[2]> & { autoReconcileWebhooks?: boolean } = {}
  ) {
    let webhooks: GitHubWebhooks | undefined;
    super(db, token, {
      ...options,
      delivery: (host) => (webhooks = new GitHubWebhooks(host, db, options.autoReconcileWebhooks)),
    });
    this.webhooks = webhooks!;
  }
}
