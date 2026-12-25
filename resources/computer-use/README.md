# Computer Use Agents

This folder contains the platform-specific native Computer Use Agent binaries used by the built-in MCP server `builtin_computer_use`.

Expected layout:

```text
resources/computer-use/
├── win-x64/anywhere-computer-agent.exe
├── darwin-arm64/anywhere-computer-agent
├── linux-x64/anywhere-computer-agent
└── linux-arm64/anywhere-computer-agent
```

Run the prepare script on the target platform before packaging:

```powershell
pnpm run prepare:computer-use-agent
```

The script builds the vendored native agent from `native/computer-agent` for the current platform and copies the binary here. In release CI, the same script runs on each platform runner before Electron packaging.

The native agent runs in headless mode and does not create chat panels, overlays, tray icons, or menu bar items. Third-party license information is available in `THIRD_PARTY_LICENSE.txt`.
