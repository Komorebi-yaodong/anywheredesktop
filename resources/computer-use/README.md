# Computer Use Agents

This folder contains platform-specific Kalino Agent binaries used by the built-in MCP server `builtin_computer_use`.

Expected layout:

```text
resources/computer-use/
├── win-x64/kalino-agent.exe
├── darwin-arm64/kalino-agent
├── linux-x64/kalino-agent
└── linux-arm64/kalino-agent
```

Run the prepare script on the target platform before packaging:

```powershell
pnpm run prepare:computer-use-agent
```

The script clones the pinned Kalino source into `.tmp/kalino-source`, builds the native agent for the current platform, and copies the binary here. In release CI, the same script runs on each platform runner before Electron packaging.

Kalino is licensed under Apache-2.0. See `KALINO-LICENSE.txt` and `KALINO-NOTICE.txt` when present.
