AI Orchestrator Windows installation
=====================================

Use the Windows x64 setup on Windows 10 or 11. Allow 1 GB of free disk
space and 2 GB of RAM. The installer includes the local Python engine.
Some provider CLIs require Node.js or their own installer.

First launch
------------
1. Install the signed setup and open AI Orchestrator from the Start Menu.
2. Choose the folder where your agents can work.
3. Connect an eligible provider account through its official CLI sign-in,
   or finish setup and add accounts from Settings later.
4. Choose a preferred planner and open the workspace. The chat model menu
   can override the planner for an individual request.

The default workspace and local settings are under the application's
Windows user data directory. When you choose an existing project folder,
changes to project files go there.

Troubleshooting
---------------
- If the local engine fails to start, review logs/main.log in the app's
  Windows user data directory.
- If a provider is missing, use Settings > Set up CLIs. Then use
  Settings > Providers to verify the CLI account and manage sign-in.
- If a provider limits requests, review the usage view and which other
  eligible providers you have enabled.

Remove the app from Windows Settings > Apps > Installed apps. Back up
any project or app data you want to retain before removing it.

Releases and support
--------------------
https://github.com/Tanzamul-Azad/OrchestratorCLI/releases
https://github.com/Tanzamul-Azad/OrchestratorCLI/issues
