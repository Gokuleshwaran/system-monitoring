SMD monitoring agent

Contents
  runtime/       the pinned Node.js runtime this agent was tested with
  app/           the agent and its production dependencies
  install/       install and uninstall scripts for this operating system
  agent.env.example   settings template (placeholders only)
  MANIFEST.sha256     SHA-256 of every file; the install script checks it first
  VERSION, NODE_VERSION

Verify the download before extracting it:
  Linux:    sha256sum -c SHA256SUMS.linux-x64
  Windows:  compare (Get-FileHash <file>).Hash with the line in SHA256SUMS.windows-x64

Install (needs administrator or root, only to install):
  Linux:    sudo ./install/install.sh
  Windows:  powershell -ExecutionPolicy Bypass -File .\install\install.ps1
            (this release has no code-signing certificate; the script is unsigned)

The install lays out the program under a versioned directory and points "current" at it. It does not start a
service and does not enroll the agent. Then install the service (and enroll in the same step):
  Linux:    sudo ./install/install-service.sh --enroll-token-file ./token
  Windows:  (elevated) powershell -ExecutionPolicy Bypass -File .\install\install-service.ps1 -EnrollTokenFile .\token

Upgrading is installing the next version and switching "current"; going back is switching it back.
