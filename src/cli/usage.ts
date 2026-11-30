/**
 * `llm-fw --help` output.
 *
 * Kept in its own module so `test/cli/usage.test.ts` can assert that every
 * dispatched subcommand and every real flag appears here. `--gateway` and
 * `--observe` were both shipped, tested and documented in the README while
 * being absent from this text, so the only way to discover them was to read
 * the source. Help output is the first place anyone looks.
 */
export const USAGE = `Usage: llm-fw <command> [options]

Commands:
  setup [--proxy-only]  Set up the firewall. Enables BOTH proxy and sinkhole by
    [--sinkhole]        default (sinkhole needs admin/root); --proxy-only skips
    [--judge|--no-judge]  the sinkhole and covers only HTTPS_PROXY-aware tools,
                        --sinkhole requires it and fails if not elevated.
                        --judge/--no-judge answers the Stage 3 prompt up front
                        (it is auto-skipped when stdin is not interactive).
    [--renew-ca]        --renew-ca replaces the CA even while it is valid: an
                        older one lasts 10 years, a new one 2.
                        Also persists HTTPS_PROXY, NO_PROXY and
                        NODE_EXTRA_CA_CERTS for new shells.
  setup-judge           Install an Ollama model and enable Stage 3 judge
  feedback-export       Write events recorded as false positives to a local eval
    [--out <file>]      file for npm run fpr. They are your own traffic: the
                        default path, in a checkout, is gitignored; elsewhere
                        --out is required. Moves no threshold.
  fp [list] [--all]     Triage false positives on the running firewall without
    [--limit <n>]       printing the blocked text: list blocked events (id,
    [--json]            rule, surface, length, marked/recorded), --all adds
                        warned ones.
  fp check <id>         Compare a blocked text with its likely source: how many
    [--in <path>]...    of its lines a file or directory holds, and whether it
    [--contains <s>]... contains a string you expect. Prints counts only.
  fp record <id>        Record it in whitelist.json (changes no verdict)
    --reason <text>
  fp unblock <id>       Record it, then mark it so the same text, and near
    --reason <text>     copies, warn instead of blocking. Prints the undo hash.
  fp undo <hash>        Remove a mark
  uninstall [--yes]     Reverse setup: remove the CA from the OS trust store,
    [--keep-model]      restore the hosts file, delete the :443 port redirect,
    [--purge]           and delete the CA from ~/.llm-fw. Your settings,
                        false-positive lists, audit log and licence key are
                        kept (it lists what it keeps). --yes skips the prompt;
                        --keep-model preserves the cached embedding model;
                        --purge also deletes everything but the licence key.
  start                 Start the firewall proxy (HTTPS via CONNECT; set
                        HTTPS_PROXY, not HTTP_PROXY)
    [--standalone]      Run as a shared server: bind the proxy (and dashboard +
                        CA download) to all interfaces so other machines can use
                        this host as their LLM proxy. Disables the local sinkhole.
                        Clients need the CA and, off-host, a proxy token.
    [--gateway]         Also start the reverse-proxy gateway: clients set their
                        SDK base_url instead of installing a CA. Binds loopback
                        unless combined with --standalone or LLM_FW_GATEWAY_BIND.
    [--observe]         Observation mode: run every detector and record what
                        would have been blocked, without refusing anything.
                        DoS quotas, the loop breaker and client auth still apply.
  stop                  Stop the firewall proxy
  status                Show firewall status
  doctor [--json]       Diagnose the interception setup (CA, env vars, proxy,
                        sinkhole hosts/redirect, iphlpsvc) and print fixes
  install-service        Register llm-fw to start automatically at login
                        (Windows Task Scheduler / macOS launchd / Linux
                        systemd --user). Registers a plain "start" with no
                        flags: configure server mode with LLM_FW_* env vars.
  uninstall-service      Reverse install-service
  license                Print the licence terms and this machine's status
    [--activate <key>]  Store a licence key bought at https://deversity.se/llmfw/
    [--deactivate]      Remove the stored key
    [--activate-file <path>]  Store an offline licence file (a licence issued
                        directly, no Keygen account or Paddle purchase needed)
    [--deactivate-file] Remove the stored offline licence file
    [--status]          Print the licence state only
    [--verify]          Check the key with Keygen (the only licensing network
                        call llm-fw ever makes; everything else is offline)
  --version, -v          Print the installed llm-fw version

Licensed under the PolyForm Noncommercial License 1.0.0. Noncommercial use is
free. Commercial use is not granted by that licence and needs a separate one:
https://deversity.se/llmfw/ or peter.isberg@deversity.se — run
"llm-fw license" for the details.
`;
