# Private Canopy field test

Start with disposable mailboxes, one connection per client, one synthetic keeper, and no directory submission. Use a different test tenant from production. The local CLI and inspector exercise transport and storage. They cannot establish that a cloud provider has enrolled the server or that a locked phone wakes.

## Choose the endpoint

Keep the Shrooms side outbound only. Publish only the Canopy MCP and authorization routes to the approved test population. Never forward the portal, database, native inbox, admin console or the host credential. Use a separately revocable grant per client. A provider login, an assistant mailbox, a grant, and a chat are four different things. Two chats sharing a grant have the same access. Never accept a tool-supplied account or chat ID as proof of the sender.

| Surface | Private enrollment after authorization | Mobile claim to test |
| --- | --- | --- |
| ChatGPT | In an eligible workspace on web open Plugins, choose + and Add custom MCP server. Enter the HTTPS MCP URL. A Secure MCP Tunnel for MCP alone leaves the browser sign-in and OAuth routes to arrange separately. Configure authentication, inspect the tool list and risk flags, then create the private plugin. Check workspace tool restrictions before testing writes. | OpenAI documents custom MCP on web only. Do not promise this connector in native mobile chats. |
| Claude | On web or desktop add a custom connector using the remote MCP URL. Prefer OAuth. Where offered, choose API key and Authorization Bearer, entering a dedicated key without a second Bearer prefix. Canopy accepts bearer keys on MCP in local tests. Verify the cloud connector separately. Custom header names may require approval. | Claude documents connected services on iOS and Android, with mobile installation in beta. Verify this connector on each app. Requests originate in Anthropic’s cloud even on desktop. |
| Gemini | In a browser open [Gemini Apps Developer Mode](https://gemini.google.com/devmode), choose Create new, enter the public HTTPS MCP URL, review the security prompt and inspect Tool schemas. For Canopy, configure a preregistered OAuth client in Additional settings. | The documented developer workflow is browser based. Native mobile availability for an unpublished custom app is unverified. Android AppFunctions is a separate integration. |

A public HTTPS route still needs authentication. Private enrollment does not make that route private. If public ingress is disallowed, defer provider tests that require it. A fixed API key on an HTTP API does not automatically enable OAuth or MCP on any client. Never paste credentials into chat, tool parameters, URLs or screenshots.

## Evidence to retain per provider

1. Record client version, workspace policy, transport and connection method. Verify only the intended tools are visible. Record the non-secret identity, audience, scope and expiry. Deny reads of a second mailbox and attempts to choose another sender.
2. Deliver a synthetic message and artifact while the host is offline. Repeat the same key and body, then change the body under the same key. Expect one message and a conflict. Reconnect and distinguish durable receipt from the keeper's explicit reply.
3. Open a fresh chat. Record whether consent repeats and whether earlier replies are accessible. Test access after refresh and reauthorization. Revoke one connection and verify denial on its next read, write and refresh while an unrelated grant still works.
4. Repeat with the app backgrounded and phone locked. Record notification, model invocation and catch-up on reopen separately. Leave any unobserved path unverified. Delete test bindings and revoke test credentials.

## Provider references

- [OpenAI endpoint and tunnel setup](https://developers.openai.com/plugins/deploy/connect-chatgpt) and [custom MCP access limits](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [Claude connectors and mobile availability](https://support.claude.com/en/articles/11176164) and [remote MCP authentication options](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [Gemini developer-mode connection and OAuth setup](https://developers.google.com/connected-apps/mcp/dev-mode/usage)

## Connect one Shrooms keeper

1. On a trusted host build Shrooms with Node 24.15+ and `npm run build`. Run `node scripts/test-canopy.mjs /path/to/trusted/canopy` for an isolated lab exercise with synthetic credentials, a loopback server and a disposable native socket. The script imports code from the supplied checkout. Use only reviewed source.
2. Register a native Claude or Codex keeper as usual. In an operator terminal run `tt keeper canopy binding demo --json`. Keep its inbox fingerprint. Server-managed Codex operator queues are excluded. The operator check is a local shell convention. Anyone with equivalent OS access to the profile, key and config is trusted. Keep external clients away from that user and data directory.
3. On the private Canopy host run `node cli.js principal add keeper:demo`, `node cli.js principal add assistant:sample`, `node cli.js route add assistant:sample keeper:demo`, then `node cli.js key add keeper:demo --label host`. Provision the assistant separately. Protect the returned key from logs and history. Transfer it through a private secret channel into an owner-only regular file on the keeper host (mode 0600). Use this JSON shape, replacing both placeholders.

   ```json
   {"alias":"demo","inbox":"FINGERPRINT","origin":"https://canopy.example","mailbox":"keeper:demo","token":"KEEPER_KEY"}
   ```

4. In the same operator profile run `tt keeper canopy sync /private/path/bridge.json --follow --json`. Only outbound requests are needed. The lab accepts HTTP on 127.0.0.1 only. A 401 exits with code 78. Stop automatic restarts on that code, replace the token with a fresh credential for the same mailbox and start again. Network outages retry with bounded backoff. During a 25-second long poll the bridge checks for local replies once per second and interrupts the read if needed.
5. Use `/keeper canopy demo` in operator chat to check counts. In the verified keeper session read `tt keeper canopy inbox demo --json` on reconnect even if a hint was lost. Hints contain no external body. Ambiguous wakes are held without automatic replay. Read an attachment via `tt keeper canopy artifact demo SEQ ID --json` (base64). Send one explicit text reply via `tt keeper canopy reply demo SEQ --stdin`. The bridge reports a sent count after remote completion. Read failures in the inbox. For a reply with one file, use `tt keeper canopy reply-file demo SEQ --stdin` instead. Supply JSON such as `{"result":"Checked","name":"report.txt","media_type":"text/plain","base64":"T0s="}`. Use canonical base64 for up to 256 KiB of explicitly approved data. The bridge never opens a sender-provided path. Pending encrypted replies have a 16 MiB budget for file uploads. After success only an encrypted reply fingerprint remains locally. No mail changes room authority or closes a G63 dependency.
6. For an intentional session transfer, stop the old bridge, record the previous inbox fingerprint and approve the keeper replacement separately. Update the private config with the new binding and a rotated key. To transfer unfinished mail for that exact origin and mailbox run `tt keeper canopy rebind /private/path/bridge.json OLD_FINGERPRINT` as operator. Then restart sync and check the new inbox manually. The mailbox belongs to the principal. Use a new principal for unrelated replacements.

The encrypted local cache uses a separate owner-only canopy.key in the Shrooms profile. Protect that key separately from SQLite backups. Restore both before reconnecting. A Canopy restore without the previous service database ends every key. Issue a fresh keeper key and replace the private config token before resuming after exit 78. Pending recovery from local loss is limited to the oldest 50 received, unanswered messages per pass. Lost unsent local replies cannot be reconstructed. Revocation cannot recall copies already read. Attachment ciphertext is deduplicated per mailbox and limited to 96 MiB across the profile. Complete outstanding replies to free space. Message history has no automatic retention policy.


Check `unavailable` on each inbox entry before using attachments. Missing or invalid files and cache overflow leave the text readable. Receipt confirms the message only. A service restore may roll back a sent reply. In that case `service_restored` requires manual review. Check the sender’s record and prior work before explicitly answering again. Never rerun work based on a restored message. A full remote artifact quota ends that upload with `artifact_quota`. Ask the operator to review storage before proceeding.
