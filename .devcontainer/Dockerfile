FROM mcr.microsoft.com/devcontainers/base:trixie

# To update Stash: change the version and both checksums (shown on the release's GitHub page)
ARG STASH_VERSION=v0.32.1
ARG STASH_SHA256_AMD64=56d5ed536c31e1cebf64c0f1350d80f50bd82a9393b0a63d7d28dcf8630f0842
ARG STASH_SHA256_ARM64=edd2915d17821f364936dc83fe08ec936e12633729df8970a67dc9e4f16172b7
ARG PLAYWRIGHT_VERSION=1.66.1

# python-is-python3: the plugins' backends are started as "python"
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python-is-python3 python3-numpy \
      ffmpeg chromium nodejs npm gh \
      fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

RUN case "$(dpkg --print-architecture)" in \
      amd64) file=stash-linux;         sum=$STASH_SHA256_AMD64 ;; \
      arm64) file=stash-linux-arm64v8; sum=$STASH_SHA256_ARM64 ;; \
      *) echo "Unsupported architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /usr/local/bin/stash "https://github.com/stashapp/stash/releases/download/$STASH_VERSION/$file" \
    && echo "$sum  /usr/local/bin/stash" | sha256sum -c - \
    && chmod +x /usr/local/bin/stash

# Drives Debian's Chromium, so no browser is downloaded
RUN npm install -g "playwright-core@$PLAYWRIGHT_VERSION"
ENV NODE_PATH=/usr/local/lib/node_modules

# Created here so that the login volumes belong to this user
RUN install -d -o vscode -g vscode /home/vscode/.config \
    && install -d -o vscode -g vscode -m 700 /home/vscode/.claude /home/vscode/.config/gh
