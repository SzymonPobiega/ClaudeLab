# claude-lab session image: one isolated Claude Code session per container.
FROM node:22-bookworm

ARG TARGETARCH=amd64
ARG TTYD_VERSION=1.7.7
# Space-separated .NET SDK channels; set to "" to skip .NET.
ARG DOTNET_CHANNELS="8.0 10.0"

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    TZ=Europe/Warsaw

# Base tools, firewall tooling, tmux, GitHub CLI, Docker CLI (talks to the per-session dind sidecar).
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl gnupg git jq less nano vim-tiny procps psmisc \
        tmux iptables ipset iproute2 dnsutils aggregate sudo unzip zip \
        python3 python3-pip python3-venv build-essential locales tzdata \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends gh docker-ce-cli docker-compose-plugin docker-buildx-plugin \
    && rm -rf /var/lib/apt/lists/*

# ttyd: web terminal attached to the session's tmux.
RUN case "$TARGETARCH" in amd64) A=x86_64;; arm64) A=aarch64;; *) echo "unsupported arch $TARGETARCH"; exit 1;; esac \
    && curl -fsSL -o /usr/local/bin/ttyd "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.${A}" \
    && chmod 0755 /usr/local/bin/ttyd && ttyd --version

# .NET SDKs (shared install under /usr/share/dotnet).
ENV DOTNET_ROOT=/usr/share/dotnet DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
RUN if [ -n "$DOTNET_CHANNELS" ]; then \
      curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
      && for c in $DOTNET_CHANNELS; do bash /tmp/dotnet-install.sh --channel "$c" --install-dir /usr/share/dotnet; done \
      && ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet && rm /tmp/dotnet-install.sh && dotnet --list-sdks; \
    fi

# Claude Code (native build, copied into the image so it updates with the image, not the home volume).
ENV DISABLE_AUTOUPDATER=1
RUN mkdir -p /tmp/cc && HOME=/tmp/cc bash -c 'curl -fsSL https://claude.ai/install.sh | bash' \
    && cp "$(readlink -f /tmp/cc/.local/bin/claude)" /usr/local/bin/claude \
    && chmod 0755 /usr/local/bin/claude && rm -rf /tmp/cc && claude --version

# Non-root user. The node image already has uid 1000 "node": rename it.
RUN usermod -l claude -d /home/claude -m node && groupmod -n claude node \
    && mkdir -p /workspace /home/claude/.claude-state && chown -R claude:claude /workspace /home/claude

# Managed settings: hooks that report to the session manager. Root-owned, so Claude cannot change them.
COPY managed-settings.json /etc/claude-code/managed-settings.json
COPY cl-hook /usr/local/bin/cl-hook
COPY cl-preview /usr/local/bin/cl-preview
COPY cl-gh-token cl-git-credential /usr/local/bin/
COPY gh-wrapper /usr/local/bin/gh
COPY firewall.sh /usr/local/sbin/cl-firewall
COPY entrypoint.sh /usr/local/sbin/cl-entrypoint
COPY start-claude.sh /usr/local/bin/cl-start-claude
COPY tmux.conf /etc/tmux.conf
RUN chmod 0755 /usr/local/bin/cl-hook /usr/local/bin/cl-preview /usr/local/bin/cl-gh-token /usr/local/bin/cl-git-credential /usr/local/bin/gh /usr/local/sbin/cl-firewall /usr/local/sbin/cl-entrypoint /usr/local/bin/cl-start-claude \
    && chmod 0644 /etc/claude-code/managed-settings.json

ENV CLAUDE_CONFIG_DIR=/home/claude/.claude-state \
    DOCKER_HOST=tcp://docker:2375 \
    TESTCONTAINERS_HOST_OVERRIDE=docker \
    TESTCONTAINERS_RYUK_DISABLED=false

WORKDIR /workspace
EXPOSE 7681
ENTRYPOINT ["/usr/local/sbin/cl-entrypoint"]
