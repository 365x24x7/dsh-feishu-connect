# dsh-feishu-connect — Use DeepSeek Harness from Feishu or Lark (v2.2.1)

[简体中文](README.md) · **English**

Configure Feishu or Lark in the **Feishu** page of DeepSeek Harness (DSH), then send tasks to DSH sessions from chat, answer questions, approve tool calls, and receive progress and completion cards.

This is a pure DSH plugin. It runs inside the host process and does not need an external daemon, scheduled task, or separately installed Node service.

> **About the name:** the package in this repository is `@cc-connect/dsh-feishu`. A different project named `dsh-feishu-connect` exists on npm and is unrelated to this repository. Do not use `dsh plugin add dsh-feishu-connect` to install this plugin; use the GitHub address below or the offline installer.

## What it does

- **Two-way Feishu / Lark chat:** direct messages and group mentions, with replies kept in the same thread and each group topic mapped to its DSH session.
- **Native sidebar page:** manage credentials, workspace bindings, progress cards, quiet hours, notifications, and self-checks in DSH's **Feishu** page.
- **Answers from chat:** approval, question, and plan-review cards accept buttons or text. The same request remains available in DSH, and the first answer wins.
- **Real permission modes:** `/mode` uses the host's permission presets and reads the value back after changing it. `/plan` uses the host's plan mode.
- **Live progress card:** optionally shows thinking, tool calls, and updates while a turn runs, then leaves the final answer in the conversation.
- **Completion notifications and quiet hours:** set a minimum task duration and a per-session interval. Quiet hours suppress desktop-originated approval and question cards, not completion notifications.
- **Session and workspace commands:** list, switch, create, and archive sessions, and bind either an existing workspace or a new directory.

## Install

On a machine that already has DSH:

```powershell
dsh plugin --profile desktop add github:365x24x7/dsh-feishu-connect
```

For a web profile, replace `desktop` with `web`. Restart DSH once after installation.

You can also run the offline installer from the repository root:

```powershell
node install.mjs
```

It registers the current directory as a DSH bundle. See [INSTALL.md](INSTALL.md) for platform paths, upgrade steps, and uninstall instructions. The offline installer does not delete existing data.

> The unscoped npm package `dsh-feishu-connect` belongs to another project. This repository does not publish under that name. Until an npm install is explicitly provided, use the GitHub address above.

## Configure the Feishu app

1. Create a self-built app in the [Feishu developer console](https://open.feishu.cn/app) and enable the bot capability.
2. Grant the permissions you need: `im:message` for messages, `im:chat` for groups and topics, and `im:resource` for images and files. Subscribe to `card.action.trigger` for card actions. Responding to group messages without an @mention additionally requires the sensitive `im:message.group_msg` permission and a published app version. In-app urgent delivery is optional.
3. Choose **long connection** as the event and callback subscription mode; no public URL is required. Publish an app version.
4. Open DSH's **Feishu** page, enter the App ID and App Secret, choose Feishu (China) or Lark (International), validate, and save.
5. Message the bot in Feishu, or run the connection self-check on the same page first.

Feishu permission names and requirements may change. Treat the developer console, `/status`, and the self-check results as authoritative.

## Getting started

Prepare a DSH workspace, then bind one:

```text
/bind                              list existing DSH workspaces
/bind 2                            bind workspace number 2
/workspace bind D:\work\my-project bind a new directory
/list                              list sessions
/switch 1                          switch to session 1
```

Mention the bot in a group; direct messages need no mention. A command must be the whole message.

### Useful commands

| Command | Purpose |
| --- | --- |
| `/list` · `/switch <number or id prefix>` · `/new [title]` | List, switch, and create sessions |
| `/bind` · `/workspace bind <absolute path>` · `/workspace show` | Choose or inspect a workspace |
| `/mode [read-only\|workspace-write\|danger-full-access]` | Inspect or change the permission mode |
| `/plan [off\|task]` · `/allow` · `/remind` · `/todo` | Plan mode, allowlist, reminders, and to-dos |
| `/cancel` · `/stop` · `/delete` | Cancel or stop a turn, and archive a session |
| `/quiet` · `/hours` · `/whoami` · `/status` · `/help` | Display mode, quiet hours, identity, status, and help |

`/delete` uses the host's recoverable archive rather than an irreversible deletion. Switching to `danger-full-access` disables the host's per-call approval prompts; use it only deliberately.

### Approvals, questions, and plans

- Approval cards offer allow, workspace-limited changes, full access, this-request or this-session do-not-disturb, and deny.
- Multiple-choice questions accept a button or typed text. Multi-question batches show a summary before submission.
- Plan review can approve with a permission mode, or return typed text to the model as revision feedback.
- Answered cards become result cards and their old buttons stop working.
- When several requests are pending, disambiguate by number, for example `1 allow`.
- If Feishu delivery fails, times out, or is suppressed by quiet hours, the request stays available in DSH. A Feishu failure never automatically denies it.

### Notifications and quiet hours

A completed turn started in Feishu receives a result notification. Turns started in DSH can also notify a bound or recently used chat. Notifications have enablement, minimum-duration, and throttling controls.

Quiet hours suppress interactive cards for desktop-originated requests; they do not suppress task completion notices. All controls are in the **Feishu** page.

## Data and privacy

- Credentials are stored in `~/.cc-connect-v2/config.json`. On Windows the directory is restricted to the current user. The browser receives only whether a credential is configured, never the App Secret.
- Workspace bindings, group caches, topic ownership, and do-not-disturb state live in `~/.cc-connect-v2/state.json` with mode `0600`. Removing this file requires rebinding.
- Uninstalling the plugin keeps plugin data. Removing all data requires an additional confirmation.
- The connection uses Feishu's official long-connection event channel. Network requests go to the Feishu Open Platform for the selected region. Debug logs can contain session IDs and workspace paths; redact them before opening an Issue.
- Never commit configuration, logs, App Secrets, access tokens, or real chat transcripts. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Migrating from cc-connect v1

If a previous cc-connect v1 installation used the Go daemon, the new **Feishu** page detects its configuration and shows an import preview. Import writes to the v2 directory without rewriting the v1 files in place. After verifying the new plugin, the page can clean up the old runtime.

Only one long connection may use an app at a time. Do not run the v1 daemon alongside this plugin. See [INSTALL.md](INSTALL.md) for details.

## Compatibility

- The current release is verified on **DSH 0.3.0-rc.5** and Node.js 24.16.0. Older DSH releases may lack the sidebar panel slot or required services; the plugin falls back where possible and otherwise reports the limitation.
- The source is ESM with no third-party runtime dependencies. It targets Windows, Linux, and macOS. The current release is verified on Windows, CI covers Windows and Ubuntu, and macOS has not been separately tested.
- Restart DSH after changing plugin source before checking the page or behavior. This version has no client build step.

## Development

```powershell
# Run the whole suite from the repository root
npm test

# Or run one group
npm run test:contract
npm run test:integration
npm run test:unit
```

Tests use Node's built-in test runner and need no dependency installation. CI runs the same checks on Windows and Ubuntu. See [INSTALL.md](INSTALL.md) for the host service interfaces and debugging endpoints.

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before starting; commit messages, test evidence, and privacy expectations are documented there.

## References and licence

The public repository layout, release notes, and contribution workflow were informed by these projects. Only engineering conventions were referenced; their business implementations, prose, and artwork were not copied:

- [STARDUSTLC666/dsh-slack](https://github.com/STARDUSTLC666/dsh-slack) (MIT)
- [STARDUSTLC666/dsh-email](https://github.com/STARDUSTLC666/dsh-email) (MIT)
- [STARDUSTLC666/dsh-hyperframes](https://github.com/STARDUSTLC666/dsh-hyperframes) (MIT)
- The listing guidelines of [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin); the catalogue data is CC0-1.0.

See [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md) for the full note.

This project is licensed under the [MIT License](LICENSE). Existing copyright and contributor notices remain in place.
