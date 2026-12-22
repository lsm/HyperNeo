const commands = {
  'codex-setup':
    '  hyperneo codex-setup [--undo | --no-remote-control]  Configure the shared Codex app server on macOS',
  service: `  hyperneo service install [--host <addr>] [--port <port>]
                                      Run the daemon as a macOS login service (launchd); also uninstall, status`,
  'reserve-restart':
    '  hyperneo reserve-restart            Reserve an idle daemon restart for 15 seconds on the paired local session socket',
  'desktop-mcp':
    '  hyperneo desktop-mcp --worker <id>   Serve bounded desktop tools over stdio MCP',
  config: `  hyperneo config show [--port <port>] [--host <host>]  Print each setting and where it came from: flag, env, file or default
  hyperneo config migrate             Copy settings now set by env vars into config.json in the data directory (never secrets)`,
  read: '  hyperneo read <link>                Read a card Markdown page with the read-only agent credential',
  send: `  hyperneo send <session-id> [--from <your-session-id>] [--kind done|blocked|question|failed] <text>
  hyperneo send <session-id> [--from <your-session-id>] --check pass|fail --steps <id,id,…> [--attempt <id>] <text>
  hyperneo send <session-id> [--from <your-session-id>] --breakdown '<steps JSON>' <text>
  hyperneo send <session-id> [--from <your-session-id>] --harder <todo-id> <reason>
  hyperneo send <session-id> [--from <your-session-id>] --remaining '{"todoId":"<id>","items":[…]}' <text>
  hyperneo send <session-id> [--from <your-session-id>] [--kind question|blocked] --question '{"todoId":"<id>","title":"…","options":["…","…"],"language":"en|zh-Hans"}' <text>
                                      Message another session; --from names the sender, --kind marks a milestone report`,
  wake: `  hyperneo wake in|every <minutes> <note>  Wake this worker session with the note once after, or every, <minutes> (at least 1)
  hyperneo wake list | wake delete <schedule-id>  List or delete this session's wake`,
  question: `  hyperneo question <question-id>     Read a Neo question and whether the human answered it`,
  build: `  hyperneo build                      Read daemon build and health through the owner-only session socket`,
  open: '  hyperneo open [--print]             Sign in a browser on this machine (owner setup, then a 60 s link), or print the link',
  remote:
    '  hyperneo remote login              Sign the daemon in to Relay from a browser on another device',
  pair: `  hyperneo pair [--kind human|relay|daemon|agent] [--name <name>]
                                      Make a 10-minute pairing code; after the first device, it waits for Allow on a paired device
  hyperneo pair --qr [--name <name>] [--address <tailnet origin>]
                                      Show a QR code for the HyperNeo app over Tailscale; type the code shown on the phone to allow
  hyperneo pair --reset-lockout       Reopen pairing after too many bad codes`,
  usage: `  hyperneo usage [--days <n> | --from <time> --to <time>] [--bucket hour|day|week|month] [--by source|model|attribution]
                                      Summarize model calls from every runtime's own store (default: last 7 days by day and source)`,
  devices: `  hyperneo devices                    List paired devices (never their credentials)
  hyperneo devices pending           List unapproved pairing requests
  hyperneo devices cancel <id>       Cancel an unapproved pairing request
  hyperneo devices remove <id>       Remove a paired device that has never connected
  hyperneo devices approve           Approve a browser join by typing the four letters shown on that browser
  hyperneo devices revoke <id>        Revoke a paired device and close its connections
  hyperneo devices reset-human        Lost-phone recovery: clear human devices, reopen one human pairing, and notify Neo`,
};

export const SESSION_CLI_HELP = Object.values(commands).join('\n');
export const SESSION_CLI_USAGE = `Usage:\n${SESSION_CLI_HELP}`;

export function isSessionCommand(command: string | undefined): boolean {
  return Object.hasOwn(commands, command ?? '');
}
