/**
 * Is the workshop's GitHub identity usable — and if not, say why, once.
 *
 * Three questions, each a GET: does the token belong to the account `github.login` names,
 * may it push to the origin repo, and does the `touchstone` label exist. The first two failing
 * open `github.auth`; a missing label opens it too, but only as a warning — a PR without its
 * label is still a PR (D13), so it never blocks a submission.
 *
 * With direct delivery (`workshop.delivery: push`) the label is not asked about — nothing is
 * labelled — and a fourth question is: is the direct branch protected? A protected branch would
 * refuse every push, so that is a blocking problem, said before anybody presses Push.
 *
 * No token is not a fault: the workshop is simply unconfigured, there is nothing to alert on,
 * and the probe does nothing.
 */

import type { GitHubStatus } from '../../shared/workshop.js';
import type { AlertStore } from './alerts.js';
import { GitHubClient, GitHubError } from './github.js';

export const WORKSHOP_LABEL = 'touchstone';

export interface GitHubProbeOptions {
  client?: GitHubClient;
  expectedLogin: string;
  alerts?: AlertStore;
  now?: () => Date;
}

export class GitHubProbe {
  private last: GitHubStatus;
  private timer: NodeJS.Timeout | null = null;
  private client: GitHubClient | undefined;

  constructor(private readonly opts: GitHubProbeOptions) {
    this.client = opts.client;
    this.last = this.initial();
  }

  private initial(): GitHubStatus {
    return this.client
      ? { state: 'unknown', repo: this.client.repo, expected_login: this.opts.expectedLogin, problems: [] }
      : { state: 'unconfigured', problems: [] };
  }

  /**
   * A token was set or cleared from the Workshop page. The status forgets what the old token
   * established, and clearing closes `github.auth` — no token is not a fault.
   */
  setClient(client: GitHubClient | undefined): void {
    this.client = client;
    this.userId = undefined;
    this.last = this.initial();
    if (!client) this.opts.alerts?.resolve('github.auth', 'The workshop no longer has a GitHub token');
  }

  status(): GitHubStatus {
    return this.last;
  }

  /** Account id of the token's user, once seen — for the noreply commit address. */
  userId?: number;

  async probe(): Promise<GitHubStatus> {
    const client = this.client;
    if (!client) return this.last;
    const problems: string[] = [];
    const status: GitHubStatus = {
      state: 'ok',
      repo: client.repo,
      expected_login: this.opts.expectedLogin,
      problems,
      checked_at: (this.opts.now?.() ?? new Date()).toISOString(),
    };
    try {
      const user = await client.user();
      status.login = user.login;
      this.userId = user.id;
      if (this.opts.expectedLogin && user.login.toLowerCase() !== this.opts.expectedLogin.toLowerCase()) {
        problems.push(`the token belongs to ${user.login}, not ${this.opts.expectedLogin}`);
      }
      // The account's role first — a token cannot do more than its account may — then the
      // token's own grant, which is narrower and is what actually refused on 2026-10-12.
      const repo = await client.repoInfo();
      const tokenMay = repo.push ? await client.canWriteContents() : false;
      status.push = repo.push && tokenMay !== false;
      if (!repo.push) {
        problems.push(`${user.login} cannot push to ${client.repo}`);
      } else if (tokenMay === false) {
        problems.push(
          `the token cannot write to ${client.repo}: ${user.login} may, but the token was not given ` +
            `Contents: Read and write for it (github.com → Settings → Developer settings → Fine-grained tokens)`,
        );
      }
      const direct = client.directBranch;
      if (direct) {
        status.direct_branch = direct;
        if ((await client.branchInfo(direct)).protected) {
          problems.push(`push delivery is unavailable: ${direct} is protected on ${client.repo}`);
        }
      } else {
        status.label = await client.labelExists(WORKSHOP_LABEL);
      }
    } catch (err) {
      problems.push(err instanceof GitHubError ? err.message : `GitHub could not be reached: ${(err as Error).message}`);
    }

    // A token swapped while this probe was in flight: its answer is about a token nobody has.
    if (client !== this.client) return this.last;
    const blocking = problems.length > 0;
    if (blocking) status.state = 'failing';
    this.last = status;
    this.alertFor(status, client.repo);
    return status;
  }

  /** Open `github.auth` for a blocking problem or a missing label, or resolve it. */
  private alertFor(status: GitHubStatus, repo: string): void {
    if (status.state === 'failing') {
      this.opts.alerts?.open({
        key: 'github.auth',
        title: 'The workshop cannot use its GitHub token',
        detail: status.problems.join('; '),
        impact: 'Nothing can be submitted. Authoring and validation still run.',
      });
    } else if (status.label === false) {
      this.opts.alerts?.open({
        key: 'github.auth',
        title: `The "${WORKSHOP_LABEL}" label does not exist on ${repo}`,
        detail: `Create it once by hand. Until then pull requests are opened unlabelled.`,
        impact: 'Pull requests still open; they are just not labelled.',
      });
    } else {
      this.opts.alerts?.resolve('github.auth', 'The workshop\'s GitHub token works');
    }
  }

  /** Whether a submission may proceed. A missing label does not block. */
  usable(): boolean {
    return this.last.state === 'ok';
  }

  /** Runs with or without a client: a token set later from the page is probed on the same timer. */
  start(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.probe(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
