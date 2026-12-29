# Installing VerifyFlow B2B MCP on Windows

These steps install the server for **Claude Desktop** and **Cursor** on Windows 10 or 11. `check_domain` works
without an account. `verify_email` and `verify_emails` need a VerifyFlow API key.

## 1. Install Node.js

1. Download the LTS installer (version 22 or later) from <https://nodejs.org> and run it with the default options.
2. Open a new **PowerShell** window and check the versions:

   ```powershell
   node --version   # v22 or later
   npx --version
   ```

3. Optional: confirm the package starts. This only lists the tools; it makes no API call:

   ```powershell
   npx -y @modelcontextprotocol/inspector --cli npx -y verifyflow-mcp --method tools/list
   ```

## 2. Create an API key (paid tools only)

In <https://app.veriflowb2b.com>, open **Settings → Developer → Create key**. The full key (`vf_live_…`) is shown
once. Copy it straight into the configuration below. Do not paste it into a chat, a ticket or a shared document.

## 3a. Claude Desktop

1. In Claude Desktop, open **Settings → Developer → Edit Config**. This opens (or creates)
   `%APPDATA%\Claude\claude_desktop_config.json`.
2. Add the `verifyflow` entry. If the file already has an `mcpServers` object, add `verifyflow` inside it.

   ```json
   {
     "mcpServers": {
       "verifyflow": {
         "command": "npx",
         "args": ["-y", "verifyflow-mcp"],
         "env": { "VERIFYFLOW_API_KEY": "vf_live_…" }
       }
     }
   }
   ```

   For the free domain check only, leave out the `"env"` line.
3. Save the file, then quit Claude Desktop completely (closing the window is not enough) and start it again.
4. In a new chat, ask: *"Use VerifyFlow to check the domain example.com."* Claude may ask for your permission
   before it uses a VerifyFlow tool.

The key is stored in that file in plain text, readable by your Windows account. Do not sync or share the file.

## 3b. Cursor

1. Open (or create) the global file `%USERPROFILE%\.cursor\mcp.json`. Use the global file, not a project's
   `.cursor\mcp.json`, so the key is never committed to a repository.
2. Add the same `mcpServers` entry as for Claude Desktop, then save.
3. Open Cursor's MCP settings and check that `verifyflow` is enabled and lists three tools: `verify_email`,
   `verify_emails` and `check_domain`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `npx` not found, or `spawn npx ENOENT` | Reinstall Node.js with the default options, then restart the app. If it still fails, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "verifyflow-mcp"]`. |
| Server exits at once | The key is malformed: it must be `vf_live_` followed by 43 characters. The server refuses to start rather than send a bad key. |
| `invalid_api_key` | The key was revoked or mistyped. Create a new one. |
| `daily_limit_reached` on `check_domain` | The free check's daily limit for your network's IP address is used up. It resets at 00:00 UTC. |
| A tool call times out in long lists | Call `verify_emails` again with the same list; addresses already checked are returned without a second charge. |
