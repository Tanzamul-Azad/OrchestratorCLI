# Run Orchestrator locally

For normal Windows use, [download the installer](https://tanzamul-azad.github.io/Orchestrator/). The steps below are for developers working on the source.

## Start the app

Use Git, Python 3.12 and Node.js 22.12 or newer with npm. If you already have the project, open a terminal in its root and run only the last command.

~~~sh
git clone https://github.com/Tanzamul-Azad/Orchestrator.git
cd Orchestrator
python run.py
~~~

The launcher prepares dependencies and starts the backend and frontend. Open the frontend address printed in the terminal. The port may change if another app is using it. Press **Ctrl+C** in that terminal to stop the launcher.

Choose a test folder and connect one provider. Use **Plan only** for a first look. See [Working with agents](TEAM_GUIDE.md) for project settings.

## Useful commands

| Command | Purpose |
| --- | --- |
| python run.py --help | List the supported options. |
| python run.py --backend-only | Start the backend alone. |
| python run.py --frontend-only | Start the web interface for an existing local backend. |
| npm run build --prefix frontend | Type-check and build the app interface. |

The [installation website](../downloader_page/README.md) is a separate build. Its files live in the downloader_page directory. See [Windows beta testing](BETA_CHECKS.md) for the test commands and [desktop packaging](../packaging/README.md) for release steps.
